import {
	AUDIO_SOURCE_AUTO,
	type SavedComposition,
	type StreamSource,
} from "@ceraui/rpc/schemas";
import type { RuntimeConfig } from "../../../helpers/config-schemas.ts";
import {
	buildAutoLaunchConfig,
	resolveAutoAsrcFromLiveState,
	setResolvedAsrcFromStart,
} from "../auto-audio.ts";
import { defaultFetchEngineDevices } from "../capabilities.ts";
import {
	getSourcesMessage,
	identifySecondCamera,
	locateMainCamera,
	locateSecondCamera,
	SOURCE_LOST_ERROR,
	SOURCE_TAKEN_OVER_ERROR,
	tryRefreshEngineDeviceCache,
} from "../sources.ts";
import {
	StreamStartFailure,
	typedStartFailure,
} from "../start-failure-taxonomy.ts";
import {
	assertStreamDispatch,
	currentLaunchOrigin,
	currentStreamLaunchOwner,
} from "../stream-launch-ownership.ts";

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

/** Ask the engine which camera has which number now. Whether it said so. */
async function refreshLaunchCameras(): Promise<boolean> {
	let overtaken: boolean;
	do {
		overtaken = false;
		const fresh = await tryRefreshEngineDeviceCache(
			{
				fetchEngineDevices: async (current) => {
					const devices = await defaultFetchEngineDevices(current);
					overtaken = true;
					return devices;
				},
			},
			currentStreamLaunchOwner(),
		);
		assertStreamDispatch();
		if (fresh) return true;
		// The engine answered, but a newer scan began meanwhile: ask again.
	} while (overtaken);
	return false;
}

/** Whether this launch came by itself, so nobody is there to try it again. */
function nobodyTapped(): boolean {
	const origin = currentLaunchOrigin();
	return origin === "autostart" || origin === "set-profile";
}

const isListed = (
	inputId: string | undefined,
	sources: readonly StreamSource[],
): boolean => sources.some(({ id, lost }) => id === inputId && lost !== true);

/**
 * What a launch runs, its main camera by the number it has now.
 *
 * A launch nobody tapped can come before CeraUI has the camera list, or right after
 * an engine restart, and CeraUI's own scan sees numbers but not cameras. So it asks
 * the engine first. The second camera is looked up later, from the same list.
 *
 * A Start never runs another camera in the place of the chosen one, and an automatic
 * one does not send a camera that is not listed. A restart does: its stream has just
 * closed that camera, and the engine can take a moment to list it again. A
 * restoration goes on with what is there: its stream was live.
 */
export async function resolveLaunchSource<T extends RuntimeConfig>(
	config: T,
	attemptId: string,
): Promise<T> {
	const origin = currentLaunchOrigin();
	const restoring = origin === "restoration";
	const asks =
		(config.source_stable_id ?? config.composition) !== undefined &&
		(restoring || nobodyTapped());
	if (asks && !(await refreshLaunchCameras()) && !restoring)
		throw new StreamStartFailure(
			typedStartFailure(attemptId, "connect", "engine_unavailable"),
		);
	const { sources } = getSourcesMessage();
	const located = locateMainCamera(config, sources);
	if (restoring) return located ?? config;
	const gone =
		origin === "autostart" &&
		config.source_stable_id !== undefined &&
		!isListed(located?.source, sources);
	if (located !== undefined && !gone) return located;
	throw new StreamStartFailure(
		typedStartFailure(
			attemptId,
			"params",
			"capture_source_unavailable",
			located === undefined ? SOURCE_TAKEN_OVER_ERROR : SOURCE_LOST_ERROR,
		),
	);
}

/**
 * The layout a launch sends, its second camera by the number it has now;
 * `undefined` when that camera is away and another one has its number. The engine
 * refuses a layout whose second camera is not there or is the main one, so a launch
 * nobody tapped leaves that one out too. A layout without an identity runs the
 * camera at its number, so the launch record names that one.
 */
export function resolveLaunchComposition(
	composition: SavedComposition,
	mainId: string | undefined,
): SavedComposition | undefined {
	const { sources } = getSourcesMessage();
	const located =
		composition.secondary_stable_id === undefined
			? identifySecondCamera(composition, sources)
			: locateSecondCamera(composition, sources);
	const id = located?.secondary_input_id;
	return nobodyTapped() && (id === mainId || !isListed(id, sources))
		? undefined
		: located;
}
