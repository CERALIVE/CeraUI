import type { SavedComposition, StreamSource } from "@ceraui/rpc/schemas";
import { getConfig } from "../config.ts";
import { getActiveEncodeStatus } from "./active-encode-status.ts";
import { launchedStreamToken, runningSize } from "./armed-stream-marker.ts";
import {
	currentStableId,
	isSameCamera,
	usbPortOfNumber,
} from "./camera-identity.ts";
import { isWaitedFor } from "./capture-resilience.ts";
import {
	getSourcesMessage,
	isListDue,
	isNamed,
	placeTaker,
	provenCamera,
	resolveSourceRouting,
} from "./sources.ts";
import { getStreamingBackend } from "./streaming-engine.ts";

const WAITS_FOR_MAIN = "composition_primary_absent";

/**
 * A switch while the layout waits for its main camera, and all that is saved once the engine
 * has made it. It is complete before the engine is asked, so nothing is looked up later.
 */
export interface LayoutSwitch {
	/** The stream it is for, see `launchedStreamToken`. */
	readonly stream: number;
	readonly stableId: string;
	readonly usbPort: string | undefined;
	readonly sources: readonly StreamSource[];
	/** The layout with its second camera from then on. */
	readonly composition: SavedComposition;
	/** The camera had the second place of the layout, and the main one gets that. */
	readonly isSwap: boolean;
}

/**
 * What Switch to this camera makes of the running layout. When it has the second place, the
 * old main camera gets that, as in the engine. Undefined unless the resulting pair is two
 * different cameras with a proven identity.
 */
function switchTo(inputId: string): LayoutSwitch | undefined {
	const running = runningSize();
	const layout = running?.composition;
	const main = running?.source_stable_id;
	const second = layout?.secondary_stable_id;
	const stableId = provenCamera(inputId);
	const { sources } = getSourcesMessage();
	if (!layout || !stableId || !isNamed(second)) return undefined;
	if (!resolveSourceRouting(inputId, sources).ok) return undefined;

	// The settings follow a camera to a new number, the record of the stream does not.
	const { source, source_stable_id, composition } = getConfig();
	const mainNumber = source_stable_id === main ? source : running.source;
	const secondNumber =
		composition?.secondary_stable_id === second
			? composition.secondary_input_id
			: layout.secondary_input_id;
	// A camera that the stream already had comes back as itself, also on this number. Then the
	// engine goes on waiting for the one that is away.
	const waiting =
		getStreamingBackend().liveProgram()?.encode?.capture?.degraded_inputs ?? [];
	const takerOf = (away: string, number: string) =>
		isWaitedFor({ stableId: away }, waiting)
			? undefined
			: placeTaker(away, number);
	const isMain = isSameCamera(main, stableId);
	const isSwap =
		isSameCamera(second, stableId) ||
		(!isMain && takerOf(second, secondNumber) === stableId);
	let pair = { id: secondNumber, stableId: second };
	if (isSwap) {
		if (isMain || !isNamed(main) || mainNumber === undefined) return undefined;
		const taker = takerOf(main, mainNumber);
		if (taker !== undefined && taker !== stableId) return undefined;
		pair = { id: mainNumber, stableId: main };
	}
	return {
		stream: launchedStreamToken(),
		stableId,
		usbPort: usbPortOfNumber(inputId),
		sources,
		composition: {
			...layout,
			secondary_input_id: pair.id,
			secondary_stable_id: currentStableId(pair.stableId),
		},
		isSwap,
	};
}

/**
 * The sources that have Switch while the running layout waits for its main camera, and
 * whether it can be pressed now. Null when no layout waits: then every source off air has it.
 * A camera that is not known well enough is there only while a list is due that can name it.
 *
 * The camera on air has it only for the swap. An engine without `live-program-output` would
 * end the layout instead, and so would one whose last change left a picture that it could
 * not prove.
 */
export function getLayoutSwitch(): Record<string, boolean> | null {
	const program = getStreamingBackend().liveProgram();
	const { active_input, capture, passthrough, switch_targets } =
		program?.encode ?? {};
	if (capture?.suspension?.kind !== WAITS_FOR_MAIN) return null;
	const canSwap =
		program?.sessionId !== undefined &&
		!program.isTrialPicture &&
		capture.transition === undefined &&
		passthrough !== true;
	const canBeNamed = isListDue() && runningSize()?.composition !== undefined;
	const offers: Record<string, boolean> = {};
	for (const { input_id: id, kind } of switch_targets ?? []) {
		const isOnAir = id === active_input;
		if (kind !== "capture") {
			if (!isOnAir) offers[id] = true;
			continue;
		}
		if (isOnAir && !canSwap) continue;
		const change = switchTo(id);
		if (change ? change.isSwap || !isOnAir : canBeNamed)
			offers[id] = change !== undefined;
	}
	return offers;
}

/**
 * What to do with a press on Switch, right before the engine is asked. Without a waiting
 * layout only one on the camera on air is held back: the engine would take it as leaving the
 * layout, and a page that has not seen the swap yet can still send it.
 */
export function judgeSwitch(
	inputId: string,
	isOnAir: boolean,
): LayoutSwitch | "send" | "done" | "refuse" {
	const live = getStreamingBackend().liveProgram()?.encode;
	const encode = live ?? getActiveEncodeStatus();
	const running = runningSize();
	// With nothing reported, only a stream without a layout is known not to wait.
	if (!encode && (!running || running.composition)) return "refuse";
	const isWaiting = encode?.capture?.suspension?.kind === WAITS_FOR_MAIN;
	if (isOnAir && running === undefined) return "refuse";
	if (isOnAir && running?.composition !== undefined) {
		const main = running.source_stable_id;
		const isMain =
			(main !== undefined && provenCamera(inputId) === currentStableId(main)) ||
			// The second camera can have this number by now, so only a live report counts.
			(live !== undefined &&
				!isWaiting &&
				[running.source, running.selected_video_input].includes(inputId));
		if (isMain) return "done";
		if (!isWaiting) return "refuse";
	}
	if (isWaiting)
		return (getLayoutSwitch()?.[inputId] && switchTo(inputId)) || "refuse";
	return "send";
}
