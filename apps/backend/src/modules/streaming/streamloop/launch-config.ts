import {
	AUDIO_SOURCE_AUTO,
	type CaptureStreamSource,
	type InputMode,
	type SavedComposition,
	type StreamSource,
} from "@ceraui/rpc/schemas";
import type { RuntimeConfig } from "../../../helpers/config-schemas.ts";
import { getConfig } from "../../config.ts";
import type { ArmedStreamConfig } from "../armed-stream-marker.ts";
import { liveAudioIdentityEvidence } from "../audio.ts";
import {
	type AutoAsrcResolution,
	buildAutoLaunchConfig,
	resolveAutoAsrcFromLiveState,
} from "../auto-audio.ts";
import { currentStableId } from "../camera-identity.ts";
import { defaultFetchEngineDevices } from "../capabilities.ts";
import {
	clampPersistedDeviceMode,
	opensTurned,
	verifySaveDeviceMode,
} from "../device-mode-guard.ts";
import { onOperatorStop } from "../operator-stop-intent.ts";
import {
	deriveEngineRouting,
	engineLists,
	expectBack,
	getEngineDeviceCache,
	getObservedEngineAudioDevices,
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
	onDeviceList,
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

function listedCamera(id: string) {
	const rows = getEngineDeviceCache().filter(
		(row) => row.media_class === "video",
	);
	const camera = rows.find((row) => row.input_id === id);
	if (
		!camera ||
		rows.some(
			(row) =>
				row !== camera &&
				(row.input_id === id ||
					(camera.stable_id &&
						row.stable_id === camera.stable_id &&
						(!camera.physical_group_id ||
							row.physical_group_id !== camera.physical_group_id))),
		)
	)
		return undefined;
	return camera;
}

function unresolvedCameraAudio({ reason }: Pick<AutoAsrcResolution, "reason">) {
	return (
		reason === "no-same-device-audio" ||
		reason === "ambiguous-same-device-audio"
	);
}

async function waitForCameraAudio(
	id: string,
	initial: AutoAsrcResolution,
	until: number,
) {
	const camera = listedCamera(id);
	let group = camera?.physical_group_id;
	const owner = currentStreamLaunchOwner();
	let active = true;
	const current = () => active && owner() && performance.now() < until;
	let unresolved = initial;
	let probing = false;
	let nextProbe = 0;
	try {
		while (current() && camera) {
			const wake = Promise.withResolvers<void>();
			const remove = onDeviceList(wake.resolve);
			const cancel = onOperatorStop(wake.resolve);
			const timer = setTimeout(
				wake.resolve,
				Math.max(0, Math.min(LISTING_PAUSE_MS, until - performance.now())),
			);
			try {
				// The normal idle scan can be farther away than the entire wait.
				// A stalled listing must not delay Stop or open parallel probes.
				if (!probing && performance.now() >= nextProbe) {
					probing = true;
					nextProbe = performance.now() + LISTING_PAUSE_MS;
					void tryRefreshEngineDeviceCache(undefined, current).then(() => {
						probing = false;
					}, wake.reject);
				}
				await wake.promise;
			} finally {
				clearTimeout(timer);
				remove();
				cancel();
			}
			assertStreamDispatch();
			if (!current()) break;
			const live = listedCamera(id);
			if (!live || (camera.stable_id && camera.stable_id !== live.stable_id))
				break;
			// A stable camera may temporarily lose its group. Keep the deadline
			// and the port constraint, but never join on the remembered group.
			if (!live.physical_group_id) {
				if (!camera.stable_id) break;
				continue;
			}
			if (!group && camera.stable_id) group = live.physical_group_id;
			if (group !== live.physical_group_id) break;
			if (!getObservedEngineAudioDevices()) continue;
			const next = resolveAutoAsrcFromLiveState(id, "launch");
			if (unresolvedCameraAudio(next)) unresolved = next;
			if (
				next.reason === "usb-same-device" &&
				next.asrcKey !== null &&
				liveAudioIdentityEvidence().get(next.asrcKey)?.kind !== "unavailable"
			)
				return {
					resolution: next,
					// A card-only identity cannot detect address reuse by itself.
					stillMatches: (key: string | undefined) => {
						const row = listedCamera(id);
						return (
							row !== undefined &&
							row.physical_group_id === live.physical_group_id &&
							row.stable_id === live.stable_id &&
							getObservedEngineAudioDevices() !== undefined &&
							key !== undefined &&
							resolveAutoAsrcFromLiveState(id, "launch").asrcKey === key &&
							liveAudioIdentityEvidence().get(key)?.kind !== "unavailable"
						);
					},
				};
		}
		return { resolution: unresolved };
	} finally {
		active = false;
	}
}

// "Auto" resolves at launch in a shallow copy; persisted config keeps its sentinel.
export async function resolveLaunchConfig(
	config: RuntimeConfig,
	deadline?: () => number,
	recorded?: ArmedStreamConfig["auto_audio"],
) {
	if (config.asrc !== AUDIO_SOURCE_AUTO)
		return {
			launchConfig: config,
			resolution: recorded && { ...recorded, asrcKey: config.asrc ?? null },
		};
	const initial: AutoAsrcResolution =
		recorded && unresolvedCameraAudio(recorded)
			? {
					reason: recorded.reason,
					asrcKey: null,
					cardId: null,
					...(recorded.candidates && { candidates: recorded.candidates }),
				}
			: resolveAutoAsrcFromLiveState(config.source, "launch");
	const lookup =
		deadline &&
		config.source &&
		!config.audio_inputs?.length &&
		unresolvedCameraAudio(initial)
			? await waitForCameraAudio(config.source, initial, deadline())
			: undefined;
	assertStreamDispatch();
	const resolution = lookup?.resolution ?? initial;
	return {
		launchConfig: buildAutoLaunchConfig(config, resolution),
		resolution,
		lookup,
	};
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

type RestorableConfig = RuntimeConfig &
	Pick<ArmedStreamConfig, "preset_camera">;

/**
 * What a launch asks its camera for. The engine refuses a Start that its camera cannot do,
 * and the format and size can be from another camera, or from before this one changed.
 *
 * They are its own when they were chosen for it. Then a format stays while the camera has
 * it, and the orientation too. After a live switch they were chosen for another one
 * (`preset_camera`), and this one gets its default format, as the engine opens it for a
 * switch. The same when another camera has the number now (not `located`), unless that one
 * can do all of it. The size is the closest one the camera has in that format. Neither the
 * saved settings nor the picture on air (`locked_size`) change with it.
 */
function fitToCamera<T extends RestorableConfig>(
	config: T,
	located: boolean,
	sources: readonly StreamSource[],
): T {
	const own = located && hasOwnPreset(config);
	const asked = own
		? {
				...config,
				// A switch clears the orientation in the record, also one there and back.
				source_orientation:
					config.source_orientation ?? config.preset_camera?.source_orientation,
			}
		: config;
	const listed = sources.find(({ id }) => id === config.source);
	// Without its formats nothing says that it cannot do what was asked.
	if (listed?.origin !== "capture" || listed.modes.length === 0) return asked;
	// The engine opens HDMI in the signal it has at that moment, whatever size is asked.
	if (own && (listed.kind === "hdmi" || !listed.inputModes?.length))
		return asked;
	const { selectedInputMode: _forTheNextStart, ...camera } = listed;
	if (!located && canRun(camera, asked)) return asked;
	const format = own ? chosenFormat(camera, asked) : undefined;
	const routing = deriveEngineRouting(camera.id, [camera]);
	if (routing === undefined) return asked;
	const source_orientation = own ? asked.source_orientation : undefined;
	const target = {
		sourceId: camera.id,
		inputMode: format,
		orientation: source_orientation,
		resolution: asked.resolution,
		framerate: asked.framerate,
	};
	const known = { sources: [camera] };
	// Who tapped Start is told that the camera cannot do it in that orientation.
	const refuses =
		currentLaunchOrigin() !== "restoration" &&
		!nobodyTapped() &&
		opensTurned(target, known);
	return {
		...asked,
		...(format === undefined && {
			pipeline: routing.pipeline,
			input_mode: undefined,
		}),
		source_orientation,
		...(!refuses && clampPersistedDeviceMode(target, known)),
		...(!own && {
			preset_camera: { source: camera.id, stable_id: camera.stableId },
		}),
	};
}

/**
 * The format that was chosen for a camera, while it has it. Without a pick, and after an
 * Apply of one, only the pipeline says which. H.264 and H.265 share theirs.
 */
function chosenFormat(
	{ kind, inputModes }: CaptureStreamSource,
	{ pipeline, input_mode: picked }: RuntimeConfig,
): InputMode | undefined {
	const formats = inputModes
		?.filter((mode) =>
			picked === undefined
				? mode.pipelineId === pipeline
				: mode.inputMode === picked,
		)
		.map(({ inputMode }) => inputMode);
	return formats?.find((format) => format === kind) ?? formats?.[0];
}

/** Whether the recorded format and size were chosen for the camera that was on air. */
function hasOwnPreset({
	preset_camera: chosenFor,
	source,
	source_stable_id: stableId,
}: RestorableConfig): boolean {
	if (chosenFor === undefined) return true;
	return chosenFor.stable_id === undefined || stableId === undefined
		? chosenFor.source === source
		: currentStableId(chosenFor.stable_id) === currentStableId(stableId);
}

function canRun(
	camera: CaptureStreamSource,
	{ pipeline, input_mode: inputMode, resolution, framerate }: RuntimeConfig,
): boolean {
	return (
		(inputMode === undefined ||
			camera.inputModes?.some((mode) => mode.inputMode === inputMode) ===
				true) &&
		deriveEngineRouting(camera.id, [camera], inputMode)?.pipeline ===
			pipeline &&
		verifySaveDeviceMode(
			{ sourceId: camera.id, inputMode, resolution, framerate },
			{ sources: [camera] },
		).supported
	);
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
export async function resolveLaunchSource<T extends RestorableConfig>(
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
		return fitToCamera(
			// Its number can be another camera's by now, but never the engine's choice.
			located ?? { ...named, selected_video_input: named.source },
			located !== undefined,
			sources,
		);
	const gone =
		origin !== "set-profile" &&
		named.source_stable_id !== undefined &&
		!engineLists({ id: located?.source }, sources);
	if (located !== undefined && !gone)
		return fitToCamera(located, true, sources);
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
