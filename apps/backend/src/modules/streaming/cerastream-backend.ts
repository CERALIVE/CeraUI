/*
    CeraUI - web UI for the CERALIVE project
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

// CerastreamBackend: the StreamingBackend implementation for the Rust `cerastream`
// engine — the only engine CeraUI drives. Every operation is a structured
// JSON-RPC call over cerastream's control socket (`@ceraui/cerastream`):
//
//   * config  -> the unified config is serialized via the binding's canonical
//                serializer + pushed over IPC (`start` / `reload-config`).
//   * errors  -> the engine emits STRUCTURED Tier-2 error events; they are mapped
//                onto Task-7's code table by `cerastream-error-mapping.ts` (no
//                stderr regex lives on this path).
//   * telemetry/device events -> bridged into the existing `status` broadcast.
//
// cerastream is a systemd-owned service (ADR-0005): CeraUI CONNECTS to it, it
// never spawns it, so `start`/`stop` drive the pipeline over IPC rather than an OS
// process. Every effectful collaborator is injected (`CerastreamBackendDeps`) so
// the contract suite drives a real backend against an in-memory fake client.
//
// THE SESSION-SCOPED CONTROL CONNECTION *IS* THE SESSION.
//
// The session uses `@ceraui/cerastream` with `autoReconnect: false`.
// A subscription's `onDisconnect` reports socket loss, but does not restore
// the session handle. Recovery requires a fresh `connect()` and subscription.
//
// That is the OPPOSITE of the rule the raw `active_encode` bridge follows
// (`active-passthrough.ts`): there the socket is a READER, so losing it says
// nothing about the session and its caches must age out instead of being wiped.
// Here the socket is the only handle CeraUI has on the engine-side pipeline.
// Losing it retires local ownership, not the remote stream: transport loss alone
// proves neither process death nor engine Idle. Confirmed live during Wave H:
// cerastream restarted mid-session, three
// `switchInput` calls rejected with `control connection is not open`, and nothing
// ever noticed — `is_streaming` stayed true, `reconcileRuntimeState()` kept
// re-affirming "streaming" from stale telemetry (it trusts `this.client !==
// undefined` as proof of a live session), and every later action failed until the
// whole backend process was restarted.
//
// `noteConnectionLoss()` is the one seam that acts on it: it drops the dead
// client + subscription + telemetry and hands off to `onSessionConnectionLost`,
// whose production wiring raises the existing `engine-crashed` indicator and
// retires local session resources. Only fresh runtime evidence can settle state.
// It is proven ONLY by a `CerastreamConnectionError` from the CURRENT session's
// client (never a guess, never an engine RPC error, never a timeout).

import { existsSync } from "node:fs";
import {
	type AudioInputConfig,
	type CancelStart,
	CERASTREAM_BIN,
	type CerastreamClient,
	CerastreamConnectionError,
	CerastreamRpcError,
	CerastreamTimeoutError,
	CHANGE_RECEIPT_FEATURE,
	type ChangeConfigParams,
	type ChangeConfigResult,
	type ChangeReceiptKey,
	type ConnectOptions,
	changeConfigResultSchema,
	connect,
	DEFAULT_BALANCER,
	DEFAULT_CONFIG_PATH,
	DEFAULT_MAX_BITRATE,
	DEFAULT_MIN_BITRATE,
	DEFAULT_SRT_LATENCY,
	type ActiveEncode as EngineEncode,
	type EventParams,
	LIFECYCLE_AUTHORITY_FEATURE,
	LIVE_PROGRAM_OUTPUT_FEATURE,
	type ListDevicesParams,
	type ListDevicesResult,
	type ListSwitchTargetsResult,
	listSwitchTargetsResultSchema,
	type PartialCerastreamConfig,
	PICTURE_SHAPE_FEATURE,
	type ReloadConfigParams,
	type RuntimeErrorEvent,
	type SetAudioMixParams,
	type SetAudioMixResult,
	STATUS_SNAPSHOT_FEATURE,
	type StartParams,
	type StartWriteGate,
	type StatusEvent,
	type StopResult,
	type Subscription,
	type SwitchAudioParams,
	type SwitchAudioResult,
	type SwitchInputParams,
	type SwitchInputResult,
	startParamsSchema,
	startResultSchema,
	stopResultSchema,
	switchAudioParamsSchema,
	switchAudioResultSchema,
	writeCerastreamConfig,
} from "@ceraui/cerastream";
import { effectivePictureShape } from "@ceraui/rpc";
import type {
	ActiveEncode,
	BufferingStatus,
	PreviewEncoderRealized,
	ReloadAudioDelayError,
} from "@ceraui/rpc/schemas";
import {
	activeEncodeSchema,
	isLivePictureUnconfirmed,
	RELOAD_AUDIO_DELAY_ERRORS,
	toEngineResolution,
} from "@ceraui/rpc/schemas";
import type { z } from "zod";
import type { RuntimeConfig } from "../../helpers/config-schemas.ts";
import { logger as defaultLogger } from "../../helpers/logger.ts";
import { ENGINE_STATE_RECONCILE_TIMEOUT } from "../../helpers/timing-constants.ts";
import { getConfig, saveConfig } from "../config.ts";
import { setup } from "../setup.ts";
import {
	notificationBroadcast,
	notificationExists,
	notificationRemove,
} from "../ui/notifications.ts";
import {
	clearArmedStreamMarker,
	defaultArmedStreamMarkerDeps,
	followLiveAudio,
	type HeldSize,
	launchedStreamToken,
	noteLaunchedEngineAttempt,
	noteLaunchedShape,
	pinLaunchedAudio,
	pinnedLaunchedAudio,
	readArmedStreamMarker,
} from "./armed-stream-marker.ts";
import { NO_AUDIO_ID } from "./audio.ts";
import {
	bindMixSave,
	type LaunchedAudioSources,
	launchAudioPlan,
	launchedAudioSources,
	publicMixInputs,
} from "./audio-inputs.ts";
import {
	type AuthorityIo,
	authorityLost,
	type BoundFlight,
	type BoundStream,
	matchesSenderFrame,
	newBoundStream,
	noteBoundStreamOwner,
	quarantineTarget,
	type StopFacts,
	StopPeerReplaced,
	type StopRequest,
	StreamReplacedDuringStop,
	StreamStopUnconfirmed,
	settleBound,
	speaksAuthority,
	watchSenderLoss,
} from "./authority-stop.ts";
import { setResolvedAsrcFromStart } from "./auto-audio.ts";
import {
	beginCapabilitiesEpoch,
	getCurrentCapabilities,
	getLastCapabilities,
	invalidateCapabilities,
	refreshCapabilitiesFromClient,
} from "./capabilities.ts";
import {
	clearSelectedCaptureDegraded,
	noteSelectedCaptureDegraded,
} from "./capture-degraded.ts";
import type { ResolvedCerastreamError } from "./cerastream-error-mapping.ts";
import { resolveCerastreamError } from "./cerastream-error-mapping.ts";
import {
	hasStartRpcCode,
	negotiateStart,
	recoverLaunchReservation,
	scopedStartRefused,
	startCancelledByEngine,
	startRefusedBeforeAdmission,
} from "./cerastream-start-attempt.ts";
import { SRTLA_LISTEN_PORT } from "./constants.ts";
import { deviceRegistry } from "./devices.ts";
import { isEmbeddedAudioPipeline } from "./embedded-audio.ts";
import {
	bitratePreferenceToken,
	noteBitratePreferenceWrite,
	validateBitrate,
} from "./encoder.ts";
import {
	closeEngineControl,
	isEngineControlLoss,
	reportEngineControlLoss,
} from "./engine-control-loss.ts";
import { EngineLaunchWrite } from "./engine-launch-write.ts";
import {
	classifyRuntimeState,
	currentLiveApplyCheck,
	currentRuntimeObservationOwner,
	currentRuntimeObservationUncertainty,
	currentRuntimeOccupancy,
	reportRuntimeAdoption,
	reportRuntimeQuarantine,
	requiresFreshRuntimeObservation,
} from "./engine-runtime-observation.ts";
import {
	beginEngineSchemaObservation,
	confirmEngineSchemaSession,
	noteEngineSchemaLoss,
	observeEngineHello,
	recordEngineSchemaSocket,
} from "./engine-schema-skew.ts";
import { FRAMES_FRESHNESS_MS } from "./health.ts";
import {
	createLaunchTransaction,
	type LaunchTransaction,
} from "./launch-transaction.ts";
import {
	observeLegacyRetirement,
	retiringAttempt,
} from "./legacy-stop-retirement.ts";
import { reloadAfterPlaybackProof } from "./live-delay-playback.ts";
import { asRawRequestClient, isRawRequestClient } from "./raw-request.ts";
import {
	settleSourceOrientationNotice,
	startSourceOrientation,
} from "./source-orientation.ts";
import {
	classifyStartFailure,
	StreamStartCancelled,
	StreamStartFailure,
} from "./start-failure-taxonomy.ts";
import {
	ENGINE_CLOSE_DEADLINE_MS,
	ENGINE_STOP_REQUEST_DEADLINE_MS,
	PICTURE_MEASURE_ALLOWANCE_MS,
	RECONFIGURE_DEADLINE_MS,
	START_PHASE_DEADLINES_MS,
} from "./start-lifecycle-timing.ts";
import {
	assertStreamDispatch,
	assertStreamLaunchOwnership,
	currentLaunchLimit,
	currentStreamLaunchOwner,
	noteStartSubmitted,
	registerLaunchRollback,
	rejectStreamPreparation,
} from "./stream-launch-ownership.ts";
import type { LaunchProof } from "./stream-launch-proof.ts";
import type {
	BackendErrorListener,
	BitrateParams,
	EngineRuntimeState,
	EngineTelemetry,
	StreamingBackend,
	StreamRunOptions,
} from "./streaming-backend.ts";
import { PROCESS_ERROR_CODES } from "./streamloop/process-error-patterns.ts";

const CERASTREAM_PIPELINE_PATH = "/tmp/cerastream-pipeline.txt";
/** Raised when a saved picture shape cannot reach the engine that starts the stream. */
const PICTURE_SHAPE_NOTICE = "picture-shape-unsupported";
/** The engine's wire id for the silent leg of a live audio switch. */
const AUDIO_SILENCE_LEG_ID = "silence";

function engineAdvertises(feature: string): boolean {
	const capabilities = getLastCapabilities();
	return (
		capabilities?.engineUnavailable === false &&
		capabilities.features?.includes(feature) === true
	);
}

/**
 * Engine error codes a healthy session boundary PROVES are history. Membership
 * requires an engine-authored recovery signal that contradicts the error's own
 * claim — not merely that the error looks transient.
 */
const ENGINE_ERRORS_CLEARED_BY_HEALTHY_SESSION: ReadonlySet<string> = new Set([
	PROCESS_ERROR_CODES.CAPTURE_VIDEO_ERROR,
]);

/** The status/notification surface the backend bridges engine events onto. */
export interface CerastreamBridge {
	notify(
		name: string,
		type: "success" | "warning" | "error",
		msg: string,
		duration: number,
		isPersistent: boolean,
		isDismissable: boolean,
		authedOnly?: boolean,
		key?: string,
	): void;
	notificationExists(name: string): boolean;
	removeNotification(name: string): void;
	broadcastStatus(): void;
	broadcastBuffering(payload: BufferingStatus): void;
}

/** Minimal logger surface (winston satisfies it; tests pass a silent stub). */
export interface CerastreamLogger {
	debug(message: string, meta?: unknown): void;
	info(message: string, meta?: unknown): void;
	warn(message: string, meta?: unknown): void;
	error(message: string, meta?: unknown): void;
}

/** Injected collaborators; defaults wire the real CeraUI modules. */
export interface CerastreamBackendDeps {
	connect: (options?: ConnectOptions) => Promise<CerastreamClient>;
	connectOptions: ConnectOptions;
	getConfig: () => RuntimeConfig;
	saveConfig: () => void;
	bridge: CerastreamBridge;
	execPath: string;
	configPath: string;
	logger: CerastreamLogger;
	// Interim fallback for the active video input when the persisted
	// `config.selected_video_input` is absent; injected (not read from the
	// registry singleton directly) so the start assembly stays unit-testable.
	getActiveInput: () => string | undefined;
	// Task 13 embedded-audio gate: true when the pipeline routes embedded
	// (muxed) network-ingest audio AND the engine advertises it, so the start
	// assembly omits `audio.device` and the engine routes embedded audio.
	// Injected so the assembly stays unit-testable without global state.
	isEmbeddedAudioActive: (pipelineId: string | undefined) => boolean;
	scheduleTimeout: (
		callback: () => void,
		delayMs: number,
	) => ReturnType<typeof setTimeout>;
	cancelTimeout: (timer: ReturnType<typeof setTimeout>) => void;
	// Called at most ONCE per session, when the session's control connection is
	// PROVEN dead (see the module header). `site` names the call that found it.
	onSessionConnectionLost: (site: string) => void;
	// Called once per proven loss of the session's control connection, after
	// `onSessionConnectionLost`, so the reconnect loop keeps asking the engine
	// until it answers again. Defaults to re-arming the engine reconnect loop.
	onEngineUnreachable?: (site: string) => void;
	onConfigChangePhase?: (
		event: import("./stream-session-orchestrator.ts").ConfigChangePhaseEvent,
		current?: () => boolean,
	) => void;
	onEngineStatus?: (
		event: Extract<EventParams, { type: "status" }>,
		current: () => boolean,
	) => void;
}

function defaultBridge(): CerastreamBridge {
	return {
		notify: notificationBroadcast,
		notificationExists: (name) => Boolean(notificationExists(name)),
		removeNotification: (name) => {
			notificationRemove(name);
		},
		broadcastStatus: () => {
			// Lazy import keeps the websocket/streaming graph out of this module's
			// import cycle; the nudge fires long after boot so a dynamic import is fine.
			void (async () => {
				try {
					const [
						{ broadcastMsg },
						{ getIsStreaming },
						{ getActiveEncodeStatus, getProgramSession },
						{ getLayoutSwapInput },
						{ getActiveAudio, getAudioMixActive, getAudioOffActive },
						{ getEngineBitrateStatus },
						{ getPreviewEncoderRealizedStatus },
					] = await Promise.all([
						import("../ui/websocket-server.ts"),
						import("./streaming.ts"),
						import("./active-encode-status.ts"),
						import("./layout-swap.ts"),
						import("./audio-mix-status.ts"),
						import("./engine-bitrate-status.ts"),
						import("./preview-encoder-status.ts"),
					]);
					// Explicit on every nudge, never by omission: the frontend status
					// merge deliberately preserves an omitted field, so a value pushed
					// only while it exists can be raised but never retracted — which
					// left a stopped session's encode on screen under a "Live" badge.
					// `engine_bitrate` rides the same nudge because the adaptive
					// controller's own `bitrate` event is what triggers it, so this is
					// the path by which a throttled rate reaches the operator live.
					// `preview_encoder_realized` rides it for the retraction half of
					// that same reason: its fallback text is the most misleading thing
					// on screen once the session it described is over.
					broadcastMsg("status", {
						is_streaming: getIsStreaming(),
						audio_mix_active: getAudioMixActive(),
						audio_off_active: getAudioOffActive(),
						active_audio: getActiveAudio(),
						active_encode: getActiveEncodeStatus(),
						program_session: getProgramSession(),
						layout_swap_input: getLayoutSwapInput(),
						engine_bitrate: getEngineBitrateStatus(),
						preview_encoder_realized: getPreviewEncoderRealizedStatus(),
					});
				} catch (err) {
					defaultLogger.debug("cerastream: status broadcast skipped", { err });
				}
			})();
		},
		broadcastBuffering: (payload) => {
			void (async () => {
				try {
					const { broadcastMsg } = await import("../ui/websocket-server.ts");
					broadcastMsg("status", { buffering: payload });
				} catch (err) {
					defaultLogger.debug("cerastream: buffering broadcast skipped", {
						err,
					});
				}
			})();
		},
	};
}

/**
 * Read the additive store-and-forward fields off a cerastream `status` event
 * (cerastream Task 32). Returns `null` when the engine does not advertise
 * buffering (`buffering` absent) — the capability gate the UI honors so an older
 * engine renders no indicator. Numeric counters are read defensively so a partial
 * frame can never throw.
 */
function audioOffFromStatus(launch: string | undefined): boolean | undefined {
	switch (launch) {
		case "none":
			return true;
		case "silence":
		case "single":
		case "mix":
			return false;
		default:
			return undefined;
	}
}

export function extractBufferingStatus(event: unknown): BufferingStatus | null {
	if (event === null || typeof event !== "object") return null;
	const e = event as Record<string, unknown>;
	if (typeof e.buffering !== "boolean") return null;
	const spooled = e.spooled_bytes;
	const headroom = e.data_headroom_bytes;
	return {
		active: e.buffering,
		...(typeof spooled === "number" && Number.isFinite(spooled) && spooled >= 0
			? { spooled_bytes: spooled }
			: {}),
		...(typeof headroom === "number" &&
		Number.isFinite(headroom) &&
		headroom >= 0
			? { data_headroom_bytes: headroom }
			: {}),
		...(typeof e.disk_warning === "boolean"
			? { disk_warning: e.disk_warning }
			: {}),
	};
}

/**
 * Read the additive `active_encode` field off a cerastream `status` event
 * (cerastream Todo 10 `ActiveEncode`) — the RESOLVED runtime encode, not the
 * requested StartParams. Returns `null` when the engine does not report it
 * (`active_encode` absent/partial), so an older engine surfaces no field — the
 * same capability gate `extractBufferingStatus` applies. `codec`/`resolution`/
 * `framerate` are all required for a usable payload; `active_input`/`decoder`/
 * `input_codec` are optional. `input_codec` (cerastream T3) is the incoming
 * network-leg codec (`h264`/`h265`), present only for a network-ingest session on
 * a new-enough engine — defensively copied only when a string so an older engine
 * (field absent) simply omits it. Read defensively so a malformed frame can never
 * throw.
 */
export function extractActiveEncode(event: unknown): ActiveEncode | null {
	if (event === null || typeof event !== "object") return null;
	const ae = (event as Record<string, unknown>).active_encode;
	if (ae === null || typeof ae !== "object") return null;
	const a = ae as Record<string, unknown>;
	const targets = listSwitchTargetsResultSchema.safeParse({
		switch_targets: a.switch_targets,
	});
	const capture = activeEncodeSchema.shape.capture.safeParse(a.capture);
	if (
		typeof a.codec !== "string" ||
		typeof a.resolution !== "string" ||
		typeof a.framerate !== "number" ||
		!Number.isFinite(a.framerate)
	) {
		return null;
	}
	return {
		codec: a.codec,
		...(targets.success ? { switch_targets: targets.data.switch_targets } : {}),
		...(capture.success && capture.data !== undefined
			? { capture: capture.data }
			: {}),
		resolution: a.resolution,
		framerate: a.framerate,
		...(typeof a.active_input === "string"
			? { active_input: a.active_input }
			: {}),
		...(typeof a.decoder === "string" ? { decoder: a.decoder } : {}),
		...(typeof a.input_codec === "string"
			? { input_codec: a.input_codec }
			: {}),
		...(typeof a.route_reason === "string"
			? { route_reason: a.route_reason }
			: {}),
		...(typeof a.passthrough === "boolean"
			? { passthrough: a.passthrough }
			: {}),
		...(typeof a.picture_shape === "string"
			? { picture_shape: a.picture_shape }
			: {}),
		...(typeof a.tier === "string" ? { tier: a.tier } : {}),
	};
}

/**
 * Read the additive `preview_encoder_realized` field off a cerastream `status`
 * event (cerastream 2026.7.6) — what the LIVE session's PREVIEW branch is
 * actually encoding with, a sibling of `active_encode` rather than a part of it.
 * Returns `null` when the engine does not report it, which is the normal case for
 * a session with no preview branch as well as for a pre-2026.7.6 engine — the
 * same capability gate `extractActiveEncode` applies.
 *
 * `realized_element` and `mode` are both required for a usable payload, and a
 * `mode` outside the known pair is refused outright: a half-read pair would be
 * indistinguishable from a genuine software realization, which is exactly the
 * confusion the four-readings rule exists to prevent. `fallback_reason` is copied
 * only when its discriminant is one the UI can render, and `property-failure`
 * additionally requires the refused `property` it must name.
 */
export function extractPreviewEncoderRealized(
	event: unknown,
): PreviewEncoderRealized | null {
	if (event === null || typeof event !== "object") return null;
	const raw = (event as Record<string, unknown>).preview_encoder_realized;
	if (raw === null || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	if (typeof r.realized_element !== "string") return null;
	if (r.mode !== "software" && r.mode !== "hardware") return null;
	return {
		realized_element: r.realized_element,
		mode: r.mode,
		...(typeof r.selected_element === "string"
			? { selected_element: r.selected_element }
			: {}),
		...spreadFallbackReason(r.fallback_reason),
	};
}

function spreadFallbackReason(raw: unknown): {
	fallback_reason?: PreviewEncoderRealized["fallback_reason"];
} {
	if (raw === null || typeof raw !== "object") return {};
	const reason = raw as Record<string, unknown>;
	if (reason.code === "factory-missing") {
		return { fallback_reason: { code: "factory-missing" } };
	}
	if (
		reason.code === "property-failure" &&
		typeof reason.property === "string"
	) {
		return {
			fallback_reason: {
				code: "property-failure",
				property: reason.property,
			},
		};
	}
	return {};
}

/**
 * The engine's `reload-config` `audio.delay_ms_signed` field is a 0.4.0 addition
 * — a ≥0.4.0 engine takes the SIGNED value verbatim; an older engine only
 * understands the legacy unsigned `delay_ms`. Parses "MAJOR.MINOR[.PATCH]"; an
 * absent/unparseable version is fail-safe `false` (route to the legacy path).
 */
export function supportsSignedReloadDelay(
	schemaVersion: string | undefined,
): boolean {
	if (!schemaVersion) return false;
	const [major, minor] = schemaVersion.split(".").map(Number);
	if (major === undefined || Number.isNaN(major) || Number.isNaN(minor))
		return false;
	return major > 0 || (major === 0 && (minor ?? 0) >= 4);
}

/**
 * Whether the engine understands the additive `audio.mode` discriminator
 * (schema ≥ 0.6.0). The in-repo `@ceraui/cerastream` client Zod-STRIPS the
 * unknown `mode` field, so a supporting engine must be driven through the raw
 * `start` bridge below; an older engine is sent the typed (mode-less) params and
 * falls back to its legacy device inference. Fail-safe `false` on an
 * absent/unparseable version.
 */
export function supportsAudioMode(schemaVersion: string | undefined): boolean {
	if (!schemaVersion) return false;
	const [major, minor] = schemaVersion.split(".").map(Number);
	if (major === undefined || Number.isNaN(major) || Number.isNaN(minor))
		return false;
	return major > 0 || (major === 0 && (minor ?? 0) >= 6);
}

/**
 * Whether the engine understands the additive `video_passthrough` start field
 * (schema ≥ 0.5.0, cerastream Todo 16). Like `audio.mode`, the in-repo @ceraui/cerastream client
 * strips the unknown field, so a supporting engine is driven through the raw
 * `start` bridge. Fail-safe `false` on an absent/unparseable version.
 */
export function supportsVideoPassthrough(
	schemaVersion: string | undefined,
): boolean {
	if (!schemaVersion) return false;
	const [major, minor] = schemaVersion.split(".").map(Number);
	if (major === undefined || Number.isNaN(major) || Number.isNaN(minor))
		return false;
	return major > 0 || (major === 0 && (minor ?? 0) >= 5);
}

/**
 * Whether the engine understands the additive `reload-config`
 * `audio.meter_device` field (schema ≥ 0.9.0) — the operator's audio-source pick
 * threaded down to the ALWAYS-IDLE level meter. Like `audio.mode`, the published
 * client Zod-STRIPS the unknown field, so a supporting engine must be driven
 * through the raw `reload-config` bridge. Fail-safe `false` on an
 * absent/unparseable version: an older engine keeps its own auto-pick, which is
 * exactly the pre-0.9.0 behaviour.
 */
export function supportsMeterDevicePreference(
	schemaVersion: string | undefined,
): boolean {
	if (!schemaVersion) return false;
	const [major, minor] = schemaVersion.split(".").map(Number);
	if (major === undefined || Number.isNaN(major) || Number.isNaN(minor))
		return false;
	return major > 0 || (major === 0 && (minor ?? 0) >= 9);
}

// Keep the compatibility export on the producer schema so additive fields survive.
export const startParamsWithAudioModeSchema = startParamsSchema;
export type StartParamsWithAudioMode = z.infer<
	typeof startParamsWithAudioModeSchema
>;

/**
 * Production reaction to a proven-dead session control connection: raise the
 * existing `engine-crashed` indicator, then retire the session through its single
 * owner (the orchestrator) so the device lands in a real `idle`.
 *
 * Order is load-bearing — `reportEngineState` is gated on `isStreaming` inside
 * the reporter, so it has to run BEFORE the stop clears that flag or the operator
 * is never told why their stream ended.
 *
 * Fire-and-forget by design: this runs from inside a rejected RPC's catch, and a
 * teardown failure must never replace the error the caller is already handling.
 * Imports are dynamic to keep the session/lifecycle graph off this module's load
 * path (same posture as `defaultBridge`).
 */
function defaultOnConfigChangePhase(
	event: import("./stream-session-orchestrator.ts").ConfigChangePhaseEvent,
	current?: () => boolean,
): void {
	void import("./stream-session-orchestrator.ts")
		.then(({ noteStreamSessionConfigChangePhase }) => {
			if (current?.() !== false) noteStreamSessionConfigChangePhase(event);
		})
		.catch((err: unknown) => {
			defaultLogger.error("cerastream: could not route a config-change phase", {
				event,
				err,
			});
		});
}

function defaultOnSessionConnectionLost(
	site: string,
	current: () => boolean,
): void {
	void (async () => {
		try {
			const [
				{ retireLostStreamSession },
				{ reportEngineState },
				{ getIsStreaming },
			] = await Promise.all([
				import("./stream-session-orchestrator.ts"),
				import("./lifecycle-indicators.ts"),
				import("./streaming.ts"),
			]);
			if (!current()) return;
			reportEngineState({ isStreaming: getIsStreaming(), reachable: false });
			await retireLostStreamSession();
			defaultLogger.warn(
				"cerastream: engine session retired after a control-connection loss",
				{ site },
			);
			// The engine-loss retirement is the restoration trigger for a SIGKILLed
			// engine: the reconnect loop this loss re-arms only republishes engine
			// availability and never restores. The run polls for an authoritative
			// runtime state and is self-serialising, so a second loss cannot start
			// a second one.
			const { runStreamRestoration } = await import("./stream-restoration.ts");
			if (current()) void runStreamRestoration();
		} catch (err) {
			defaultLogger.error(
				"cerastream: could not retire the session after a control-connection loss",
				{ site, err },
			);
		}
	})();
}

/**
 * Keep asking the engine after a proven loss, so the capability snapshot the
 * loss invalidated is refreshed (and broadcast) once systemd brings it back.
 * Resolves once the reconnect loop has been told (test seam).
 */
export function defaultOnEngineUnreachable(site: string): Promise<void> {
	return import("./engine-reconnect.ts")
		.then(({ rearmEngineReconnect }) => rearmEngineReconnect(site))
		.catch((err) => {
			defaultLogger.error("cerastream: could not re-arm the engine reconnect", {
				site,
				err,
			});
		});
}

function defaultCerastreamBackendDeps(
	onSessionConnectionLost: CerastreamBackendDeps["onSessionConnectionLost"],
): CerastreamBackendDeps {
	return {
		connect,
		connectOptions: setup.cerastream_socket
			? { socketPath: setup.cerastream_socket }
			: {},
		getConfig,
		saveConfig,
		bridge: defaultBridge(),
		execPath: setup.cerastream_path ?? CERASTREAM_BIN,
		configPath: DEFAULT_CONFIG_PATH,
		logger: defaultLogger,
		getActiveInput: () => deviceRegistry.getActiveInput(),
		isEmbeddedAudioActive: isEmbeddedAudioPipeline,
		scheduleTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
		cancelTimeout: (timer) => clearTimeout(timer),
		onSessionConnectionLost,
		onConfigChangePhase: defaultOnConfigChangePhase,
		onEngineStatus: (event, current) => {
			void import("./stream-session-orchestrator.ts")
				.then(({ noteStreamSessionEngineStatus }) => {
					if (current()) noteStreamSessionEngineStatus(event);
				})
				.catch((error) =>
					defaultLogger.error("cerastream: could not route status", { error }),
				);
		},
	};
}

/**
 * Outcome of a startup `hello` handshake against the engine. The protocol MAJOR
 * is the hard compatibility contract (the engine rejects a mismatched major and
 * the client's `helloResultSchema` is a literal); `schema_version` differences
 * within a major are additive-only and informational (ADR-0002 §4).
 */
export type EngineProbeStatus =
	"compatible" | "protocol_incompatible" | "unreachable" | "error";

export interface EngineProbe {
	status: EngineProbeStatus;
	protocol?: string;
	engineVersion?: string;
	schemaVersion?: string;
	detail?: string;
}

function probeErrorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** A ZodError raised inside the bindings' own bundled Zod copy (cross-instance
 * `instanceof` is unreliable, so match by name) means the engine returned a
 * hello shape the frozen literal schema rejected — a protocol mismatch. */
function isZodLikeError(err: unknown): boolean {
	return (
		typeof err === "object" &&
		err !== null &&
		(err as { name?: string }).name === "ZodError"
	);
}

export function classifyConnectHandshakePhase(
	error: unknown,
): "connect" | "hello" {
	if (
		error instanceof CerastreamTimeoutError ||
		error instanceof CerastreamRpcError ||
		isZodLikeError(error)
	) {
		return "hello";
	}
	return "connect";
}

/** Classify a failed `connect()`/handshake into an {@link EngineProbe}. */
export function classifyEngineProbeError(err: unknown): EngineProbe {
	if (err instanceof CerastreamRpcError) {
		if (
			err.dataCode === "cerastream.protocol.unsupported_version" ||
			err.code === -32000
		) {
			return { status: "protocol_incompatible", detail: err.message };
		}
		return { status: "error", detail: err.message };
	}
	if (isZodLikeError(err)) {
		return {
			status: "protocol_incompatible",
			detail: "engine returned an unexpected hello shape",
		};
	}
	if (
		err instanceof CerastreamConnectionError ||
		err instanceof CerastreamTimeoutError
	) {
		return { status: "unreachable", detail: probeErrorMessage(err) };
	}
	return { status: "error", detail: probeErrorMessage(err) };
}

type LegacyStopReceipt = "unwritten" | "idle" | "unknown";

function endsProfileRun(
	status: Extract<EventParams, { type: "status" }>,
	expected: string | undefined,
): boolean {
	const id = status.stream_id ?? status.attempt_id;
	return (
		status.state === "idle" ||
		status.state === "stopping" ||
		status.vacant === true ||
		(id !== undefined && id !== expected)
	);
}

// A heartbeat can confirm the preceding lifecycle identity on this socket,
// never supply a missing stream ID or bridge a break in ownership.
function adoptionStreamId(
	frame: StatusEvent,
	previous: string | undefined,
): string | undefined {
	if (
		frame.state !== "streaming" ||
		!frame.streaming ||
		frame.vacant === true ||
		(frame.stream_id &&
			frame.attempt_id &&
			frame.stream_id !== frame.attempt_id)
	)
		return;
	if (frame.stream_id) return frame.stream_id;
	return !frame.snapshot && frame.attempt_id === previous
		? previous
		: undefined;
}

// Automatic failover reports the lost leg in capture status, not a Switch.
function confirmsVideoCut(encode: EngineEncode, target: string): boolean {
	const { active_input: active, capture } = encode;
	if (active === target) return true;
	return (
		!!active &&
		encode.passthrough === false &&
		encode.route_reason !== "passthrough" &&
		capture?.state === "degraded" &&
		!capture.transition &&
		capture.suspension?.kind !== "passthrough_source_absent" &&
		(!capture.active_source || capture.active_source.input_id === active) &&
		capture.live_inputs.includes(active) &&
		!capture.live_inputs.includes(target) &&
		capture.degraded_inputs.some((leg) => leg.input_id === target) &&
		!capture.degraded_inputs.some((leg) => leg.input_id === active)
	);
}

type RunningMixInput = AudioInputConfig & {
	id: string;
	canSave: () => boolean;
};

export class CerastreamBackend implements StreamingBackend {
	private readonly deps: CerastreamBackendDeps;
	private readonly errorListeners: Array<BackendErrorListener> = [];

	private client: CerastreamClient | undefined;
	// The non-reconnecting launch socket identifies one physical Start. Both
	// writers claim it synchronously before Stop, even if the reply is lost.
	private readonly legacyStops = new WeakMap<
		CerastreamClient,
		"opening" | "fresh" | "refused" | Promise<LegacyStopReceipt>
	>();
	private subscription: Subscription | undefined;
	private profileOwner?: {
		epoch: number;
		readonly id: string | undefined;
	};
	private profileRequestEpoch: number | undefined;
	private veto:
		| { client: CerastreamClient; loss: NonNullable<StopFacts["senderLoss"]> }
		| undefined;
	private active = false;
	private audioMixInputs: RunningMixInput[] | undefined;
	private launchedSources: LaunchedAudioSources;
	/** The delay the session runs with: one saved since is the next Start's. */
	private runningDelay: number | undefined;
	private delaySession:
		| {
				readonly epoch: number;
				readonly authority: boolean;
				readonly confirmedStart: boolean;
				readonly adoptedAudio?: {
					readonly attemptId: string;
					readonly off: boolean;
				};
		  }
		| undefined;
	private clientEpoch = 0;
	private probeEpoch = 0;
	private refusalEvidenceFence: (() => boolean) | undefined;
	private telemetry: EngineTelemetry | null = null;
	private readonly disconnected = new WeakSet<CerastreamClient>();
	private programCaps: Awaited<
		ReturnType<typeof negotiateStart>
	>["programCaps"];
	private videoSwitch: {
		pending: number;
		target?: SwitchInputResult;
		statusSeq: number;
	} = {
		pending: 0,
		statusSeq: -1,
	};
	private runtimeEvidence:
		| {
				readonly state: EngineRuntimeState;
				readonly current: () => boolean;
				readonly pipelinePlaying: boolean | undefined;
				program?: { encode: EngineEncode; at: number } | undefined;
				readonly attemptId: string | undefined;
				readonly audioOff: boolean | undefined;
		  }
		| undefined;
	// The engine error currently occupying the shared `cerastream` notification
	// slot. Tracked because that slot is shared by every non-srtla engine error,
	// so a blind remove-by-name would retract whichever error happens to be
	// standing rather than the one the recovery signal actually falsifies.
	private standingEngineError: ResolvedCerastreamError | undefined;
	// Whether the standing error concerns the OPERATOR'S SELECTED leg — the
	// SAME `event.selected` signal `noteDegradedSelectedCapture` already gates
	// on. A composition SECONDARY (or any non-selected) leg degrading carries
	// `selected` absent, and a healthy `streaming` status frame proves nothing
	// about it: the primary can stream perfectly while the secondary never
	// joined, which is exactly the shape a degraded composition start takes.
	// See `clearRecoveredEngineError` for why this gates ONLY that one signal.
	private standingEngineErrorSelected = false;
	// Serializes non-stop IPC ops; stop uses a fresh client so this queue cannot hide it.
	private queue: Promise<void> = Promise.resolve();
	private interrupt: Promise<void> = Promise.resolve();
	private boundStream:
		| (BoundStream & { readonly programSession: string })
		| undefined;
	// null: receipts negotiated but no stream bound. Never fall back to legacy.
	private receiptStream: BoundStream | null | undefined;
	private boundFlight: BoundFlight | undefined;
	/** What the last negotiation learned: the peer speaks lifecycle authority. */
	private peerAuthority: boolean | undefined;
	/** The stream left with a picture that a failed live change could not prove. */
	private trialPicture: BoundStream | undefined;
	/** The running stream's own engine takes `picture_shape`, as its connection said. */
	private pictureShape: boolean | undefined;
	private lastPolicyReloadRequested: string | undefined;

	constructor(deps: Partial<CerastreamBackendDeps> = {}) {
		this.deps = {
			...defaultCerastreamBackendDeps((site) => {
				const lostEpoch = this.clientEpoch;
				defaultOnSessionConnectionLost(
					site,
					() => lostEpoch === this.clientEpoch,
				);
			}),
			...deps,
		};
	}

	get execPath(): string {
		return this.deps.execPath;
	}

	get tempPipelinePath(): string {
		return CERASTREAM_PIPELINE_PATH;
	}

	get configPath(): string {
		return this.deps.configPath;
	}

	configExists(): boolean {
		return existsSync(this.deps.configPath);
	}

	writeConfig(config: RuntimeConfig): string {
		const path = this.deps.configPath;
		try {
			writeCerastreamConfig(this.toEngineConfig(config), path);
		} catch (err) {
			// The engine owns its on-device config dir; CeraUI persists best-effort.
			this.deps.logger.debug("cerastream: writeConfig best-effort failed", {
				err,
			});
		}
		return path;
	}

	buildRunArgs(config: RuntimeConfig, _opts: StreamRunOptions): Array<string> {
		// Vestigial on this engine: cerastream is systemd-owned and driven over IPC,
		// never by argv. Persist the config for parity and return a nominal argv.
		this.writeConfig(config);
		return ["--config", this.deps.configPath];
	}

	async start(
		config: RuntimeConfig,
		opts: StreamRunOptions,
		transaction?: LaunchTransaction,
	): Promise<void> {
		this.runtimeEvidence = undefined;
		this.audioMixInputs = undefined;
		this.launchedSources = undefined;
		this.runningDelay = config.delay;
		this.delaySession = undefined;
		this.active = true;
		this.boundStream = undefined;
		delete this.profileOwner;
		this.clearRecoveredEngineError();
		const ownsLaunch = currentStreamLaunchOwner();
		let dispatched = false;
		let refusedBeforeAdmission = false;
		let invalidRequest = false;
		let engineCancelled = false;
		let scoped = false;
		let authority = false;
		let negotiatingCapabilities = false;
		let attempt: CancelStart | undefined;
		let startConfirmed = false;
		let confirmedIdle = false;
		let acquiredClient: CerastreamClient | undefined;
		let acquiredSubscription: Subscription | undefined;
		const launchTransaction =
			transaction ?? createLaunchTransaction("backend-start");
		try {
			let params = this.buildStartParams(config, opts);
			let audioMixInputs: CerastreamBackend["audioMixInputs"];
			let launchedSources: CerastreamBackend["launchedSources"];
			await this.enqueue(async () => {
				assertStreamDispatch();
				let confirmStreaming: (() => void) | undefined;
				const streamingStatus = new Promise<void>((resolve) => {
					confirmStreaming = resolve;
				});
				beginCapabilitiesEpoch();
				const schemaAttempt = beginEngineSchemaObservation();
				const client = await launchTransaction.acquirePhase(
					"connect",
					() =>
						this.deps.connect({
							...this.deps.connectOptions,
							autoReconnect: false,
						}),
					(client) => client.close(),
					(error) => {
						if (ownsLaunch() && this.active)
							noteEngineSchemaLoss(schemaAttempt, error);
						return classifyConnectHandshakePhase(error);
					},
				);
				acquiredClient = client;
				assertStreamDispatch();
				beginCapabilitiesEpoch();
				recordEngineSchemaSocket(client, schemaAttempt, this.deps.logger);
				this.client = client;
				this.videoSwitch = { pending: 0, statusSeq: -1 };
				const clientEpoch = ++this.clientEpoch;
				const ownsClient = () =>
					this.client === client && this.clientEpoch === clientEpoch;
				const observeLaunchLoss = (error: unknown) => {
					if (ownsClient() && this.active && ownsLaunch())
						noteEngineSchemaLoss(client, error);
				};
				this.runtimeEvidence = undefined;
				this.telemetry = {};
				this.lastPolicyReloadRequested = undefined;
				// A negotiation failure gives us no evidence about device liveness.
				negotiatingCapabilities = true;
				const negotiated = await launchTransaction.runPhase("start-rpc", () =>
					negotiateStart(client, observeLaunchLoss),
				);
				scoped = negotiated.scoped;
				authority = negotiated.authority;
				this.peerAuthority = authority;
				this.receiptStream = negotiated.changeReceipts ? null : undefined;
				this.programCaps = negotiated.programCaps;
				this.pictureShape = negotiated.pictureShape;
				params = this.withPictureShape(
					params,
					config.picture_shape,
					negotiated.pictureShape,
					opts.size,
				);
				// Only an engine that takes the shape measures, so only now is it known
				// that this Start needs longer.
				const measures =
					params.picture_shape === "match-feed" &&
					params.locked_size === undefined;
				if (measures)
					currentLaunchLimit()?.extend(PICTURE_MEASURE_ALLOWANCE_MS);
				const startLimitMs = measures
					? START_PHASE_DEADLINES_MS["start-rpc"] + PICTURE_MEASURE_ALLOWANCE_MS
					: undefined;
				params = await this.withSourceOrientation(
					params,
					config.source_orientation,
					negotiated.sourceOrientation,
					client,
				);
				negotiatingCapabilities = false;
				assertStreamDispatch();
				const onEvent = (event: EventParams) => {
					if (
						!ownsClient() ||
						!ownsLaunch() ||
						(scoped &&
							!startConfirmed &&
							event.type === "status" &&
							(attempt === undefined ||
								event.attempt_id !== attempt.attempt_id))
					)
						return;
					if (this.active && event.type === "status")
						this.confirmSchemaSocketContinuity(client);
					this.handleEvent(event, () => ownsClient() && ownsLaunch());
					if (
						event.type === "status" &&
						classifyRuntimeState(event.state, event.streaming) === "streaming"
					) {
						confirmStreaming?.();
					}
				};
				const subscription = await launchTransaction.acquirePhase(
					"subscribe",
					() =>
						client.subscribeEvents({}, onEvent, {
							onDisconnect: (error) => {
								this.disconnected.add(client);
								if (ownsClient()) {
									delete this.profileOwner;
									// Disconnect can follow the reply in the same read,
									// before the confirmation continuation installs it.
									launchedSources = undefined;
									this.withdrawLaunchedSources();
								}
								if (ownsClient() && this.active)
									noteEngineSchemaLoss(client, error);
							},
						}),
					(subscription) => subscription.close(),
					(error) => {
						observeLaunchLoss(error);
						return "subscribe";
					},
				);
				acquiredSubscription = subscription;
				assertStreamDispatch();
				this.subscription = subscription;
				const write = new EngineLaunchWrite(
					client.hello.instance_id,
					negotiated.fence,
					() => ownsClient() && this.active && ownsLaunch(),
				);
				launchTransaction.register(
					async () => {
						if (scoped) {
							// Decode may reject Start without consuming its reservation.
							const cancel =
								!engineCancelled &&
								(!refusedBeforeAdmission || invalidRequest) &&
								(attempt === undefined ||
									!this.stopOwnsAttempt(attempt.attempt_id));
							await write.rollback(() => this.reservationPeer(), cancel);
							return;
						}
						const prior = this.legacyStops.get(client);
						if (
							!dispatched ||
							refusedBeforeAdmission ||
							engineCancelled ||
							(prior !== undefined && prior !== "opening")
						)
							return;
						const receipt = Promise.withResolvers<LegacyStopReceipt>();
						this.legacyStops.set(client, receipt.promise);
						// Only a competing fresh Stop can use proof of non-submission.
						// Closing a client can also reject an already written request.
						let submitted = true;
						let outcome: LegacyStopReceipt = "unknown";
						try {
							let reply: StopResult;
							if (prior === "opening" && isRawRequestClient(client)) {
								submitted = false;
								reply = stopResultSchema.parse(
									await client.rawRequest("stop", undefined, () => {
										submitted = true;
									}),
								);
							} else reply = await client.stop();
							confirmedIdle = reply.state === "idle";
							if (confirmedIdle) outcome = "idle";
						} catch (error) {
							if (
								!submitted &&
								error instanceof CerastreamConnectionError &&
								error.code === "closed"
							)
								outcome = "unwritten";
							this.deps.logger.debug(
								"cerastream: rollback stop best-effort failed",
								{
									error,
								},
							);
						} finally {
							receipt.resolve(outcome);
						}
					},
					scoped ? "reservation" : "legacy-stop",
				);
				const startEvidenceAttempt = beginEngineSchemaObservation();
				const result = await launchTransaction.runPhase(
					"start-rpc",
					async () => {
						assertStreamDispatch();
						if (scoped) {
							attempt = await client.prepareStart(write.prepare);
							write.prepared(attempt.attempt_id);
							assertStreamDispatch();
							if (authority) {
								this.bindStream(client, attempt.attempt_id, false);
								this.receiptStream = negotiated.changeReceipts
									? this.boundStream
									: undefined;
							}
						}
						if (opts.latencyAtDispatch !== undefined)
							params = {
								...params,
								srt: startParamsWithAudioModeSchema.shape.srt.parse({
									...params.srt,
									latency_ms: opts.latencyAtDispatch(),
								}),
							};
						const launchConfig =
							opts.audioAtDispatch === undefined
								? config
								: { ...config, ...opts.audioAtDispatch() };
						if (launchConfig !== config) {
							const audio = startParamsWithAudioModeSchema.shape.audio.parse(
								this.encodeStartAudio(
									launchConfig,
									config.pipeline ?? opts.pipeline,
									opts.audioOff,
								),
							);
							const { audio: _previous, ...rest } = params;
							params = audio === undefined ? rest : { ...rest, audio };
						}
						opts.assertRelaySelection?.();
						opts.assertCamerasStay?.();
						launchedSources = launchedAudioSources(launchConfig, params.audio);
						audioMixInputs = publicMixInputs(
							structuredClone(params.audio?.inputs),
							launchedSources,
						)?.map((input) => ({
							...input,
							canSave: bindMixSave(input.id, input.input_id),
						}));
						const bound =
							attempt && this.boundStream?.id === attempt.attempt_id
								? this.boundStream
								: undefined;
						const submit: StartWriteGate = () => {
							write.start(attempt?.attempt_id);
							if (!authority)
								this.profileOwner = {
									epoch: clientEpoch,
									id: attempt?.attempt_id,
								};
							dispatched = true;
							noteStartSubmitted();
							if (bound) bound.dispatched = true;
							if (!scoped)
								registerLaunchRollback({ kind: "legacy-dispatched" });
						};
						try {
							const reply = attempt
								? await client.start(
										{ ...params, attempt_id: attempt.attempt_id },
										submit,
										startLimitMs,
									)
								: await this.dispatchStart(client, params, submit);
							const parsed = startResultSchema.parse(reply);
							if (bound) bound.launchAnswered = true;
							opts.onStartWritten?.();
							// A storage fault cannot revoke an engine acknowledgement.
							try {
								write.reply("answered");
							} catch (error) {
								this.deps.logger.warn(
									"cerastream: Start answer could not be persisted",
									{ error },
								);
							}
							return parsed;
						} catch (error) {
							if (dispatched && error instanceof CerastreamRpcError) {
								if (bound) bound.launchAnswered = true;
								opts.onStartWritten?.();
								// Keep the original RPC verdict for phase classification and
								// rollback. A failed write leaves the prior intent protected.
								try {
									write.reply("refused");
								} catch (error) {
									this.deps.logger.warn(
										"cerastream: Start refusal could not be persisted",
										{ error },
									);
								}
							}
							throw error;
						}
					},
					(error) => {
						// runPhase only classifies the error that wins the phase deadline.
						engineCancelled = startCancelledByEngine(error);
						invalidRequest = hasStartRpcCode(
							error,
							"cerastream.params.invalid",
						);
						refusedBeforeAdmission =
							startRefusedBeforeAdmission(
								error,
								params,
								client.hello.schema_version,
							) ||
							(scoped && scopedStartRefused(error));
						if (
							!scoped &&
							dispatched &&
							(refusedBeforeAdmission || engineCancelled)
						)
							this.legacyStops.set(client, "refused");
						if (dispatched && params.input_id !== undefined)
							return { phase: "start-rpc", inputId: params.input_id };
						return opts.onStartWritten !== undefined &&
							!dispatched &&
							!scoped &&
							error instanceof CerastreamConnectionError
							? "connect"
							: "start-rpc";
					},
					startLimitMs,
				);
				await launchTransaction.runPhase("playing-wait", async () => {
					if (ownsClient() && this.active && ownsLaunch())
						confirmEngineSchemaSession(
							client,
							startEvidenceAttempt,
							this.deps.logger,
						);
					if (result.state !== "streaming") await streamingStatus;
				});
				if (scoped) {
					assertStreamLaunchOwnership();
					startConfirmed = true;
				}
				// Subscription replay predates this Start acknowledgement.
				if (this.client === client && this.clientEpoch === clientEpoch) {
					if (attempt !== undefined)
						noteLaunchedEngineAttempt(attempt.attempt_id);
					if (params.picture_shape !== undefined) {
						noteLaunchedShape(params.picture_shape, result.locked_size);
						this.notePictureNotMatched(params, opts.size);
					}
					this.delaySession = {
						epoch: clientEpoch,
						authority,
						confirmedStart: true,
					};
					this.audioMixInputs = audioMixInputs;
					this.launchedSources = launchedSources;
					this.runtimeEvidence = undefined;
				}
			}, "start").catch(rejectStreamPreparation);
		} catch (error) {
			await launchTransaction.rollback();
			if (this.client === acquiredClient) {
				this.active = false;
				this.client = undefined;
			}
			if (this.subscription === acquiredSubscription)
				this.subscription = undefined;
			const failure =
				error instanceof StreamStartFailure
					? error.failure
					: classifyStartFailure(
							dispatched ? "start-rpc" : "params",
							error,
							"backend-start",
						);
			if (engineCancelled)
				throw new StreamStartCancelled(failure, "unknown", true);
			throw new StreamStartFailure(
				failure,
				negotiatingCapabilities || scoped || (dispatched && !confirmedIdle)
					? "unknown"
					: "idle",
				negotiatingCapabilities || scoped || refusedBeforeAdmission,
			);
		}
	}

	private reservationPeer(): Promise<CerastreamClient> {
		return this.deps.connect({
			...this.deps.connectOptions,
			autoReconnect: false,
			requestTimeoutMs: ENGINE_STATE_RECONCILE_TIMEOUT,
		});
	}

	recoverReservation(proof: LaunchProof): Promise<void> {
		return recoverLaunchReservation(proof, () => this.reservationPeer());
	}

	// Preserve the raw audio.mode / video_passthrough route and legacy inference.
	private async dispatchStart(
		client: CerastreamClient,
		params: StartParamsWithAudioMode,
		beforeWrite: StartWriteGate,
	): Promise<unknown> {
		const version = client.hello.schema_version;
		if (supportsAudioMode(version) || supportsVideoPassthrough(version)) {
			return asRawRequestClient(client, "start").rawRequest(
				"start",
				params,
				beforeWrite,
			);
		}
		return client.start(params, beforeWrite);
	}

	// A close that never answers is no more informative than one that rejects —
	// which this path already treats as "proceed" — so bound it and let the stop
	// complete either way rather than stranding the session.
	private async closeWithinDeadline(
		client: CerastreamClient | undefined,
	): Promise<void> {
		if (client === undefined) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const bound = new Promise<void>((resolve) => {
			timer = this.deps.scheduleTimeout(() => {
				this.deps.logger.warn(
					"cerastream: the engine did not close its control socket within the bound; completing the stop anyway",
					{ deadlineMs: ENGINE_CLOSE_DEADLINE_MS },
				);
				resolve();
			}, ENGINE_CLOSE_DEADLINE_MS);
		});
		try {
			await Promise.race([
				Promise.resolve()
					.then(() => closeEngineControl(client))
					.catch((error: unknown) => {
						this.deps.logger.debug(
							"cerastream: control socket already closing",
							{ error },
						);
					}),
				bound,
			]);
		} finally {
			if (timer !== undefined) this.deps.cancelTimeout(timer);
		}
	}

	private async stopOnFreshConnection(
		sessionClient: CerastreamClient | undefined,
		noteRetiring?: () => void,
		facts?: StopFacts,
	): Promise<void> {
		let deadlineExpired = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let stopClient: CerastreamClient | undefined;
		let sessionClose: Promise<void> | undefined;
		const profile = facts?.legacyProfile;
		const original = this.profileOwner;
		if (!profile && sessionClient && !this.legacyStops.has(sessionClient))
			this.legacyStops.set(sessionClient, "opening");
		const request = (async () => {
			const candidate = await this.authorityIo().connect();
			// This socket decides, never a cached decision: an engine that settles its
			// own Stop gets no device-wide one. An old engine's hello settles it locally.
			if (deadlineExpired) {
				await this.closeWithinDeadline(candidate);
				throw new Error("stop_timeout");
			}
			// Own it before negotiation: the request deadline must close even a silent peer.
			stopClient = candidate;
			if (
				profile &&
				original === this.profileOwner &&
				(!candidate.hello.instance_id ||
					candidate.hello.instance_id !== sessionClient?.hello.instance_id)
			)
				delete this.profileOwner;
			if (facts?.senderLoss && facts.cause === "sender_loss") {
				const check = await watchSenderLoss(candidate, facts);
				const refusal = check();
				if (!sessionClient || this.client !== sessionClient)
					throw new StreamStopUnconfirmed("release_unproven");
				if (refusal && facts.cause === "sender_loss") throw refusal;
			} else {
				const authority = await speaksAuthority(candidate).catch(
					() => undefined,
				);
				if (authority !== false) {
					if (!deadlineExpired && authority === true) {
						this.peerAuthority = true;
						if (profile && original === this.profileOwner)
							delete this.profileOwner;
					}
					throw new StreamStopUnconfirmed(
						authority === true
							? "authority_negotiated"
							: "authority_unreadable",
					);
				}
			}
			if (deadlineExpired) throw new Error("stop_timeout");
			// Rollback may have won while this socket was negotiating. Only its
			// actual Idle reply can proceed to the usual post-sweep vacancy read.
			const prior = sessionClient && this.legacyStops.get(sessionClient);
			const outcome = typeof prior === "object" ? await prior : prior;
			if (
				deadlineExpired ||
				(sessionClient && this.legacyStops.get(sessionClient) !== prior) ||
				outcome === "fresh" ||
				outcome === "refused" ||
				outcome === "unknown"
			)
				throw new StreamStopUnconfirmed("release_unproven");
			// A press can join a launch cut, not retarget it. Two missing IDs
			// cannot prove the new socket belongs to the engine that took Start.
			const instance = sessionClient?.hello.instance_id;
			if (
				outcome !== "idle" &&
				(facts?.retireLaunch !== undefined || outcome === "unwritten") &&
				(instance === undefined || instance !== candidate.hello.instance_id)
			)
				throw new StreamStopUnconfirmed("release_unproven");
			const legacy: NonNullable<StopFacts["legacy"]> = {
				instance: outcome === "idle" ? instance : candidate.hello.instance_id,
				settleAdmission: (request, sweep) =>
					this.settleBoundStop(request, sweep, facts),
			};
			if (outcome === "idle") {
				if (facts) facts.legacy = legacy;
				return;
			}
			const submit: StartWriteGate = () => {
				if (deadlineExpired) throw new StreamStopUnconfirmed("stop_timeout");
				if (profile) {
					if (
						facts?.cause !== "operator" &&
						(!original ||
							original !== this.profileOwner ||
							original.epoch !== this.clientEpoch ||
							sessionClient !== this.client ||
							!this.active ||
							!instance ||
							instance !== candidate.hello.instance_id ||
							!profile.current())
					)
						throw new StreamStopUnconfirmed("release_unproven");
					profile.submitted = true;
				}
				if (facts) facts.legacy = legacy;
				if (sessionClient) this.legacyStops.set(sessionClient, "fresh");
				if (facts?.senderLoss) facts.senderLoss.submitted = true;
			};
			let confirmation: Promise<StopResult>;
			if (profile) {
				confirmation = asRawRequestClient(candidate, "stop")
					.rawRequest("stop", undefined, submit)
					.then((reply) => stopResultSchema.parse(reply));
			} else {
				submit();
				confirmation = candidate.stop();
			}
			if (!profile || profile.submitted) {
				if (profile) this.retireSessionObservers();
				sessionClose = this.closeWithinDeadline(sessionClient);
			}
			try {
				const reply = await confirmation;
				if (deadlineExpired) throw new StreamStopUnconfirmed("stop_timeout");
				if (reply.state !== "idle")
					throw new StreamStopUnconfirmed("engine_stop_unknown");
			} catch (error) {
				const attempt = retiringAttempt(error);
				if (attempt === undefined || deadlineExpired) throw error;
				if (timer !== undefined) this.deps.cancelTimeout(timer);
				noteRetiring?.();
				const proof = {
					attempt,
					instance: candidate.hello.instance_id,
				};
				legacy.retirement = proof;
				try {
					await observeLegacyRetirement(this.authorityIo(), proof, candidate);
					legacy.settlement = "released";
				} catch (loss) {
					if (facts !== undefined && loss instanceof StopPeerReplaced)
						facts.replacement = true;
					throw loss;
				}
			}
		})();
		const deadline = new Promise<never>((_resolve, reject) => {
			timer = this.deps.scheduleTimeout(() => {
				deadlineExpired = true;
				reject(new Error("stop_timeout"));
			}, ENGINE_STOP_REQUEST_DEADLINE_MS);
		});

		try {
			await Promise.race([request, deadline]);
		} finally {
			if (timer !== undefined) this.deps.cancelTimeout(timer);
			const closeSession =
				sessionClose ??
				(profile && !profile.submitted
					? undefined
					: this.closeWithinDeadline(sessionClient));
			await Promise.all([
				closeSession,
				stopClient === sessionClient
					? Promise.resolve()
					: this.closeWithinDeadline(stopClient),
			]);
		}
	}

	stop(
		onStopped: () => void,
		onFailed?: (error: unknown) => void,
		noteRetiring?: () => void,
		facts?: StopFacts,
	): boolean {
		if (!this.active) return false;
		const client = this.client;
		// Keep the session and its veto subscription until transport submission.
		const profile = facts?.legacyProfile;
		const release = profile ? undefined : this.retireSessionObservers(facts);
		const operation = (async () => {
			try {
				await this.stopOnFreshConnection(client, noteRetiring, facts);
			} finally {
				release?.();
				if (this.client === client && (!profile || profile.submitted))
					this.client = undefined;
			}
			onStopped();
		})();
		this.interrupt = operation.catch((error: unknown) => {
			if (!profile || profile.submitted) this.handleOpFailure("stop", error);
			onFailed?.(error);
		});
		return true;
	}

	/** The peer speaks lifecycle authority, or a stream bound under it is still settling. */
	authorityPeer(): boolean {
		return this.boundStream !== undefined || this.peerAuthority === true;
	}

	captureProfileOwner(request = true): () => boolean {
		const owner = this.profileOwner;
		if (request) this.profileRequestEpoch = this.clientEpoch;
		return () =>
			owner !== undefined &&
			owner === this.profileOwner &&
			owner.epoch === this.clientEpoch &&
			this.client !== undefined &&
			this.active;
	}

	/** Read only current subscription evidence. A binding survives connection
	 * loss for operator Stop, but cannot authorize automatic cleanup by itself. */
	senderSession() {
		const evidence = this.runtimeEvidence;
		if (
			!this.active ||
			!this.client ||
			evidence?.state !== "streaming" ||
			!evidence.current()
		)
			return;
		return { instance: this.client.hello.instance_id, id: evidence.attemptId };
	}

	/** The stream a Stop admitted now may write to: the one this backend bound. */
	stopTarget(): BoundStream | undefined {
		return this.boundStream;
	}

	getAudioOffActive(): boolean | undefined {
		const session = this.delaySession;
		const launched = pinnedLaunchedAudio();
		if (session?.confirmedStart !== false)
			return launched === undefined ? undefined : launched.asrc === NO_AUDIO_ID;
		const evidence = this.runtimeEvidence;
		if (evidence?.current() !== true || evidence.state !== "streaming")
			return undefined;
		if (session.authority && evidence.attemptId !== this.boundStream?.id)
			return undefined;
		const adopted = session.adoptedAudio;
		return (
			evidence.audioOff ??
			(adopted !== undefined && evidence.attemptId === adopted.attemptId
				? adopted.off
				: undefined)
		);
	}

	/** A person's press joining the running Stop. */
	upgradeBoundStop(): void {
		this.boundFlight?.upgrade();
	}

	/**
	 * Settle a Stop admitted on a peer that speaks lifecycle authority, from the
	 * facts fixed at its press. Undefined for a Stop admitted without it: the
	 * legacy route, whose own socket refuses a device-wide write to such a peer.
	 */
	settleStop(
		request: StopRequest,
		sweep: () => Promise<void>,
	): Promise<void> | undefined {
		const { facts } = request;
		if (facts === undefined) return undefined;
		if (!facts.authority && !request.recoverAdmission) {
			if (!request.requireRelease) return undefined;
			return Promise.reject(new StreamStopUnconfirmed("release_unproven"));
		}
		// Read through the transport that dispatched the legacy Stop.
		if (request.recoverAdmission && facts.legacy?.settleAdmission)
			return facts.legacy.settleAdmission(request, sweep);
		return this.settleBoundStop(request, sweep, facts);
	}

	private settleBoundStop(
		request: StopRequest,
		sweep: () => Promise<void>,
		facts: StopFacts | undefined,
	): Promise<void> | undefined {
		if (facts === undefined) return undefined;
		if (this.boundFlight !== undefined) return this.boundFlight.settled;
		const session = this.client;
		const observeOnly = request.observeOnly === true;
		const release = observeOnly
			? undefined
			: this.retireSessionObservers(facts);
		const target = facts.target;
		const flight = settleBound(
			this.authorityIo(),
			facts,
			observeOnly,
			sweep,
			request,
		);
		const settled: Promise<void> = flight.settled
			.then(
				() => this.endFlight(target, undefined, observeOnly, session),
				(error: unknown) => {
					this.endFlight(target, error, observeOnly, session);
					throw error;
				},
			)
			.finally(() => {
				release?.();
				if (this.boundFlight?.settled === settled) this.boundFlight = undefined;
			});
		this.boundFlight = { settled, upgrade: flight.upgrade };
		return settled;
	}

	/** A Stop reply authorizes the local sweep, not vacancy after it. */
	async verifyLegacyStopAdmission(
		facts: StopFacts,
	): Promise<"confirmed" | "handback"> {
		if (facts.legacy === undefined) return "confirmed";
		let handback = false;
		await this.settleStop(
			{
				facts,
				observeOnly: true,
				recoverAdmission: true,
				noteAdmissionHandback: () => {
					handback = true;
				},
			},
			() => Promise.reject(new StreamStopUnconfirmed("local_cleanup_failed")),
		);
		return handback ? "handback" : "confirmed";
	}

	private endFlight(
		bound: BoundStream | undefined,
		error: unknown,
		observeOnly: boolean,
		session: CerastreamClient | undefined,
	): void {
		const lost = authorityLost(error);
		const over =
			error === undefined || error instanceof StreamReplacedDuringStop || lost;
		// Loss is not a new binding: an explicit retry may reconnect to the
		// original instance. Only release or a confirmed successor retires it.
		if (lost) this.peerAuthority = false;
		if (over && !lost && bound !== undefined && this.boundStream === bound)
			this.boundStream = undefined;
		if (over && observeOnly) this.retireSessionObservers();
		if (over || !observeOnly) this.closeSessionClient(session);
	}

	private authorityIo(): AuthorityIo {
		return {
			ownsTarget: (target) => this.boundStream === target,
			connect: () =>
				this.deps.connect({
					...this.deps.connectOptions,
					autoReconnect: false,
				}),
			schedule: this.deps.scheduleTimeout,
			cancel: this.deps.cancelTimeout,
			warn: (message, meta) => this.deps.logger.warn(message, meta),
		};
	}

	private stopOwnsAttempt(attemptId: string): boolean {
		return this.boundStream?.id === attemptId && this.boundStream.stopWritten;
	}

	private bindStream(
		client: CerastreamClient,
		id: string,
		adopted: boolean,
	): void {
		const instance = client.hello.instance_id;
		this.boundStream =
			instance === undefined
				? undefined
				: {
						...newBoundStream(instance, id, adopted),
						programSession: crypto.randomUUID(),
					};
	}

	private retireSessionObservers(facts?: StopFacts): (() => void) | undefined {
		this.active = false;
		this.clearSessionScopedTelemetry();
		this.clearRecoveredEngineError();
		const subscription = this.subscription;
		this.subscription = undefined;
		// During automatic negotiation this reader may only veto the pending
		// write. It must not publish status or drive another lifecycle transition.
		if (
			this.client &&
			subscription &&
			facts?.senderLoss &&
			facts.cause === "sender_loss"
		) {
			const veto = { client: this.client, loss: facts.senderLoss };
			this.veto = veto;
			return () => {
				if (this.veto === veto) this.veto = undefined;
				subscription.close();
			};
		}
		subscription?.close();
		return undefined;
	}

	private closeSessionClient(client: CerastreamClient | undefined): void {
		if (client !== undefined && this.client === client) this.client = undefined;
		void this.closeWithinDeadline(client);
	}

	async confirmStop(
		noteRetiring?: () => void,
		facts?: StopFacts,
	): Promise<void> {
		const client = this.client;
		const subscription = this.subscription;
		this.delaySession = undefined;
		await this.stopOnFreshConnection(client, noteRetiring, facts);
		if (this.client === client) {
			this.client = undefined;
			this.active = false;
		}
		if (this.subscription === subscription) this.subscription = undefined;
		subscription?.close();
		this.clearSessionScopedTelemetry();
	}

	setBitrate(
		params: BitrateParams,
		mode: "live" | "preference" = this.client === undefined
			? "preference"
			: "live",
	): number | undefined | Promise<number | undefined> {
		const maxBr = validateBitrate(params);
		if (maxBr === undefined) return undefined;

		const config = this.deps.getConfig();
		if (mode === "preference") {
			this.persistBitrate(config, maxBr);
			noteBitratePreferenceWrite(config);
			return maxBr;
		}
		const client = this.client;
		if (client === undefined) return undefined;
		const launch = launchedStreamToken();
		const preference = bitratePreferenceToken(config);
		const current = () =>
			this.client === client && launchedStreamToken() === launch;
		return this.enqueue(
			async () => {
				if (!current()) return undefined;
				let reply: Awaited<ReturnType<CerastreamClient["setBitrate"]>>;
				try {
					reply = await client.setBitrate({ max_bitrate: maxBr });
					this.confirmSchemaSocketContinuity(client);
				} catch (error) {
					this.handleOpFailure("set-bitrate", error, client);
					return undefined;
				}
				if (!current() || reply.bitrate_control === "source-fixed")
					return undefined;

				const applied = reply.applied.max_bitrate;
				followLiveAudio({ max_br: applied });
				if (
					this.deps.getConfig() !== config ||
					bitratePreferenceToken(config) !== preference
				)
					return undefined;
				this.persistBitrate(config, applied);
				return applied;
			},
			"save-bitrate",
			client,
		);
	}

	private persistBitrate(config: RuntimeConfig, maxBr: number): void {
		const previous = config.max_br;
		try {
			config.max_br = maxBr;
			this.deps.saveConfig();
		} catch (err) {
			config.max_br = previous;
			this.deps.logger.error("cerastream: failed to set bitrate", { err });
			throw err;
		}
	}

	reloadConfig(): void {
		const client = this.client;
		if (!client) return;
		const launch = launchedStreamToken();
		const current = () =>
			this.client === client && launchedStreamToken() === launch;
		void this.enqueue(
			async () => {
				if (!current()) return;
				// A queued live bitrate write may have committed since reload was requested.
				const params = this.toReloadParams(
					{ ...this.deps.getConfig(), delay: this.runningDelay },
					client.hello.schema_version,
				);
				const { applied, bitrate_control } = await client.reloadConfig(params);
				this.confirmSchemaSocketContinuity(client);
				if (!current()) return;
				// cerastream applies the encoder ceiling and the failover policy; it
				// echoes balancer and SRT latency unapplied, and `applies` speaks only
				// for the audio backend.
				followLiveAudio({
					...(bitrate_control !== "encoder" ||
					applied.bitrate?.max_bitrate === undefined
						? {}
						: { max_br: applied.bitrate.max_bitrate }),
					...(applied.failover_rate_policy === undefined
						? {}
						: { failover_rate_policy: applied.failover_rate_policy }),
				});
			},
			"reload-config",
			client,
		);
	}

	onError(listener: BackendErrorListener): void {
		this.errorListeners.push(listener);
	}

	getTelemetry(): EngineTelemetry | null {
		return this.telemetry;
	}

	// `active_encode`, `bitrate` and `preview_encoder_realized` all describe a LIVE
	// session — what the engine is encoding, the rate its adaptive controller
	// settled on, and what the preview branch realized. None may outlive the
	// session: a retained `bitrate` renders a stopped stream under a live-looking
	// rate exactly as a retained `active_encode` renders it under a "Live" badge,
	// and a retained realized pair leaves a fallback reason on screen explaining a
	// stream that is no longer running.
	private clearSessionScopedTelemetry(): void {
		this.audioMixInputs = undefined;
		this.launchedSources = undefined;
		this.runtimeEvidence = undefined;
		const previous = this.telemetry;
		if (previous === null) return;
		if (
			previous.active_encode === undefined &&
			previous.bitrate === undefined &&
			previous.preview_encoder_realized === undefined
		)
			return;
		const next = { ...previous };
		delete next.active_encode;
		delete next.bitrate;
		delete next.preview_encoder_realized;
		this.telemetry = next;
		this.deps.bridge.broadcastStatus();
	}

	async reconcileRuntimeState(): Promise<EngineRuntimeState> {
		return this.readRuntimeState();
	}

	private async readRuntimeState(
		successor?: Pick<BoundStream, "instance" | "id">,
	): Promise<EngineRuntimeState> {
		const clientEpoch = this.clientEpoch;
		const session = this.client;
		const priorSubscription = this.subscription;
		const retirePrevious = () => {
			if (!session || session === this.client) return;
			try {
				priorSubscription?.close();
			} catch (error) {
				this.deps.logger.warn(
					"cerastream: old status subscription did not detach",
					{ error },
				);
			}
			void this.closeWithinDeadline(session);
		};
		const target = this.boundStream;
		const liveApply = currentLiveApplyCheck();
		const refusal = this.refusalEvidenceFence;
		// A withheld profile needs a new vacancy read, never the pre-refusal
		// cache. Ordinary refusal and targeted recovery keep their own fences.
		const afterRefusal =
			refusal?.() === true &&
			(target !== undefined ||
				this.profileRequestEpoch !== clientEpoch ||
				!requiresFreshRuntimeObservation());
		const existing = this.runtimeEvidence;
		// After refusal only qualified current-socket legacy Idle can use the cache.
		if (
			existing !== undefined &&
			!requiresFreshRuntimeObservation() &&
			this.client !== undefined &&
			existing.current() &&
			(existing.state !== "streaming" ||
				target === undefined ||
				existing.attemptId === undefined ||
				existing.attemptId === target.id) &&
			(!afterRefusal || (target === undefined && existing.state === "idle"))
		) {
			return existing.state;
		}
		if (afterRefusal && target === undefined) return "unknown";
		const verifyTarget =
			afterRefusal || (!!liveApply && !!target && !successor);

		let client: CerastreamClient | undefined;
		let subscription: Subscription | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let resampleTimer: ReturnType<typeof setTimeout> | undefined;
		let acceptingEvents = true;
		let adopted = false;
		const probeEpoch = ++this.probeEpoch;
		let adoptedEpoch = clientEpoch;
		const ownsSession = () =>
			client !== undefined &&
			this.client === client &&
			this.clientEpoch === adoptedEpoch;
		const observationOwner = currentRuntimeObservationOwner();
		const uncertainStatus = currentRuntimeObservationUncertainty();
		const occupied = currentRuntimeOccupancy();
		const ownsProbe = () =>
			observationOwner() &&
			this.probeEpoch === probeEpoch &&
			this.clientEpoch === clientEpoch &&
			(!liveApply || this.boundStream === target) &&
			(!afterRefusal ||
				(this.refusalEvidenceFence === refusal && refusal?.() === true));
		const schemaAttempt = beginEngineSchemaObservation();
		try {
			client = await this.deps.connect({
				...this.deps.connectOptions,
				autoReconnect: false,
				requestTimeoutMs: ENGINE_STATE_RECONCILE_TIMEOUT,
			});
			if (!ownsProbe()) {
				await client.close();
				return "unknown";
			}
			// A later failed capability read or subscription cannot undo a
			// contradiction already witnessed by the current probe.
			if (
				!this.boundFlight &&
				client.hello.instance_id !== session?.hello.instance_id
			)
				delete this.profileOwner;
			recordEngineSchemaSocket(client, schemaAttempt, this.deps.logger);
			const capabilities = await client.getCapabilities();
			if (!ownsProbe()) {
				await client.close();
				return "unknown";
			}
			const authority =
				capabilities.features?.includes(LIFECYCLE_AUTHORITY_FEATURE) === true;
			if (!this.boundFlight && authority) delete this.profileOwner;
			const instance = client.hello.instance_id;
			if (
				((verifyTarget || successor) && (!authority || !instance)) ||
				(afterRefusal && instance !== target?.instance) ||
				(successor && instance !== successor.instance)
			) {
				await client.close();
				return "unknown";
			}
			const sameEngine = instance === target?.instance;
			const targetOnly = afterRefusal || liveApply === "bound";
			const targetEvidence = (
				status: Extract<EventParams, { type: "status" }>,
			) => {
				if (
					status.vacant === true &&
					status.state === "idle" &&
					!status.streaming
				)
					return "vacant";
				const same = sameEngine && status.stream_id === target?.id;
				const quarantined = quarantineTarget(instance, status);
				if (quarantined) {
					if (same && target) return target;
					// A replacement cannot speak for X. A distinct current Y
					// can establish its own quarantine without first going live.
					if (!targetOnly && quarantined.id !== target?.id) return quarantined;
				}
				if (
					!status.stream_id ||
					status.vacant !== false ||
					status.state !== "streaming" ||
					!status.streaming ||
					status.snapshot !== true ||
					status.capture_transition_active === true ||
					status.active_encode?.pipeline_playing !== true
				)
					return "unknown";
				// A superseded Stop ticket cannot be revived, even if its ID returns.
				if (same && (!liveApply || !target?.superseded)) return "streaming";
				return targetOnly ? "unknown" : "rebind";
			};
			const peerAuthority = authority && client.hello.instance_id !== undefined;
			const peerPictureShape =
				capabilities.features?.includes(PICTURE_SHAPE_FEATURE) === true;
			// The first status subscription fixes this socket's mode.
			const snapshot = capabilities.features?.includes(STATUS_SNAPSHOT_FEATURE);
			let latestStatus: StatusEvent | undefined;
			let adoptionId: string | undefined;
			let statusSeq = -1;
			// What this read says about the stream it ends on, in the order received.
			let received: EventParams[] = [];
			let receivedId: string | undefined;
			const observed = Promise.withResolvers<void>();
			const observe = (event: EventParams): void => {
				if (adopted) {
					if (ownsSession()) {
						if (this.active && event.type === "status")
							this.confirmSchemaSocketContinuity(probeClient);
						this.handleEvent(event, ownsSession);
					}
					return;
				}
				if (!acceptingEvents || !ownsProbe()) return;
				// A cut or a change can follow the sampled status in the same socket
				// read, before the continuation makes this subscription permanent.
				if (event.type !== "status") {
					received.push(event);
					return;
				}
				adoptionId =
					event.seq > statusSeq
						? adoptionStreamId(event, adoptionId)
						: undefined;
				statusSeq = Math.max(statusSeq, event.seq);
				if (
					authority &&
					this.boundStream === target &&
					probeClient.hello.instance_id === target?.instance
				)
					noteBoundStreamOwner(target, event);
				// Only the final status can publish, but every occupied frame can
				// disprove continuity, including on a peer without targeted Stop.
				const id = event.stream_id ?? event.attempt_id;
				if (!this.boundFlight && endsProfileRun(event, this.profileOwner?.id))
					delete this.profileOwner;
				if (id !== undefined && (event.streaming || event.vacant === false))
					occupied?.({ instance: probeClient.hello.instance_id, id });
				const streaming =
					classifyRuntimeState(event.state, event.streaming) === "streaming";
				// Another stream's events say nothing about this one. A full status
				// replaces the earlier ones, never the changes and cuts among them.
				if (!streaming || (id && receivedId && id !== receivedId))
					received = [];
				else if (event.active_encode)
					received = received.filter(({ type }) => type !== "status");
				receivedId = streaming ? (id ?? receivedId) : undefined;
				if (streaming) received.push(event);
				// A later frame in the same read can withdraw the first proof.
				latestStatus = event;
				if (verifyTarget && targetEvidence(event) === "unknown") return;
				// A socket read can deliver several frames before the waiter resumes.
				// The temporary subscription observes; only settlement can publish.
				observed.resolve();
			};
			const authorityStatus = {
				topics: ["status"],
				snapshot: true,
				authority: true,
			} satisfies Parameters<CerastreamClient["subscribeEvents"]>[0];
			const probeClient = client;
			const statusEvidenceAttempt = beginEngineSchemaObservation();
			const releaseProfile = () => {
				delete this.profileOwner;
				this.withdrawLaunchedSources();
			};
			const ask = () => probeClient.subscribeEvents(authorityStatus, observe);
			subscription = await (verifyTarget
				? ask()
				: client.subscribeEvents(
						{
							topics: ["status", "config-change", "switch"],
							...(snapshot ? { snapshot: true } : {}),
						},
						observe,
						{
							onDisconnect: (error) => {
								this.disconnected.add(probeClient);
								if (adopted && ownsSession()) releaseProfile();
								if (
									(adopted && ownsSession() && this.active) ||
									(!adopted && acceptingEvents && ownsProbe())
								)
									noteEngineSchemaLoss(probeClient, error);
							},
						},
					));
			if (!ownsProbe()) {
				subscription.close();
				await client.close();
				return "unknown";
			}
			timer = this.deps.scheduleTimeout(() => {
				acceptingEvents = false;
				observed.resolve();
			}, ENGINE_STATE_RECONCILE_TIMEOUT);
			// A producing sample can change without an authority edge. Same-mode
			// subscribe asks for a new sampled cut on this one read-only connection.
			const resample = () => {
				resampleTimer = this.deps.scheduleTimeout(() => {
					if (!acceptingEvents || !ownsProbe()) return;
					subscription?.close();
					void ask().then(
						(next) => {
							if (!acceptingEvents || !ownsProbe()) next.close();
							else {
								subscription = next;
								resample();
							}
						},
						() => observed.resolve(),
					);
				}, ENGINE_STATE_RECONCILE_TIMEOUT / 5);
			};
			if (verifyTarget) resample();
			await observed.promise;
			acceptingEvents = false;
			const status = latestStatus;
			if (verifyTarget) {
				// Authority is read-only. A successor needs its own ordinary
				// subscription, not a release wait or a live vote for the old stream.
				await client.close();
				if (!ownsProbe() || status === undefined) return "unknown";
				const evidence = targetEvidence(status);
				if (typeof evidence !== "string") {
					if (!this.boundFlight) {
						uncertainStatus();
						reportRuntimeQuarantine(evidence);
					}
					return "unknown";
				}
				switch (evidence) {
					case "vacant":
						if (!liveApply) return "unknown";
						if (!sameEngine) this.boundStream = undefined;
						return "idle";
					case "rebind":
						if (!instance || !status.stream_id) return "unknown";
						return this.readRuntimeState({ instance, id: status.stream_id });
					case "unknown":
						return "unknown";
					case "streaming":
						break;
				}
				this.refusalEvidenceFence = undefined;
				this.runtimeEvidence = {
					state: "streaming",
					pipelinePlaying: true,
					attemptId: status.stream_id,
					audioOff: audioOffFromStatus(status.audio_launch),
					current: () =>
						this.clientEpoch === clientEpoch &&
						this.client === session &&
						this.boundStream === target,
				};
				return "streaming";
			}
			const classified =
				status === undefined
					? "unknown"
					: classifyRuntimeState(status.state, status.streaming);
			// On an authority peer only a vacant frame is Idle evidence.
			const runtimeState =
				authority && classified === "idle" && status?.vacant !== true
					? "unknown"
					: classified;
			if (ownsProbe() && status !== undefined && runtimeState === "unknown")
				uncertainStatus();
			// A Stop settling a binding keeps it: a probe never adopts over it.
			const settling = this.boundFlight !== undefined;
			if (
				ownsProbe() &&
				!settling &&
				authority &&
				status?.state === "stopping"
			) {
				const instance = client.hello.instance_id;
				const quarantined =
					quarantineTarget(instance, status) ??
					(await this.readQuarantinedOwner(instance));
				if (quarantined !== undefined && ownsProbe()) {
					uncertainStatus();
					reportRuntimeQuarantine(quarantined);
					subscription?.close();
					await client.close();
					return "unknown";
				}
			}
			// Y may have entered quarantine between the producing sample and
			// this subscription. Check that above before rejecting a non-live Y.
			if (
				successor &&
				(!status ||
					adoptionId !== successor.id ||
					!matchesSenderFrame(status, successor) ||
					status.active_encode?.pipeline_playing === false)
			) {
				subscription.close();
				await client.close();
				return "unknown";
			}
			if (
				ownsProbe() &&
				!settling &&
				status !== undefined &&
				runtimeState === "streaming"
			) {
				beginCapabilitiesEpoch();
				confirmEngineSchemaSession(
					client,
					statusEvidenceAttempt,
					this.deps.logger,
				);
				this.peerAuthority = peerAuthority;
				this.pictureShape = peerPictureShape;
				const { features, platform, sources, encoder, encoders } = capabilities;
				this.programCaps = { features, platform, sources, encoder, encoders };
				this.client = client;
				this.videoSwitch = { pending: 0, statusSeq: -1 };
				adoptedEpoch = ++this.clientEpoch;
				const attemptId = status.stream_id ?? status.attempt_id;
				if (authority) delete this.profileOwner;
				else if (
					this.profileOwner?.epoch === clientEpoch &&
					client.hello.instance_id &&
					client.hello.instance_id === session?.hello.instance_id &&
					this.profileOwner.id === attemptId
				) {
					// Rotate the socket, not the owner, for an uninterrupted identified run.
					this.profileOwner.epoch = adoptedEpoch;
				} else this.profileOwner = { epoch: adoptedEpoch, id: attemptId };
				let marker = readArmedStreamMarker();
				if (
					successor &&
					target &&
					(!sameEngine || successor.id !== target.id)
				) {
					// A later layout edit or receipt must not follow the previous launch.
					this.clearSessionScopedTelemetry();
					if (pinnedLaunchedAudio()?.engineAttemptId === target.id)
						pinLaunchedAudio(undefined);
					if (marker?.engineAttemptId === target.id) {
						clearArmedStreamMarker();
						marker = undefined;
					}
				}
				const launched = pinnedLaunchedAudio();
				const matched =
					attemptId === undefined
						? undefined
						: launched?.engineAttemptId === attemptId
							? launched
							: marker?.engineAttemptId === attemptId &&
									marker.bootId === defaultArmedStreamMarkerDeps.readBootId()
								? marker.config
								: undefined;
				this.delaySession = {
					epoch: adoptedEpoch,
					authority,
					confirmedStart: false,
					...(matched === undefined || attemptId === undefined
						? {}
						: {
								adoptedAudio: { attemptId, off: matched.asrc === NO_AUDIO_ID },
							}),
				};
				this.subscription = subscription;
				this.active = true;
				this.runningDelay = (
					launched ??
					marker?.config ??
					this.deps.getConfig()
				).delay;
				adopted = true;
				retirePrevious();
				// An idle preview or another stream's pick is not evidence for
				// an adopted run. Rotating the same live socket keeps its follow.
				if (!sameEngine || !attemptId || target?.id !== attemptId) {
					this.launchedSources = undefined;
					this.audioMixInputs = undefined;
					setResolvedAsrcFromStart(null, null);
				}
				this.boundStream = undefined;
				if (authority && adoptionId !== undefined) {
					this.bindStream(client, adoptionId, true);
				}
				this.receiptStream = capabilities.features?.includes(
					CHANGE_RECEIPT_FEATURE,
				)
					? (this.boundStream ?? null)
					: undefined;
				reportRuntimeAdoption(this.boundStream, {
					instance: client.hello.instance_id,
					id: attemptId,
				});
				// As if they had arrived one read later: a cut or a change ends what
				// the status before it proved, and only the one after it proves it again.
				for (const event of received) this.handleEvent(event, ownsSession);
				if (this.disconnected.has(client)) releaseProfile();
				return runtimeState;
			}
			subscription?.close();
			await client.close();
			if (!ownsProbe()) return "unknown";
			if (!settling && !this.boundFlight && status !== undefined) {
				if (runtimeState === "idle") {
					this.peerAuthority = peerAuthority;
					this.pictureShape = peerPictureShape;
					this.clientEpoch++;
					this.active = false;
					this.subscription = undefined;
					this.client = undefined;
					this.boundStream = undefined;
					this.receiptStream = undefined;
					this.delaySession = undefined;
					retirePrevious();
					this.clearSessionScopedTelemetry();
				} else if (
					authority &&
					status.stream_id !== undefined &&
					(this.boundStream?.id !== status.stream_id ||
						this.boundStream.instance !== client.hello.instance_id)
				) {
					this.bindStream(client, status.stream_id, true);
				}
			}
			return runtimeState;
		} catch (error) {
			acceptingEvents = false;
			if (ownsProbe()) noteEngineSchemaLoss(client ?? schemaAttempt, error);
			reportEngineControlLoss(error, {
				site: "runtime-state",
				current: ownsProbe,
			});
			subscription?.close();
			await client?.close();
			this.deps.logger.debug("cerastream: runtime-state query unresolved", {
				error,
			});
			return "unknown";
		} finally {
			if (timer !== undefined) this.deps.cancelTimeout(timer);
			if (resampleTimer !== undefined) this.deps.cancelTimeout(resampleTimer);
		}
	}

	private async readQuarantinedOwner(
		instance: string | undefined,
	): Promise<BoundStream | undefined> {
		if (instance === undefined) return;
		const observed = Promise.withResolvers<BoundStream | undefined>();
		const timeout = this.deps.scheduleTimeout(
			() => observed.resolve(undefined),
			ENGINE_STATE_RECONCILE_TIMEOUT,
		);
		let client: CerastreamClient | undefined;
		let subscription: Subscription | undefined;
		try {
			client = await this.deps.connect({
				...this.deps.connectOptions,
				autoReconnect: false,
				requestTimeoutMs: ENGINE_STATE_RECONCILE_TIMEOUT,
			});
			if (
				client.hello.instance_id !== instance ||
				!(await speaksAuthority(client))
			)
				return;
			subscription = await client.subscribeEvents(
				{ topics: ["status"], snapshot: true, authority: true },
				(frame) => {
					if (frame.type === "status" && frame.snapshot === true)
						observed.resolve(quarantineTarget(instance, frame));
				},
				{ onDisconnect: () => observed.resolve(undefined) },
			);
			return await observed.promise;
		} catch {
			return undefined;
		} finally {
			this.deps.cancelTimeout(timeout);
			subscription?.close();
			await client?.close().catch(() => undefined);
		}
	}

	/**
	 * Connect, run the `hello` handshake, and disconnect — a cheap startup probe
	 * of engine compatibility independent of any stream. The engine is a
	 * systemd-owned service, so `close()` only drops our connection; it never
	 * spawns or stops the engine. A protocol-major mismatch surfaces here as
	 * `protocol_incompatible` instead of waiting for the first stream to fail.
	 */
	async probeEngine(transportOnly = false): Promise<EngineProbe> {
		let client: CerastreamClient | undefined;
		const schemaAttempt = beginEngineSchemaObservation();
		try {
			client = await this.deps.connect(this.deps.connectOptions);
			const hello = client.hello;
			observeEngineHello(this.deps.logger, hello, schemaAttempt);
			return {
				status: "compatible",
				protocol: hello.protocol,
				engineVersion: hello.engine_version,
				schemaVersion: hello.schema_version,
			};
		} catch (err) {
			const probe: EngineProbe =
				transportOnly && !isEngineControlLoss(err)
					? { status: "error", detail: probeErrorMessage(err) }
					: classifyEngineProbeError(err);
			// Only a probe that found no engine re-arms the skew warning; an
			// inconclusive one (the monitor treats it as reachable) keeps it.
			if (probe.status === "unreachable")
				noteEngineSchemaLoss(client ?? schemaAttempt, err);
			return probe;
		} finally {
			try {
				await client?.close();
			} catch {
				// Best-effort disconnect of a probe connection; never respawns the engine.
			}
		}
	}

	// ---- additive cerastream-only RPC passthroughs (NOT on the frozen seam) ----

	async switchInput(params: SwitchInputParams): Promise<SwitchInputResult> {
		const session = this.videoSwitch;
		const previous = session.target;
		session.pending++;
		if (this.runtimeEvidence) this.runtimeEvidence.program = undefined;
		try {
			const result = await this.withSessionClient("switch-input", (client) =>
				client.switchInput(params),
			);
			// A later writer can replace our choice before the gap measurement
			// finishes. Its Switch is authoritative, not our delayed reply.
			if (
				this.active &&
				this.videoSwitch === session &&
				session.target === previous
			)
				this.noteVideoSwitch(result);
			return result;
		} finally {
			session.pending--;
		}
	}

	private noteVideoSwitch(target: SwitchInputResult): void {
		if (this.boundStream) this.videoSwitch.target = target;
		if (this.runtimeEvidence) this.runtimeEvidence.program = undefined;
		this.telemetry = { ...this.telemetry, active_input: target.active_input };
		delete this.telemetry.active_encode;
		this.deps.bridge.broadcastStatus();
	}

	async listDevices(params?: ListDevicesParams): Promise<ListDevicesResult> {
		return this.withSessionClient("list-devices", (client) =>
			client.listDevices(params),
		);
	}

	async listSwitchTargets(): Promise<ListSwitchTargetsResult | undefined> {
		try {
			return await this.withSessionClient("list-switch-targets", (client) =>
				client.listSwitchTargets(),
			);
		} catch (error) {
			if (error instanceof CerastreamRpcError && error.code === -32601)
				return undefined;
			throw error;
		}
	}

	/** Refresh unknown clear authorization through the current session client only. */
	async refreshCapabilities(): Promise<void> {
		const client = this.client;
		if (client === undefined || getCurrentCapabilities() !== undefined) return;
		await refreshCapabilitiesFromClient(
			client,
			(error) => this.noteConnectionLoss(client, error, "get-capabilities"),
			() => this.confirmSchemaSocketContinuity(client),
		);
	}

	/** A live shape change can reach the engine running this stream. */
	takesPictureShape(): boolean {
		return this.pictureShape === true;
	}

	/** Proof from the last full status. Its age ends it, not a frame without an encode. */
	liveProgram() {
		const bound = this.boundStream;
		const evidence = this.runtimeEvidence;
		if (!this.programCaps) return;
		const encode =
			this.active &&
			bound !== undefined &&
			!bound.superseded &&
			this.subscription?.result.subscribed.includes("switch") &&
			this.client?.hello.instance_id === bound.instance &&
			!this.disconnected.has(this.client) &&
			evidence?.attemptId === bound.id &&
			evidence.state === "streaming" &&
			evidence.current() &&
			evidence.program &&
			performance.now() - evidence.program.at <= FRAMES_FRESHNESS_MS
				? evidence.program.encode
				: undefined;
		return {
			caps: this.programCaps,
			encode,
			...(bound && bound === this.trialPicture && { isTrialPicture: true }),
			...(encode &&
				bound &&
				this.programCaps.features?.includes(LIVE_PROGRAM_OUTPUT_FEATURE) && {
					sessionId: bound.programSession,
				}),
		};
	}

	requiresChangeReceipt(): boolean {
		return this.receiptStream !== undefined;
	}

	changeReceiptKey(attemptId: string): ChangeReceiptKey | undefined {
		const bound = this.boundStream;
		if (bound === undefined || bound !== this.receiptStream) return undefined;
		return {
			instance_id: bound.instance,
			stream_id: bound.id,
			attempt_id: attemptId,
		};
	}

	async changeConfig(
		params: ChangeConfigParams,
		clearComposition = false,
		attemptId?: string,
		/** False once CeraUI gave the attempt up; checked right before the write. */
		current?: () => boolean,
		dispatchReceipt?: (key: ChangeReceiptKey) => void,
	): Promise<(ChangeConfigResult & { legacyReply?: true }) | undefined> {
		const bound = this.boundStream;
		const receipt =
			dispatchReceipt === undefined || attemptId === undefined
				? undefined
				: this.changeReceiptKey(attemptId);
		if ((dispatchReceipt || this.requiresChangeReceipt()) && !receipt)
			throw new CerastreamConnectionError(
				"prepared Apply lost its stream binding",
				undefined,
				"lost",
			);
		const session = this.client;
		const epoch = this.clientEpoch;
		const ownsSession = () =>
			this.client === session &&
			this.clientEpoch === epoch &&
			this.boundStream === bound;
		// Preserve composition-only raw dispatch; nullable capture selectors need client validation.
		const send = async (
			client: CerastreamClient,
			sent: ChangeConfigParams,
		): Promise<ChangeConfigResult> => {
			const beforeDispatch = this.runtimeEvidence;
			if (beforeDispatch && ownsSession()) beforeDispatch.program = undefined;
			try {
				if (
					!clearComposition ||
					sent.input_mode === null ||
					sent.input_id === null
				)
					return await client.changeConfig(
						clearComposition ? { ...sent, composition: null } : sent,
					);
				return changeConfigResultSchema.parse(
					await asRawRequestClient(client, "change-config").rawRequest(
						"change-config",
						{ ...sent, composition: null },
					),
				);
			} catch (error) {
				// Invalidate the refused request's evidence before handing it back,
				// not a replacement session or a timed-out attempt.
				if (
					error instanceof CerastreamRpcError &&
					error.dataCode === "cerastream.state.not_streaming" &&
					current?.() !== false &&
					ownsSession()
				) {
					const observed = this.runtimeEvidence;
					// Status can be delivered before the reply's rejection resumes.
					// Keep only a new legacy Idle witnessed on this session.
					if (
						bound !== undefined ||
						client !== session ||
						this.authorityPeer() ||
						observed === beforeDispatch ||
						observed?.state !== "idle" ||
						!observed.current()
					) {
						this.runtimeEvidence = undefined;
					}
					this.refusalEvidenceFence = ownsSession;
					if (!bound) delete this.profileOwner;
				}
				throw error;
			}
		};
		if (bound === undefined)
			return this.withSessionClient("change-config", async (client) => {
				const result = await send(client, params);
				if (result.phase === "applying") return undefined;
				if (!this.authorityPeer()) {
					this.deps.onConfigChangePhase?.(
						{
							attemptId: result.attempt_id,
							phase: result.phase,
							...(result.reason === undefined ? {} : { reason: result.reason }),
							legacyEpoch: epoch,
						},
						ownsSession,
					);
				}
				return { ...result, legacyReply: true };
			});
		// A change to a stream bound under lifecycle authority names that stream and
		// its attempt, and is answered on its own connection bounded by the change's
		// own deadline: neither the SDK's default request timer nor a Stop that
		// closes the session socket ends its receipt.
		const client = await this.deps.connect({
			...this.deps.connectOptions,
			autoReconnect: false,
			requestTimeoutMs:
				RECONFIGURE_DEADLINE_MS +
				(params.picture_shape === "match-feed"
					? PICTURE_MEASURE_ALLOWANCE_MS
					: 0),
		});
		try {
			if (client.hello.instance_id !== bound.instance)
				throw new CerastreamConnectionError(
					"engine instance changed",
					undefined,
					"lost",
				);
			// Opening this connection can outlast the change's own deadline.
			if (current?.() === false) throw new Error("change_attempt_abandoned");
			if (receipt !== undefined) {
				if (!ownsSession() || this.receiptStream !== bound)
					throw new CerastreamConnectionError(
						"Apply binding changed",
						undefined,
						"lost",
					);
				dispatchReceipt?.(receipt);
			}
			const result = await send(client, {
				...params,
				stream_id: bound.id,
				...(attemptId === undefined ? {} : { attempt_id: attemptId }),
				...(receipt === undefined ? {} : { receipt: true }),
			});
			// JSON-RPC's exchange ID is not the nested producer transaction ID.
			if (result.attempt_id !== attemptId || result.phase === "applying")
				return undefined;
			return result;
		} finally {
			void this.closeWithinDeadline(client);
		}
	}

	/**
	 * Device snapshot for the device registry (Todo 17). Returns the engine's
	 * `list-devices` result ONLY while a control client is live (a stream session
	 * holds the connection); returns `null` when idle so the registry falls back
	 * to its local v4l2 scan. Never opens a connection of its own — no per-poll
	 * connect churn — and never throws (a failed call degrades to `null`).
	 */
	async listDevicesIfActive(): Promise<ListDevicesResult | null> {
		const client = this.client;
		if (!client) return null;
		try {
			const devices = await client.listDevices();
			this.confirmSchemaSocketContinuity(client);
			return devices;
		} catch (err) {
			this.deps.logger.debug("cerastream: registry listDevices failed", {
				err,
			});
			// `devices.ts` re-polls this every couple of seconds for the whole
			// session, so it is the first call to touch a dead control connection —
			// which makes detection proactive with no watchdog timer to mis-fire.
			this.noteConnectionLoss(client, err, "list-devices-poll");
			return null;
		}
	}

	// `switch-audio` is an additive Phase-1.5 method kept OUT of the binding's
	// frozen V1 `requestSchemas`, so the typed client exposes no `switchAudio()`.
	// Dispatch it through the client's raw JSON-RPC primitive, validating both
	// ends with the bindings' exported schemas so the call stays contract-safe.
	async switchAudio(params: SwitchAudioParams): Promise<SwitchAudioResult> {
		const parsed = switchAudioParamsSchema.parse(params);
		const client = this.client;
		const raw = await this.withSessionClient("switch-audio", (client) =>
			asRawRequestClient(client, "switch-audio").rawRequest(
				"switch-audio",
				parsed,
			),
		);
		const result = switchAudioResultSchema.parse(raw);
		if (this.client === client) {
			this.withdrawLaunchedSources();
			followLiveAudio({
				audio_silenced: result.active_audio_input === AUDIO_SILENCE_LEG_ID,
				auto_audio: undefined,
			});
			setResolvedAsrcFromStart(null, null);
		}
		return result;
	}

	private withdrawLaunchedSources(): void {
		if (!this.launchedSources) return;
		this.launchedSources = undefined;
		this.deps.bridge.broadcastStatus();
	}

	getLaunchedAudioSources() {
		return this.active &&
			this.client &&
			!this.boundStream?.superseded &&
			this.telemetry?.streaming !== false
			? this.launchedSources
			: undefined;
	}

	getAudioMixInputs(): readonly RunningMixInput[] | undefined {
		return this.active && this.client && this.telemetry?.streaming !== false
			? this.audioMixInputs
			: undefined;
	}

	async setAudioMix(params: SetAudioMixParams): Promise<SetAudioMixResult> {
		const inputs = this.audioMixInputs;
		const result = await this.withSessionClient("set-audio-mix", (client) =>
			client.setAudioMix(params),
		);
		if (inputs !== undefined && this.audioMixInputs === inputs) {
			for (const applied of result.inputs) {
				const input = inputs.find(
					(input) => input.input_id === applied.input_id,
				);
				if (input) Object.assign(input, applied);
			}
			followLiveAudio({
				audio_inputs: inputs.map(
					({ id, tracks, gain_db = 0, mute = false, delay_ms = 0 }) => ({
						id,
						tracks,
						gain_db,
						mute,
						delay_ms,
					}),
				),
			});
		}
		return result;
	}

	/**
	 * Apply a live audio delay and answer what the engine applied to the running
	 * stream. An unsigned reply may be an echo from a peer without a graph.
	 * Only the signed applied value from the still-owned scoped graph counts.
	 */
	async reloadAudioDelay(
		delayMs: number,
		ownsLifecycle: () => boolean = () => true,
	): Promise<{ delay_ms: number } | { error: ReloadAudioDelayError }> {
		const client = this.client;
		const session = this.delaySession;
		const bound = this.boundStream;
		const launch = launchedStreamToken();
		const current = () =>
			ownsLifecycle() &&
			this.active &&
			this.boundFlight === undefined &&
			this.delaySession === session &&
			this.client === client &&
			this.boundStream === bound &&
			launchedStreamToken() === launch;
		// A binding must agree with what this session's own peer negotiated.
		if (
			client === undefined ||
			session?.epoch !== this.clientEpoch ||
			session.authority !== (bound !== undefined) ||
			!current()
		)
			return { error: RELOAD_AUDIO_DELAY_ERRORS.RELOAD_FAILED };
		if (bound === undefined) {
			if (delayMs < 0) {
				this.deps.logger.info(
					"cerastream: engine applies no negative live audio delay; nothing sent",
					{ requested: delayMs },
				);
				return { error: RELOAD_AUDIO_DELAY_ERRORS.NEGATIVE_NEXT_START_ONLY };
			}
			return { error: RELOAD_AUDIO_DELAY_ERRORS.LIVE_NEXT_START_ONLY };
		}
		const reply = await this.reloadScopedAudioDelay({
			bound,
			delayMs,
			current,
		});
		const applied =
			reply?.live === "applied"
				? reply.applied.audio?.delay_ms_signed
				: undefined;
		if (applied === undefined || !current())
			return { error: RELOAD_AUDIO_DELAY_ERRORS.RELOAD_FAILED };
		this.runningDelay = applied;
		followLiveAudio({ delay: applied });
		return { delay_ms: applied };
	}

	private async reloadScopedAudioDelay(target: {
		readonly bound: BoundStream;
		readonly delayMs: number;
		readonly current: () => boolean;
	}) {
		const client = await this.deps.connect({
			...this.deps.connectOptions,
			autoReconnect: false,
			requestTimeoutMs: ENGINE_STATE_RECONCILE_TIMEOUT,
		});
		try {
			if (
				client.hello.instance_id !== target.bound.instance ||
				!target.current()
			)
				return undefined;
			return await reloadAfterPlaybackProof(
				client,
				{ streamId: target.bound.id, delayMs: target.delayMs },
				target.current,
			);
		} finally {
			await client.close();
		}
	}

	/** Test seam: resolve once every queued IPC op has settled. */
	async settle(): Promise<void> {
		await Promise.all([this.queue, this.interrupt]);
	}

	/** Bridge one engine event onto notifications / telemetry / status. */
	handleEvent(event: EventParams, current: () => boolean = () => true): void {
		if (this.veto && this.veto.client === this.client) {
			const { loss } = this.veto;
			if (
				current() &&
				!loss.submitted &&
				event.type === "status" &&
				!matchesSenderFrame(event, loss.session)
			)
				loss.revoked = true;
			return;
		}
		switch (event.type) {
			case "error":
				this.handleErrorEvent(event);
				break;
			case "srt-stats":
				this.telemetry = {
					...this.telemetry,
					srt: {
						rtt_ms: event.rtt_ms,
						send_buffer: event.send_buffer,
						pkt_loss: event.pkt_loss,
					},
				};
				this.deps.bridge.broadcastStatus();
				break;
			case "bitrate":
				this.telemetry = {
					...this.telemetry,
					bitrate: { current: event.current_bitrate, max: event.max_bitrate },
				};
				this.deps.bridge.broadcastStatus();
				break;
			case "status": {
				if (
					this.launchedSources &&
					current() &&
					endsProfileRun(event, this.boundStream?.id ?? this.profileOwner?.id)
				)
					this.launchedSources = undefined;
				// Revoke synchronously, before the async lifecycle bridge. A later
				// heartbeat cannot revive an ended or superseded profile owner.
				if (
					this.profileOwner &&
					current() &&
					endsProfileRun(event, this.profileOwner.id)
				)
					delete this.profileOwner;
				const classified = classifyRuntimeState(event.state, event.streaming);
				const authority = this.authorityPeer();
				if (authority && current())
					noteBoundStreamOwner(this.boundStream, event);
				const previous = this.runtimeEvidence;
				const legacyUnproven =
					!authority &&
					this.refusalEvidenceFence?.() === true &&
					classified !== "idle";
				// A cached lifecycle snapshot is not an encode sample. A bare frame
				// does not renew positive proof or erase a recent explicit refusal.
				const pipelinePlaying =
					(event.snapshot === true
						? undefined
						: event.active_encode?.pipeline_playing) ??
					(event.streaming &&
					previous?.current() &&
					previous.pipelinePlaying === false
						? false
						: undefined);
				const switching = this.videoSwitch;
				const target = switching.target;
				const fresh = event.seq > switching.statusSeq;
				switching.statusSeq = Math.max(switching.statusSeq, event.seq);
				const attemptId = event.stream_id ?? event.attempt_id;
				// On an authority peer an ordinary Idle (EOS) is not evidence the device is free.
				const state =
					legacyUnproven ||
					(authority && classified === "idle" && event.vacant !== true)
						? "unknown"
						: classified;
				const coherent =
					fresh &&
					event.vacant !== true &&
					// Ordinary heartbeats carry the scoped Start attempt only.
					// liveProgram requires its exact match to the bound stream.
					(!event.stream_id ||
						!event.attempt_id ||
						event.stream_id === event.attempt_id);
				// An absent field is unknown, not a loss: a buffering edge names the
				// stream but neither its encode nor its audio. Keep what this run last
				// reported, at its original age.
				const kept =
					coherent &&
					state === "streaming" &&
					event.snapshot !== true &&
					attemptId !== undefined &&
					previous?.current() === true &&
					previous.attemptId === attemptId
						? previous
						: undefined;
				const sample = event.active_encode;
				const program = sample
					? pipelinePlaying === true &&
						(!target || confirmsVideoCut(sample, target.active_input))
						? { encode: sample, at: performance.now() }
						: undefined
					: kept?.program;
				this.runtimeEvidence = {
					state,
					pipelinePlaying,
					program:
						coherent &&
						!switching.pending &&
						!event.capture_transition_active &&
						(!event.active_input ||
							event.active_input === program?.encode.active_input)
							? program
							: undefined,
					attemptId,
					audioOff:
						event.audio_launch === undefined
							? kept?.audioOff
							: audioOffFromStatus(event.audio_launch),
					current,
				};
				if (
					target &&
					this.runtimeEvidence.program &&
					this.runtimeEvidence.state === "streaming" &&
					attemptId === this.boundStream?.id &&
					current()
				)
					delete switching.target;
				if (!legacyUnproven) this.deps.onEngineStatus?.(event, current);
				const capture = event.active_encode?.capture;
				if (engineAdvertises("capture-standby")) {
					void import("./capture-resilience.ts").then(
						({ noteCaptureStatus }) => {
							if (current())
								noteCaptureStatus(
									capture,
									event.state !== "idle",
									event.active_encode?.active_input,
								);
						},
					);
				}
				// setConfig persists the policy without a transaction. The next engine
				// heartbeat is the read-side commit point for a live, feature-gated reload.
				if (
					event.streaming &&
					engineAdvertises("failover-rate-policy") &&
					capture !== undefined
				) {
					const selected = this.deps.getConfig().failover_rate_policy;
					if (selected === capture.failover_rate_policy)
						this.lastPolicyReloadRequested = undefined;
					else if (
						selected !== undefined &&
						selected !== this.lastPolicyReloadRequested
					) {
						this.lastPolicyReloadRequested = selected;
						this.reloadConfig();
					}
				}
				if (
					classifyRuntimeState(event.state, event.streaming) === "streaming"
				) {
					this.clearRecoveredEngineErrorIfSelected();
				}
				const buffering = extractBufferingStatus(event);
				const activeEncode = switching.target
					? null
					: extractActiveEncode(event);
				// A partial mid-stream frame keeps the last known encode, but an
				// engine reporting it is NOT streaming cannot have a live one — so
				// that retention stops at the session boundary instead of outliving it.
				const retainedEncode = event.streaming
					? this.telemetry?.active_encode
					: undefined;
				const nextEncode = activeEncode ?? retainedEncode;
				// The adaptive bitrate reading is session-scoped for the same reason:
				// the engine sends no farewell `bitrate` event, so an idle status frame
				// is the only signal that the last applied rate is now history.
				const nextBitrate = event.streaming
					? this.telemetry?.bitrate
					: undefined;
				// The realized preview encoder follows `active_encode` exactly: kept
				// across a partial mid-stream frame, retired the moment the engine says
				// it is not streaming — so a fallback reason never explains a stream
				// that has already stopped.
				const realizedPreview = extractPreviewEncoderRealized(event);
				const retainedPreview = event.streaming
					? this.telemetry?.preview_encoder_realized
					: undefined;
				const nextPreview = realizedPreview ?? retainedPreview;
				const carried = { ...this.telemetry };
				delete carried.active_encode;
				delete carried.bitrate;
				delete carried.preview_encoder_realized;
				this.telemetry = {
					...carried,
					state: event.state,
					streaming: event.streaming,
					...(event.active_input ? { active_input: event.active_input } : {}),
					...(buffering ? { buffering } : {}),
					...(nextEncode ? { active_encode: nextEncode } : {}),
					...(nextBitrate ? { bitrate: nextBitrate } : {}),
					...(nextPreview ? { preview_encoder_realized: nextPreview } : {}),
				};
				this.deps.bridge.broadcastStatus();
				if (buffering) this.deps.bridge.broadcastBuffering(buffering);
				break;
			}
			case "switch":
				if (event.media_class !== "audio") this.noteVideoSwitch(event);
				else this.deps.bridge.broadcastStatus();
				break;
			case "device":
				this.deps.bridge.broadcastStatus();
				break;
			case "config-change": {
				if (this.runtimeEvidence) this.runtimeEvidence.program = undefined;
				const isTrial = isLivePictureUnconfirmed(event.phase, event.reason);
				if (event.phase !== "applying")
					this.trialPicture = isTrial ? this.boundStream : undefined;
				// The BUS, not the RPC reply, is what settles a transaction whose
				// engine escalates and exits: the reply then rejects on a dead socket
				// and would otherwise leave the UI stuck in `applying`.
				const phase = {
					attemptId: event.attempt_id,
					phase: event.phase,
					...(event.reason === undefined ? {} : { reason: event.reason }),
				};
				if (!this.authorityPeer())
					this.deps.onConfigChangePhase?.(
						{ ...phase, legacyEpoch: this.clientEpoch },
						current,
					);
				else this.deps.onConfigChangePhase?.(phase);
				break;
			}
			case "preview":
				break;
		}
	}

	private handleErrorEvent(event: RuntimeErrorEvent): void {
		const structuredCaptureError =
			event.code === PROCESS_ERROR_CODES.CAPTURE_VIDEO_ERROR &&
			engineAdvertises("capture-standby");
		if (!structuredCaptureError) this.noteDegradedSelectedCapture(event);
		const resolved = resolveCerastreamError(
			event.code,
			event.source,
			event.reason,
		);
		const suppressed =
			resolved.suppressIfSrtlaNotified &&
			this.deps.bridge.notificationExists("srtla");
		if (!suppressed && !structuredCaptureError) {
			this.deps.bridge.notify(
				resolved.channel,
				"error",
				resolved.message,
				5,
				true,
				true,
			);
			this.standingEngineError = resolved;
			this.standingEngineErrorSelected = event.selected === true;
		}

		const raw = `cerastream ${event.source} error [${event.code}]${
			event.reason ? `: ${event.reason}` : ""
		}`;
		for (const listener of this.errorListeners) listener(raw);
	}

	/**
	 * Retract a standing engine error the current session boundary falsifies.
	 *
	 * `capture_video_error` claims the capture card failed and that no restart is
	 * scheduled — a claim about ONE session. Two engine-authored events prove it is
	 * history, and neither is a timer: a concordant `streaming` status frame (the
	 * engine is delivering video right now), and the start of a NEW session (which
	 * must not inherit the previous one's failure — the same session-boundary rule
	 * `active_encode` follows). Codes whose recovery signal has not been
	 * established are deliberately absent from the table and stay latched.
	 */
	private clearRecoveredEngineError(): void {
		// The degraded-selected snapshot describes the SAME session this boundary
		// falsifies, so it retracts HERE and nowhere else — it deliberately has no
		// clearing path of its own to drift from this one. It is dropped ahead of
		// the standing-error gate rather than behind it because the `cerastream`
		// notification slot is SHARED: a later unrelated error occupying it would
		// otherwise return early and latch a capture claim the boundary disproved.
		clearSelectedCaptureDegraded();
		const standing = this.standingEngineError;
		if (standing === undefined) return;
		if (!ENGINE_ERRORS_CLEARED_BY_HEALTHY_SESSION.has(standing.code)) return;
		this.standingEngineError = undefined;
		this.standingEngineErrorSelected = false;
		this.deps.bridge.removeNotification(standing.channel);
	}

	/**
	 * The narrow half of the boundary above: called on every `streaming`
	 * status heartbeat rather than only at start/stop, so it must NOT clear a
	 * standing error the heartbeat cannot falsify. A composition SECONDARY (or
	 * any other non-selected) leg's `capture_video_error` carries no `selected`
	 * flag, and the primary streaming healthily is not evidence about it — the
	 * secondary can be permanently missing from a session that is, by every
	 * other measure, healthy. `start()` and `stop()` keep calling the
	 * unconditional `clearRecoveredEngineError` directly: a new attempt or an
	 * explicit stop ends ANY standing claim, selected or not, which is a
	 * session-boundary reset, not a recovery proof.
	 *
	 * The gate is deliberately NOT "was the LATEST error selected" — that
	 * conflates two different questions. `standingEngineErrorSelected` only
	 * tracks the CURRENT standing error's own flag, so once a later, unrelated
	 * error (e.g. `srt_connection_lost`) takes the shared `cerastream`
	 * notification slot, that new error is (correctly) unselected too, and the
	 * naive check would block the clear for a claim that no longer describes
	 * anything the snapshot latched on. The real question is "is the standing
	 * error STILL the SAME capture claim the snapshot latched for" — i.e. does
	 * the slot still name `capture_video_error` at all. Only THAT case (still
	 * capture_video_error, still not selected — a composition secondary that
	 * has not recovered) blocks the clear; a slot that has moved on to any
	 * other code falls through to `clearRecoveredEngineError()`, whose own
	 * first line unconditionally drops the stale capture-degraded snapshot
	 * ahead of the (unrelated) standing-error membership check.
	 */
	private clearRecoveredEngineErrorIfSelected(): void {
		const standing = this.standingEngineError;
		const standingIsUnrecoveredCaptureLeg =
			standing?.code === PROCESS_ERROR_CODES.CAPTURE_VIDEO_ERROR &&
			!this.standingEngineErrorSelected;
		if (standingIsUnrecoveredCaptureLeg) return;
		this.clearRecoveredEngineError();
	}

	/**
	 * Record that the OPERATOR'S OWN selected capture leg came up degraded.
	 *
	 * `capture_degraded` is not a wire event: cerastream reports this as the
	 * EXISTING `capture_video_error` additionally carrying `selected: true`, so
	 * that pair is the whole signal and no other code may raise it. Scoping it to
	 * the one code in {@link ENGINE_ERRORS_CLEARED_BY_HEALTHY_SESSION} is what
	 * makes the retraction above sufficient — a code with no established recovery
	 * signal would latch forever.
	 */
	private noteDegradedSelectedCapture(event: RuntimeErrorEvent): void {
		if (event.code !== PROCESS_ERROR_CODES.CAPTURE_VIDEO_ERROR) return;
		if (event.selected !== true) return;
		const config = this.deps.getConfig();
		noteSelectedCaptureDegraded({
			sourceId: config.selected_video_input ?? config.source,
			stableId: config.source_stable_id,
			state: {
				code: event.code,
				...(event.reason === undefined ? {} : { reason: event.reason }),
			},
		});
	}

	private enqueue<T>(
		op: () => Promise<T>,
		label: string,
		client?: CerastreamClient,
	): Promise<T> {
		const operation = this.queue.then(op);
		this.queue = operation.then(
			() => undefined,
			(err) => this.handleOpFailure(label, err, client),
		);
		return operation;
	}

	private handleOpFailure(
		label: string,
		err: unknown,
		client: CerastreamClient | undefined = this.client,
	): void {
		this.deps.logger.error(`cerastream: ${label} failed`, { err });
		if (label === "start") {
			this.active = false;
			this.client = undefined;
			this.subscription = undefined;
			return;
		}
		this.noteConnectionLoss(client, err, label);
	}

	/**
	 * Run one session-scoped RPC and, when it fails because the control
	 * connection is gone, retire the session before re-throwing. The caller still
	 * sees its original error — this only adds the state change that was missing.
	 */
	private async withSessionClient<Result>(
		site: string,
		op: (client: CerastreamClient) => Promise<Result>,
	): Promise<Result> {
		const client = this.requireClient();
		try {
			const result = await op(client);
			this.confirmSchemaSocketContinuity(client);
			return result;
		} catch (error) {
			this.noteConnectionLoss(client, error, site);
			throw error;
		}
	}

	private confirmSchemaSocketContinuity(client: CerastreamClient): void {
		if (!this.active || this.client !== client) return;
		confirmEngineSchemaSession(client);
	}

	/**
	 * Act on PROOF that the session's control connection is dead — a
	 * `CerastreamConnectionError` raised by the client we are still holding for a
	 * session we still believe is active. Anything else (an engine RPC error, a
	 * request timeout, a rejection from an already-superseded client, a rejection
	 * during our own `stop()`) is deliberately NOT proof and is ignored.
	 *
	 * The dead client is dropped FIRST: `this.client !== undefined` is what
	 * `reconcileRuntimeState()` trusts as evidence of a live session, so leaving
	 * it in place is exactly how a phantom "streaming" state kept re-affirming
	 * itself from stale telemetry. Dropping it also makes the next reconcile do a
	 * real probe, and makes every later session call fail fast and loudly instead
	 * of re-dispatching onto a socket that will never answer.
	 *
	 * No fresh connection has proved it controls the lost engine session.
	 */
	private noteConnectionLoss(
		client: CerastreamClient | undefined,
		error: unknown,
		site: string,
	): void {
		if (!isEngineControlLoss(error, client)) return;
		if (client === undefined || client !== this.client) return;
		if (!this.active) return;
		noteEngineSchemaLoss(client, error);
		invalidateCapabilities();
		// The engine may come back as another build: learn it again.
		this.peerAuthority = undefined;
		this.pictureShape = undefined;
		this.programCaps = undefined;

		this.deps.logger.error(
			"cerastream: session control connection lost; retiring the engine session",
			{ site, code: error.code, message: error.message },
		);

		const subscription = this.subscription;
		this.active = false;
		this.subscription = undefined;
		this.client = undefined;
		this.clientEpoch++;
		this.audioMixInputs = undefined;
		this.launchedSources = undefined;
		this.runtimeEvidence = undefined;
		this.telemetry = null;
		subscription?.close();
		this.clearRecoveredEngineError();
		void this.closeWithinDeadline(client);
		this.deps.bridge.broadcastStatus();
		this.deps.onSessionConnectionLost(site);
		if (this.deps.onEngineUnreachable !== undefined)
			this.deps.onEngineUnreachable(site);
		else reportEngineControlLoss(error, { site });
	}

	/**
	 * Encode/input/audio fields forwarded identically to `start` and the
	 * persisted engine config. The spread idiom OMITS absent fields (never sends
	 * `{ key: undefined }`); resolution is mapped to the engine's "WxH" pixel
	 * form (a UI token is never sent); `config.delay` rides `audio.delay_ms`
	 * signed-verbatim (clamping is engine-side only, never on this path).
	 */
	private encodeInputAudioFields(
		config: RuntimeConfig,
		pipelineId: string | undefined,
		audioOff?: boolean,
		deferAudio = false,
		pinVideoInput = false,
	): {
		input_id?: string;
		codec?: "h264" | "h265";
		resolution?: string;
		framerate?: number;
		video_passthrough?: StartParams["video_passthrough"];
		audio?: StartParams["audio"];
	} {
		const inputId = pinVideoInput
			? config.selected_video_input
			: (config.selected_video_input ?? this.deps.getActiveInput());
		const audio = deferAudio
			? undefined
			: this.encodeStartAudio(config, pipelineId, audioOff);
		return {
			...(inputId !== undefined ? { input_id: inputId } : {}),
			...(config.video_codec !== undefined
				? { codec: config.video_codec }
				: {}),
			// Only the operator's saved `on` sends the camera's own stream, and only to an
			// engine that honors it. Anything else, a legacy `force` included, starts as
			// `auto` or `off`, which re-encode at the operator's bitrate.
			...(config.video_passthrough !== undefined
				? {
						video_passthrough:
							config.video_passthrough === "on" &&
							engineAdvertises("video-passthrough-on")
								? "on"
								: config.video_passthrough === "off"
									? "off"
									: "auto",
					}
				: {}),
			...(config.resolution !== undefined
				? { resolution: toEngineResolution(config.resolution) }
				: {}),
			...(config.framerate !== undefined
				? { framerate: config.framerate }
				: {}),
			// Absent hands the format choice back to the engine's own precedence,
			// which is H.264 first — byte-identical to every start before modes
			// existed. Only an operator who explicitly picked a mode sends one.
			...(config.input_mode !== undefined
				? { input_mode: config.input_mode }
				: {}),
			// The feature gate is `validateConfig`'s, not this seam's — an
			// unsupported board arrives with the field already dropped.
			...(config.composition !== undefined
				? { composition: config.composition }
				: {}),
			...(audio !== undefined ? { audio } : {}),
		};
	}

	private encodeStartAudio(
		config: RuntimeConfig,
		pipelineId: string | undefined,
		audioOff?: boolean,
	): StartParams["audio"] {
		// The operator's audio pick maps onto the engine's `audio.mode`
		// discriminator (never a pseudo-source string leaked into `audio.device`):
		// "No audio" ⇒ none with no inputs whatever mix is saved, a saved mix ⇒
		// default + its inputs, "Pipeline default" / a network-embedded source ⇒
		// default, a real device ⇒ device + its ALSA id. An absent `asrc` with no
		// mix omits the section entirely (the engine's legacy inference).
		const plan = launchAudioPlan(config, {
			audioOff,
			embeddedAudioActive: this.deps.isEmbeddedAudioActive(pipelineId),
		});
		const audio = {
			// Absent means the operator stated no backend, so NO key is serialized
			// and the engine's own persisted default governs. Substituting a value
			// here would silently move every unconfigured device onto whichever arm
			// this file names.
			...(config.audio_backend !== undefined
				? { backend: config.audio_backend }
				: {}),
			...(plan !== undefined ? { mode: plan.mode } : {}),
			...(plan?.device !== undefined ? { device: plan.device } : {}),
			...(config.acodec !== undefined ? { codec: config.acodec } : {}),
			...(config.delay !== undefined ? { delay_ms: config.delay } : {}),
		};
		const inputs = plan?.inputs;
		return Object.keys(audio).length > 0 || inputs !== undefined
			? { ...audio, ...(inputs === undefined ? {} : { inputs }) }
			: undefined;
	}

	/**
	 * Name the shape on every Start to an engine that takes one, widescreen
	 * included: only then does the engine lock the size for the whole stream. An
	 * engine that does not take it starts as today. Every other shape needs a single
	 * camera, so a stream that combines two inputs runs widescreen. Whenever the
	 * shape that runs is not the saved one, the choice stays saved and one notice
	 * says why. A Start that brings a stream back sends the size it had, too.
	 */
	private withPictureShape(
		params: StartParamsWithAudioMode,
		shape: RuntimeConfig["picture_shape"],
		supported: boolean,
		size: HeldSize | undefined,
	): StartParamsWithAudioMode {
		const { bridge } = this.deps;
		const twoCameras = params.composition != null;
		const runs = effectivePictureShape(shape, {
			takesShape: supported,
			twoCameras,
		});
		if (runs === (size?.saved_picture_shape ?? shape ?? "widescreen")) {
			if (bridge.notificationExists(PICTURE_SHAPE_NOTICE))
				bridge.removeNotification(PICTURE_SHAPE_NOTICE);
		} else if (supported && twoCameras) {
			bridge.notify(
				PICTURE_SHAPE_NOTICE,
				"warning",
				"The picture shape you chose needs a single camera, so this stream with two inputs is widescreen. Your choice stays saved.",
				0,
				true,
				true,
				true,
				"notifications.pictureShapeNeedsOneCamera",
			);
		} else if (!supported) {
			bridge.notify(
				PICTURE_SHAPE_NOTICE,
				"warning",
				"This device can't send the picture shape you chose yet, so the stream is widescreen. Your choice stays saved.",
				0,
				true,
				true,
				true,
				"notifications.pictureShapeUnsupported",
			);
		}
		if (!supported) return params;
		return {
			...params,
			picture_shape: runs,
			...(size?.locked_size === undefined
				? {}
				: { locked_size: size.locked_size }),
		};
	}

	/**
	 * A stream CeraUI started by itself without a picture to match is widescreen.
	 * Said once it is live, and only when no other reason is on screen already.
	 */
	private notePictureNotMatched(
		params: StartParamsWithAudioMode,
		size: HeldSize | undefined,
	): void {
		const { bridge } = this.deps;
		if (
			size?.saved_picture_shape !== "match-feed" ||
			params.picture_shape === "match-feed" ||
			bridge.notificationExists(PICTURE_SHAPE_NOTICE)
		)
			return;
		bridge.notify(
			PICTURE_SHAPE_NOTICE,
			"warning",
			"The stream started on its own before your video's shape was known, so it is widescreen. Match the feed stays saved for the next start.",
			0,
			true,
			true,
			true,
			"notifications.pictureShapeNotMatched",
		);
	}

	/**
	 * Send the saved orientation only to an engine whose own connection takes it,
	 * and only for the camera being opened when its format offers both. Where it
	 * may apply but is not sent, the stream starts as before and one notice says
	 * the choice stays saved.
	 */
	private async withSourceOrientation(
		params: StartParamsWithAudioMode,
		saved: RuntimeConfig["source_orientation"],
		supported: boolean,
		client: CerastreamClient,
	): Promise<StartParamsWithAudioMode> {
		const { orientation, withheld } = await startSourceOrientation(
			saved,
			params.input_id,
			params.input_mode,
			supported,
			() => client.listDevices(),
		);
		settleSourceOrientationNotice(withheld, this.deps.bridge);
		return orientation === undefined
			? params
			: { ...params, source_orientation: orientation };
	}

	private buildStartParams(
		config: RuntimeConfig,
		opts: StreamRunOptions,
	): StartParamsWithAudioMode {
		const srt: {
			host: string;
			port: number;
			latency_ms: number;
			streamid?: string;
		} = {
			host: opts.host,
			port: opts.port,
			latency_ms: config.srt_latency ?? DEFAULT_SRT_LATENCY,
		};
		if (opts.streamid) srt.streamid = opts.streamid;

		return startParamsWithAudioModeSchema.parse({
			pipeline: config.pipeline ?? opts.pipeline,
			...(engineAdvertises("failover-rate-policy") &&
			config.failover_rate_policy !== undefined
				? { failover_rate_policy: config.failover_rate_policy }
				: {}),
			srt,
			bitrate: {
				min_bitrate: DEFAULT_MIN_BITRATE,
				max_bitrate: config.max_br ?? DEFAULT_MAX_BITRATE,
				balancer: config.balancer ?? DEFAULT_BALANCER,
			},
			...this.encodeInputAudioFields(
				config,
				config.pipeline ?? opts.pipeline,
				opts.audioOff,
				opts.audioAtDispatch !== undefined,
				opts.pinVideoInput,
			),
		});
	}

	private toEngineConfig(config: RuntimeConfig): PartialCerastreamConfig {
		return {
			pipeline: config.pipeline ?? "default",
			srt: {
				host: config.srtla_addr ?? "127.0.0.1",
				port: config.srtla_port ?? SRTLA_LISTEN_PORT,
				latency_ms: config.srt_latency ?? DEFAULT_SRT_LATENCY,
			},
			bitrate: {
				min_bitrate: DEFAULT_MIN_BITRATE,
				max_bitrate: config.max_br ?? DEFAULT_MAX_BITRATE,
				balancer: config.balancer ?? DEFAULT_BALANCER,
			},
			...this.encodeInputAudioFields(config, config.pipeline),
		};
	}

	private toReloadParams(
		config: RuntimeConfig,
		schemaVersion: string | undefined,
	): ReloadConfigParams {
		const params: ReloadConfigParams = {
			...(engineAdvertises("failover-rate-policy") &&
			config.failover_rate_policy !== undefined
				? { failover_rate_policy: config.failover_rate_policy }
				: {}),
			bitrate: {
				min_bitrate: DEFAULT_MIN_BITRATE,
				max_bitrate: config.max_br ?? DEFAULT_MAX_BITRATE,
				balancer: config.balancer ?? DEFAULT_BALANCER,
			},
			srt: { latency_ms: config.srt_latency ?? DEFAULT_SRT_LATENCY },
		};
		const delay =
			config.delay === undefined
				? {}
				: supportsSignedReloadDelay(schemaVersion)
					? { delay_ms_signed: config.delay }
					: { delay_ms: Math.max(0, config.delay) };
		// The engine answers a backend reload with `applies: "next-session"` — it
		// fixes the backend when it builds the graph — so this re-states the
		// operator's choice rather than switching a live session. Absent still
		// sends no key, so an unconfigured device's reload is byte-unchanged.
		const audio = {
			...(config.audio_backend !== undefined
				? { backend: config.audio_backend }
				: {}),
			...delay,
		};
		if (Object.keys(audio).length > 0) params.audio = audio;
		return params;
	}

	private requireClient(): CerastreamClient {
		if (!this.client) {
			throw new Error("cerastream: no active control connection");
		}
		return this.client;
	}
}

// Process-wide singleton; the engine registry (streaming-engine.ts) hands this
// out to every streaming call site.
export const cerastreamBackend = new CerastreamBackend();

/** The persistent notification name for an engine-protocol incompatibility. */
export const ENGINE_COMPAT_NOTIFICATION = "cerastream-engine-compat";

/** Injectable surface for {@link checkEngineCompatibilityOnStartup} (tests). */
export interface EngineCompatDeps {
	probe: () => Promise<EngineProbe>;
	notify: CerastreamBridge["notify"];
	logger: CerastreamLogger;
}

/**
 * Run a startup engine probe and surface a protocol incompatibility as a
 * persistent, non-dismissable notification (the UI already renders these), so a
 * new-engine/old-bindings skew is visible immediately rather than only when a
 * stream is first attempted. Unreachable/transient failures only log — the
 * engine may simply not be up yet at boot. Returns the probe for the caller.
 */
export async function checkEngineCompatibilityOnStartup(
	deps: Partial<EngineCompatDeps> = {},
): Promise<EngineProbe> {
	const probe = deps.probe ?? (() => cerastreamBackend.probeEngine());
	const notify = deps.notify ?? notificationBroadcast;
	const logger = deps.logger ?? defaultLogger;

	const result = await probe();
	switch (result.status) {
		case "protocol_incompatible":
			logger.error("cerastream: engine protocol incompatible at startup", {
				probe: result,
			});
			notify(
				ENGINE_COMPAT_NOTIFICATION,
				"error",
				"The streaming engine speaks an incompatible protocol version. A system update is required before streaming will work.",
				0,
				true,
				false,
			);
			break;
		case "unreachable":
			logger.warn("cerastream: engine unreachable at startup", {
				probe: result,
			});
			break;
		case "error":
			logger.warn("cerastream: engine probe failed at startup", {
				probe: result,
			});
			break;
		case "compatible":
			logger.info("cerastream: engine compatible", {
				engine: result.engineVersion,
				protocol: result.protocol,
			});
			break;
	}
	return result;
}
