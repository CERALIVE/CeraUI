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

import type { LifecycleState, StopResult } from "@ceraui/rpc/schemas";
import { isLocalIp } from "../../helpers/ip-addresses.ts";
import { logger as defaultLogger } from "../../helpers/logger.ts";
import { getConfig } from "../config.ts";
import { emitEvent } from "../events/emit.ts";
import {
	notificationBroadcast,
	notificationRemove,
} from "../ui/notifications.ts";
import { recaptureAdapterLeases } from "./adapter-leases.ts";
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
	savedSizeChoice,
	writeArmedStreamMarker,
} from "./armed-stream-marker.ts";
import {
	beginAutomaticStartWait,
	captureOperatorStopIntent,
	untilOperatorStop,
} from "./operator-stop-intent.ts";
import { awaitStartRecovery, isRecoveryPending } from "./recovery-barrier.ts";
import { sameSession } from "./sender-loss.ts";
import { managedSlot } from "./start-config-merge.ts";
import { newAttemptId } from "./start-failure-taxonomy.ts";
import { currentLaunchProof } from "./stream-launch-guard.ts";
import {
	assertStreamDispatch,
	currentStreamLaunchOwner,
} from "./stream-launch-ownership.ts";
import {
	captureLiveWriteFence,
	getStreamSessionSnapshot,
	reconcileStreamSession,
	stopStreamSession,
} from "./stream-session-orchestrator.ts";
import type { EngineRuntimeState } from "./streaming-backend.ts";
import { getStreamingBackend } from "./streaming-engine.ts";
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
	copy("picture_shape");
	copy("locked_size");
	copy("saved_picture_shape");
	copy("saved_resolution");
	copy("source_orientation");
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
	readonly endSession: () => Promise<StopResult> | Promise<void>;
	/** Whether a launch of this stream has a link to use right now. */
	readonly linksReady: (config: ArmedStreamConfig) => Promise<boolean>;
	readonly launch: (
		config: ArmedStreamConfig,
		current: () => boolean,
		readEligibleConfig: () => ArmedStreamConfig | undefined,
		intent: RestorationIntent,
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
	readonly awaitRecovery: (signal?: AbortSignal) => Promise<void>;
}

type RestorationIntent = {
	readonly automaticAttemptId: string;
	readonly onAdmitted: () => void;
	readonly resumeAutomatic: () => Promise<boolean>;
};

/** Read-only projection. The runner still judges a fresh marker after replay. */
export function prepareBootRestoration(current: () => boolean) {
	const marker = readArmedStreamMarker({
		...defaultArmedStreamMarkerDeps,
		removeMarker: () => undefined,
	});
	const decision = decideStreamRestoration({
		marker,
		currentBootId: defaultArmedStreamMarkerDeps.readBootId(),
		lifecycleState: "idle",
		runtimeState: "idle",
		elapsedMs: 0,
	});
	return decision.action === "restore"
		? beginAutomaticStartWait(current)
		: () => undefined;
}

/**
 * The stream's config with its main camera by the number it has now. A camera can
 * change its number while the engine is away, and CeraUI's own scan sees numbers but
 * not cameras, so the engine is asked first. The second camera is looked up in
 * `startStream`, from the same list. A main camera that is gone keeps its number:
 * another one may take over a stream that was live.
 */
async function locateRestoredCamera(
	config: ArmedStreamConfig,
): Promise<ArmedStreamConfig> {
	const [
		{ defaultFetchEngineDevices },
		{ getSourcesMessage, locateMainCamera, tryRefreshEngineDeviceCache },
	] = await Promise.all([import("./capabilities.ts"), import("./sources.ts")]);
	let overtaken: boolean;
	do {
		overtaken = false;
		const fresh = await tryRefreshEngineDeviceCache(
			{
				fetchEngineDevices: async (current) => {
					const devices = await defaultFetchEngineDevices(current);
					overtaken = true;
					return devices;
				},
			},
			currentStreamLaunchOwner(),
		);
		assertStreamDispatch();
		// The engine answered, but a newer scan began meanwhile: ask again.
		if (fresh) overtaken = false;
	} while (overtaken);
	return locateMainCamera(config, getSourcesMessage().sources) ?? config;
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
	intent: RestorationIntent,
): Promise<RestorationLaunchOutcome> {
	const [
		{ validateConfig },
		{ getLastPublishedBond, resolveSrtla },
		{ launchOnBond, prepareSrtlaIpAddresses },
		{ startStream },
		{ restoredStartAudio },
		{ startStreamSession },
		{ StreamStartFailure, classifyStartFailure, typedStartFailure },
		{ noteSecondCameraLeftOut },
	] = await Promise.all([
		import("./streaming.ts"),
		import("./srtla.ts"),
		import("./streamloop/session.ts"),
		import("./streamloop/start-stream.ts"),
		import("./start-audio.ts"),
		import("./stream-session-orchestrator.ts"),
		import("./start-failure-taxonomy.ts"),
		import("./capture-resilience.ts"),
	]);

	if (!current()) return { ok: false, reason: "start_cancelled" };
	let invalidConfig = false;
	let primaryOnly = false;
	let secondAway = false;
	let cancelled = false;
	let prepared:
		| {
				readonly generation: number;
				address: string;
				map: ReturnType<typeof getLastPublishedBond>;
				owns: () => boolean;
		  }
		| undefined;
	const starting = startStreamSession({
		...intent,
		origin: "restoration",
		restoreSlot: managedSlot(config),
		admissionCurrent: () => current() && readEligibleConfig() !== undefined,
		launch: async ({ attemptId, generation, releaseBeforeRetry }) => {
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
			// A marker an older CeraUI wrote knows no size. Widescreen and vertical
			// compute it; a matched one cannot be, and may have no picture to measure.
			const notMatched =
				admittedConfig.picture_shape === "match-feed" &&
				admittedConfig.locked_size === undefined;
			const unset = Object.fromEntries(
				ARMED_STREAM_FIELDS.map((field) => [field, undefined]),
			) as Partial<ArmedStreamConfig>;
			const launchConfig = {
				...unset,
				...(await locateRestoredCamera(admittedConfig)),
				...startAudio.config,
				...(notMatched && {
					...savedSizeChoice(admittedConfig),
					picture_shape: "widescreen" as const,
				}),
				...(primaryOnly && { composition: undefined }),
			};
			const resolved = await validateConfig(launchConfig, startAudio).catch(
				(error: unknown) => {
					assertStreamDispatch();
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
			const checkIntent = () => {
				assertStreamDispatch();
				if (current() && readEligibleConfig() !== undefined) return;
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
			};
			checkIntent();
			const address = resolved.srtlaAddr;
			const prepare = async () => {
				checkIntent();
				const owns = currentStreamLaunchOwner();
				// Readmission can select a new receiver pair at the same IPv4
				// address. Only retries within one admission share its map history.
				if (
					prepared?.address === address &&
					prepared.generation === generation &&
					prepared.map === getLastPublishedBond()
				) {
					// Only the launch predicate changes. Keep the original interface
					// witnesses and bytes; a label retry must not rewrite the bond.
					prepared.owns = owns;
					await recaptureAdapterLeases();
				} else {
					const publication = {
						generation,
						address,
						map: getLastPublishedBond(),
						owns,
					};
					await prepareSrtlaIpAddresses(address, undefined, undefined, () =>
						publication.owns(),
					);
					publication.map = getLastPublishedBond();
					prepared = publication;
				}
				checkIntent();
			};
			let destination: string | undefined;
			const send = (config: typeof launchConfig) =>
				launchOnBond(
					address,
					generation,
					attemptId,
					async () => {
						destination ??= resolved.managed
							? address
							: await resolveSrtla(address);
						checkIntent();
						return startStream(
							resolved.pipeline,
							destination,
							resolved.srtlaPort,
							resolved.streamid,
							{},
							attemptId,
							config,
							startAudio,
							undefined,
							resolved.relaySelectionCurrent,
						);
					},
					prepare,
				);
			return startAudio.whileInFlight(
				(async () => {
					const launched = await send(launchConfig).catch(
						async (error: unknown) => {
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
							const release = releaseBeforeRetry?.();
							if (release && !(await release)) throw error;
							primaryOnly = true;
							secondAway = cause === "secondary-unavailable";
							checkIntent();
							return send({ ...launchConfig, composition: undefined });
						},
					);
					if (!launched.success) {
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
					if (secondAway && admittedConfig.composition !== undefined)
						noteSecondCameraLeftOut(admittedConfig.composition);
				})(),
			);
		},
	});

	const result = await starting;
	if (result.result === "started") return { ok: true };
	// Busy means another session owns the holders.
	if (result.result === "busy") return { ok: false, reason: "start_busy" };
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
		awaitRecovery: awaitStartRecovery,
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

// A retry can arrive while the refused end is still unwinding. That runner
// will return protected without consuming another adoption wake.
let endingUnsent = false;
export function pendingUnsentEnd(): Promise<RestorationRunOutcome> | undefined {
	return endingUnsent ? inflight : undefined;
}

let wakeAdoption: (() => void) | undefined;

/** Capture before judgement. A second live answer is not necessarily the
 * stream we asked about, even within one public generation. */
type UnsentDisposition = "absent" | "requested" | "confirmed" | "protected";
async function endUnsentStream(
	deps: StreamRestorationDeps,
	current: () => boolean,
): Promise<UnsentDisposition> {
	const unsent = () =>
		!deps.senderRunning() && deps.lifecycleState() === "streaming";
	if (!unsent()) return "absent";
	const backend = getStreamingBackend();
	const session = backend.senderSession() ?? backend.stopTarget();
	const proof = currentLaunchProof();
	for (;;) {
		const owner = captureLiveWriteFence("sender_loss");
		const target = backend.stopTarget();
		const permitted = () => {
			if (
				!current() ||
				!owner() ||
				!unsent() ||
				backend !== getStreamingBackend() ||
				target !== backend.stopTarget() ||
				target?.superseded ||
				proof !== currentLaunchProof()
			)
				return false;
			const observed = backend.senderSession() ?? target;
			if (
				session
					? !observed || !sameSession(session, observed)
					: observed !== undefined
			)
				return false;
			if (!proof) return true;
			if (!session) return false;
			const marker = readArmedStreamMarker(deps.marker);
			return (
				!marker ||
				(marker.bootId === deps.marker.readBootId() &&
					(marker.engineAttemptId === undefined ||
						marker.engineAttemptId === session.id))
			);
		};
		if (!permitted()) return "protected";
		await untilOperatorStop(judgePendingChange(), current);
		if (permitted()) break;
		// Never carry judgement across an observation. Only the original run can
		// request a fresh judgement; an intervening handoff permanently vetoes it.
		if (
			!current() ||
			!session?.instance ||
			!session.id ||
			!owner.reobserved ||
			!(await untilOperatorStop(owner.reobserved(), current))
		)
			return "protected";
	}
	deps.logger.warn("stream restoration: ending the confirmed unsent stream", {
		module: "streaming",
	});
	endingUnsent = true;
	const reply = await deps.endSession();
	if (reply === undefined || reply.result === "stopped") endingUnsent = false;
	if (reply === undefined) return "requested";
	return reply.result === "stopped" ? "confirmed" : "protected";
}

async function runOnce(
	deps: StreamRestorationDeps,
	current: () => boolean,
	handoff: () => void,
): Promise<RestorationRunOutcome> {
	const automaticAttemptId = newAttemptId();
	const startedAt = deps.now();
	// Ending needs no modem, and until it is done the page shows a stream nobody sends.
	// Arm before the first check. A synchronous adoption in the gap before
	// awaitRecovery, or while a later observation runs, must not be lost.
	let adoption = Promise.withResolvers<"adopted">();
	wakeAdoption = () => adoption.resolve("adopted");
	let unsent = await endUnsentStream(deps, current);
	if (!current()) return { result: "blocked", reason: "start_cancelled" };
	if (unsent === "protected") return { result: "adopted" };
	// Replay may need vacancy. Only this runner can retire an owned stream;
	// release its listener if a successor vetoes recovery or the user stops.
	const waitForReplay = async (
		wait: StreamRestorationDeps["awaitRecovery"],
	) => {
		const controller = new AbortController();
		try {
			const ready = wait(controller.signal).then(() => "ready" as const);
			while (
				current() &&
				(await untilOperatorStop(
					Promise.race([adoption.promise, ready]),
					current,
				)) === "adopted"
			) {
				adoption = Promise.withResolvers<"adopted">();
				if (unsent !== "absent") {
					if (deps.lifecycleState() === "streaming") return false;
					continue;
				}
				const result = await endUnsentStream(deps, current);
				if (result === "protected") return false;
				unsent = result;
			}
			return true;
		} finally {
			controller.abort();
		}
	};
	if (!(await waitForReplay(deps.awaitRecovery))) return { result: "adopted" };
	if (!current()) return { result: "blocked", reason: "start_cancelled" };
	const { captureRecoveryPending, inputSwitchPending } = await import(
		"./config-change-staging.ts"
	);
	let undecidedSince = deps.now();
	let ended = false;
	for (;;) {
		if (isRecoveryPending() && current()) {
			if (!(await waitForReplay(awaitStartRecovery)))
				return { result: "adopted" };
			undecidedSince = deps.now();
			continue;
		}
		const runtimeState = current()
			? await untilOperatorStop(deps.runtimeState(), current)
			: undefined;
		if (current() && isRecoveryPending()) continue;
		const marker = readArmedStreamMarker(deps.marker);
		if (!current() || runtimeState === undefined)
			return {
				result: "blocked",
				reason: marker ? "start_cancelled" : "no_marker",
			};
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
			if (unsent === "confirmed") return { result: "adopted" };
			if (!ended) {
				// The engine answered only now, or did not end it the first time.
				ended = true;
				const result = await endUnsentStream(deps, current);
				if (result === "protected") return { result: "adopted" };
				if (result !== "absent") unsent = result;
				undecidedSince = deps.now();
				continue;
			}
			decision = {
				action: undecidedMs < deps.unknownDeadlineMs ? "wait" : "give_up",
				reason: "start_failed",
			};
		}

		if (
			decision.action !== "blocked" &&
			runtimeState !== "streaming" &&
			currentLaunchProof()?.held
		) {
			await untilOperatorStop(deps.wait(deps.pollIntervalMs), current);
			undecidedSince = deps.now();
			continue;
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
			await untilOperatorStop(deps.wait(deps.pollIntervalMs), current);
			continue;
		}
		if (decision.action === "wait") {
			await untilOperatorStop(deps.wait(deps.pollIntervalMs), current);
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
		if (unsent !== "absent" && undecidedMs < deps.unknownDeadlineMs) {
			const ready = await untilOperatorStop(
				deps.linksReady(marker.config),
				current,
			);
			if (!current() || isRecoveryPending()) continue;
			if (!ready) {
				await untilOperatorStop(deps.wait(deps.pollIntervalMs), current);
				continue;
			}
		}

		const readEligibleConfig = () => {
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
		};
		const launched = await deps.launch(
			marker.config,
			current,
			readEligibleConfig,
			{
				automaticAttemptId,
				onAdmitted: handoff,
				resumeAutomatic: async () => {
					const latest = readEligibleConfig();
					if (!latest || !current()) return false;
					if (unsent === "absent") return true;
					const since = deps.now();
					while (current() && deps.now() - since < deps.unknownDeadlineMs) {
						if (
							isRecoveryPending() ||
							(await untilOperatorStop(deps.linksReady(latest), current))
						)
							break;
						if (!current()) return false;
						await untilOperatorStop(deps.wait(deps.pollIntervalMs), current);
					}
					return current();
				},
			},
		);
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
	current = captureOperatorStopIntent(),
): Promise<RestorationRunOutcome> {
	if (inflight !== undefined) return inflight;
	if (!current())
		return Promise.resolve({ result: "blocked", reason: "start_cancelled" });
	const deps: StreamRestorationDeps = { ...defaultDeps(), ...overrides };
	const handoff = overrides.marker
		? () => undefined
		: prepareBootRestoration(current);
	const run = runOnce(deps, current, handoff)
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
			endingUnsent = false;
			wakeAdoption = undefined;
			handoff();
			inflight = undefined;
		});

	inflight = run;
	return run;
}

/** A session adopted after the last run settled: end it if nothing sends it. */
export function judgeAdoptedStream(
	overrides: Partial<StreamRestorationDeps> = {},
): void {
	if (inflight === undefined) void runStreamRestoration(overrides);
	else wakeAdoption?.();
}

/** Test/teardown seam: resolve once the in-flight run has settled. */
export function settleStreamRestoration(): Promise<unknown> {
	return inflight ?? Promise.resolve();
}
