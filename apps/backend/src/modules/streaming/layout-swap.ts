import { launchedStreamToken, runningSize } from "./armed-stream-marker.ts";
import { currentStableId } from "./camera-identity.ts";
import { captureWritePending } from "./config-change-staging.ts";
import {
	cameraOnNumber,
	getSourceSelectionTokens,
	getSourcesMessage,
	locateMainCamera,
	locateSecondCamera,
	mainCameraNumber,
	onDeviceList,
	resolveSourceRouting,
} from "./sources.ts";
import { getIsStreaming } from "./streaming.ts";
import { getStreamingBackend } from "./streaming-engine.ts";

const WAITS_FOR_MAIN = "composition_primary_absent";

/**
 * What is left to save of the switches that the engine has made, in their order. A step
 * answers false while no list says which two cameras the pair has now. Until then the
 * saved pair and the record of the running stream stay as they are.
 */
let unsaved: (() => boolean)[] = [];
let unsavedOf: string | undefined;
let stopListening: (() => void) | undefined;

/** Another stream, or a main camera chosen since, is not for these switches any more. */
const streamNow = (): string | undefined =>
	getIsStreaming()
		? `${launchedStreamToken()}:${getSourceSelectionTokens().selection}`
		: undefined;

/** Save a switch: now, or with the first list that names its camera. */
export function saveSwitch(...steps: (() => boolean)[]): void {
	if (unsavedOf !== streamNow()) unsaved = [];
	unsaved.push(...steps);
	while (unsaved[0]?.()) unsaved.shift();
	unsavedOf = streamNow();
	if (unsavedOf === undefined) unsaved = [];
	if (unsaved.length > 0)
		stopListening ??= onDeviceList(() => {
			if (!captureWritePending()) saveSwitch();
		});
	else {
		stopListening?.();
		stopListening = undefined;
	}
}

/** Whether the engine's list has the running layout's second camera under this number. */
function isListedSecondCamera(inputId: string): boolean {
	const second = runningSize()?.composition?.secondary_stable_id;
	return (
		second !== undefined &&
		cameraOnNumber(inputId).stableId === currentStableId(second) &&
		resolveSourceRouting(inputId, getSourcesMessage().sources).ok
	);
}

const waitsForMain = (): boolean =>
	getStreamingBackend().liveProgram()?.encode?.capture?.suspension?.kind ===
	WAITS_FOR_MAIN;

/**
 * The camera on air that Switch makes the main camera, while the running layout waits for
 * its own. Null when the engine would refuse the Switch, or end the layout: an engine
 * without live program output does, and that feature came in the same release as the swap.
 * Null too until the camera list has it: a camera can be on air again before that.
 */
export function getLayoutSwapInput(): string | null {
	const program = getStreamingBackend().liveProgram();
	if (!program?.encode || !program.sessionId || program.isTrialPicture)
		return null;
	const { active_input: id, capture, switch_targets } = program.encode;
	const isWaiting = waitsForMain() && capture?.transition === undefined;
	const canSwitch =
		program.encode.passthrough !== true &&
		switch_targets?.some((target) => target.input_id === id);
	if (id === undefined || !isWaiting || !canSwitch) return null;
	const running = runningSize();
	return running !== undefined &&
		mainCameraNumber(running) !== undefined &&
		isListedSecondCamera(id)
		? id
		: null;
}

/**
 * What Switch to the camera already on air means. The engine takes one that does not swap
 * a waiting pair as leaving the layout. So it only gets the swap that is offered, and a
 * camera that is surely not of the pair. A page that has not seen the swap yet, a lost
 * answer of the engine, a switch that is not saved yet or a stream that nobody knows must
 * not get that far.
 */
export function judgeOnAirSwitch(
	inputId: string,
): "send" | "already-main" | "refuse" {
	const running = runningSize();
	if (running === undefined) return "refuse";
	if (unsaved.length > 0 && unsavedOf === streamNow()) return "refuse";
	const { composition } = running;
	// The offer first: the camera can be on the number that the main one had.
	if (composition === undefined || getLayoutSwapInput() === inputId)
		return "send";
	const { sources } = getSourcesMessage();
	if (locateMainCamera(running, sources)?.source === inputId)
		return "already-main";
	// A camera on the main one's number is that one, unless the layout is without it.
	if (mainCameraNumber(running) === inputId)
		return waitsForMain() ? "refuse" : "already-main";
	const second = locateSecondCamera(composition, sources)?.secondary_input_id;
	const isOutsidePair =
		resolveSourceRouting(inputId, sources).ok &&
		![second, composition.secondary_input_id].includes(inputId);
	return isOutsidePair ? "send" : "refuse";
}
