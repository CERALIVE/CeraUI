import type { CaptureStatus } from "@ceraui/cerastream";
import {
	isNetworkSourceSelected,
	type SavedComposition,
	type StreamSource,
} from "@ceraui/rpc/schemas";
import { getConfig } from "../config.ts";
import { emitEvent } from "../events/emit.ts";
import {
	notificationBroadcast,
	notificationRemove,
	settleNotifications,
} from "../ui/notifications.ts";
import {
	type ArmedStreamConfig,
	followLiveAudio,
	runningSize,
} from "./armed-stream-marker.ts";
import {
	currentStableId,
	isSameCamera,
	withoutPort,
} from "./camera-identity.ts";
import { captureWritePending } from "./config-change-staging.ts";
import { noteSourceLossTold } from "./lifecycle-indicators.ts";
import {
	cameraLists,
	getSourcesMessage,
	modelName,
	noteCameraInUse,
} from "./sources.ts";

export const CAPTURE_STANDBY_LONG_NOTICE_MS = 600_000;

export interface CaptureResilienceDeps {
	readonly sources: () => readonly StreamSource[];
	/** The running stream reads a network input, for engines that do not say so. */
	readonly networkInput: () => boolean;
	/** What the operator chose: the source and the second camera of a composition. */
	readonly selectedInputs?: () => readonly string[];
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
		selectedInputs: () => {
			const { selected_video_input, source } = getConfig();
			return [
				selected_video_input ?? source,
				layoutOnAir()?.secondary_input_id,
			].filter((id) => id !== undefined);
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
/** What the stream waits for on black, with the notice and what it says after ten minutes. */
const BLACK_NOTICES = {
	camera: {
		now: "notifications.captureStandby",
		message:
			"All cameras lost — the stream is on standby and resumes automatically when a camera returns",
		later: "notifications.captureStandbyLong",
		reminder:
			"The stream has been on standby for over 10 minutes. It will resume when a camera returns.",
	},
	"network that returns": {
		now: "notifications.networkInputReturns",
		message:
			"The incoming video stopped. Your stream stays live on a black picture and switches back by itself when the video returns.",
		later: "notifications.networkInputReturnsLong",
		reminder:
			"No incoming video for over 10 minutes. Your stream stays live on a black picture and switches back by itself when the video returns.",
	},
	// Its notice asks for Stop and Start already, so there is nothing to add later.
	"network that ended": {
		now: "notifications.networkInputStandby",
		message:
			"The incoming video stopped and won't resume by itself. Press Stop Stream, then Start Stream.",
	},
} as const;
type BlackInput = keyof typeof BLACK_NOTICES;
/** Each standing notice and the text it shows now. */
const standing = new Map<string, string>();
const UNNAMED_LOSS = "capture-input-lost:unnamed";
/** Every notice about a lost camera, also the one that comes from the camera list. */
const CAMERA_NOTICES = ["capture-", "active-source-lost"];
/** A camera as the source list described it. The engine names an identity or not. */
interface SeenCamera {
	readonly id: string;
	readonly name: string;
	readonly stableId: string | undefined;
}
interface LostCamera extends SeenCamera {
	/** Its notice on screen. A camera that got its number later can have one too. */
	notice: string | undefined;
	/** The list has had it gone, or under another number, since the loss. */
	relisted: boolean;
}
/**
 * The cameras lost in this stream, by identity, or by number without one: another
 * camera can have the number by now.
 */
const lostCameras = new Map<string, LostCamera>();
/** The inputs live now, each with how many camera lists had been asked for before. */
let liveSince = new Map<string, number>();
/** Every input that has been live in this stream, with the camera it was then. */
const seenLive = new Map<string, SeenCamera | undefined>();
/** The saved layout and its second camera's name, when this stream runs without it. */
let leftOut: ArmedStreamConfig["second_camera_left_out"];
let standbySince: number | undefined;
let blackInput: BlackInput = "camera";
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
	lostCameras.clear();
	liveSince.clear();
	seenLive.clear();
	leftOut = undefined;
	for (const name of [...standing.keys()]) retract(name);
	noteSourceLossTold(false);
}

export function setCaptureResilienceDepsForTest(
	next: CaptureResilienceDeps | null,
): void {
	retractAll();
	deps = { ...defaultDeps(), ...next };
}

function cameraFor(
	id: string,
	sources: readonly StreamSource[],
): SeenCamera | undefined {
	const matches = sources.filter(
		(row) =>
			row.origin === "capture" &&
			(row.id === id || row.previousIds?.includes(id)),
	);
	const match = matches[0];
	return matches.length === 1 && match?.origin === "capture"
		? { id: match.id, name: match.displayName, stableId: match.stableId }
		: undefined;
}

/**
 * The camera to remember for a number. The list can have it without an identity: the row
 * of the pulled main camera has none, and CeraUI's own scan cannot tell a camera with a
 * twin. Such a row never replaces a camera of that name whose identity is known.
 */
function cameraToRemember(
	id: string,
	sources: readonly StreamSource[],
): SeenCamera | undefined {
	const known = seenLive.get(id);
	const row = cameraFor(id, sources);
	if (row === undefined) return known;
	if (row.stableId !== undefined) return row;
	if (row.name === known?.name) return known;
	// Not seen live yet, for example because CeraUI restarted during the stream. The row of
	// a pulled camera is made from the remembered device, which has the identity.
	const seen = getConfig().last_seen_devices?.find(({ id }) => id === row.id);
	return { ...row, stableId: seen?.stableId };
}

/** Also in the record of the stream, for a CeraUI that restarts while it runs. */
function setLeftOut(missing: typeof leftOut): void {
	leftOut = missing;
	followLiveAudio({ second_camera_left_out: missing });
}

/** Whether the saved layout has the second camera of this one. */
function isSaved({
	secondary_input_id: number,
	secondary_stable_id: stableId,
}: SavedComposition): boolean {
	const { composition: saved } = getConfig();
	return stableId && saved?.secondary_stable_id
		? isSameCamera(stableId, saved.secondary_stable_id)
		: saved?.secondary_input_id === number;
}

/**
 * The second camera that this stream runs without, as long as the operator wants it. The
 * saved layout can have another one by now, or be turned off.
 */
function missingSecondCamera(): typeof leftOut {
	return leftOut && isSaved(leftOut.layout) ? leftOut : undefined;
}

/**
 * The layout that this stream runs. The saved one can be for the next stream only, so it
 * counts when it has the same second camera, with the number that has now, or when CeraUI
 * has no record of the launch. There is none while the second camera is missing since the
 * start: only another camera can have its number then.
 */
export function layoutOnAir(): SavedComposition | undefined {
	if (missingSecondCamera()) return undefined;
	const running = runningSize();
	const layout = running?.composition;
	return running === undefined || (layout && isSaved(layout))
		? getConfig().composition
		: layout;
}

/**
 * The name a camera had when it was last plugged in. CeraUI can have seen it only before it
 * met another one with that serial, and then nothing is remembered under its identity of
 * today. All with one serial are of one model, so any of them has the name, but its `#2` is
 * its own.
 */
function lastName(stableId: string): string | undefined {
	const seen = getConfig().last_seen_devices ?? [];
	const itself = seen.find((d) => d.stableId === stableId);
	if (itself !== undefined) return itself.displayName;
	const serial = (id: string | undefined) => withoutPort(id) ?? id;
	const twin = seen.find((d) => serial(d.stableId) === serial(stableId));
	return twin && modelName(twin.displayName);
}

/**
 * The camera a number stands for when CeraUI could not name it while it was live, because
 * it has been away since before a restart of CeraUI for example. Another camera can have
 * the number by now, so for one that the operator chose the saved identity tells.
 */
function unnamedCamera(
	id: string,
	sources: readonly StreamSource[],
	layout: SavedComposition | undefined,
): SeenCamera | undefined {
	const { source, source_stable_id } = getConfig();
	const saved =
		id === layout?.secondary_input_id
			? layout.secondary_stable_id
			: id === source
				? source_stable_id
				: undefined;
	if (saved === undefined) return cameraToRemember(id, sources);
	const stableId = currentStableId(saved);
	const name = lastName(stableId);
	return name === undefined ? undefined : { id, name, stableId };
}

/** Whether both are the identity of one camera, in the same USB port. */
function isIdentity(a: string | undefined, b: string | undefined): boolean {
	return (
		a !== undefined &&
		b !== undefined &&
		currentStableId(a) === currentStableId(b)
	);
}

/** Whether the list has this camera under this number. */
function isListed(
	{ stableId }: SeenCamera,
	id: string,
	sources: readonly StreamSource[],
): boolean {
	const row = cameraFor(id, sources);
	return row?.id === id && isIdentity(stableId, row.stableId);
}

/**
 * A camera without a serial has another identity in another USB port. From now on the one
 * under this number is remembered by the new one: it is the camera that had the number, or
 * else another one that is lost. In a standby nobody was reported lost.
 */
function followToPort(id: string, stableId: string): void {
	const known = [
		seenLive.get(id),
		...lostCameras.values(),
		...seenLive.values(),
	].map((camera) => camera?.stableId);
	if (known.some((before) => isIdentity(before, stableId))) return;
	const before = known.find((camera) => isSameCamera(camera, stableId));
	if (before === undefined) return;
	for (const [number, camera] of seenLive)
		if (camera?.stableId === before)
			seenLive.set(number, { ...camera, stableId });
	const lost = lostCameras.get(before);
	if (lost === undefined) return;
	lostCameras.delete(before);
	lostCameras.set(stableId, { ...lost, stableId });
}

/** Whether the engine waits for this camera by its identity: another one has its number. */
export function isWaitedFor(
	{ stableId }: Pick<SeenCamera, "stableId">,
	waiting: CaptureStatus["degraded_inputs"],
): boolean {
	return (
		stableId !== undefined &&
		waiting.some(
			({ input_id }) =>
				input_id === stableId || stableId.startsWith(`${input_id}@`),
		)
	);
}

/**
 * Whether the camera list was asked for after this number went on air. An older one can
 * still have the camera that had the number before.
 */
function isListedSinceLive(id: string): boolean {
	const since = liveSince.get(id);
	return since !== undefined && cameraLists().answered > since;
}

/**
 * Whether a lost camera is the one live under this number.
 *
 * The list can be from before another camera took the number, and the engine lists a
 * pulled camera for some seconds. So the list counts when it was asked for after the
 * number went live. It also counts when it has the camera as plugged in again, unless
 * the engine still waits for that camera: under its old number, or under the identity
 * once another camera has that.
 */
function isBack(
	lost: LostCamera,
	id: string,
	sources: readonly StreamSource[],
	waiting: CaptureStatus["degraded_inputs"],
): boolean {
	if (lost.stableId === undefined) return lost.id === id;
	if (!isIdentity(lost.stableId, cameraFor(id, sources)?.stableId))
		return false;
	if (isListedSinceLive(id)) return true;
	return (
		lost.relisted &&
		isListed(lost, id, sources) &&
		!waiting.some(({ input_id }) => input_id === lost.id) &&
		!isWaitedFor(lost, waiting)
	);
}

/**
 * The layout's second camera, when a list asked for after the last change on air does not
 * have it. The engine does not always report that loss under a number that CeraUI knows:
 * both cameras can drop out and the main one come back on its number, a new one can get its
 * place before the loss was reported, and CeraUI can have restarted meanwhile. When both
 * report one serial, the main one in another USB port can look like the second.
 */
function goneSecondCamera(
	{ live_inputs: live, degraded_inputs: waiting }: CaptureStatus,
	sources: readonly StreamSource[],
	layout: SavedComposition | undefined,
): SeenCamera | undefined {
	// Without an identity the layout goes by its number.
	if (layout?.secondary_stable_id === undefined) return undefined;
	if (!live.every(isListedSinceLive)) return undefined;
	const { secondary_input_id: number, secondary_stable_id: secondId } = layout;
	// One on air that the list does not name can be the second camera.
	const isUnknown = (id: string) => {
		const row = cameraFor(id, sources);
		return !row || (row.id === number && row.stableId === undefined);
	};
	if (live.some(isUnknown)) return undefined;
	const [only, ...others] = sources.flatMap((row) =>
		row.origin === "capture" && isSameCamera(secondId, row.stableId)
			? [row]
			: [],
	);
	if (only !== undefined) {
		// One camera is not both of the layout: on the main one's number it is that one,
		// unless a warning says already that the main one is lost.
		const { source, source_stable_id: main } = getConfig();
		const isMainLost = [...lostCameras.values()].some(
			({ stableId, notice }) => notice && isSameCamera(main, stableId),
		);
		const isMain =
			only.id === source && !isMainLost && isSameCamera(main, only.stableId);
		if (isMain && others.length === 0)
			return unnamedCamera(number, sources, layout);
	}
	const second =
		[...seenLive.values()].find((camera) =>
			isSameCamera(secondId, camera?.stableId),
		) ?? unnamedCamera(number, sources, layout);
	if (only === undefined || second === undefined) return second;
	// Plugged in again. It can be for the next stream only. Then the record of the launch
	// does not have it, and the engine does not wait for it. The engine names each camera of
	// a layout, on air or not, until another one gets its place. After that it does not put
	// this one back on air.
	const isOnAir = live.some((id) =>
		isSameCamera(secondId, cameraFor(id, sources)?.stableId),
	);
	// During a live change it can already run the new layout, and the record has the old one.
	const wasOnAir =
		(runningSize()?.composition !== undefined && !captureWritePending()) ||
		isWaitedFor(second, waiting) ||
		waiting.some(({ input_id }) => isSameCamera(secondId, input_id));
	return wasOnAir && !isOnAir ? second : undefined;
}

/** The one notice while viewers see black. After ten minutes the same one says so. */
function tellBlack(since: number): void {
	const notice = BLACK_NOTICES[blackInput];
	if (!("later" in notice)) {
		clearStandbyTimer();
		raise("capture-standby", notice.message, notice.now);
		return;
	}
	const remaining = CAPTURE_STANDBY_LONG_NOTICE_MS - (deps.now() - since);
	if (remaining <= 0) {
		raise("capture-standby", notice.reminder, notice.later);
		return;
	}
	raise("capture-standby", notice.message, notice.now);
	standbyTimer ??= deps.setTimer(() => {
		standbyTimer = undefined;
		tellBlack(since);
	}, remaining);
}

/**
 * A stream that started by itself runs without its layout's second camera, which
 * is away. The next status frame tells the operator, by the name the camera had
 * when it was last plugged in.
 *
 * A layout without an identity has only a number, and cameras trade those. It means
 * the camera that has the number or else the only one that had it, never the main one.
 * When it can be one of several, the number is all there is to tell. So it is for one
 * that was unplugged before a list named it.
 */
export function noteSecondCameraLeftOut(
	layout: SavedComposition,
	mainId: string | undefined,
): void {
	const { secondary_input_id: id, secondary_stable_id: stableId } = layout;
	const seen = getConfig().last_seen_devices ?? [];
	if (stableId !== undefined) {
		setLeftOut({ layout, name: lastName(currentStableId(stableId)) ?? id });
		return;
	}
	const others = seen.filter((d) => d.id !== mainId);
	const had = others.filter((d) => d.previousIds?.includes(id));
	const camera =
		others.find((d) => d.id === id) ?? (had.length === 1 ? had[0] : undefined);
	setLeftOut({
		// Its identity tells when the operator puts it on air.
		layout: { ...layout, secondary_stable_id: camera?.stableId },
		name: camera?.displayName ?? id,
	});
}

/**
 * Whether the camera that was missing at the start is on air by now. Its name does not
 * say so: two cameras of one model can have the same. In another USB port it is a spare
 * only, until the layout has it there.
 *
 * Only `"maybe"` while the list is from before its number went on air. Another camera can
 * have the number since.
 */
function isLeftOutOnAir(
	{ secondary_input_id: number, secondary_stable_id: away }: SavedComposition,
	live: readonly string[],
	sources: readonly StreamSource[],
): boolean | "maybe" {
	const chosen = getConfig().composition?.secondary_stable_id;
	const stableId = isSameCamera(away, chosen) ? chosen : away;
	if (stableId === undefined) return live.includes(number);
	const listed = live.filter(
		(id) => cameraFor(id, sources)?.stableId === currentStableId(stableId),
	);
	return listed.some(isListedSinceLive) || (listed.length > 0 && "maybe");
}

/** An absent capture block in a live partial frame is not recovery evidence. */
export function noteCaptureStatus(
	capture: CaptureStatus | undefined,
	streaming: boolean,
	activeInput?: string,
): void {
	if (!streaming) {
		retractAll();
		settleNotifications(CAMERA_NOTICES);
		return;
	}
	if (capture === undefined) return;
	const sources = deps.sources();
	// The engine lists the open cameras in no order that says which one is on air.
	const [onlyLive, ...othersLive] = capture.live_inputs;
	const activeId =
		activeInput ??
		capture.active_source?.input_id ??
		(othersLive.length === 0 ? onlyLive : undefined);
	const running = runningSize();
	// A stream that ran before this CeraUI, or that was restored.
	leftOut ??= running?.second_camera_left_out;
	const isBackOnAir =
		leftOut && isLeftOutOnAir(leftOut.layout, capture.live_inputs, sources);
	// For good: it is on air by now, or a layout with another one is.
	if (leftOut && (running?.composition || isBackOnAir === true))
		setLeftOut(undefined);
	const layout = layoutOnAir();
	const { asked } = cameraLists();
	liveSince = new Map(
		capture.live_inputs.map((id) => [id, liveSince.get(id) ?? asked]),
	);
	const live = new Map(
		capture.live_inputs.map((id) => [id, cameraToRemember(id, sources)]),
	);
	for (const [id, camera] of live)
		if (camera?.stableId) followToPort(id, camera.stableId);
	for (const [id, camera] of live) seenLive.set(id, camera);
	// Not one that only stands in for the main camera while this one is missing.
	const chosen = [layout?.secondary_stable_id, getConfig().source_stable_id];
	for (const id of capture.live_inputs) {
		const stableId = cameraFor(id, sources)?.stableId;
		if (stableId && chosen.includes(stableId) && isListedSinceLive(id))
			noteCameraInUse(stableId);
	}
	const knownLost = (camera: SeenCamera | undefined) =>
		[...lostCameras.values()].find(({ stableId }) =>
			isSameCamera(camera?.stableId, stableId),
		);
	/** Live under any number now, so not the one that is lost under another. */
	const isLive = (camera: SeenCamera) =>
		capture.live_inputs.some((id) =>
			isIdentity(seenLive.get(id)?.stableId, camera.stableId),
		);
	/** The same, but only when the list says so: another camera can be live there by now. */
	const isListedLive = (camera: SeenCamera) =>
		capture.live_inputs.some((id) =>
			isIdentity(cameraFor(id, sources)?.stableId, camera.stableId),
		);
	// An unplugged camera leaves the source list and another can take its id, so the
	// camera that was live there, or was reported lost, comes first.
	const cameraAt = (id: string) => {
		const known = [
			seenLive.get(id),
			[...lostCameras.values()].find((camera) => camera.id === id),
		].flatMap((camera) => camera ?? []);
		if (capture.live_inputs.includes(id)) return known[0];
		const away = known.find((camera) => !isLive(camera));
		if (away !== undefined) return away;
		const saved = unnamedCamera(id, sources, layout);
		const isBackOnAir = capture.live_inputs.some((live) =>
			isSameCamera(saved?.stableId, seenLive.get(live)?.stableId),
		);
		return isBackOnAir ? undefined : (knownLost(saved) ?? saved);
	};
	const activeCamera =
		activeId === undefined ? undefined : cameraAt(activeId)?.name;
	for (const [key, camera] of lostCameras) {
		camera.relisted ||= !isListed(camera, camera.id, sources);
		const id = capture.live_inputs.find((live) =>
			isBack(camera, live, sources, capture.degraded_inputs),
		);
		if (id === undefined) continue;
		lostCameras.delete(key);
		deps.emitEvent("capture_input_returned", {
			name: camera.name,
			activeCamera: id === activeId,
		});
	}
	const currentId = (id: string) => cameraFor(id, sources)?.id ?? id;
	const selected = deps.selectedInputs().map(currentId);
	const [mainId] = selected;
	const lost = new Set<string>();
	const mainStableId = getConfig().source_stable_id;
	const isMainLive = capture.live_inputs.some((id) =>
		isSameCamera(mainStableId, seenLive.get(id)?.stableId),
	);
	const isUnnamedLoss = capture.degraded_inputs.some(
		({ input_id }) =>
			input_id !== activeId &&
			currentId(input_id) === mainId &&
			(activeCamera === undefined || cameraAt(input_id) === undefined),
	);
	if (capture.state !== "standby" && isUnnamedLoss && !isMainLive) {
		lost.add(UNNAMED_LOSS);
		raise(
			UNNAMED_LOSS,
			"A camera was lost. Your stream stays live.",
			"notifications.captureLost",
		);
	}
	if (capture.state !== "standby" && activeCamera !== undefined) {
		const raiseLost = (id: string, name: string) => {
			lost.add(id);
			raise(
				id,
				`Camera ${name} lost — streaming continues on ${activeCamera}`,
				"notifications.captureInputLost",
				{ name, activeCamera },
			);
		};
		const raiseCamera = (key: string, camera: LostCamera) => {
			const byNumber = `capture-input-lost:${camera.id}`;
			camera.notice ??= standing.has(byNumber)
				? `${byNumber}:${key}`
				: byNumber;
			raiseLost(camera.notice, camera.name);
		};
		for (const { input_id } of capture.degraded_inputs) {
			const camera = cameraAt(input_id);
			if (camera === undefined || input_id === activeId) continue;
			// The engine also lists what it only probed, such as HDMI without a signal.
			// That is a loss only for a camera the operator is counting on.
			if (!seenLive.has(input_id) && !selected.includes(currentId(input_id)))
				continue;
			const { name, stableId } = camera;
			const key = stableId ?? input_id;
			const seen = { id: input_id, name, stableId };
			const known = lostCameras.get(key);
			const relisted = !isListed(seen, input_id, sources);
			const now = known ?? { ...seen, notice: undefined, relisted };
			raiseCamera(key, now);
			if (known === undefined) {
				lostCameras.set(key, now);
				deps.emitEvent("capture_input_lost", { name, activeCamera: false });
			}
		}
		const second = goneSecondCamera(capture, sources, layout);
		if (second?.stableId && !knownLost(second)) {
			const { name, stableId } = second;
			lostCameras.set(stableId, {
				...second,
				notice: undefined,
				relisted: true,
			});
			deps.emitEvent("capture_input_lost", { name, activeCamera: false });
		}
		// Once another camera has its number, the engine waits for a lost one by its
		// identity, or gives its place to the new one and forgets it.
		for (const [key, camera] of lostCameras) {
			if (
				!isListedLive(camera) &&
				(isSameCamera(layout?.secondary_stable_id, camera.stableId) ||
					isWaitedFor(camera, capture.degraded_inputs))
			)
				raiseCamera(key, camera);
		}
		// It can have been on air between two lists. Then it has a warning already.
		const missing = missingSecondCamera();
		const isRaised = [...lostCameras.values()].some(
			({ stableId, notice }) =>
				notice &&
				lost.has(notice) &&
				isIdentity(getConfig().composition?.secondary_stable_id, stableId),
		);
		if (missing !== undefined && !isBackOnAir && !isRaised)
			raiseLost("capture-input-lost:second-camera", missing.name);
	}
	for (const id of [...standing.keys()]) {
		if (id.startsWith("capture-input-lost:") && !lost.has(id)) retract(id);
	}
	for (const camera of lostCameras.values())
		if (camera.notice && !lost.has(camera.notice)) camera.notice = undefined;

	const isMainLost = [...lostCameras.values()].some(
		({ id, stableId, notice }) =>
			notice !== undefined &&
			(mainStableId && stableId
				? isSameCamera(mainStableId, stableId)
				: currentId(id) === mainId),
	);
	noteSourceLossTold(
		capture.state === "standby" || lost.has(UNNAMED_LOSS) || isMainLost,
	);

	if (capture.state === "standby") {
		const network =
			capture.network_auto_resume !== undefined || deps.networkInput();
		if (capture.network_auto_resume) blackInput = "network that returns";
		else blackInput = network ? "network that ended" : "camera";
		if (standbySince === undefined) {
			standbySince = capture.standby_since_ms ?? deps.now();
			deps.emitEvent("capture_standby_entered", {
				durationSec: Math.max(0, (deps.now() - standbySince) / 1000),
				...(network ? { input: "network" as const } : {}),
			});
		}
		tellBlack(standbySince);
	} else {
		if (standbySince !== undefined)
			deps.emitEvent("capture_standby_exited", {
				durationSec: Math.max(0, (deps.now() - standbySince) / 1000),
			});
		clearStandbyTimer();
		standbySince = undefined;
		retract("capture-standby");
	}
	settleNotifications(CAMERA_NOTICES);
}
