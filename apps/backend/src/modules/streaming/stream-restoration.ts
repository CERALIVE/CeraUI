/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2024-2025 CeraLive project

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

/*
 * ONE-SHOT STREAM RESTORATION — the production wiring around the pure gate table
 * in `armed-stream-marker.ts`.
 *
 * It owns four things the gate deliberately does not: WHERE the marker's config
 * snapshot comes from, WHEN a run is triggered, HOW the single restart attempt
 * is launched, and WHAT the operator is told about it.
 *
 * ONE-SHOT IS THE FEATURE, NOT A LIMITATION. Both outcomes — recovered and
 * failed — write a terminal attempted-state onto the marker they judged. There is
 * no retry, no backoff, and no second chance; a device that cannot restore its
 * stream publishes the reason rather than looping unasked. Only a stream that
 * really came back arms a new marker.
 *
 * ADOPTION ALWAYS BEATS RESTORATION, FOR A STREAM THAT IS BEING SENT. The
 * runtime-state check runs first, so a session the engine still holds is never
 * joined by a second one. That is the whole reason the check is not "did we leave
 * a marker behind" — a marker survives a backend restart exactly as it survives an
 * engine death, and only the engine can say which of the two happened.
 *
 * A BACKEND RESTART LEAVES A STREAM NOBODY SENDS. `srtla_send` is this process's
 * child and dies with it, while the engine, its own systemd service, keeps encoding
 * into a port nobody listens on. Such a session is ended, then the marker is judged
 * like after an engine death: the stream that was live starts again, and one whose
 * operator pressed Stop, which cleared the marker, stays stopped.
 *
 * THE RUN IS SELF-SERIALISING. Four seams trigger it — the engine-loss
 * retirement, backend boot, the engine-reconnect heal, and every adoption — and
 * they overlap in practice. A second caller JOINS the in-flight run instead of racing it, which
 * is what makes a repeatedly-firing reconnect hook harmless.
 */

import type { LifecycleState } from "@ceraui/rpc/schemas";
import { isLocalIp } from "../../helpers/ip-addresses.ts";
import { logger as defaultLogger } from "../../helpers/logger.ts";
import { getConfig } from "../config.ts";
import { emitEvent } from "../events/emit.ts";
import {
	notificationBroadcast,
	notificationRemove,
} from "../ui/notifications.ts";
import {
	closeAdapterLeases,
	recaptureAdapterLeases,
} from "./adapter-leases.ts";
import {
	ARMED_STREAM_FIELDS,
	type ArmedStreamConfig,
	type ArmedStreamMarker,
	type ArmedStreamMarkerDeps,
	buildRestorationAttempt,
	clearArmedStreamMarker,
	decideStreamRestoration,
	defaultArmedStreamMarkerDeps,
	pinnedLaunchedAudio,
	RESTORATION_BOUND_MS,
	RESTORATION_POLL_MS,
	RESTORATION_UNKNOWN_DEADLINE_MS,
	type RecoveryFailureReason,
	type RestorationDecision,
	readArmedStreamMarker,
	writeArmedStreamMarker,
} from "./armed-stream-marker.ts";
import { captureOperatorStopIntent } from "./operator-stop-intent.ts";
import { awaitRecoveryBarrier } from "./recovery-barrier.ts";
import { managedSlot } from "./start-config-merge.ts";
import {
	getStreamSessionSnapshot,
	reconcileStreamSession,
	stopStreamSession,
} from "./stream-session-orchestrator.ts";
import type { EngineRuntimeState } from "./streaming-backend.ts";
import { getStreamingProcesses } from "./streamloop/process-runner.ts";

/**
 * The stream-defining slice of the launched config, captured verbatim.
 *
 * It is the RUNNING configuration, which is not the same thing as `config.json`:
 * a save with no `apply_now` writes a restart-requiring field to disk while the
 * engine keeps encoding the previous one. Restoring from disk would therefore
 * apply an edit the operator explicitly deferred to their next start. The
 * snapshot is what makes restoration restore the stream that was interrupted.
 * The saved config stands in only when no launch of this process is pinned.
 */
export function captureArmedStreamConfig(): ArmedStreamConfig {
	const launched = pinnedLaunchedAudio();
	const config = launched ?? getConfig();
	const snapshot: Record<string, unknown> = {};
	const copy = (key: keyof ArmedStreamConfig): void => {
		const value = (config as unknown as Record<string, unknown>)[key];
		if (value !== undefined) snapshot[key] = value;
	};
	for (const key of ["delay", "acodec", "asrc", "audio_backend"] as const)
		copy(key);
	snapshot.audio_inputs = config.audio_inputs ?? null;
	if (launched?.audio_physical_ids !== undefined)
		snapshot.audio_physical_ids = launched.audio_physical_ids;
	if (launched?.audio_unverified_ids !== undefined)
		snapshot.audio_unverified_ids = launched.audio_unverified_ids;
	if (launched?.audio_silenced) snapshot.audio_silenced = true;
	copy("srt_latency");
	copy("pipeline");
	copy("relay_server");
	copy("relay_account");
	copy("relay_streamid_override");
	copy("relay_protocol");
	copy("srtla_addr");
	copy("srtla_port");
	copy("srt_streamid");
	copy("selected_ingest_endpoint");
	copy("max_br");
	copy("resolution");
	copy("framerate");
	copy("video_codec");
	copy("video_passthrough");
	copy("source");
	copy("source_stable_id");
	copy("selected_video_input");
	copy("input_mode");
	copy("composition");
	copy("balancer");
	copy("failover_rate_policy");
	return snapshot as ArmedStreamConfig;
}

export type ArmRestorationOptions = {
	readonly marker?: ArmedStreamMarkerDeps;
	readonly captureConfig?: () => ArmedStreamConfig;
	readonly now?: () => number;
	readonly diagnostics?: ArmedStreamMarker["diagnostics"];
};

/**
 * Arm the marker at the engine's own outcome gate. Called from the orchestrator's
 * `transition("streaming")` commit point — the single moment a start is known to
 * have really delivered — and from nowhere else.
 *
 * A boot id we cannot read means we could not later PROVE the device had not
 * rebooted, so nothing is armed at all. Failing closed here costs a restoration;
 * failing open would auto-restart a stream across a power cycle.
 */
export function armStreamRestoration(
	options: ArmRestorationOptions = {},
): boolean {
	const deps = options.marker ?? defaultArmedStreamMarkerDeps;
	const bootId = deps.readBootId();
	if (bootId === undefined) {
		defaultLogger.warn(
			"stream restoration: no boot id available; the session is not armed",
		);
		return false;
	}
	const capture = options.captureConfig ?? captureArmedStreamConfig;
	const now = options.now ?? Date.now;
	const engineAttemptId =
		options.captureConfig === undefined
			? pinnedLaunchedAudio()?.engineAttemptId
			: undefined;
	writeArmedStreamMarker(
		{
			armedAt: now(),
			bootId,
			config: capture(),
			...(engineAttemptId === undefined ? {} : { engineAttemptId }),
			...(options.diagnostics === undefined
				? {}
				: { diagnostics: options.diagnostics }),
		},
		deps,
	);
	return true;
}

export type RestorationLaunchOutcome =
	| { readonly ok: true }
	| { readonly ok: false; readonly reason: RecoveryFailureReason };

export type RestorationRunOutcome =
	| { readonly result: "adopted" }
	| { readonly result: "blocked"; readonly reason: string }
	| { readonly result: "recovered"; readonly elapsedMs: number }
	| {
			readonly result: "failed";
			readonly reason: RecoveryFailureReason;
			readonly elapsedMs: number;
	  };

export interface RestorationLogger {
	info(message: string, meta?: Record<string, unknown>): void;
	warn(message: string, meta?: Record<string, unknown>): void;
}

export interface StreamRestorationDeps {
	readonly marker: ArmedStreamMarkerDeps;
	readonly runtimeState: () => Promise<EngineRuntimeState>;
	readonly lifecycleState: () => LifecycleState;
	readonly senderRunning: () => boolean;
	readonly endSession: () => Promise<unknown>;
	/** Whether a launch of this stream has a link to use right now. */
	readonly linksReady: (config: ArmedStreamConfig) => Promise<boolean>;
	readonly launch: (
		config: ArmedStreamConfig,
		current: () => boolean,
		readEligibleConfig: () => ArmedStreamConfig | undefined,
	) => Promise<RestorationLaunchOutcome>;
	readonly publish: (outcome: RestorationRunOutcome) => void;
	readonly wait: (ms: number) => Promise<void>;
	readonly now: () => number;
	readonly logger: RestorationLogger;
	readonly pollIntervalMs: number;
	readonly unknownDeadlineMs: number;
	/**
	 * Resolves once modem-mutation replay has finished. It is awaited BEFORE the
	 * marker is read, not merely before the launch: this path terminalizes its
	 * one-shot marker on an unhandled refusal, so judging a marker against a
	 * half-recovered device would spend the single restoration attempt on a
	 * verdict the recovery was about to change.
	 */
	readonly awaitRecovery: () => Promise<void>;
}

// A newer start has left idle before it publishes, and owns the holders from then.
async function releaseUnownedHolders(): Promise<void> {
	if (getStreamSessionSnapshot().state === "idle") await closeAdapterLeases();
}

/**
 * Launch the single restart attempt with the marker's snapshot.
 *
 * Every collaborator is imported lazily for the module-ordering reason the rest
 * of this graph documents: the launch path reaches `sources.ts`, which is
 * upstream of the orchestrator that imports this module.
 */
async function defaultLaunch(
	config: ArmedStreamConfig,
	current: () => boolean,
	readEligibleConfig: () => ArmedStreamConfig | undefined,
): Promise<RestorationLaunchOutcome> {
	const [
		{ validateConfig },
		{ resolveSrtla },
		{
			followNetworkChanges,
			noteSenderStarted,
			prepareSrtlaIpAddresses,
			stopFollowingNetworkChanges,
		},
		{ startStream },
		{ restoredStartAudio },
		{ startStreamSession },
		{ StreamStartFailure, classifyStartFailure, typedStartFailure },
	] = await Promise.all([
		import("./streaming.ts"),
		import("./srtla.ts"),
		import("./streamloop/session.ts"),
		import("./streamloop/start-stream.ts"),
		import("./start-audio.ts"),
		import("./stream-session-orchestrator.ts"),
		import("./start-failure-taxonomy.ts"),
	]);

	let invalidConfig = false;
	let cancelled = false;
	let preparedAddress: string | undefined;
	const starting = startStreamSession({
		origin: "restoration",
		restoreSlot: managedSlot(config),
		admissionCurrent: () => current() && readEligibleConfig() !== undefined,
		launch: async ({ attemptId, generation }) => {
			const admittedConfig = current() ? readEligibleConfig() : undefined;
			if (admittedConfig === undefined) {
				cancelled = true;
				throw new StreamStartFailure(
					typedStartFailure(
						attemptId,
						"params",
						"start_invalid",
						"start_cancelled",
					),
					"idle",
				);
			}
			const startAudio = restoredStartAudio(admittedConfig);
			const unset = Object.fromEntries(
				ARMED_STREAM_FIELDS.map((field) => [field, undefined]),
			) as Partial<ArmedStreamConfig>;
			const launchConfig = {
				...unset,
				...admittedConfig,
				...startAudio.config,
			};
			const resolved = await validateConfig(launchConfig, startAudio).catch(
				(error: unknown) => {
					invalidConfig = true;
					throw new StreamStartFailure(
						typedStartFailure(
							attemptId,
							"params",
							"start_invalid",
							String(error),
						),
					);
				},
			);
			if (preparedAddress !== resolved.srtlaAddr) {
				await prepareSrtlaIpAddresses(resolved.srtlaAddr);
				preparedAddress = resolved.srtlaAddr;
			}
			if (!current() || readEligibleConfig() === undefined) {
				cancelled = true;
				throw new StreamStartFailure(
					typedStartFailure(
						attemptId,
						"params",
						"start_invalid",
						"start_cancelled",
					),
					"idle",
				);
			}
			return startAudio.whileInFlight(
				(async () => {
					// A refused attempt rolls link telemetry back, releasing the holders.
					// Reopened without rewriting the map: labels must not risk the bond.
					await recaptureAdapterLeases();
					const srtlaAddr = resolved.managed
						? resolved.srtlaAddr
						: await resolveSrtla(resolved.srtlaAddr);
					// Without this a restored stream never adds a network plugged in later.
					followNetworkChanges(resolved.srtlaAddr, generation);
					const send = (config: typeof launchConfig) =>
						startStream(
							resolved.pipeline,
							srtlaAddr,
							resolved.srtlaPort,
							resolved.streamid,
							{},
							attemptId,
							config,
							startAudio,
							undefined,
							resolved.relaySelectionCurrent,
						);
					const launched = await send(launchConfig)
						.catch((error: unknown) => {
							// Never lose the primary: a layout the engine refuses (its second
							// camera unplugged meanwhile) restores the primary input alone.
							const cause =
								error instanceof StreamStartFailure
									? error.failure.captureCause
									: undefined;
							if (
								launchConfig.composition === undefined ||
								(cause !== "secondary-unavailable" &&
									cause !== "composition-unsupported")
							)
								throw error;
							return send({ ...launchConfig, composition: undefined });
						})
						.catch((error: unknown) => {
							stopFollowingNetworkChanges(generation);
							throw error;
						});
					if (!launched.success) {
						stopFollowingNetworkChanges(generation);
						throw new StreamStartFailure(
							launched.failureClass !== undefined
								? typedStartFailure(
										attemptId,
										launched.phase,
										launched.failureClass,
										launched.error,
									)
								: classifyStartFailure(
										launched.phase,
										launched.error,
										attemptId,
									),
						);
					}
					noteSenderStarted(generation);
				})(),
			);
		},
	});

	const result = await starting;
	if (result.result === "started") return { ok: true };
	// Busy means another session owns the holders.
	if (result.result === "busy") return { ok: false, reason: "start_busy" };
	await releaseUnownedHolders();
	if (result.result === "cancelled" || cancelled)
		return { ok: false, reason: "start_cancelled" };
	if (invalidConfig) return { ok: false, reason: "config_invalid" };
	return { ok: false, reason: "start_failed" };
}

function defaultPublish(outcome: RestorationRunOutcome): void {
	if (outcome.result === "recovered") {
		try {
			emitEvent("stream_restored", {});
		} catch {
			// Event history must not alter stream control.
		}
		notificationRemove("stream_recovery_failed");
		notificationBroadcast(
			"stream_recovered",
			"success",
			"The stream was restored automatically.",
			10,
			false,
			true,
			true,
			"notifications.streamRecovered",
			{ elapsedMs: outcome.elapsedMs },
		);
		return;
	}
	if (outcome.result !== "failed") return;
	try {
		emitEvent("stream_restore_failed", { reason: outcome.reason });
	} catch {
		// Event history must not alter stream control.
	}
	notificationBroadcast(
		"stream_recovery_failed",
		"error",
		"The stream could not be restored. Open Settings → System Logs for details.",
		0,
		true,
		true,
		true,
		"notifications.streamRecoveryFailed",
		{ reason: outcome.reason },
	);
}

function defaultDeps(): StreamRestorationDeps {
	return {
		marker: defaultArmedStreamMarkerDeps,
		runtimeState: async () => {
			const state = await reconcileStreamSession();
			return state === "idle" || state === "streaming" ? state : "unknown";
		},
		lifecycleState: () => getStreamSessionSnapshot().state,
		senderRunning: () => getStreamingProcesses().length > 0,
		endSession: () => stopStreamSession("sender_loss"),
		linksReady: async (config) => {
			const [srtla, { ipv6AloneIsEnough }] = await Promise.all([
				import("./srtla.ts"),
				import("./streamloop/autostart.ts"),
			]);
			const slot = managedSlot(config);
			const address = config.srtla_addr;
			// A receiver on a local network is reached only from that network.
			if (slot === undefined && address && isLocalIp(address))
				return srtla.genSrtlaBondEntriesForLocalIpAddress(address).length > 0;
			if (srtla.genSrtlaIpList().length > 0) return true;
			return slot !== undefined && ipv6AloneIsEnough(slot);
		},
		launch: defaultLaunch,
		publish: defaultPublish,
		wait: (ms) =>
			new Promise((resolve) => {
				setTimeout(resolve, ms);
			}),
		now: Date.now,
		logger: defaultLogger,
		pollIntervalMs: RESTORATION_POLL_MS,
		unknownDeadlineMs: RESTORATION_UNKNOWN_DEADLINE_MS,
		awaitRecovery: awaitRecoveryBarrier,
	};
}

/**
 * Retire the marker we JUDGED — and only that one.
 *
 * A successful restoration commits a new session, and that commit arms a FRESH
 * marker through the ordinary outcome gate. Stamping the terminal attempt on top
 * of it would retire a marker describing a stream that is live right now, so the
 * NEXT engine death would find an already-attempted marker and give up. Measured
 * on a board: SIGKILL #1 restored in 11.5 s, #2 and #3 did nothing at all.
 *
 * `armedAt` is the compare-and-set token — same shape as the source-selection
 * write token. A failed attempt commits nothing, so nothing re-arms, so the
 * terminal state lands exactly as before.
 */
function recordAttempt(
	deps: StreamRestorationDeps,
	judged: ArmedStreamMarker,
	outcome: "recovered" | "failed",
	elapsedMs: number,
	reason?: RecoveryFailureReason,
): void {
	const current = readArmedStreamMarker(deps.marker);
	if (current === undefined || current.armedAt !== judged.armedAt) return;
	writeArmedStreamMarker(
		{
			...current,
			attempt: buildRestorationAttempt({
				outcome,
				...(reason === undefined ? {} : { reason }),
				at: deps.now(),
				elapsedMs,
			}),
		},
		deps.marker,
	);
}

let inflight: Promise<RestorationRunOutcome> | undefined;

async function judgePendingChange(): Promise<void> {
	const { runInflightConfigChangeReconciliation } = await import(
		"./config-change-reconcile-wiring.ts"
	);
	await runInflightConfigChangeReconciliation();
}

/** End a session the engine holds but nothing sends; whether there was one. */
async function endUnsentStream(deps: StreamRestorationDeps): Promise<boolean> {
	const unsent = () =>
		!deps.senderRunning() && deps.lifecycleState() === "streaming";
	if (!unsent()) return false;
	// Only the running encode can tell whether an Apply cut short took effect. One
	// still undecided after its own bound keeps the previous settings.
	await judgePendingChange();
	if (!unsent()) return false;
	deps.logger.warn(
		"stream restoration: the engine is streaming but nothing sends it — ending it",
		{ module: "streaming" },
	);
	await deps.endSession();
	return true;
}

async function runOnce(
	deps: StreamRestorationDeps,
): Promise<RestorationRunOutcome> {
	const current = captureOperatorStopIntent();
	const startedAt = deps.now();
	// Ending needs no modem, and until it is done the page shows a stream nobody sends.
	let unsent = await endUnsentStream(deps);
	await deps.awaitRecovery();
	const { captureRecoveryPending, inputSwitchPending } = await import(
		"./config-change-staging.ts"
	);
	let undecidedSince = deps.now();
	let ended = false;
	for (;;) {
		const runtimeState = await deps.runtimeState();
		const marker = readArmedStreamMarker(deps.marker);
		if (marker !== undefined && !current())
			return { result: "blocked", reason: "start_cancelled" };
		const undecidedMs = deps.now() - undecidedSince;
		let decision: RestorationDecision = decideStreamRestoration({
			marker,
			runtimeState,
			lifecycleState: deps.lifecycleState(),
			currentBootId: deps.marker.readBootId(),
			elapsedMs: undecidedMs,
			unknownDeadlineMs: deps.unknownDeadlineMs,
		});

		if (decision.action === "adopt") {
			if (deps.senderRunning()) {
				deps.logger.info(
					"stream restoration: the engine is already streaming — adopted, not restored",
				);
				return { result: "adopted" };
			}
			if (!ended) {
				// The engine answered only now, or did not end it the first time.
				ended = true;
				unsent = (await endUnsentStream(deps)) || unsent;
				undecidedSince = deps.now();
				continue;
			}
			decision = {
				action: undecidedMs < deps.unknownDeadlineMs ? "wait" : "give_up",
				reason: "start_failed",
			};
		}

		if (decision.action === "blocked") {
			// A marker from a previous boot can never become eligible again, so it
			// is retired rather than left to be re-judged on every reconnect.
			if (decision.reason === "boot_id_mismatch") {
				clearArmedStreamMarker(deps.marker);
			}
			if (decision.reason !== "no_marker") {
				deps.logger.warn("stream restoration blocked", {
					module: "streaming",
					reason: decision.reason,
				});
			}
			return { result: "blocked", reason: decision.reason };
		}

		// Keep the one-shot owner through the readiness window. A disconnected
		// engine cannot settle an Apply, and reconnect may retire it independently.
		if (captureRecoveryPending() || inputSwitchPending()) {
			if (decision.action === "restore" && captureRecoveryPending()) {
				await judgePendingChange();
				// Settlement can update the armed config or race an operator Stop.
				if (!captureRecoveryPending()) continue;
			}
			if (deps.now() - undecidedSince >= deps.unknownDeadlineMs)
				return { result: "blocked", reason: "change_settling" };
			await deps.wait(deps.pollIntervalMs);
			continue;
		}
		if (decision.action === "wait") {
			await deps.wait(deps.pollIntervalMs);
			continue;
		}

		const elapsedMs = deps.now() - startedAt;
		if (decision.action === "give_up") {
			if (marker !== undefined)
				recordAttempt(deps, marker, "failed", elapsedMs, decision.reason);
			deps.logger.warn("stream restoration gave up", {
				module: "streaming",
				reason: decision.reason,
				elapsedMs,
			});
			const outcome = {
				result: "failed",
				reason: decision.reason,
				elapsedMs,
			} as const;
			deps.publish(outcome);
			return outcome;
		}

		if (marker === undefined) return { result: "blocked", reason: "no_marker" };

		// A backend that just started may not have seen its links yet.
		if (
			unsent &&
			undecidedMs < deps.unknownDeadlineMs &&
			!(await deps.linksReady(marker.config))
		) {
			await deps.wait(deps.pollIntervalMs);
			continue;
		}

		const launched = await deps.launch(marker.config, current, () => {
			const latest = readArmedStreamMarker(deps.marker);
			if (latest?.armedAt !== marker.armedAt) return undefined;
			// Session admission independently owns the engine/lifecycle gate.
			const eligible = decideStreamRestoration({
				marker: latest,
				currentBootId: deps.marker.readBootId(),
				runtimeState: "idle",
				lifecycleState: "idle",
				elapsedMs: deps.now() - startedAt,
			});
			return eligible.action === "restore" ? latest.config : undefined;
		});
		if (!current() || (!launched.ok && launched.reason === "start_cancelled"))
			return { result: "blocked", reason: "start_cancelled" };
		const attemptElapsedMs = deps.now() - startedAt;
		if (launched.ok) {
			recordAttempt(deps, marker, "recovered", attemptElapsedMs);
			deps.logger.warn("stream restored", {
				module: "streaming",
				elapsedMs: attemptElapsedMs,
				boundMs: RESTORATION_BOUND_MS,
				withinBound: attemptElapsedMs <= RESTORATION_BOUND_MS,
			});
			const outcome = {
				result: "recovered",
				elapsedMs: attemptElapsedMs,
			} as const;
			deps.publish(outcome);
			return outcome;
		}

		recordAttempt(deps, marker, "failed", attemptElapsedMs, launched.reason);
		deps.logger.warn("stream restoration attempt failed", {
			module: "streaming",
			reason: launched.reason,
			elapsedMs: attemptElapsedMs,
		});
		const outcome = {
			result: "failed",
			reason: launched.reason,
			elapsedMs: attemptElapsedMs,
		} as const;
		deps.publish(outcome);
		return outcome;
	}
}

/**
 * Judge an armed-stream marker against the engine's current truth and, when
 * every gate holds, launch exactly one restart.
 *
 * Fail-soft by contract: it never throws, so a boot/reconnect/engine-loss hook
 * can call it without a guard of its own.
 */
export function runStreamRestoration(
	overrides: Partial<StreamRestorationDeps> = {},
): Promise<RestorationRunOutcome> {
	if (inflight !== undefined) return inflight;
	const deps: StreamRestorationDeps = { ...defaultDeps(), ...overrides };

	const run = runOnce(deps)
		.catch((err: unknown): RestorationRunOutcome => {
			// Leaving the marker untouched is the safe end state: an un-judged
			// marker is re-judged on the next reconnect, whereas a half-written
			// terminal state would silently forfeit the one attempt.
			deps.logger.warn("stream restoration run failed", {
				module: "streaming",
				err,
			});
			return { result: "blocked", reason: "run_failed" };
		})
		.finally(() => {
			inflight = undefined;
		});

	inflight = run;
	return run;
}

/** A session adopted after the last run settled: end it if nothing sends it. */
export function judgeAdoptedStream(
	overrides: Partial<StreamRestorationDeps> = {},
): void {
	if (inflight === undefined && getStreamingProcesses().length === 0)
		void runStreamRestoration(overrides);
}

/** Test/teardown seam: resolve once the in-flight run has settled. */
export function settleStreamRestoration(): Promise<unknown> {
	return inflight ?? Promise.resolve();
}
