import { logger } from "../../../helpers/logger.ts";
import { emitEvent } from "../../events/emit.ts";
import { buildLinkTelemetry } from "../../streaming/link-telemetry.ts";
import { getIsStreaming } from "../../streaming/streaming.ts";
import { broadcastMsg } from "../../ui/websocket-server.ts";
import {
	deviceBoundProbeExclusionReason,
	eligibleProbeCandidates,
	type ProbeCandidate,
} from "../connectivity-candidates.ts";
import { probeConnectivityViaDevice } from "../device-bound-probe.ts";
import {
	captureInterface,
	InterfaceReplacedError,
	interfaceEffect,
} from "../interface-effect.ts";
import { netdevLifetime, onNetdevRetired } from "../netdev-lifetime.ts";
import {
	getNetworkInterfaces,
	type NetworkInterface,
	onNetworkInterfacesChange,
} from "../network-interfaces.ts";
import { resolveUplinkIdentity } from "../uplink-identity.ts";
import {
	type ConnectivityTargetResolver,
	createConnectivityTargetResolver,
} from "./connectivity-target.ts";
import {
	UPLINK_HEALTH_CONFIG,
	type UplinkHealthOutcome,
	type UplinkHealthRecord,
	type UplinkHealthState,
	type UplinkObservation,
} from "./model.ts";
import { getUplinkHealthEngine, notifyUplinkHealthChange } from "./state.ts";

export const UPLINKS_EVENT = "uplinks" as const;

export interface UplinkHealthRuntimeDeps {
	readonly now: () => number;
	readonly interfaces: () => Record<string, NetworkInterface>;
	readonly onInterfacesChange?: (callback: () => void) => () => void;
	readonly streaming: () => boolean;
	readonly telemetry: typeof buildLinkTelemetry;
	/**
	 * The address the round's probes are aimed at, or `undefined` when it could
	 * not be established. `undefined` SKIPS the active probe round — see `tick`.
	 */
	readonly resolveTarget: ConnectivityTargetResolver;
	/**
	 * One device-bound probe. `remoteAddr` is the RESOLVED connectivity-check
	 * address, never a hardcoded literal and never a gateway: the probe asserts
	 * `internet.ts`'s 204-with-empty-body contract, so it has to be aimed at
	 * something that actually serves it.
	 */
	readonly probe: (
		iface: string,
		remoteAddr: string,
	) => Promise<UplinkHealthOutcome>;
	readonly publish: (records: readonly UplinkHealthRecord[]) => void;
}

/*
  Built on FIRST USE, never at module scope. `connectivity-target.ts` reaches
  `dns.ts`/`internet.ts`, and that graph comes back here through
  `gateways.ts -> uplink-health/index.ts`, so constructing the resolver while
  this module is still initializing reads a `const` the cycle has not defined
  yet. One shared instance, so the TTL cache is shared by every default runtime.
*/
let sharedTarget: ConnectivityTargetResolver | undefined;
const resolveTargetShared: ConnectivityTargetResolver = () => {
	sharedTarget ??= createConnectivityTargetResolver();
	return sharedTarget();
};

const defaultDeps: UplinkHealthRuntimeDeps = {
	now: Date.now,
	interfaces: getNetworkInterfaces,
	onInterfacesChange: onNetworkInterfacesChange,
	streaming: getIsStreaming,
	telemetry: buildLinkTelemetry,
	resolveTarget: resolveTargetShared,
	probe: async (iface, remoteAddr) => {
		const result = await probeConnectivityViaDevice(remoteAddr, iface);
		switch (result) {
			case "reachable":
				return "success";
			case "captive_portal":
				return "captive_portal";
			case "unreachable":
				return "failure";
		}
	},
	publish: (records) => broadcastMsg(UPLINKS_EVENT, records),
};

export class UplinkHealthRuntime {
	readonly #engine = getUplinkHealthEngine();
	readonly #deps: UplinkHealthRuntimeDeps;
	#lastJson = "";
	#publishedStates = new Map<string, UplinkHealthState>();
	// The sender ingestion current when a name's netdev retired. That and any
	// earlier ingestion predate the netdev now holding the name. Ingestions are
	// compared by identity, never by clock value, so a stepped clock cannot reorder them.
	readonly #retiredIngestion = new Map<string, number | undefined>();
	#round = 0;
	#completedRound = 0;
	#generation = 0;
	#unsubscribe: (() => void) | undefined;
	#unsubscribeRetirement: (() => void) | undefined;
	readonly #samples = new Map<
		string,
		{
			readonly present: boolean;
			readonly ip: string | undefined;
			readonly eligible: boolean;
			readonly lifetime: number | undefined;
			readonly generation: number;
			round: number;
		}
	>();

	constructor(deps: UplinkHealthRuntimeDeps = defaultDeps) {
		this.#deps = deps;
	}

	async tick(): Promise<void> {
		// Subscribe on first use: the netif import graph cycles back here before
		// its event emitter is initialized.
		this.#unsubscribe ??= this.#deps.onInterfacesChange?.(() =>
			this.#sampleInterfaces(this.#deps.interfaces(), this.#deps.now()),
		);
		this.#unsubscribeRetirement ??= onNetdevRetired((iface) => {
			this.#publishedStates.delete(iface);
			this.#retiredIngestion.set(iface, this.#deps.telemetry()?.lastReadMs);
			queueMicrotask(() => this.#publishIfChanged());
		});
		const round = ++this.#round;
		const now = this.#deps.now();
		const interfaces = this.#deps.interfaces();
		const present = new Set(Object.keys(interfaces));
		this.#engine.removeMissing(present, now);
		this.#sampleInterfaces(interfaces);
		const passive = this.#passiveIfaces(now, round);
		const candidates = eligibleProbeCandidates(interfaces);

		for (const iface of present) {
			const entry = interfaces[iface];
			if (!entry?.ip) {
				this.#observe(
					{
						iface,
						...resolveUplinkIdentity(iface),
						outcome: "definitive_loss",
						now,
					},
					round,
				);
			}
		}

		const active = candidates.filter(
			(candidate) => !passive.has(candidate.name),
		);
		const generations = new Map(
			active.map((candidate) => [
				candidate.name,
				this.#samples.get(candidate.name)?.generation,
			]),
		);
		// A probe answers for the netdev it was issued on, even before the netif poll sees a replacement.
		const netdevs = new Map(
			active.map((candidate) => [
				candidate.name,
				captureInterface(candidate.name),
			]),
		);
		// Candidate addresses are primitive snapshots, independent of the mutable
		// netif entries. A newer observation or completed tick owns later evidence;
		// merely starting another slow round must not starve current probes.
		const isCurrent = (candidate: ProbeCandidate): boolean => {
			const entry = this.#deps.interfaces()[candidate.name];
			return (
				round >= this.#completedRound &&
				round >= (this.#samples.get(candidate.name)?.round ?? 0) &&
				generations.get(candidate.name) ===
					this.#samples.get(candidate.name)?.generation &&
				this.#samples.get(candidate.name)?.lifetime ===
					netdevLifetime(candidate.name) &&
				netdevs.get(candidate.name)?.() === true &&
				entry?.ip === candidate.ip &&
				deviceBoundProbeExclusionReason(entry) === undefined
			);
		};
		// An unresolvable check address is a statement about DNS, not about any
		// uplink, so the ACTIVE round is skipped whole rather than recording a
		// failure nothing measured. The passive telemetry and address-loss
		// observations above are independent evidence and still stand.
		const target =
			active.length > 0 ? await this.#deps.resolveTarget() : undefined;
		const observed: Array<{
			candidate: ProbeCandidate;
			outcome: UplinkHealthOutcome;
		}> = [];
		if (target !== undefined) {
			for (
				let offset = 0;
				offset < active.length;
				offset += UPLINK_HEALTH_CONFIG.maxConcurrentProbes
			) {
				const batch = active
					.slice(offset, offset + UPLINK_HEALTH_CONFIG.maxConcurrentProbes)
					.filter(isCurrent);
				const outcomes = await Promise.all(
					batch.map(async (candidate) => {
						try {
							return await interfaceEffect(
								() => isCurrent(candidate),
								() => this.#deps.probe(candidate.name, target),
							);
						} catch (error) {
							if (error instanceof InterfaceReplacedError) return undefined;
							throw error;
						}
					}),
				);
				for (const [index, candidate] of batch.entries()) {
					const outcome = outcomes[index];
					if (outcome) observed.push({ candidate, outcome });
				}
			}
		}
		// A later batch can await after an earlier one finishes. Check both at publication.
		for (const { candidate, outcome } of observed) {
			if (!isCurrent(candidate)) continue;
			this.#observe(
				{
					iface: candidate.name,
					...resolveUplinkIdentity(candidate.name),
					outcome,
					now,
				},
				round,
			);
		}
		this.#completedRound = Math.max(this.#completedRound, round);
		const current = this.#deps.interfaces();
		for (const [iface, sample] of this.#samples) {
			if (!current[iface] && sample.round <= this.#completedRound) {
				this.#samples.delete(iface);
			}
		}
		this.#publishIfChanged();
	}

	records(): readonly UplinkHealthRecord[] {
		return this.#engine.list();
	}

	isClientSteeringEligible(iface: string): boolean {
		return this.#engine.isClientSteeringEligible(iface);
	}

	dispose(): void {
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		this.#unsubscribeRetirement?.();
		this.#unsubscribeRetirement = undefined;
	}

	#sampleInterfaces(
		interfaces: Record<string, NetworkInterface>,
		changedAt?: number,
	): void {
		for (const iface of new Set([
			...Object.keys(interfaces),
			...this.#samples.keys(),
		])) {
			const entry = interfaces[iface];
			const present = entry !== undefined;
			const ip = entry?.ip;
			const eligible = deviceBoundProbeExclusionReason(entry) === undefined;
			const lifetime = netdevLifetime(iface);
			const previous = this.#samples.get(iface);
			if (
				!previous ||
				previous.present !== present ||
				previous.ip !== ip ||
				previous.eligible !== eligible ||
				previous.lifetime !== lifetime
			) {
				// Events record even A -> B -> A changes entirely between ticks.
				// Never reuse a generation after removed samples are retired.
				this.#samples.set(iface, {
					present,
					ip,
					eligible,
					lifetime,
					generation: ++this.#generation,
					round: this.#round,
				});
				// A tick's initial roster is a sample, not an identity-change event.
				if (changedAt !== undefined) {
					this.#engine.restartRecovery(iface, changedAt);
				}
			}
		}
	}

	#observe(observation: UplinkObservation, round: number): void {
		const sample = this.#samples.get(observation.iface);
		if (sample) sample.round = round;
		this.#engine.observe(observation);
	}

	#passiveIfaces(now: number, round: number): ReadonlySet<string> {
		const passive = new Set<string>();
		if (!this.#deps.streaming()) return passive;
		const telemetry = this.#deps.telemetry();
		if (!telemetry) return passive;
		for (const link of telemetry.links) {
			// Stale sender rows must not recreate pruned missing history.
			if (!this.#deps.interfaces()[link.iface]) continue;
			// Until a later ingestion arrives the link is probed actively instead.
			if (this.#retiredIngestion.has(link.iface)) {
				if (this.#retiredIngestion.get(link.iface) === telemetry.lastReadMs)
					continue;
				this.#retiredIngestion.delete(link.iface);
			}
			// Down paths need active recovery; passive degradation resets the streak.
			if (this.#engine.get(link.iface)?.state === "down") continue;
			passive.add(link.iface);
			const expired =
				now - telemetry.lastReadMs >= UPLINK_HEALTH_CONFIG.telemetryExpiryMs;
			const degraded =
				link.stale ||
				link.rtt_ms >= UPLINK_HEALTH_CONFIG.passiveRttDegradedMs ||
				link.nak_count >= UPLINK_HEALTH_CONFIG.passiveNakDegradedCount;
			this.#observe(
				{
					iface: link.iface,
					...resolveUplinkIdentity(link.iface),
					outcome: expired
						? "definitive_loss"
						: degraded
							? "passive_degraded"
							: "success",
					now,
				},
				round,
			);
		}
		return passive;
	}

	#publishIfChanged(): void {
		const records = this.#engine.list();
		const json = JSON.stringify(records);
		if (json === this.#lastJson) return;
		this.#lastJson = json;
		for (const record of records) {
			const previous = this.#publishedStates.get(record.iface);
			if (previous === undefined || previous === record.state) continue;
			const code = {
				up: "link_up",
				degraded: "link_degraded",
				down: "link_down",
			} as const;
			const { iface, kind, displayName, reason } = record;
			emitEvent(code[record.state], { iface, kind, displayName, reason });
		}
		this.#publishedStates = new Map(
			records.map(({ iface, state }) => [iface, state]),
		);
		notifyUplinkHealthChange(records);
		this.#deps.publish(records);
	}
}

let runtime = new UplinkHealthRuntime();
let interval: ReturnType<typeof setInterval> | undefined;

export function initUplinkHealth(): void {
	if (interval !== undefined) return;
	void runtime.tick().catch((error: unknown) => {
		logger.warn("uplink-health tick failed", { err: error });
	});
	interval = setInterval(() => {
		void runtime.tick().catch((error: unknown) => {
			logger.warn("uplink-health tick failed", { err: error });
		});
	}, UPLINK_HEALTH_CONFIG.probeRoundCadenceMs);
}

export function setUplinkHealthRuntimeForTest(
	next: UplinkHealthRuntime | null,
): void {
	runtime.dispose();
	runtime = next ?? new UplinkHealthRuntime();
}
