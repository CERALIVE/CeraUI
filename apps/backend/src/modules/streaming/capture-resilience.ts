import type { CaptureStatus } from "@ceraui/cerastream";
import {
	isNetworkSourceSelected,
	type StreamSource,
} from "@ceraui/rpc/schemas";
import { getConfig } from "../config.ts";
import { emitEvent } from "../events/emit.ts";
import {
	notificationBroadcast,
	notificationRemove,
} from "../ui/notifications.ts";
import { getSourcesMessage } from "./sources.ts";

export const CAPTURE_STANDBY_LONG_NOTICE_MS = 600_000;

export interface CaptureResilienceDeps {
	readonly sources: () => readonly StreamSource[];
	/** The running stream reads a network input, for engines that do not say so. */
	readonly networkInput: () => boolean;
	readonly selectedSource?: () => string | undefined;
	readonly notify: typeof notificationBroadcast;
	readonly removeNotification: (name: string) => void;
	readonly emitEvent?: typeof emitEvent;
	readonly now: () => number;
	readonly setTimer: (
		callback: () => void,
		delayMs: number,
	) => ReturnType<typeof setTimeout> | number;
	readonly clearTimer: (timer: ReturnType<typeof setTimeout> | number) => void;
}

function defaultDeps(): Required<CaptureResilienceDeps> {
	return {
		sources: () => getSourcesMessage().sources,
		networkInput: () => isNetworkSourceSelected(getConfig()),
		selectedSource: () => {
			const { selected_video_input, source } = getConfig();
			return selected_video_input ?? source;
		},
		notify: notificationBroadcast,
		removeNotification: notificationRemove,
		emitEvent,
		now: Date.now,
		setTimer: (callback, delayMs) => {
			const timer = setTimeout(callback, delayMs);
			timer.unref?.();
			return timer;
		},
		clearTimer: clearTimeout,
	};
}

let deps = defaultDeps();
/** Each standing notice and the text it shows now. */
const standing = new Map<string, string>();
const lostInputs = new Map<string, string>();
/** Every input that has been live in this stream. */
const seenLive = new Set<string>();
let standbySince: number | undefined;
let networkReturns = false;
let standbyTimer: ReturnType<typeof setTimeout> | number | undefined;

function retract(name: string): void {
	if (!standing.delete(name)) return;
	deps.removeNotification(name);
}

function raise(
	name: string,
	message: string,
	key: string,
	params?: { name: string; activeCamera: string },
): void {
	if (standing.get(name) === message) return;
	// Taken down first: the sender may drop a second text for a name already shown.
	retract(name);
	standing.set(name, message);
	deps.notify(name, "warning", message, 0, true, true, true, key, params);
}

function clearStandbyTimer(): void {
	if (standbyTimer !== undefined) deps.clearTimer(standbyTimer);
	standbyTimer = undefined;
}

function retractAll(): void {
	clearStandbyTimer();
	standbySince = undefined;
	lostInputs.clear();
	seenLive.clear();
	for (const name of [...standing.keys()]) retract(name);
}

export function setCaptureResilienceDepsForTest(
	next: CaptureResilienceDeps | null,
): void {
	retractAll();
	deps = { ...defaultDeps(), ...next };
}

function cameraFor(
	id: string | undefined,
	sources: readonly StreamSource[],
): { readonly id: string; readonly displayName: string } | undefined {
	if (id === undefined) return undefined;
	const matches = sources.filter(
		(row) =>
			row.origin === "capture" &&
			(row.id === id || row.previousIds?.includes(id)),
	);
	const match = matches[0];
	return matches.length === 1 && match?.origin === "capture"
		? match
		: undefined;
}

function longStandby(): void {
	standbyTimer = undefined;
	if (standbySince === undefined) return;
	const remaining =
		CAPTURE_STANDBY_LONG_NOTICE_MS - (deps.now() - standbySince);
	if (remaining > 0) {
		standbyTimer = deps.setTimer(longStandby, remaining);
		return;
	}
	raise(
		"capture-standby-long",
		networkReturns
			? "No incoming video for over 10 minutes. Your stream stays live on a black picture and switches back by itself when the video returns."
			: "The stream has been on standby for over 10 minutes. It will resume when a camera returns.",
		networkReturns
			? "notifications.networkInputReturnsLong"
			: "notifications.captureStandbyLong",
	);
}

/** An absent capture block in a live partial frame is not recovery evidence. */
export function noteCaptureStatus(
	capture: CaptureStatus | undefined,
	streaming: boolean,
): void {
	if (!streaming) {
		retractAll();
		return;
	}
	if (capture === undefined) return;
	const sources = deps.sources();
	const activeId = capture.active_source?.input_id ?? capture.live_inputs[0];
	const activeCamera = cameraFor(activeId, sources)?.displayName;
	for (const id of capture.live_inputs) seenLive.add(id);
	for (const [id, name] of lostInputs) {
		if (!capture.live_inputs.includes(id)) continue;
		lostInputs.delete(id);
		deps.emitEvent("capture_input_returned", {
			name,
			activeCamera: id === activeId,
		});
	}
	const lost = new Set<string>();
	if (capture.state !== "standby" && activeCamera !== undefined) {
		const selected = cameraFor(deps.selectedSource(), sources);
		for (const { input_id } of capture.degraded_inputs) {
			const camera = cameraFor(input_id, sources);
			if (camera === undefined || input_id === activeId) continue;
			// The engine also lists what it only probed, such as HDMI without a signal.
			// It refuses a Start without the selected source, so that one had been live
			// even if this process started later and never saw it.
			if (!seenLive.has(input_id) && camera.id !== selected?.id) continue;
			const name = camera.displayName;
			const id = `capture-input-lost:${input_id}`;
			lost.add(id);
			raise(
				id,
				`Camera ${name} lost — streaming continues on ${activeCamera}`,
				"notifications.captureInputLost",
				{ name, activeCamera },
			);
			if (!lostInputs.has(input_id)) {
				lostInputs.set(input_id, name);
				deps.emitEvent("capture_input_lost", { name, activeCamera: false });
			}
		}
	}
	for (const id of [...standing.keys()]) {
		if (id.startsWith("capture-input-lost:") && !lost.has(id)) retract(id);
	}

	if (capture.state === "standby") {
		networkReturns = capture.network_auto_resume === true;
		const network =
			capture.network_auto_resume !== undefined || deps.networkInput();
		if (networkReturns) {
			raise(
				"capture-standby",
				"The incoming video stopped. Your stream stays live on a black picture and switches back by itself when the video returns.",
				"notifications.networkInputReturns",
			);
		} else if (network) {
			raise(
				"capture-standby",
				"The incoming video stopped and won't resume by itself. Press Stop Stream, then Start Stream.",
				"notifications.networkInputStandby",
			);
		} else {
			raise(
				"capture-standby",
				"All cameras lost — the stream is on standby and resumes automatically when a camera returns",
				"notifications.captureStandby",
			);
		}
		if (standbySince === undefined) {
			standbySince = capture.standby_since_ms ?? deps.now();
			deps.emitEvent("capture_standby_entered", {
				durationSec: Math.max(0, (deps.now() - standbySince) / 1000),
				...(network ? { input: "network" as const } : {}),
			});
		}
		// An input that needs Stop and Start already has a notice asking for it, so the
		// reminder is only for what returns by itself.
		if (network && !networkReturns) {
			clearStandbyTimer();
			retract("capture-standby-long");
		} else if (standbyTimer === undefined) {
			longStandby();
		}
	} else {
		if (standbySince !== undefined)
			deps.emitEvent("capture_standby_exited", {
				durationSec: Math.max(0, (deps.now() - standbySince) / 1000),
			});
		clearStandbyTimer();
		standbySince = undefined;
		retract("capture-standby");
		retract("capture-standby-long");
	}

	const suspension = capture.suspension?.kind;
	const notices = [
		[
			"composition_primary_absent",
			"capture-composition-suspended",
			"notifications.captureCompositionSuspended",
			"Main camera lost — showing the second camera full screen; picture-in-picture returns automatically",
		],
		[
			"passthrough_source_absent",
			"capture-passthrough-suspended",
			"notifications.capturePassthroughSuspended",
			"The camera is unavailable — streaming continues on standby and restores its usual mode automatically",
		],
		[
			"rate_adapted",
			"capture-rate-adapted",
			"notifications.captureRateAdapted",
			"Streaming at the backup camera's available quality; your settings return when the main camera is back",
		],
	] as const;
	for (const [kind, id, key, message] of notices) {
		if (suspension === kind) raise(id, message, key);
		else retract(id);
	}
}
