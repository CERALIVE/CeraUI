import { getActiveEncodeStatus } from "./active-encode-status.ts";
import { runningSize } from "./armed-stream-marker.ts";
import {
	getSourcesMessage,
	locateMainCamera,
	locateSecondCamera,
	mainCameraNumber,
} from "./sources.ts";
import { getStreamingBackend } from "./streaming-engine.ts";

const WAITS_FOR_MAIN = "composition_primary_absent";

function isSecondCamera(inputId: string): boolean {
	const layout = runningSize()?.composition;
	if (layout === undefined) return false;
	const second = locateSecondCamera(layout, getSourcesMessage().sources);
	return second?.secondary_input_id === inputId;
}

/**
 * The camera on air that Switch makes the main camera, while the running layout waits for
 * its own. Null when the engine would refuse the Switch, or end the layout: an engine
 * without live program output does, and that feature came in the same release as the swap.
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
		isSecondCamera(id)
		? id
		: null;
}

/**
 * What Switch to the camera already on air means. The engine takes one that does not swap
 * a waiting pair as leaving the layout, so a page that has not seen the swap yet, or a
 * program that is not proven, must not get that far.
 */
export function judgeOnAirSwitch(
	inputId: string,
): "send" | "already-main" | "refuse" {
	const running = runningSize();
	if (running?.composition === undefined) return "send";
	const main = locateMainCamera(running, getSourcesMessage().sources);
	if (main?.source === inputId) return "already-main";
	if (!isSecondCamera(inputId) || getLayoutSwapInput() === inputId)
		return "send";
	const capture = getActiveEncodeStatus()?.capture;
	return capture !== undefined && capture.suspension?.kind !== WAITS_FOR_MAIN
		? "send"
		: "refuse";
}
