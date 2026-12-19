import { isIPv4 } from "node:net";
import {
	EnvelopeSchema,
	HandshakeHubSchema,
	IngestSlotsTolerantPayloadSchema,
	type IngestSlotTolerant,
	RELAY_SESSION_PREPARE_COMMAND,
	RelaySessionPrepareRequestSchema,
	RelaySessionPrepareResponseSchema,
	ResultTolerantSchema,
	type SrtlaEndpoint,
	SrtlaEndpointSchema,
} from "@ceralive/control-protocol/schemas";
import { nativeReceiverIpv6 } from "@ceraui/srtla-send/sender";
import { logger } from "../../helpers/logger.ts";
import { CommandSchema, type Frame, PROTOCOL_VERSION } from "./protocol.ts";

// Keep the candidate inventory off the managed-account projection and result echo.
export class RelayPrepare {
	// No snapshot yet is different from an authoritative empty or invalid push.
	private slots: IngestSlotTolerant[] | undefined;
	private paired = false;
	private pending?:
		| {
				cid: string;
				finish: (result: SrtlaEndpoint | null | undefined) => void;
		  }
		| undefined;

	constructor(
		private readonly send: (frame: Frame) => Promise<boolean>,
		private advertised: boolean,
	) {}

	/** The sender lost pair support, so nothing here may promise it any more. */
	withdraw() {
		this.advertised = false;
		this.paired = false;
	}

	close() {
		this.slots = undefined;
		this.paired = false;
		this.pending?.finish(null);
	}

	receive(frame: unknown) {
		const hello = HandshakeHubSchema.safeParse(frame);
		if (hello.success) {
			this.paired =
				this.advertised && hello.data.payload.srtla_endpoint_pair_version === 1;
			return;
		}
		const command = CommandSchema.safeParse(frame);
		if (command.success && command.data.type === "ingest.slots") {
			const parsed = IngestSlotsTolerantPayloadSchema.safeParse(
				command.data.payload,
			);
			this.slots = parsed.success ? parsed.data.slots : [];
			return;
		}
		const pending = this.pending;
		if (!pending) return;
		const result = EnvelopeSchema.safeParse(frame);
		if (
			!result.success ||
			result.data.kind !== "result" ||
			result.data.type !== RELAY_SESSION_PREPARE_COMMAND ||
			result.data.cid !== pending.cid
		)
			return;
		const parsed = ResultTolerantSchema.safeParse(frame);
		if (!parsed.success) return pending.finish(null);
		const { ok, applied, error } = parsed.data.payload;
		if (!ok) {
			if (error === "unknown_command" && applied === null) {
				logger.info("Managed SRTLA: using automatic IPv4", {
					reason: "unknown_command",
				});
				pending.finish(undefined);
			} else {
				logger.warn("Managed SRTLA: prepare refused", { reason: "hub_denied" });
				pending.finish(null);
			}
			return;
		}
		const confirmed = RelaySessionPrepareResponseSchema.safeParse(applied);
		if (confirmed.success && !error && !confirmed.data.hostIpv6)
			logger.info("Managed SRTLA: using confirmed IPv4", {
				reason: "ipv4_only",
			});
		pending.finish(confirmed.success && !error ? confirmed.data : null);
	}

	private selected(id: string) {
		const matches = this.slots?.filter((slot) => slot.endpointId === id) ?? [];
		const slot = matches[0];
		if (
			!slot ||
			matches.length !== 1 ||
			!slot.streamId ||
			slot.protocol.toLowerCase() !== "srtla"
		)
			throw new Error("managed_slot_unavailable");
		if (
			slot.edgeCandidates !== undefined ||
			slot.automaticLocationSlug !== undefined
		) {
			const locationSlug = slot.automaticLocationSlug;
			// A2 omits locations without a current probe, even the automatic one.
			// Only the confirmed slot and prepare result authorize a destination.
			const current = slot.edgeCandidates?.filter(
				(c) => c.locationSlug === locationSlug,
			);
			if (
				!locationSlug ||
				!current ||
				!Number.isInteger(slot.port) ||
				slot.port < 1 ||
				slot.port > 65535 ||
				current.length > 1 ||
				(current[0] && current[0].host !== slot.host) ||
				slot.edgeCandidates?.some(
					(candidate) =>
						candidate.srtlaPort !== slot.port ||
						(candidate.hostIpv6 && !nativeReceiverIpv6(candidate.hostIpv6)),
				) ||
				!isIPv4(slot.host)
			)
				throw new Error("invalid_automatic_endpoint");
		}
		return slot;
	}

	legacyReason(id: string) {
		// Without both halves a Start is exactly what it was before pairs existed,
		// so the slot list gets no say in it.
		if (!this.advertised) return "sender_unsupported";
		if (!this.slots) return "slots_pending";
		if (!this.paired) return "hub_unsupported";
		return this.selected(id).automaticLocationSlug ? undefined : "legacy_slot";
	}

	async prepare(id: string, resolveA: (name: string) => Promise<string[]>) {
		const slots = this.slots;
		const slot = this.selected(id);
		let endpoint: SrtlaEndpoint | undefined;
		if (this.paired && slot.automaticLocationSlug)
			endpoint = await this.request(id, slot.automaticLocationSlug);
		if (!endpoint) {
			const answers = isIPv4(slot.host)
				? [slot.host]
				: await resolveA(slot.host);
			if (answers.length !== 1) throw new Error("ambiguous_managed_address");
			endpoint = SrtlaEndpointSchema.parse({
				host: answers[0],
				srtlaPort: slot.port,
			});
		}
		if (
			slots !== this.slots ||
			(endpoint.hostIpv6 && !nativeReceiverIpv6(endpoint.hostIpv6))
		)
			throw new Error("invalid_managed_endpoint");
		return {
			id,
			endpoint,
			streamid: slot.streamId,
			current: () => this.slots === slots,
		};
	}

	private request(slotId: string, locationSlug: string) {
		const cid = crypto.randomUUID();
		const payload = RelaySessionPrepareRequestSchema.parse({
			slotId,
			locationSlug,
			reason: "device_choice",
		});
		this.pending?.finish(null);
		return new Promise<SrtlaEndpoint | undefined>((resolve, reject) => {
			const timer = setTimeout(() => {
				logger.info("Managed SRTLA: using automatic IPv4", {
					reason: "prepare_timeout",
				});
				finish(undefined);
			}, 6000);
			const finish = (result: SrtlaEndpoint | null | undefined) => {
				if (this.pending?.cid !== cid) return;
				this.pending = undefined;
				clearTimeout(timer);
				if (result === null) reject(new Error("relay_prepare_failed"));
				else resolve(result);
			};
			this.pending = { cid, finish };
			void this.send({
				v: PROTOCOL_VERSION,
				kind: "command",
				type: RELAY_SESSION_PREPARE_COMMAND,
				cid,
				payload,
			}).then(
				(sent) => {
					if (!sent) finish(null);
				},
				() => finish(null),
			);
		});
	}
}

export type PreparedRelay = Awaited<ReturnType<RelayPrepare["prepare"]>>;
