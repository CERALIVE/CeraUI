import type { AudioConfig, AudioInputConfig } from "@ceraui/cerastream";
import {
	AUDIO_SOURCE_AUTO,
	type AudioInputSetting,
	type AudioMixExcludedInput,
	type AudioSource,
	audioMixWithPrimary,
	defaultAudioInput,
	type RequiresGateway,
	requiresGatewaySchema,
} from "@ceraui/rpc/schemas";
import type { RuntimeConfig } from "../../helpers/config-schemas.ts";
import {
	type AudioModeSelection,
	audioAddressForEvidence,
	audioSourcesAtDispatch,
	DEFAULT_AUDIO_ID,
	deriveAudioSources,
	getAudioCaptureCardIds,
	getAudioDevices,
	liveAudioIdentityEvidence,
	NO_AUDIO_ID,
	resolveAudioMode,
} from "./audio.ts";
import { resolveAutoAsrc } from "./auto-audio.ts";
import { getLastCapabilities } from "./capabilities.ts";
import { isEmbeddedAudioPipeline } from "./embedded-audio.ts";
import { isNetworkIngestPipeline } from "./pipelines.ts";
import { getEngineAudioDevices, getSourcesMessage } from "./sources.ts";
import {
	StreamStartFailure,
	typedStartFailure,
} from "./start-failure-taxonomy.ts";
import { getStreamingBackend } from "./streaming-engine.ts";

function requiresAudioInput(id: string | undefined): boolean {
	return (
		id !== undefined &&
		id !== NO_AUDIO_ID &&
		id !== DEFAULT_AUDIO_ID &&
		id !== AUDIO_SOURCE_AUTO
	);
}

export function canPickAudioInput(config: RuntimeConfig, id: string): boolean {
	return !requiresAudioInput(id) || availableAudioInputIds(config).has(id);
}

type AudioSelection = Pick<RuntimeConfig, "asrc" | "pipeline" | "source">;

export function primaryAudioInputId(
	config: AudioSelection,
): string | undefined {
	if (
		isEmbeddedAudioPipeline(config.pipeline) &&
		(config.asrc === undefined ||
			config.asrc === AUDIO_SOURCE_AUTO ||
			config.asrc === "Pipeline default")
	)
		return config.source ?? config.pipeline;
	if (config.asrc !== AUDIO_SOURCE_AUTO) return config.asrc;
	return (
		resolveAutoAsrc({
			source: getSourcesMessage().sources.find(
				(source) => source.id === config.source,
			),
			audioDevices: getAudioDevices(),
			engineAudio: getEngineAudioDevices(),
			networkEmbeddedAudio: getLastCapabilities()?.network_embedded_audio,
			captureCapableCardIds: getAudioCaptureCardIds(),
		}).asrcKey ?? undefined
	);
}

export function audioInputEngineId(
	id: string,
	config: RuntimeConfig,
): string | undefined {
	if (
		isEmbeddedAudioPipeline(config.pipeline) &&
		id === (config.source ?? config.pipeline)
	)
		return "embedded";
	if (isNetworkIngestPipeline(id)) return undefined;
	return resolveAudioMode(id, false, getAudioDevices()).device ?? id;
}

// Invert the actual device mapping, not the spelling of an ALSA or PipeWire
// address. A shared address is not evidence for either picker row.
export function audioPickerRoutes(rows = deriveAudioSources()) {
	const devices = getAudioDevices();
	const routes = new Map<string, AudioSource | null>();
	for (const row of rows) {
		if (row.kind !== "device" || row.unavailable_reason !== undefined) continue;
		const selector = resolveAudioMode(row.id, false, devices).device;
		if (selector) routes.set(selector, routes.has(selector) ? null : row);
	}
	return routes;
}

/** A stored selector and its unique picker key name one strip. Project only
 * the spelling, never the implicit primary or a change in membership. */
export function launchPickerInputs(inputs: RuntimeConfig["audio_inputs"]) {
	return projectPickerInputs(inputs);
}

// Remember a spelling only for the lifetime of this saved member. A new
// preference, even with the same selector, is a different object.
const savedNames = new WeakMap<AudioInputSetting, string>();

export function pickerAudioInputs(
	inputs: RuntimeConfig["audio_inputs"],
	sources?: AudioSource[],
) {
	return projectPickerInputs(inputs, savedNames, sources);
}

function projectPickerInputs(
	inputs: RuntimeConfig["audio_inputs"],
	names?: WeakMap<AudioInputSetting, string>,
	sources?: AudioSource[],
) {
	if (!inputs?.length) return inputs;
	const devices = getAudioDevices();
	let routes: ReturnType<typeof audioPickerRoutes> | undefined;
	const projected = inputs.map((input) => {
		if (Object.hasOwn(devices, input.id) || isNetworkIngestPipeline(input.id))
			return input;
		routes ??= audioPickerRoutes(sources);
		const row = routes.get(input.id);
		let id = row?.id;
		if (row === undefined && names) {
			id =
				names.get(input) ??
				getStreamingBackend().getLaunchedAudioSources()?.ids.get(input.id);
			// Never attach a missing selector to another route using its old key.
			if (id && Object.hasOwn(devices, id)) return input;
		}
		if (!id || inputs.some((other) => other.id === id)) return input;
		names?.set(input, id);
		return { ...input, id };
	});
	return projected.map((input, index) =>
		projected.some((other) => other !== input && other.id === input.id)
			? (inputs[index] ?? input)
			: input,
	);
}

/** Freeze the public names of exactly the routes in this request. */
export function launchedAudioSources(
	config: AudioSelection,
	audio: AudioConfig | undefined,
) {
	const byId = new Map<string, AudioSource>();
	const ids = new Map<string, string>();
	let embeddedPrimaryId: RequiresGateway | undefined;
	if (audio?.device || audio?.inputs) {
		const routes = audioPickerRoutes(audioSourcesAtDispatch());
		for (const { input_id } of audio.inputs ?? []) {
			if (input_id === "embedded" && isEmbeddedAudioPipeline(config.pipeline)) {
				const source = config.source ?? config.pipeline;
				if (!source) return undefined;
				ids.set(input_id, source);
				// A missing manual pick can also leave embedded first in the mix.
				if (
					source === config.pipeline &&
					source === primaryAudioInputId(config)
				)
					embeddedPrimaryId = requiresGatewaySchema.safeParse(source).data;
				continue;
			}
			const row = routes.get(input_id);
			if (!row) return undefined;
			ids.set(input_id, row.id);
			byId.set(row.id, row);
		}
		if (audio.device) {
			const row = routes.get(audio.device);
			if (!row) return undefined;
			byId.set(row.id, row);
			return { primary: row, byId, ids };
		}
	}
	return {
		primary: config.asrc ? byId.get(config.asrc) : undefined,
		...(embeddedPrimaryId && { embeddedPrimaryId }),
		byId,
		ids,
	};
}

export type LaunchedAudioSources = ReturnType<typeof launchedAudioSources>;

/** A running control still targets its launched leg after a picker key is
 * reused. Only the original device may also receive the edit on next Start. */
export function bindMixSave(id: string, selector: string) {
	const evidence = liveAudioIdentityEvidence().get(id);
	return () => {
		if (selector === "embedded") return true;
		if (evidence) return audioAddressForEvidence(id, evidence) === id;
		return (
			!liveAudioIdentityEvidence().has(id) &&
			audioPickerRoutes().get(selector)?.id === id
		);
	};
}

export function publicMixInputs(
	inputs: readonly AudioInputConfig[] | undefined,
	sources: LaunchedAudioSources,
) {
	// Retain the active-mix flag but offer no controls for an unproven route.
	return inputs?.flatMap((input) => {
		const id = sources?.ids.get(input.input_id);
		return id === undefined ? [] : [{ ...input, id }];
	});
}

function availableAudioInputIds(
	config: RuntimeConfig,
	sources = deriveAudioSources(),
): Set<string> {
	const available = new Set(
		sources
			.filter(
				(source) =>
					source.kind === "device" &&
					source.unavailable_reason === undefined &&
					!isNetworkIngestPipeline(source.id),
			)
			.map((source) => source.id),
	);
	if (isEmbeddedAudioPipeline(config.pipeline)) {
		const embedded = config.source ?? config.pipeline;
		if (embedded !== undefined) available.add(embedded);
	}
	return available;
}

// The saved object survives edits to siblings. Replacing the mix (even
// with equal values) creates new members. Projected rows are ephemeral.
const removalRevisions = new WeakMap<
	AudioInputSetting,
	{ id: string; reason: AudioMixExcludedInput["reason"]; revision: string }
>();

export function excludedAudioInputs(
	config: RuntimeConfig,
	sources: AudioSource[] = deriveAudioSources(),
): AudioMixExcludedInput[] {
	const saved = config.audio_inputs;
	if (!saved?.length) return [];
	const available = availableAudioInputIds(config, sources);
	const visible = pickerAudioInputs(saved, sources);
	return saved.flatMap<AudioMixExcludedInput>((member, index) => {
		const id = visible?.[index]?.id ?? member.id;
		if (available.has(id)) {
			removalRevisions.delete(member);
			return [];
		}
		const reason = isNetworkIngestPipeline(id) ? "other_source" : "unplugged";
		let binding = removalRevisions.get(member);
		if (binding?.id !== id || binding.reason !== reason) {
			binding = { id, reason, revision: crypto.randomUUID() };
			removalRevisions.set(member, binding);
		}
		const label =
			reason === "other_source"
				? id.toUpperCase()
				: (sources.find((source) => source.id === id)?.label ?? id);
		return [{ id, reason, label, removal_revision: binding.revision }];
	});
}

export function validateAudioInputs(
	inputs: readonly AudioInputSetting[],
	config: RuntimeConfig,
	edit?: { readonly id: string; readonly valuesOnly?: true },
): string | undefined {
	const capability = getLastCapabilities()?.audio_mix;
	if (!capability) return "audio_mix_unsupported";
	const available = availableAudioInputIds(config);
	const saved = config.audio_inputs ?? [];
	// An unavailable leg still needs its saved slot when it returns.
	const exceedsSavedLimit =
		inputs.length > capability.max_inputs &&
		inputs.some(({ id }) => !saved.some((input) => input.id === id));
	const excluded = new Set(
		saved
			.filter(
				({ id }) => edit !== undefined && id !== edit.id && !available.has(id),
			)
			.map(({ id }) => id),
	);
	inputs = inputs.filter(({ id }) => !excluded.has(id));
	if (inputs.length === 0) return "audio_inputs_empty";
	if (exceedsSavedLimit || inputs.length > capability.max_inputs)
		return "audio_inputs_too_many";
	const ids = new Set<string>();
	const tracks = new Set<number>();
	for (const input of inputs) {
		if (ids.has(input.id)) return "audio_input_duplicate";
		ids.add(input.id);
		if (!available.has(input.id)) return "audio_input_unknown";
		if (
			input.tracks.length === 0 ||
			new Set(input.tracks).size !== input.tracks.length ||
			input.tracks.some(
				(track) =>
					!Number.isInteger(track) ||
					track < 1 ||
					track > capability.max_tracks,
			)
		)
			return "audio_tracks_invalid";
		for (const track of input.tracks) tracks.add(track);
		const error = validateAudioInputValues(input);
		if (error !== undefined) return error;
	}
	// Losing or explicitly removing a device can leave a gap. Keep existing
	// gaps for value edits; no edit may create a new gap.
	const previousTracks =
		excluded.size > 0 || edit?.valuesOnly
			? saved
					.filter(({ id }) => available.has(id))
					.flatMap(({ tracks }) => tracks)
			: [];
	for (let track = 1; track < Math.max(...tracks); track++) {
		if (
			!tracks.has(track) &&
			(previousTracks.includes(track) || track > Math.max(0, ...previousTracks))
		)
			return "audio_tracks_gap";
	}
	return undefined;
}

export function validateAudioInputValues(
	input: Pick<AudioInputSetting, "gain_db" | "delay_ms">,
): string | undefined {
	const capability = getLastCapabilities()?.audio_mix;
	if (!capability) return "audio_mix_unsupported";
	if (
		!Number.isFinite(input.gain_db) ||
		input.gain_db < capability.gain_db_min ||
		input.gain_db > capability.gain_db_max
	)
		return "audio_gain_range";
	if (
		!Number.isInteger(input.delay_ms) ||
		input.delay_ms < 0 ||
		input.delay_ms > capability.delay_ms_max
	)
		return "audio_delay_range";
	return undefined;
}

export function storedAudioInputs(
	inputs: AudioInputSetting[] | null,
	config: RuntimeConfig,
): AudioInputSetting[] | undefined {
	const only = inputs?.[0];
	if (
		inputs === null ||
		inputs.length === 0 ||
		(inputs.length === 1 &&
			only !== undefined &&
			only.id === primaryAudioInputId(config) &&
			only.gain_db === 0 &&
			!only.mute &&
			only.delay_ms === 0 &&
			only.tracks.length === 1 &&
			only.tracks[0] === 1)
	)
		return undefined;
	return inputs;
}

/**
 * The saved mix with the available main input included (`audioMixWithPrimary`).
 * Nothing is written here, so loading and Start never rewrite the saved mix.
 */
export function effectiveAudioInputs(
	config: RuntimeConfig,
	pinnedPrimary?: string,
): AudioInputSetting[] | undefined {
	const capability = getLastCapabilities()?.audio_mix;
	const primary = pinnedPrimary ?? primaryAudioInputId(config);
	if (
		!capability ||
		primary === undefined ||
		config.audio_inputs?.some(({ id }) => id === primary)
	)
		return config.audio_inputs;
	const available = availableAudioInputIds(config);
	if (pinnedPrimary !== undefined) available.add(pinnedPrimary);
	if (!available.has(primary)) return config.audio_inputs;
	return mixWithAvailablePrimary(
		config.audio_inputs,
		primary,
		capability.max_inputs,
		available,
	);
}

function mixWithAvailablePrimary(
	saved: AudioInputSetting[] | undefined,
	primary: string,
	maxInputs: number,
	available: Set<string>,
	previous?: string,
): AudioInputSetting[] | undefined {
	if (!saved?.length) return undefined;
	const present = saved.filter(({ id }) => available.has(id));
	const [main = defaultAudioInput(primary), ...remaining] =
		audioMixWithPrimary(present, primary, maxInputs, previous) ?? [];
	return [
		main,
		...saved.filter(
			(input) => !available.has(input.id) || remaining.includes(input),
		),
	];
}

/**
 * The saved mix after an explicit pick of `asrc`, decided against the backend's
 * own current saved mix and current main input (Auto's resolution included), so
 * quick successive picks and a stale second tab compose. Undefined when the pick
 * changes no membership.
 */
export function pickedAudioInputs(
	asrc: string,
	config: RuntimeConfig,
): AudioInputSetting[] | undefined {
	const capability = getLastCapabilities()?.audio_mix;
	const saved = config.audio_inputs;
	const available = availableAudioInputIds(config);
	if (
		!capability ||
		!saved?.length ||
		saved.some((input) => input.id === asrc) ||
		!available.has(asrc)
	)
		return undefined;
	return mixWithAvailablePrimary(
		saved,
		asrc,
		capability.max_inputs,
		available,
		primaryAudioInputId(config),
	);
}

/**
 * The saved mix after one strip's membership or track edit, composed on the
 * device's current mix so an edit never carries a client's copy of the others.
 */
export function changedAudioInputs(
	config: RuntimeConfig,
	id: string,
	change: {
		include?: boolean | undefined;
		track?: { number: number; on: boolean } | undefined;
	},
): { inputs: AudioInputSetting[] } | { error: string } {
	const saved = config.audio_inputs;
	if (
		change.include === false &&
		saved &&
		!availableAudioInputIds(config).has(id)
	) {
		// Only Remove may use the public spelling of an absent row. Keep
		// every other unavailable selector intact for a future launch.
		const visible = pickerAudioInputs(saved) ?? [];
		const matches = visible.filter((input) => input.id === id);
		if (matches.length !== 1) return { error: "audio_input_unknown" };
		return { inputs: saved.filter((_, index) => visible[index]?.id !== id) };
	}
	const primary = primaryAudioInputId(config);
	if (change.include === false && id === primary)
		return { error: "audio_input_primary" };
	let next =
		effectiveAudioInputs(config) ??
		(primary === undefined ? [] : [defaultAudioInput(primary)]);
	if (change.include === true && !next.some((input) => input.id === id))
		next = [...next, defaultAudioInput(id)];
	if (change.include === false) {
		if (next.filter((input) => input.id === id).length !== 1)
			return { error: "audio_input_unknown" };
		next = next.filter((input) => input.id !== id);
	}
	const { track } = change;
	if (track !== undefined) {
		if (!next.some((input) => input.id === id))
			return { error: "audio_input_unknown" };
		next = next.map((input) =>
			input.id !== id
				? input
				: {
						...input,
						tracks: track.on
							? [...new Set([...input.tracks, track.number])].sort(
									(a, b) => a - b,
								)
							: input.tracks.filter((existing) => existing !== track.number),
					},
		);
	}
	const error = validateAudioInputs(next, config, { id });
	return error === undefined ? { inputs: next } : { error };
}

/** Omit redundant legs; otherwise preserve the routing for the attempted Start. */
export function projectLaunchAudioInputs(
	config: RuntimeConfig,
	inputs: readonly AudioInputSetting[],
	resolveId: (id: string) => string | undefined = (id) => id,
): AudioInputSetting[] | undefined {
	const available = availableAudioInputIds(config);
	const primary = primaryAudioInputId(config);
	const resolved: AudioInputSetting[] = [];
	const projected: AudioInputSetting[] = [];
	let canOmit = true;
	for (const input of inputs) {
		const id = resolveId(input.id);
		const entry = id === undefined ? undefined : { ...input, id };
		if (entry !== undefined) resolved.push(entry);
		if (entry !== undefined && available.has(entry.id)) projected.push(entry);
		else if (input.id === primary) canOmit = false;
	}
	const tracks = new Set(projected.flatMap(({ tracks }) => tracks));
	if (
		canOmit &&
		inputs.every((input) => input.tracks.every((track) => tracks.has(track)))
	)
		return projected;
	// A key whose physical identity is no longer proven must not be sent.
	return resolved.length === inputs.length ? resolved : undefined;
}

function engineAudioInputs(
	config: RuntimeConfig,
	audioOff: boolean,
	attemptId: string,
): AudioInputConfig[] | undefined {
	// "No audio" sends nothing whatever mix is saved; the mix stays for the next pick.
	if (audioOff) return undefined;
	const effective = effectiveAudioInputs(config);
	if (!getLastCapabilities()?.audio_mix || !effective?.length) return undefined;
	const inputs = projectLaunchAudioInputs(config, effective);
	const primary = primaryAudioInputId(config);
	const ordered = inputs && [
		...inputs.filter((input) => input.id === primary),
		...inputs.filter((input) => input.id !== primary),
	];
	const mapped = ordered?.flatMap(({ id, ...input }) => {
		const input_id = audioInputEngineId(id, config);
		return input_id === undefined ? [] : [{ input_id, ...input }];
	});
	if (mapped === undefined || mapped.length !== ordered?.length)
		throw new StreamStartFailure(
			typedStartFailure(
				attemptId,
				"params",
				"audio_source_unavailable",
				"audio_source_probe_failed",
			),
		);
	return mapped;
}

export interface LaunchAudioPlan extends AudioModeSelection {
	inputs?: AudioInputConfig[];
}

/**
 * The audio a launch sends, decided once for the engine start, the persisted
 * engine config and the mock engine: nothing, the saved mix, the engine's
 * default or one device. `audioOff: true` starts this stream without audio and
 * saves nothing; `false` says a "No audio" in `config` is only what Auto resolved
 * to, so a saved mix is still sent; absent, the pick in `config` decides.
 * Undefined when no `asrc` is set and no mix is saved, so the start keeps the
 * engine's legacy inference.
 */
export function launchAudioPlan(
	config: RuntimeConfig,
	{
		audioOff = config.asrc === NO_AUDIO_ID,
		embeddedAudioActive = isEmbeddedAudioPipeline(config.pipeline),
		attemptId = "backend-start",
		devices,
	}: {
		audioOff?: boolean | undefined;
		embeddedAudioActive?: boolean;
		attemptId?: string;
		devices?: Record<string, string>;
	} = {},
): LaunchAudioPlan | undefined {
	if (audioOff) return { mode: "none" };
	const inputs = engineAudioInputs(config, audioOff, attemptId);
	if (inputs !== undefined) return { mode: "default", inputs };
	return config.asrc === undefined
		? undefined
		: resolveAudioMode(config.asrc, embeddedAudioActive, devices);
}
