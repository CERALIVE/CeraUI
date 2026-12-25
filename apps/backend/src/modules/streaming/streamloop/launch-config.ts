import {
	AUDIO_SOURCE_AUTO,
	type SavedComposition,
	type StreamSource,
} from "@ceraui/rpc/schemas";
import type { RuntimeConfig } from "../../../helpers/config-schemas.ts";
import { getConfig } from "../../config.ts";
import {
	buildAutoLaunchConfig,
	resolveAutoAsrcFromLiveState,
	setResolvedAsrcFromStart,
} from "../auto-audio.ts";
import { defaultFetchEngineDevices } from "../capabilities.ts";
import {
	engineLists,
	expectBack,
	getEngineDeviceCache,
	getSourcesMessage,
	hasMoved,
	hasNewNumber,
	identifySecondCamera,
	isComingBack,
	isNumberTaken,
	isOnOtherPort,
	isPickElsewhere,
	lateIdentity,
	locateCamera,
	locateMainCamera,
	locateSecondCamera,
	modelName,
	SOURCE_LOST_ERROR,
	SOURCE_TAKEN_OVER_ERROR,
	stopExpecting,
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
	releaseRefusedSecondCamera,
	secondCameraRefused,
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

/** As long as the engine waits at a Start, with a pause between two questions. */
const LISTING_WAIT_MS = 2000;
const LISTING_PAUSE_MS = 200;
const LISTING_ASKS = 1 + LISTING_WAIT_MS / LISTING_PAUSE_MS;

type ChosenCameras = Pick<
	RuntimeConfig,
	"source" | "source_stable_id" | "composition"
>;

/** The chosen cameras that were saved with an identity. */
const chosenCameras = ({
	source,
	source_stable_id,
	composition,
}: ChosenCameras): { id: string; stableId: string }[] =>
	[
		[source, source_stable_id],
		[composition?.secondary_input_id, composition?.secondary_stable_id],
	].flatMap(([id, stableId]) =>
		id === undefined || stableId === undefined ? [] : [{ id, stableId }],
	);

/** Whether another camera has the number of a chosen one that no list has named yet. */
const isUnnamedElsewhere = ({
	source,
	source_stable_id,
	composition,
}: ChosenCameras): boolean =>
	(source_stable_id === undefined && isPickElsewhere(source)) ||
	(composition?.secondary_stable_id === undefined &&
		isPickElsewhere(composition?.secondary_input_id));

/**
 * Ask the engine where the chosen cameras are. One that was just closed or plugged in
 * again is there before its discovery lists it, and an idle engine tells nobody when it
 * does. So it is asked again until it lists them, or all that CeraUI had for them, and
 * none under a number the kernel has given it no more (`hasMoved`).
 * With `insist` also when it does not answer, and then no question goes on longer than
 * that: a restoration has one attempt. Returns whether there is a new list.
 */
async function askForCameras(
	config: ChosenCameras,
	insist = false,
): Promise<boolean> {
	const chosen = chosenCameras(config);
	const models = (getConfig().last_seen_devices ?? [])
		.filter((seen) =>
			chosen.some((camera) => camera.stableId === seen.stableId),
		)
		.map((seen) => modelName(seen.displayName));
	// Not the source list: that has no row for a camera only the scan has seen so far.
	// The scan also sees devices that are no cameras, and the engine never lists those.
	const there = getEngineDeviceCache().filter(
		(device) =>
			models.includes(modelName(device.display_name)) ||
			chosen.some(({ id }) => id === device.input_id),
	);
	const until = performance.now() + LISTING_WAIT_MS;
	for (let asked = 1; ; asked++) {
		const answered = await (insist
			? answeredBy(until, refreshLaunchCameras())
			: refreshLaunchCameras());
		if (!answered && !insist) return false;
		const listed = getSourcesMessage().sources;
		const settled =
			!isUnnamedElsewhere(config) &&
			!chosen.some(({ stableId }) => hasMoved(stableId)) &&
			(chosen.every(({ stableId }) => engineLists({ stableId }, listed)) ||
				(there.every(({ input_id: id }) => engineLists({ id }, listed)) &&
					!chosen.some(({ stableId }) => isComingBack(stableId))));
		if (answered && settled) return true;
		if (asked === LISTING_ASKS || performance.now() >= until) {
			for (const { stableId } of chosen) stopExpecting(stableId);
			return answered;
		}
		await Bun.sleep(LISTING_PAUSE_MS);
	}
}

async function answeredBy(
	until: number,
	asked: Promise<boolean>,
): Promise<boolean> {
	const late = Promise.withResolvers<boolean>();
	const timer = setTimeout(
		() => late.resolve(false),
		until - performance.now(),
	);
	try {
		return await Promise.race([asked, late.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/** Whether the kernel gives a reason to ask the engine where a camera is. */
const isInDoubt = (stableId: string): boolean =>
	hasMoved(stableId) || isNumberTaken(stableId);

/**
 * Know from the engine where a camera is, for a preview of it. Nothing when its last list
 * stands, or when only CeraUI's own scan has the number and the USB port fits. Otherwise
 * the engine is asked until its list agrees with the kernel, for as long as at a Start.
 * Unlike a Start this does not repeat an overtaken question at once, or the two could go
 * on overtaking each other. Returns whether it is known.
 */
export function confirmPreviewCamera(
	id: string,
	stableId: string,
): Promise<boolean> | undefined {
	return isInDoubt(stableId) || hasOtherCamera(id, stableId)
		? askForPreviewCamera(id, stableId)
		: undefined;
}

/**
 * Whether the kernel has another camera under the number that the engine has not listed,
 * and the engine does not list the chosen one either, for example under a new number.
 */
function hasOtherCamera(id: string, stableId: string): boolean {
	const { sources } = getSourcesMessage();
	return (
		!engineLists({ stableId }, sources) && isOnOtherPort(id, stableId, sources)
	);
}

async function askForPreviewCamera(
	id: string,
	stableId: string,
): Promise<boolean> {
	const until = performance.now() + LISTING_WAIT_MS;
	let answersAll = true;
	for (let asked = 1; ; asked++) {
		const fresh = await tryRefreshEngineDeviceCache({
			fetchEngineDevices: (current) =>
				defaultFetchEngineDevices(current).catch((error) => {
					answersAll = false;
					throw error;
				}),
		});
		if (
			fresh !== undefined &&
			!hasMoved(stableId) &&
			!hasOtherCamera(id, stableId)
		)
			return true;
		if (asked === LISTING_ASKS || performance.now() >= until)
			// The engine had the time to list a camera that is new on this number. It never lists
			// a device whose formats it cannot read, and then its list stands, as at a Start.
			return (
				fresh !== undefined &&
				answersAll &&
				!hasNewNumber(stableId) &&
				!hasOtherCamera(id, stableId)
			);
		await Bun.sleep(LISTING_PAUSE_MS);
	}
}

/**
 * Know from the engine where the chosen cameras are, for a Start somebody tapped. Its
 * last list usually says so and the kernel agrees, and then nothing is asked. Returns
 * whether it is known.
 */
export async function confirmChosenCameras(
	config: ChosenCameras,
	sources: readonly StreamSource[],
): Promise<boolean> {
	const confirmed =
		!isUnnamedElsewhere(config) &&
		chosenCameras(config).every(
			(camera) =>
				!isComingBack(camera.stableId) &&
				engineLists(camera, sources) &&
				!isInDoubt(camera.stableId),
		);
	return confirmed || askForCameras(config);
}

/** Whether this launch came by itself, so nobody is there to try it again. */
function nobodyTapped(): boolean {
	const origin = currentLaunchOrigin();
	return origin === "autostart" || origin === "set-profile";
}

/**
 * What a launch runs, its main camera by the number it has now.
 *
 * A launch nobody tapped can come before CeraUI has the camera list, or right after
 * an engine restart, and CeraUI's own scan sees numbers but not cameras. So it asks
 * the engine first, and a tapped one does when the engine has not confirmed the
 * chosen cameras. The second one is looked up later, from the same list.
 *
 * A Start never runs another camera in the place of the chosen one, and does not send
 * a camera the engine does not list. A restart does: its stream has just closed that
 * camera, and the engine can take a moment to list it again. A restoration is never
 * refused, because its stream was live: it waits for its cameras like any other launch
 * and then goes on with what is there.
 */
export async function resolveLaunchSource<T extends RuntimeConfig>(
	config: T,
	attemptId: string,
): Promise<T> {
	const origin = currentLaunchOrigin();
	const restoring = origin === "restoration";
	const known = getSourcesMessage().sources;
	const identified =
		(config.source_stable_id ?? config.composition) !== undefined ||
		isUnnamedElsewhere(config);
	let answered = true;
	if (restoring)
		for (const { stableId } of chosenCameras(config)) expectBack(stableId);
	if (!restoring && !nobodyTapped())
		answered = await confirmChosenCameras(config, known);
	else if (identified) answered = await askForCameras(config, restoring);
	if (!answered && !restoring)
		throw new StreamStartFailure(
			typedStartFailure(attemptId, "connect", "engine_unavailable"),
		);
	const { sources } = getSourcesMessage();
	// The answer can have named a camera that was picked before a list had it.
	const named = withLateIdentities(config);
	const located = locateMainCamera(named, sources);
	if (restoring)
		// Its number can be another camera's by now, but never the engine's choice.
		return located ?? { ...named, selected_video_input: named.source };
	const gone =
		origin !== "set-profile" &&
		named.source_stable_id !== undefined &&
		!engineLists({ id: located?.source }, sources);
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

/** Whether a chosen camera has another number by now than `config` has for it. */
export function camerasMoved(config: ChosenCameras): boolean {
	const { sources } = getSourcesMessage();
	return (
		isUnnamedElsewhere(config) ||
		chosenCameras(withLateIdentities(config)).some(
			({ id, stableId }) =>
				hasMoved(stableId) || locateCamera(id, stableId, sources) !== id,
		)
	);
}

/**
 * The layout a launch sends, its second camera by the number it has now;
 * `undefined` when that camera is away and another one has its number, or when a
 * launch nobody tapped has to leave it out. That is when it is the main camera, or when
 * the engine has refused it: the engine can still be about to list a camera that is
 * plugged in, so not being listed is no reason. A layout without an identity runs
 * the camera at its number, so the launch record names that one.
 */
export function resolveLaunchComposition(
	composition: SavedComposition,
	mainId: string | undefined,
): SavedComposition | undefined {
	const { sources } = getSourcesMessage();
	const found = locateSecondCamera(composition, sources);
	const located =
		found && found.secondary_stable_id === undefined
			? identifySecondCamera(found, sources)
			: found;
	const id = located?.secondary_input_id;
	return nobodyTapped() && (id === mainId || secondCameraRefused())
		? undefined
		: located;
}

/**
 * What a launch runs, for the stream's record. A camera picked before a list named it
 * can have got its identity since the launch took its settings (`completePicks`), also
 * when the operator has chosen another one for the next stream meanwhile.
 */
export function withLateIdentities<T extends ChosenCameras>(running: T): T {
	const { source, source_stable_id, composition } = running;
	return {
		...running,
		source_stable_id: source_stable_id ?? lateIdentity(source),
		...(composition && {
			composition: {
				...composition,
				secondary_stable_id:
					composition.secondary_stable_id ??
					lateIdentity(composition.secondary_input_id),
			},
		}),
	};
}

/**
 * Whether a launch that failed goes on with the main camera alone: nobody tapped it,
 * and the engine refused only its second camera.
 */
export async function goesOnWithoutSecondCamera(
	error: unknown,
): Promise<boolean> {
	return (
		nobodyTapped() &&
		error instanceof StreamStartFailure &&
		error.failure.captureCause === "secondary-unavailable" &&
		(await releaseRefusedSecondCamera())
	);
}
