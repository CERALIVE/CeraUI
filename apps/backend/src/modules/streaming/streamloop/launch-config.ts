import { AUDIO_SOURCE_AUTO, type SavedComposition } from "@ceraui/rpc/schemas";
import type { RuntimeConfig } from "../../../helpers/config-schemas.ts";
import {
	buildAutoLaunchConfig,
	resolveAutoAsrcFromLiveState,
	setResolvedAsrcFromStart,
} from "../auto-audio.ts";
import {
	getSourcesMessage,
	identifySecondCamera,
	locateSecondCamera,
} from "../sources.ts";

// "Auto" resolves at launch in a shallow copy; persisted config keeps its sentinel.
export function resolveLaunchConfig(config: RuntimeConfig): RuntimeConfig {
	if (config.asrc !== AUDIO_SOURCE_AUTO) return config;
	const resolution = resolveAutoAsrcFromLiveState(config.source);
	setResolvedAsrcFromStart(
		resolution.asrcKey,
		resolution.reason,
		resolution.candidates,
	);
	return buildAutoLaunchConfig(config, resolution);
}

/**
 * The layout a launch sends, its second camera by the number it has now;
 * `undefined` when that camera is away and another one has its number. A layout
 * without an identity runs the camera at its number, so the launch record names
 * that one.
 */
export function resolveLaunchComposition(
	composition: SavedComposition,
): SavedComposition | undefined {
	const { sources } = getSourcesMessage();
	return composition.secondary_stable_id === undefined
		? identifySecondCamera(composition, sources)
		: locateSecondCamera(composition, sources);
}
