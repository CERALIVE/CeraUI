import type { PipelineOverrideField } from "@ceraui/rpc";
import type {
	CompositionConfig,
	InputMode,
	SourceOrientation,
	StreamingSetConfigInput,
	StreamSource,
} from "@ceraui/rpc/schemas";
import type { RuntimeConfig } from "../../helpers/config-schemas.ts";
import { getApplyNowGate } from "./config-change-bridge.ts";
import type {
	InflightConfigMarker,
	StagedConfigFields,
} from "./config-change-staging.ts";
import {
	type ResolveSourceRoutingResult,
	resolveSelectionAnchor,
} from "./sources.ts";
import { newAttemptId } from "./start-failure-taxonomy.ts";

const APPLY_NOW_FIELDS = [
	"source",
	"resolution",
	"framerate",
	"video_codec",
	"input_mode",
	"composition",
	"picture_shape",
] as const;

/** Every field a held change commits when the engine answers. */
export const STAGED_INPUT_FIELDS = [
	...APPLY_NOW_FIELDS,
	"pipeline",
	"selected_video_input",
] as const;

/** This save writes a field a held change would overwrite at its commit. */
export function writesStagedFields(input: StreamingSetConfigInput): boolean {
	return STAGED_INPUT_FIELDS.some((field) => input[field] !== undefined);
}

/**
 * Move the restart-requiring fields off `input` and into a marker for this
 * attempt, returning `undefined` when this save is an ordinary "apply on next
 * start". The marker is staged later, at dispatch.
 *
 * It MUTATES `input` on purpose: deleting the fields is what makes the existing
 * merge block below skip them, so there is exactly one place that decides
 * whether a value is persisted now — no parallel write path to drift.
 */
type StageApplyNowFieldsInput = {
	readonly input: StreamingSetConfigInput;
	readonly config: RuntimeConfig;
	readonly sourceRouting:
		| Extract<ResolveSourceRoutingResult, { ok: true }>
		| undefined;
	readonly inputMode: InputMode | undefined;
	/** The camera orientation this save leaves saved; a change to it is cleared with the source. */
	readonly sourceOrientation?: SourceOrientation | undefined;
	readonly sources: readonly StreamSource[];
	/** Overrides the destination pipeline cannot honor; the candidate clears them. */
	readonly derivedClears: readonly PipelineOverrideField[];
	/** What the running stream gets instead of `input.composition`, which stays the saved one. */
	readonly runningComposition?: CompositionConfig | undefined;
};

/** This save asks to change the running stream, and one is running. */
export function changesRunningStream(input: StreamingSetConfigInput): boolean {
	return input.apply_now === true && getApplyNowGate().isStreamLive();
}

export function stageApplyNowFields({
	input,
	config,
	sourceRouting,
	inputMode,
	sourceOrientation,
	sources,
	derivedClears,
	runningComposition,
}: StageApplyNowFieldsInput): InflightConfigMarker | undefined {
	if (
		!APPLY_NOW_FIELDS.some((field) =>
			field === "video_codec"
				? input.video_codec != null
				: input[field] !== undefined,
		) ||
		!changesRunningStream(input)
	)
		return undefined;

	const candidate: StagedConfigFields = {
		...(input.source === undefined
			? {}
			: {
					source: input.source,
					source_stable_id:
						resolveSelectionAnchor(
							sourceRouting?.selected_video_input ?? input.source,
							sources,
						) ?? null,
				}),
		...(input.resolution === undefined ? {} : { resolution: input.resolution }),
		...(input.framerate === undefined ? {} : { framerate: input.framerate }),
		// Residue the DESTINATION pipeline cannot honor belongs to this change: a
		// refused or reverted switch must leave the running source's geometry alone.
		...(derivedClears.includes("resolution") ? { resolution: null } : {}),
		...(derivedClears.includes("framerate") ? { framerate: null } : {}),
		// The engine change-config contract cannot clear a codec; use its next-start default.
		...(input.video_codec == null ? {} : { video_codec: input.video_codec }),
		// A next-start save may clear only the saved mode. An automatic source
		// apply must also clear any explicit mode retained by the live engine.
		...(input.input_mode === undefined &&
		inputMode === config.input_mode &&
		(input.source === undefined || inputMode !== undefined)
			? {}
			: { input_mode: inputMode ?? null }),
		...(input.composition === undefined
			? {}
			: runningComposition === undefined
				? { composition: input.composition }
				: {
						composition: runningComposition,
						saved_composition: input.composition,
					}),
		...(input.picture_shape === undefined
			? {}
			: { picture_shape: input.picture_shape }),
		// Saved, never sent: a camera change drops the orientation only once the
		// engine has taken the new camera, as it does the format.
		...(sourceOrientation === undefined &&
		config.source_orientation !== undefined
			? { source_orientation: null }
			: {}),
		// Routed from the source or the mode: it moves only with them.
		...(input.pipeline === undefined ? {} : { pipeline: input.pipeline }),
		...(sourceRouting === undefined
			? {}
			: { selected_video_input: sourceRouting.selected_video_input ?? null }),
	};
	const previous: InflightConfigMarker["previous"] = {
		...(input.composition === undefined
			? {}
			: { composition: config.composition ?? null }),
		...(config.source === undefined ? {} : { source: config.source }),
		...(config.source_stable_id === undefined
			? {}
			: { source_stable_id: config.source_stable_id }),
		...(config.resolution === undefined
			? {}
			: { resolution: config.resolution }),
		...(config.framerate === undefined ? {} : { framerate: config.framerate }),
		...(config.video_codec === undefined
			? {}
			: { video_codec: config.video_codec }),
		...(config.input_mode === undefined
			? {}
			: { input_mode: config.input_mode }),
		...(config.picture_shape === undefined
			? {}
			: { picture_shape: config.picture_shape }),
		...(config.pipeline === undefined ? {} : { pipeline: config.pipeline }),
		...(config.selected_video_input === undefined
			? {}
			: { selected_video_input: config.selected_video_input }),
	};

	// Everything the candidate holds is held back from the merge below, so a
	// field it gains can never also be saved now.
	for (const field of Object.keys(candidate))
		Reflect.deleteProperty(input, field);

	return {
		attemptId: newAttemptId(),
		startedAt: Date.now(),
		candidate,
		previous,
	};
}
