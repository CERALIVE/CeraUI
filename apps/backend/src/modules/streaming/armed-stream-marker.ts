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
 * The ARMED-STREAM MARKER and the PURE gate table that reads it.
 *
 * A stream that was live when the engine was SIGKILLed used to end there:
 * `noteConnectionLoss` retires the session, systemd restarts cerastream, and
 * nobody ever tries again. Wave3 measured that at 0/6 stream-level resumptions.
 * This module holds the one piece of durable state that makes a single,
 * boot-scoped, one-shot restoration possible — and, more importantly, the gate
 * table that decides when it must NOT happen.
 *
 * It is deliberately dependency-light (fs + zod + the logger) so it can be
 * imported from anywhere in the streaming graph without reordering module
 * initialisation. The wiring that reads `config.json`, drives the engine and
 * publishes events lives in `stream-restoration.ts`.
 *
 * THE ENGINE SESSION ID IS DIAGNOSTIC ONLY, AND THAT IS NOT A STYLE CHOICE.
 * Four independent facts make it unusable as a gate, each verified against the
 * current code rather than inherited from the plan text:
 *
 *   1. the adoption seam answers `"streaming" | "idle" | "unknown"` and nothing
 *      else (`streaming-backend.ts` `EngineRuntimeState`, consumed by
 *      `reconcileRuntimeState()`), so a session identity never reaches CeraUI
 *      through the one call that could act on it;
 *   2. `CerastreamBackend.start()` parses the engine's start reply for its
 *      `state` alone and drops the rest — no `session_id` is retained anywhere;
 *   3. the engine's `status` events carry no session identity either, so the
 *      long-lived subscription cannot supply one; and
 *   4. the engine's own ids are process-local counters, so a restarted engine
 *      re-issues the SAME id for a DIFFERENT session — comparing them would be
 *      worse than not comparing them.
 *
 * So `diagnostics.engineSessionId` is written when we happen to know it and is
 * never read by `decideStreamRestoration`. Do not promote it to a gate.
 *
 * TWO MARKERS COEXIST HERE. `config.inflight.json` (todo 14) records an
 * apply-now config transaction; `stream.armed.json` records that a stream was
 * live. They are different files, different schemas and different lifetimes,
 * and neither reads the other — a device can legitimately hold both at once
 * (an engine that died mid apply-now), and each must be judged on its own.
 */

import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
	failoverRatePolicyInputSchema,
	startAttemptIdSchema,
} from "@ceraui/cerastream";

import {
	type RecoveryFailureReason,
	recoveryFailureReasonSchema,
	type StreamStopCause,
} from "@ceraui/rpc/events";
import {
	audioBackendSchema,
	audioCodecSchema,
	audioInputSettingSchema,
	inputModeSchema,
	type LifecycleState,
	type PictureShape,
	pictureShapeSchema,
	resolvedAsrcReasonSchema,
	savedCompositionSchema,
	sourceOrientationSchema,
} from "@ceraui/rpc/schemas";
import { z } from "zod";

import { writeFileAtomicSync } from "../../helpers/config-loader.ts";
import {
	balancerSchema,
	framerateSchema,
	type RuntimeConfig,
	relayProtocolSchema,
	resolutionSchema,
	videoCodecSchema,
	videoPassthroughSchema,
} from "../../helpers/config-schemas.ts";
import { logger } from "../../helpers/logger.ts";
import type { StartAudio } from "./start-audio.ts";
import type { EngineRuntimeState } from "./streaming-backend.ts";

export const ARMED_STREAM_MARKER_FILE = "stream.armed.json";

/**
 * Where the kernel publishes the identity of the current boot. It changes on
 * every power cycle and reboot and on nothing else, which is exactly the
 * question the marker has to answer: "is this the same boot the stream was
 * live in?".
 */
export const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";

/**
 * The stream-defining slice of the runtime config — everything a launch reads,
 * and NOTHING else. Credentials (`password_hash`, `ssh_pass`, `remote_key`, the
 * pairing seed) are deliberately absent: this file exists to restart a stream,
 * not to become a second copy of the secret store.
 */
const armedStreamConfigSchema = z.object({
	delay: z.number().optional(),
	srt_latency: z.number().optional(),
	pipeline: z.string().optional(),
	acodec: audioCodecSchema.optional(),
	asrc: z.string().optional(),
	/** Launch provenance, independent of the saved pick and intentional off. */
	auto_audio: z
		.object({
			reason: resolvedAsrcReasonSchema,
			candidates: z.array(z.string()).optional(),
		})
		.optional(),
	/** `null` says the stream runs without a mix; absent, nothing was recorded. */
	audio_inputs: z.array(audioInputSettingSchema).nullable().optional(),
	audio_backend: audioBackendSchema.optional(),
	/** Picker keys at the recorded launch, with engine-proven physical identities. */
	audio_physical_ids: z.record(z.string().min(1), z.string().min(1)).optional(),
	/** Address-bound inputs may start unchanged but cannot be identified on restore. */
	audio_unverified_ids: z.array(z.string().min(1)).optional(),
	/** The engine acknowledged a live switch to its silence leg. */
	audio_silenced: z.boolean().optional(),
	relay_server: z.string().optional(),
	relay_account: z.string().optional(),
	relay_streamid_override: z.string().optional(),
	relay_protocol: relayProtocolSchema.optional(),
	srtla_addr: z.string().optional(),
	srtla_port: z.number().optional(),
	srt_streamid: z.string().optional(),
	selected_ingest_endpoint: z.string().optional(),
	max_br: z.number().optional(),
	resolution: resolutionSchema.optional(),
	framerate: framerateSchema.optional(),
	video_codec: videoCodecSchema.optional(),
	video_passthrough: videoPassthroughSchema.optional(),
	source: z.string().optional(),
	source_stable_id: z.string().optional(),
	selected_video_input: z.string().optional(),
	input_mode: inputModeSchema.optional(),
	composition: savedCompositionSchema.optional(),
	/** The layout whose second camera is missing since the start, and that camera's name. */
	second_camera_left_out: z
		.object({ layout: savedCompositionSchema, name: z.string() })
		.optional(),
	balancer: balancerSchema.optional(),
	failover_rate_policy: failoverRatePolicyInputSchema.optional(),
	/** The shape on air. The engine locked `locked_size` ("WxH") with it for the stream. */
	picture_shape: pictureShapeSchema.optional(),
	locked_size: z.string().optional(),
	/** What was saved when this size was locked; a later save shows as a difference. */
	saved_picture_shape: pictureShapeSchema.optional(),
	saved_resolution: resolutionSchema.optional(),
	source_orientation: sourceOrientationSchema.optional(),
	/**
	 * The camera that the pipeline, format, size and rate above were chosen for, once a
	 * live switch has put another one on air, and its orientation. A restoration fits them
	 * (`fitToCamera`).
	 */
	preset_camera: z
		.object({
			source: z.string(),
			stable_id: z.string().optional(),
			source_orientation: sourceOrientationSchema.optional(),
		})
		.optional(),
});
export type ArmedStreamConfig = z.infer<typeof armedStreamConfigSchema>;

/** The size a launch keeps instead of computing it, and the saved choice behind it. */
export type HeldSize = Pick<
	ArmedStreamConfig,
	"locked_size" | "saved_picture_shape" | "saved_resolution"
>;

/** What a marker omits, the stream ran without: a launch never fills it from a save. */
export const ARMED_STREAM_FIELDS = armedStreamConfigSchema.keyof().options;

type LaunchedAudio = StartAudio["config"] &
	Omit<ArmedStreamConfig, keyof StartAudio["config"]> & {
		/** The engine's reserved UUID, not its diagnostic session counter. */
		readonly engineAttemptId?: string;
	};
let launchedAudio: LaunchedAudio | undefined;
let launches = 0;

/**
 * The request the latest launch actually sent (its audio as pressed, and the rest of
 * the stream), kept current by the live changes the engine acknowledged, which a
 * restoration brings back whatever was saved meanwhile. Undefined when no launch of
 * this process can be the running stream.
 */
export function pinLaunchedAudio(audio: LaunchedAudio | undefined): void {
	launchedAudio = audio;
	launches += 1;
}

export function pinnedLaunchedAudio(): LaunchedAudio | undefined {
	return launchedAudio;
}

export function noteLaunchedEngineAttempt(id: string): void {
	if (launchedAudio !== undefined && startAttemptIdSchema.safeParse(id).success)
		launchedAudio = { ...launchedAudio, engineAttemptId: id };
}

/** The shape and size the engine answered the latest launch with. */
export function noteLaunchedShape(
	picture_shape: PictureShape,
	locked_size: string | undefined,
): void {
	if (launchedAudio !== undefined)
		launchedAudio = { ...launchedAudio, picture_shape, locked_size };
}

/**
 * The saved choice a size is locked for. Compared later with what is saved then,
 * never with what runs: after an automatic start fell back to widescreen those
 * two differ although nobody changed anything.
 */
export function savedSizeChoice(
	config: Pick<RuntimeConfig, "picture_shape" | "resolution">,
): Pick<HeldSize, "saved_picture_shape" | "saved_resolution"> {
	return {
		saved_picture_shape: config.picture_shape ?? "widescreen",
		saved_resolution: config.resolution,
	};
}

/** What `config` launches with: the size it keeps, if any, and the choice behind it. */
export function launchSize(
	config: Pick<RuntimeConfig, "picture_shape" | "resolution"> & HeldSize,
): HeldSize {
	return config.saved_picture_shape === undefined
		? savedSizeChoice(config)
		: {
				locked_size: config.locked_size,
				saved_picture_shape: config.saved_picture_shape,
				saved_resolution: config.saved_resolution,
			};
}

type RunningSize = Pick<
	ArmedStreamConfig,
	| "picture_shape"
	| "source"
	| "source_stable_id"
	| "selected_video_input"
	| "composition"
	| "second_camera_left_out"
	| keyof HeldSize
>;

/**
 * The shape, size and cameras of the stream that runs, or just ran: this process's own
 * launch, or the marker of a stream it adopted. Undefined when neither is there.
 */
export function runningSize(): RunningSize | undefined {
	if (launchedAudio !== undefined) return launchedAudio;
	const marker = readArmedStreamMarker();
	return marker !== undefined &&
		marker.bootId === defaultArmedStreamMarkerDeps.readBootId() &&
		marker.attempt === undefined
		? marker.config
		: undefined;
}

/**
 * What a restart that nobody asked for launches: `saved` in the shape and size
 * that ran, so viewers keep their picture. A resolution or shape saved since that
 * size was locked is a choice for this Start: it launches as saved, with no size.
 * So does a second camera added or removed since, because two cameras always run
 * widescreen and one camera runs the saved shape.
 */
export function keepRunningSize(
	saved: RuntimeConfig,
	running: RunningSize,
): RuntimeConfig & HeldSize {
	const choice = savedSizeChoice(saved);
	return running.locked_size === undefined ||
		running.saved_picture_shape !== choice.saved_picture_shape ||
		running.saved_resolution !== choice.saved_resolution ||
		(running.composition == null) !== (saved.composition == null)
		? saved
		: {
				...saved,
				...choice,
				picture_shape: running.picture_shape,
				locked_size: running.locked_size,
			};
}

/** Which launch a reply answers: a launch or a Stop moves it, a live follow never. */
export function launchedStreamToken(): number {
	return launches;
}

export {
	RECOVERY_FAILURE_REASONS,
	type RecoveryFailureReason,
	STREAM_STOP_CAUSES,
	type StreamStopCause,
} from "@ceraui/rpc/events";

/**
 * The terminal attempted-state. Its PRESENCE — not its outcome — is the
 * one-shot guarantee: a marker that carries an attempt can never be attempted
 * again, so no number of backend restarts turns this into a retry loop.
 */
const restorationAttemptSchema = z.object({
	outcome: z.enum(["recovered", "failed"]),
	reason: recoveryFailureReasonSchema.optional(),
	at: z.number(),
	/**
	 * Milliseconds from the reconnect event that triggered the run to the
	 * outcome, recorded against the DECLARED 30 s restoration bound. Recorded
	 * on every attempt, in both directions, so the bound is judged from
	 * evidence rather than asserted.
	 */
	elapsedMs: z.number(),
	withinBound: z.boolean(),
});
export type RestorationAttempt = z.infer<typeof restorationAttemptSchema>;

export const liveOutputSchema = z.object({
	resolution: resolutionSchema,
	framerate: framerateSchema,
});

const armedStreamMarkerSchema = z.object({
	armedAt: z.number(),
	bootId: z.string().min(1),
	config: armedStreamConfigSchema,
	// Never inside config: a fresh engine always gets the native launch preset.
	liveOutput: liveOutputSchema.optional(),
	engineAttemptId: startAttemptIdSchema.optional(),
	/**
	 * Recorded because it is useful in a journal, and read by NOTHING. See the
	 * module header for why the engine session id cannot gate anything.
	 */
	diagnostics: z
		.object({
			attemptId: z.string().optional(),
			origin: z.string().optional(),
			engineSessionId: z.string().optional(),
		})
		.optional(),
	/** Set by an OTA/update/shutdown path; suppresses restoration outright. */
	plannedShutdown: z.object({ reason: z.string(), at: z.number() }).optional(),
	attempt: restorationAttemptSchema.optional(),
});
export type ArmedStreamMarker = z.infer<typeof armedStreamMarkerSchema>;

/** Unlike restoration hints, a failed receipt read must not mean "disarmed". */
function readArmedForReceipt(): ArmedStreamMarker | undefined {
	let raw: string;
	try {
		raw = fs.readFileSync(ARMED_STREAM_MARKER_FILE, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return undefined;
		throw error;
	}
	if (raw === "") return undefined;
	const marker = armedStreamMarkerSchema.parse(JSON.parse(raw));
	return marker.armedAt === retiredArmedAt ? undefined : marker;
}

export function armedStreamReceiptIdentity():
	| Pick<ArmedStreamMarker, "armedAt" | "bootId">
	| undefined {
	const marker = readArmedForReceipt();
	return marker === undefined
		? undefined
		: { armedAt: marker.armedAt, bootId: marker.bootId };
}

/** File I/O seam — mirrors `config-change-staging.ts` `StagingDeps`. */
export type ArmedStreamMarkerDeps = {
	readonly markerPath: string;
	readonly readMarker: (path: string) => string | undefined;
	readonly writeMarker: (path: string, contents: string) => void;
	readonly removeMarker: (path: string) => void;
	readonly readBootId: () => string | undefined;
};

export function readSystemBootId(
	path: string = BOOT_ID_PATH,
): string | undefined {
	try {
		const raw = fs.readFileSync(path, "utf8").trim();
		return raw.length > 0 ? raw : undefined;
	} catch {
		return undefined;
	}
}

export const defaultArmedStreamMarkerDeps: ArmedStreamMarkerDeps = {
	markerPath: ARMED_STREAM_MARKER_FILE,
	readMarker: (path) => {
		try {
			return fs.readFileSync(path, "utf8");
		} catch {
			return undefined;
		}
	},
	writeMarker: writeFileAtomicSync,
	removeMarker: (path) => {
		try {
			fs.unlinkSync(path);
		} catch (err) {
			// Already gone — clearing an absent marker is the desired end state.
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
			// Undeletable: emptied in place, it reads as no marker after any restart.
			fs.truncateSync(path);
		}
	},
	readBootId: () => readSystemBootId(),
};

/** A marker this process could neither delete nor empty; it is never restored. */
let retiredArmedAt: number | undefined;

export function readArmedStreamMarker(
	deps: ArmedStreamMarkerDeps = defaultArmedStreamMarkerDeps,
): ArmedStreamMarker | undefined {
	const raw = deps.readMarker(deps.markerPath);
	if (raw === undefined || raw.length === 0) return undefined;
	let marker: ArmedStreamMarker;
	try {
		marker = armedStreamMarkerSchema.parse(JSON.parse(raw));
	} catch (err) {
		logger.warn("discarding an unreadable armed-stream marker", { err });
		try {
			deps.removeMarker(deps.markerPath);
		} catch {
			// An unreadable marker is absent whether or not it could be removed.
		}
		return undefined;
	}
	return marker.armedAt === retiredArmedAt ? undefined : marker;
}

export function writeArmedStreamMarker(
	marker: ArmedStreamMarker,
	deps: ArmedStreamMarkerDeps = defaultArmedStreamMarkerDeps,
): void {
	try {
		// Parsed on WRITE, not just on read: the snapshot is built by copying from
		// the runtime config, and that config also holds `password_hash`,
		// `ssh_pass` and `remote_key`. Zod strips everything outside the declared
		// shape, so a future copy-loop mistake cannot put a credential on disk.
		deps.writeMarker(
			deps.markerPath,
			JSON.stringify(armedStreamMarkerSchema.parse(marker)),
		);
		retiredArmedAt = undefined;
	} catch (err) {
		// A stream that is live must never fail because its recovery hint could
		// not be written, and the marker left behind no longer describes it: it is
		// retired, so an engine death ends the session rather than restoring an
		// older stream.
		logger.error("could not write the armed-stream marker; retiring it", {
			err,
		});
		clearArmedStreamMarker(deps);
	}
}

// A next-start save can already name another camera. Compare the acknowledged
// selection with each running snapshot, never with the saved config.
function mergeLiveChange<
	T extends Pick<
		ArmedStreamConfig,
		"source" | "source_stable_id" | "source_orientation" | "preset_camera"
	>,
>(snapshot: T, change: Partial<LaunchedAudio>) {
	const changedCamera =
		change.source !== undefined &&
		(change.source_stable_id === undefined ||
			change.source_stable_id !== snapshot.source_stable_id);
	const { source, source_stable_id: stable_id, source_orientation } = snapshot;
	return {
		...snapshot,
		...change,
		...(changedCamera ? { source_orientation: undefined } : {}),
		// An Apply that names a camera or a format chose them for the one on air. A switch
		// changes the camera alone, as in the engine.
		...("pipeline" in change || "input_mode" in change
			? { preset_camera: undefined }
			: changedCamera && source !== undefined
				? {
						preset_camera: snapshot.preset_camera ?? {
							source,
							stable_id,
							source_orientation,
						},
					}
				: {}),
	};
}

/** A native edit replaces only the axes it sent, not the entire live pair. */
function mergeArmedChange(
	marker: ArmedStreamMarker,
	change: Partial<LaunchedAudio>,
	liveOutput?: ArmedStreamMarker["liveOutput"],
): ArmedStreamMarker {
	const config = mergeLiveChange(marker.config, change);
	if (liveOutput || !marker.liveOutput)
		return { ...marker, config, liveOutput };
	if (!change.resolution && !change.framerate) return { ...marker, config };
	const resolution = change.resolution ?? marker.liveOutput.resolution;
	const framerate = change.framerate ?? marker.liveOutput.framerate;
	return {
		...marker,
		config,
		liveOutput:
			resolution === config.resolution && framerate === config.framerate
				? undefined
				: { resolution, framerate },
	};
}

export function hasTemporaryResolution(): boolean {
	const marker = readArmedStreamMarker();
	return (
		marker?.liveOutput !== undefined &&
		marker.liveOutput.resolution !== marker.config.resolution
	);
}

/**
 * A live change the engine acknowledged is part of the running stream, so a
 * restoration brings it back: the pin carries it into a marker still to be armed,
 * the marker carries it past a backend restart, after which the adopted stream has
 * no pin and only the marker follows. An `undefined` value is a cleared field.
 */
export function followLiveAudio(
	change: Partial<LaunchedAudio>,
	deps: ArmedStreamMarkerDeps = defaultArmedStreamMarkerDeps,
): void {
	if (Object.keys(change).length === 0) return;
	if (launchedAudio !== undefined)
		launchedAudio = mergeLiveChange(launchedAudio, change);
	const marker = readArmedStreamMarker(deps);
	if (marker === undefined) return;
	writeArmedStreamMarker(mergeArmedChange(marker, change), deps);
}

/**
 * The engine's list names a camera that was picked without an identity. If the running
 * stream has it too, a restoration finds it again under another number.
 */
export function identifyLiveCamera(number: string, stableId: string): void {
	const identified = <T extends Partial<ArmedStreamConfig>>(running: T): T => ({
		...running,
		...(running.source === number && running.source_stable_id === undefined
			? { source_stable_id: stableId }
			: {}),
		...(running.composition?.secondary_input_id === number &&
		running.composition.secondary_stable_id === undefined
			? {
					composition: {
						...running.composition,
						secondary_stable_id: stableId,
					},
				}
			: {}),
	});
	if (launchedAudio !== undefined) launchedAudio = identified(launchedAudio);
	const marker = readArmedStreamMarker();
	if (marker === undefined) return;
	const config = identified(marker.config);
	if (!isDeepStrictEqual(config, marker.config))
		writeArmedStreamMarker({ ...marker, config });
}

/** Keep the confirmed capture identity together, including clearing an old anchor. */
export function followLiveVideo(
	change: Partial<
		Pick<
			ArmedStreamConfig,
			| "pipeline"
			| "selected_video_input"
			| "input_mode"
			| "resolution"
			| "framerate"
			| "video_codec"
			| "composition"
			| "picture_shape"
			| keyof HeldSize
			| "source_orientation"
		>
	>,
	selection?: { readonly source: string; readonly stableId: string | null },
	follow: (change: Partial<LaunchedAudio>) => void = followLiveAudio,
): void {
	follow(
		selection === undefined
			? change
			: {
					...change,
					source: selection.source,
					source_stable_id: selection.stableId ?? undefined,
				},
	);
}

/** A receipt may follow only the eligible marker this Apply was staged against. */
export function followReceiptedChange(
	change: Partial<LaunchedAudio>,
	identity: Pick<ArmedStreamMarker, "armedAt" | "bootId"> | undefined,
	liveOutput?: ArmedStreamMarker["liveOutput"],
): void {
	if (
		identity === undefined ||
		(!liveOutput && Object.keys(change).length === 0)
	)
		return;
	const deps = defaultArmedStreamMarkerDeps;
	const marker = readArmedForReceipt();
	if (
		marker === undefined ||
		marker.armedAt !== identity.armedAt ||
		marker.bootId !== identity.bootId ||
		marker.bootId !== deps.readBootId() ||
		marker.attempt !== undefined ||
		marker.plannedShutdown !== undefined
	)
		return;
	deps.writeMarker(
		deps.markerPath,
		JSON.stringify(
			armedStreamMarkerSchema.parse(
				mergeArmedChange(marker, change, liveOutput),
			),
		),
	);
	if (launchedAudio !== undefined)
		launchedAudio = mergeLiveChange(launchedAudio, change);
}

export function clearArmedStreamMarker(
	deps: ArmedStreamMarkerDeps = defaultArmedStreamMarkerDeps,
): void {
	const marker = readArmedStreamMarker(deps);
	try {
		deps.removeMarker(deps.markerPath);
	} catch (err) {
		// Neither deleted nor emptied: at least this process never restores it.
		if (marker !== undefined) retiredArmedAt = marker.armedAt;
		logger.error(
			"could not clear the armed-stream marker; this process will not restore it",
			{ err },
		);
	}
}

/**
 * Apply a stop's CAUSE to the marker. Only an operator Stop clears it — an
 * engine loss and a reconfigure restart both leave a live stream's intent
 * standing, which is exactly what makes them recoverable.
 */
export function noteStreamStopped(
	cause: StreamStopCause,
	deps: ArmedStreamMarkerDeps = defaultArmedStreamMarkerDeps,
): void {
	if (cause !== "operator") return;
	pinLaunchedAudio(undefined);
	clearArmedStreamMarker(deps);
}

/**
 * Suppress restoration for a shutdown the device is performing on purpose.
 *
 * It is stamped ONTO the marker rather than kept as a standalone flag file so it
 * can never outlive the thing it suppresses: no armed stream means nothing to
 * write, and the next armed stream starts from a clean marker. A separate flag
 * would need its own clearing rule, and getting that wrong disables restoration
 * permanently and silently.
 */
export function notePlannedShutdown(
	reason: string,
	options: {
		readonly marker?: ArmedStreamMarkerDeps;
		readonly now?: () => number;
	} = {},
): boolean {
	const deps = options.marker ?? defaultArmedStreamMarkerDeps;
	const marker = readArmedStreamMarker(deps);
	if (marker === undefined) return false;
	if (marker.plannedShutdown !== undefined) return true;
	writeArmedStreamMarker(
		{ ...marker, plannedShutdown: { reason, at: (options.now ?? Date.now)() } },
		deps,
	);
	logger.warn("stream restoration suppressed by a planned shutdown", {
		module: "streaming",
		reason,
	});
	return true;
}

/** Every reason the gate refuses to restore WITHOUT having tried. */
export const RESTORATION_BLOCKED_REASONS = [
	"no_marker",
	"already_attempted",
	"planned_shutdown",
	"boot_id_mismatch",
] as const;
export type RestorationBlockedReason =
	(typeof RESTORATION_BLOCKED_REASONS)[number];

export type RestorationDecision =
	/** The engine is running a session — adopt it, and never restore. */
	| { readonly action: "adopt" }
	/** Every gate holds; launch exactly one attempt. */
	| { readonly action: "restore" }
	/** Not yet decidable; poll again inside the sub-deadline. */
	| { readonly action: "wait"; readonly reason: RecoveryFailureReason }
	/** Decidably ineligible; nothing is written, nothing is attempted. */
	| { readonly action: "blocked"; readonly reason: RestorationBlockedReason }
	/** The sub-deadline expired without a decisive answer — terminal. */
	| { readonly action: "give_up"; readonly reason: RecoveryFailureReason };

/**
 * How long an UNDECIDED runtime state may be polled before the attempt is
 * written off. The engine answers `unknown` both while it is down and while a
 * probe is transitional, so this is the window a systemd-restarted cerastream
 * has to come back and say something authoritative.
 */
export const RESTORATION_UNKNOWN_DEADLINE_MS = 10_000;
/** Poll cadence inside that window — the orchestrator's own reconcile cadence. */
export const RESTORATION_POLL_MS = 1_000;
/**
 * The DECLARED restoration bound: outcome-gated advancing frames within 30 s of
 * the reconnect event that triggered the run. It is RECORDED per attempt rather
 * than enforced as a second deadline — the launch already owns its own bounded
 * retry machinery, and racing a competing timer against it would report a
 * healthy-but-slow start as a failure.
 */
export const RESTORATION_BOUND_MS = 30_000;

/**
 * The whole gate table, PURE, so every condition can be flipped on its own.
 *
 * Ordering carries the two safety properties:
 *
 * ADOPTION WINS, UNCONDITIONALLY AND FIRST. A backend-only restart leaves the
 * engine streaming; asking about the marker before asking about the engine is
 * how a device ends up with two sessions. The runtime-state check therefore
 * runs ahead of every marker gate and short-circuits. Whether anything still
 * SENDS that session is the runner's question, in `stream-restoration.ts`.
 *
 * A DECIDABLE REFUSAL OUTRANKS AN UNDECIDED STATE. `already_attempted`,
 * `planned_shutdown` and `boot_id_mismatch` are permanent facts, so they are
 * settled before the loop is allowed to spend its sub-deadline polling a state
 * whose answer could not change the outcome anyway.
 */
export function decideStreamRestoration(input: {
	readonly marker: ArmedStreamMarker | undefined;
	readonly runtimeState: EngineRuntimeState;
	readonly lifecycleState: LifecycleState;
	readonly currentBootId: string | undefined;
	readonly elapsedMs: number;
	readonly unknownDeadlineMs?: number;
}): RestorationDecision {
	if (input.runtimeState === "streaming") return { action: "adopt" };

	const marker = input.marker;
	if (marker === undefined) return { action: "blocked", reason: "no_marker" };
	if (marker.attempt !== undefined)
		return { action: "blocked", reason: "already_attempted" };
	if (marker.plannedShutdown !== undefined)
		return { action: "blocked", reason: "planned_shutdown" };
	// An absent boot id is treated exactly like a mismatched one: we cannot
	// PROVE this is the same boot, and "never auto-restart across a reboot" is
	// only a guarantee if the unprovable case fails closed.
	if (
		input.currentBootId === undefined ||
		marker.bootId !== input.currentBootId
	)
		return { action: "blocked", reason: "boot_id_mismatch" };

	const deadline = input.unknownDeadlineMs ?? RESTORATION_UNKNOWN_DEADLINE_MS;
	const expired = input.elapsedMs >= deadline;

	if (input.runtimeState === "unknown")
		return expired
			? { action: "give_up", reason: "runtime_state_unknown" }
			: { action: "wait", reason: "runtime_state_unknown" };

	// The engine is authoritatively idle, but our own lifecycle may still own the
	// slot — a config-change transaction settling, a stop finishing, a reconcile
	// in flight. Restoration waits behind it rather than racing it.
	if (input.lifecycleState !== "idle")
		return expired
			? { action: "give_up", reason: "lifecycle_busy" }
			: { action: "wait", reason: "lifecycle_busy" };

	return { action: "restore" };
}

/** Fold an outcome into the terminal attempted-state written onto the marker. */
export function buildRestorationAttempt(input: {
	readonly outcome: "recovered" | "failed";
	readonly reason?: RecoveryFailureReason;
	readonly at: number;
	readonly elapsedMs: number;
}): RestorationAttempt {
	return {
		outcome: input.outcome,
		...(input.reason === undefined ? {} : { reason: input.reason }),
		at: input.at,
		elapsedMs: input.elapsedMs,
		withinBound: input.elapsedMs <= RESTORATION_BOUND_MS,
	};
}
