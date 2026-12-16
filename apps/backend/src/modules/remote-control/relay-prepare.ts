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
import { CommandSchema, type Frame, PROTOCOL_VERSION } from "./protocol.ts";

// Keep the candidate inventory off the managed-account projection and result echo.
export class RelayPrepare {
	private slots: IngestSlotTolerant[] = [];
	private paired = false;
	private pending?:
		| {
				cid: string;
				finish: (result: SrtlaEndpoint | null | undefined) => void;
		  }
		| undefined;

	constructor(
		private readonly send: (frame: Frame) => Promise<boolean>,
		private readonly advertised: boolean,
	) {}

	close() {
		this.slots = [];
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
			pending.finish(
				error === "unknown_command" && applied === null ? undefined : null,
			);
			return;
		}
		const confirmed = RelaySessionPrepareResponseSchema.safeParse(applied);
		pending.finish(confirmed.success && !error ? confirmed.data : null);
	}

	async prepare(id: string, resolveA: (name: string) => Promise<string[]>) {
		const slots = this.slots;
		const matches = slots.filter((slot) => slot.endpointId === id);
		const slot = matches[0];
		if (
			!slot ||
			matches.length !== 1 ||
			!slot.streamId ||
			slot.protocol.toLowerCase() !== "srtla"
		)
			throw new Error("managed_slot_unavailable");
		let endpoint: SrtlaEndpoint | undefined;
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
			if (this.paired) endpoint = await this.request(id, locationSlug);
		}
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
			const timer = setTimeout(() => finish(undefined), 6000);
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
