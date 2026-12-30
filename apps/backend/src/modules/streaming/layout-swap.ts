import { runningSize } from "./armed-stream-marker.ts";
import {
	getSourcesMessage,
	locateMainCamera,
	locateSecondCamera,
	mainCameraNumber,
	resolveSourceRouting,
} from "./sources.ts";
import { getStreamingBackend } from "./streaming-engine.ts";

const WAITS_FOR_MAIN = "composition_primary_absent";

/** Whether the camera list has the running layout's second camera under this number. */
function isListedSecondCamera(inputId: string): boolean {
	const layout = runningSize()?.composition;
	if (layout === undefined) return false;
	const { sources } = getSourcesMessage();
	const second = locateSecondCamera(layout, sources);
	return (
		second?.secondary_input_id === inputId &&
		resolveSourceRouting(inputId, sources).ok
	);
}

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
	const isWaiting =
		capture?.suspension?.kind === WAITS_FOR_MAIN &&
		capture.transition === undefined;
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
 * answer of the engine or a stream that nobody knows must not get that far.
 */
export function judgeOnAirSwitch(
	inputId: string,
): "send" | "already-main" | "refuse" {
	const running = runningSize();
	if (running === undefined) return "refuse";
	const { composition } = running;
	if (composition === undefined) return "send";
	const { sources } = getSourcesMessage();
	const main = locateMainCamera(running, sources)?.source;
	if ([main, mainCameraNumber(running)].includes(inputId))
		return "already-main";
	const second = locateSecondCamera(composition, sources)?.secondary_input_id;
	const isOutsidePair =
		resolveSourceRouting(inputId, sources).ok &&
		![second, composition.secondary_input_id].includes(inputId);
	return isOutsidePair || getLayoutSwapInput() === inputId ? "send" : "refuse";
}
