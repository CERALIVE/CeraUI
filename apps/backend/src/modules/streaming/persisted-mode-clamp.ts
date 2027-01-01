/**
 * Load-time reconciliation of a persisted encode target against device truth
 * (device-quality-wave3 todo 11b).
 *
 * The save guard ({@link verifySaveDeviceMode}) stops a bad {resolution,
 * framerate} pairing being written. It does nothing for the fleet that already
 * has one on disk. Such a config is re-sent on every start and fails
 * `not-negotiated` every time, with no operator-visible reason — the exact
 * failure mode cerastream ADR-0008 §10 exists to end.
 *
 * TIMING. There is no "config load" moment at which this can run: `loadConfig()`
 * happens at boot, long before the engine's `list-devices` answers, and the
 * device's ladder is the only thing that can judge the pairing. The first moment
 * the ladder is known is the first `sources` build, which is why this hangs off
 * `broadcastSources` beside `reconcileConfiguredSourceIdentity` rather than off
 * the config loader. The other moments are a pick (`fitDeviceModeToPick`) and a switch
 * during a stream (`fitDeviceModeToSwitch`).
 *
 * WHICH CAMERA. Only the chosen one (`findSavedSource`). Another camera that got its
 * number says nothing about the saved size until the operator picks it.
 *
 * DIRECTION. The clamp is downward-biased (see `nearestDeliverableMode`): it
 * prefers the highest offered rung AT OR BELOW the persisted value. Clamping UP
 * would hand the operator a mode they never chose.
 *
 * ONE-TIME. The notification is keyed and fires at most once per process for a
 * given clamp — a repeated `sources` rebuild must not re-toast. After the clamp
 * the config is valid, so the guard below is silent on its own merits; the latch
 * covers the pathological case where a later ladder change re-invalidates it.
 */

import { isDeepStrictEqual } from "node:util";
import { orientationDeliverable, type StreamSource } from "@ceraui/rpc";
import type { RuntimeConfig } from "../../helpers/config-schemas.ts";
import { getConfig, saveConfig } from "../config.ts";
import {
	notificationBroadcast,
	notificationRemove,
} from "../ui/notifications.ts";
import { launchedStreamToken } from "./armed-stream-marker.ts";
import { currentStableId } from "./camera-identity.ts";
import { clampPersistedDeviceMode, opensTurned } from "./device-mode-guard.ts";
import { findSavedSource } from "./sources.ts";

/** Notification name (and persistent key) for the one-time clamp report. */
export const CLAMPED_MODE_NOTIFICATION = "encoder-mode-clamped";

const CLAMPED_MODE_KEY = "notifications.encoderModeClamped";

const CLAMPED_MODE_MSG =
	"Your saved encoder settings weren't supported by the connected camera and have been adjusted to the closest mode it can deliver.";

export interface PersistedModeClampDeps {
	notify: typeof notificationBroadcast;
	persist: typeof saveConfig;
}

function defaultDeps(): PersistedModeClampDeps {
	return { notify: notificationBroadcast, persist: saveConfig };
}

let notified = false;

/** Per-test isolation, and the boot reset for a fresh process. */
export function resetPersistedDeviceModeClamp(): void {
	notified = false;
}

/**
 * The operator has picked a camera. The saved size is still the one for the camera before,
 * so one that this camera cannot do is adjusted now, and said again.
 */
export function fitDeviceModeToPick(sources: readonly StreamSource[]): boolean {
	notified = false;
	return reconcilePersistedDeviceMode(sources);
}

type CameraChoice = Pick<RuntimeConfig, "input_mode" | "source_orientation">;

/** What each camera had when the stream was switched away from it. */
let left = { stream: -1, choices: new Map<string, CameraChoice>() };

/**
 * The format and orientation to save with the camera that the operator has switched to
 * during a stream. They belong to one camera, so another one never gets them. But the next
 * switch often goes back, and then each has its own again. A number does not tell cameras
 * apart, so one without an identity starts without them too.
 */
export function choiceAfterSwitch(stableId: string | undefined): CameraChoice {
	const { input_mode, source_orientation, source_stable_id } = getConfig();
	const stream = launchedStreamToken();
	if (left.stream !== stream) left = { stream, choices: new Map() };
	if (source_stable_id !== undefined)
		left.choices.set(source_stable_id, { input_mode, source_orientation });
	// The identity can have changed since, when a second camera with its serial came.
	const own = new Map(
		[...left.choices].map(([id, choice]) => [currentStableId(id), choice]),
	);
	return (stableId && own.get(stableId)) || {};
}

type SavedSize = Pick<RuntimeConfig, "resolution" | "framerate">;

/** The saved size that the last switch adjusted, in the stream it was made in. */
let adjusted:
	| {
			readonly stream: number;
			readonly from: SavedSize;
			readonly to: SavedSize;
	  }
	| undefined;

/**
 * The operator has switched to another camera during a stream. That is a pick too, but the
 * next switch often goes back. So the size is always fitted from the one before the first
 * switch, unless another one was saved since. The caller saves the config.
 */
export function fitDeviceModeToSwitch(sources: readonly StreamSource[]): void {
	const config = getConfig();
	const stream = launchedStreamToken();
	const size = (): SavedSize => ({
		resolution: config.resolution,
		framerate: config.framerate,
	});
	const before =
		adjusted?.stream === stream && isDeepStrictEqual(adjusted.to, size())
			? adjusted
			: undefined;
	Object.assign(config, before?.from);
	const from = size();
	adjusted = fitDeviceModeToPick(sources)
		? { stream, from, to: size() }
		: undefined;
	if (before !== undefined && adjusted === undefined)
		notificationRemove(CLAMPED_MODE_NOTIFICATION);
}

// A reused node (or a scan missing identity) cannot judge the saved camera.
function orientedSource(
	sources: readonly StreamSource[],
): StreamSource | undefined {
	const config = getConfig();
	const source = findSavedSource(config, sources);
	if (source === undefined || source.lost === true) return undefined;
	if (
		config.source_stable_id !== undefined &&
		(source.origin !== "capture" || source.stableId !== config.source_stable_id)
	)
		return undefined;
	// A carried format without an anchor is not a fresh pick. Neither it nor
	// the row's different default is evidence for rewriting the saved output.
	if (
		config.source_stable_id === undefined &&
		config.input_mode !== undefined &&
		source.origin === "capture" &&
		config.input_mode !== source.selectedInputMode
	)
		return undefined;
	return source;
}

/**
 * Clamp an out-of-ladder persisted encode target onto the nearest mode the
 * configured source can actually deliver. Returns whether the config changed.
 */
export function reconcilePersistedDeviceMode(
	sources: readonly StreamSource[],
	deps: PersistedModeClampDeps = defaultDeps(),
): boolean {
	const config = getConfig();
	if (config.resolution === undefined && config.framerate === undefined) {
		return false;
	}

	const { source_orientation: orientation, oriented_output: saved } = config;
	const target = {
		sourceId: findSavedSource(config, sources)?.id,
		pipeline: config.pipeline,
		videoCodec: config.video_codec,
		resolution: config.resolution,
		framerate: config.framerate,
		// As a Start opens it. The row says another one for a pick saved without an identity.
		inputMode: config.input_mode,
		orientation,
	};
	const known = { sources, lastSeenDevices: config.last_seen_devices };
	// A missing engine token or camera mode affects this open only. Even after
	// discovery drops an impossible orientation, its output is not a legacy mode.
	if (orientation !== undefined && !opensTurned(target, known)) return false;
	if (
		saved !== undefined &&
		saved.input_mode === config.input_mode &&
		saved.resolution === config.resolution &&
		saved.framerate === config.framerate
	) {
		const source = orientedSource(sources);
		// A legacy selection has no anchor. Follow the observed hardware across
		// renumbering, but never lend its output to a known replacement.
		const stableId =
			config.source_stable_id ??
			(source?.origin === "capture" ? source.stableId : undefined);
		const sameCamera =
			saved.stable_id !== undefined && stableId !== undefined
				? saved.stable_id === stableId
				: saved.camera === (config.source_stable_id ?? config.source);
		if (sameCamera) return false;
	}
	const nearest = clampPersistedDeviceMode(target, known);
	if (nearest === undefined) return false;

	const previousResolution = config.resolution;
	const previousFramerate = config.framerate;
	config.resolution = nearest.resolution;
	config.framerate = nearest.framerate;
	deps.persist();

	if (!notified) {
		notified = true;
		deps.notify(
			CLAMPED_MODE_NOTIFICATION,
			"warning",
			CLAMPED_MODE_MSG,
			0,
			true,
			true,
			true,
			CLAMPED_MODE_KEY,
			{
				resolution: nearest.resolution,
				framerate: nearest.framerate,
				...(previousResolution !== undefined ? { previousResolution } : {}),
				...(previousFramerate !== undefined ? { previousFramerate } : {}),
			},
		);
	}
	return true;
}

/**
 * Drop a saved camera orientation the selected camera's governing format can no
 * longer open (a replacement camera, a format it stopped offering), so it is
 * neither shown nor sent. A camera that is away keeps it: an unknown never
 * subtracts, and a replug of the same camera finds its choice again. The output
 * settings are never touched. Returns whether the config changed.
 */
export function reconcilePersistedSourceOrientation(
	sources: readonly StreamSource[],
	persist: () => void = saveConfig,
): boolean {
	const config = getConfig();
	const saved = config.source_orientation;
	if (saved === undefined || config.source === undefined) return false;
	const source = orientedSource(sources);
	if (source === undefined) return false;
	if (orientationDeliverable(source, saved, config.input_mode) !== false)
		return false;
	config.oriented_output = {
		camera: config.source_stable_id ?? config.source,
		stable_id: source.origin === "capture" ? source.stableId : undefined,
		input_mode: config.input_mode,
		resolution: config.resolution,
		framerate: config.framerate,
	};
	config.source_orientation = undefined;
	persist();
	return true;
}
