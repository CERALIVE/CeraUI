import { framerateSchema, resolutionSchema } from "@ceraui/rpc/schemas";
import { logger } from "../../helpers/logger.ts";
import { broadcastConfig } from "../../rpc/config-broadcast.ts";
import { getConfig, saveConfig } from "../config.ts";
import {
	followLiveVideo,
	followReceiptedChange,
	hasTemporaryResolution,
	runningSize,
} from "./armed-stream-marker.ts";
import {
	type CompositionGrant,
	noteCompositionWrite,
} from "./composition-revision.ts";
import {
	clearStagedConfigChange,
	defaultStagingDeps,
	type EngineEncodeSnapshot,
	getStagedConfigChange,
	type InflightConfigMarker,
	judgeInflightMarker,
	keepStageForSize,
	readInflightMarker,
	releaseStagedConfigChange,
	type StagedConfigFields,
	type StagingDeps,
} from "./config-change-staging.ts";
import {
	getSourcesMessage,
	layoutWithMain,
	noteSourceSelectionWrite,
} from "./sources.ts";
import type { StreamConfigChangeDelta } from "./stream-session-orchestrator.ts";

type MutableConfig = Record<string, unknown>;
export type CompositionCommit = {
	/** Also set by a commit that finds other saved cameras than the change was judged by. */
	keepSavedComposition: boolean;
	readonly grant?: CompositionGrant;
};

function reopenedCompositionCommit(
	marker: InflightConfigMarker,
): CompositionCommit {
	return {
		keepSavedComposition:
			marker.previous.composition !== undefined &&
			!Bun.deepEquals(
				getConfig().composition ?? null,
				marker.previous.composition,
			),
	};
}

/** The change-config delta a staged change sends: all that ever reaches the engine. */
export function changeConfigDelta(staged: StagedConfigFields) {
	return {
		...(staged.resolution == null ? {} : { resolution: staged.resolution }),
		...(staged.framerate == null ? {} : { framerate: staged.framerate }),
		...(staged.video_codec === undefined
			? {}
			: { video_codec: staged.video_codec }),
		...(staged.selected_video_input === undefined
			? {}
			: { input_id: staged.selected_video_input }),
		// Only a source switch hands the engine a pipeline; a mode switch is the
		// engine's own transaction, and the pipeline it routes to is ours to save.
		...(staged.source === undefined || staged.pipeline === undefined
			? {}
			: { pipeline: staged.pipeline }),
		...(staged.input_mode === undefined
			? {}
			: { input_mode: staged.input_mode }),
		...(staged.composition === undefined
			? {}
			: { composition: staged.composition }),
		...(staged.picture_shape === undefined
			? {}
			: { picture_shape: staged.picture_shape }),
	} satisfies StreamConfigChangeDelta;
}

function writeFields(
	marker: InflightConfigMarker,
	write: CompositionCommit,
	lockedSize?: string,
): void {
	const { keepSavedComposition, grant } = write;
	const fields = marker.candidate;
	// Preserve the applied delta and its source identity before writing config.json.
	// Reconciliation can repeat both writes if a crash leaves config.inflight.json.
	const { input_id, input_mode, composition, resolution, framerate, ...sent } =
		changeConfigDelta(fields);
	const { receipt } = marker;
	if (marker.liveOutput) {
		followReceiptedChange(
			{},
			receipt === undefined ? marker.liveOwner : receipt.armed,
			marker.liveOutput,
		);
		return;
	}
	const { source, source_stable_id, saved_composition, ...values } = fields;
	if (saved_composition !== undefined) values.composition = saved_composition;
	const layout =
		source === undefined
			? undefined
			: layoutWithMain(
					runningSize() ?? {},
					{ id: source, stableId: source_stable_id ?? undefined },
					getSourcesMessage().sources,
				);
	followLiveVideo(
		{
			...(typeof layout === "object" && { composition: layout }),
			...sent,
			...(resolution === undefined
				? {}
				: { resolution: resolutionSchema.safeParse(resolution).data }),
			...(framerate === undefined
				? {}
				: { framerate: framerateSchema.safeParse(framerate).data }),
			...(input_id === undefined
				? {}
				: { selected_video_input: input_id ?? undefined }),
			...(input_mode === undefined
				? {}
				: { input_mode: input_mode ?? undefined }),
			...(composition === undefined
				? {}
				: { composition: composition ?? undefined }),
			// Only size and shape edits establish a lock. Other replies echo live
			// pixels, which Match Feed can round differently even at the same tier.
			...(resolution !== undefined
				? {
						locked_size: lockedSize,
						saved_resolution: resolutionSchema.safeParse(resolution).data,
					}
				: sent.picture_shape !== undefined
					? { locked_size: hasTemporaryResolution() ? undefined : lockedSize }
					: {}),
			...(sent.picture_shape === undefined
				? {}
				: { saved_picture_shape: sent.picture_shape }),
			// Source changes follow the running identity, not the disk clear.
			...(fields.source === undefined && fields.source_orientation === null
				? { source_orientation: undefined }
				: {}),
		},
		fields.source === undefined
			? undefined
			: { source: fields.source, stableId: source_stable_id ?? null },
		receipt === undefined
			? undefined
			: (change) => followReceiptedChange(change, receipt.armed),
	);
	const config = getConfig() as unknown as MutableConfig;
	const before = { ...config };
	for (const [key, value] of Object.entries(values)) {
		if (key === "composition" && keepSavedComposition) continue;
		if (value === null) delete config[key];
		else if (value !== undefined) config[key] = value;
	}
	if (
		source !== undefined &&
		!noteSourceSelectionWrite(source, { stableId: source_stable_id ?? null })
	) {
		for (const key of Object.keys(values)) config[key] = before[key];
		write.keepSavedComposition = true;
		return;
	}
	saveConfig();
	if (composition !== undefined && !keepSavedComposition)
		noteCompositionWrite(getConfig(), grant);
}

/**
 * `applied` is the ONLY path that touches `config.json`. Every other outcome
 * leaves the persisted values alone without asserting what is on air.
 *
 * Both retire only `attemptId`'s stage: an attempt that never held it has
 * nothing to commit or abandon, whatever another attempt has staged.
 */
export function commitStagedConfigChange(
	attemptId: string,
	write: CompositionCommit = { keepSavedComposition: false },
	lockedSize?: string,
): StagedConfigFields | undefined {
	const marker = getStagedConfigChange();
	if (marker?.attemptId !== attemptId) return undefined;
	try {
		writeFields(marker, write, lockedSize);
		clearStagedConfigChange();
	} finally {
		// The legacy waiter is done even if its disk marker needs reconciliation.
		releaseStagedConfigChange();
	}
	// Publish in the same turn as the save, before the clear listener can echo it.
	if (!marker.liveOutput) broadcastConfig(getConfig());
	return marker.candidate;
}

/** Boot passes the original parsed marker; a live settlement still owns its stage. */
export function settleReceiptedConfigChange(
	marker: InflightConfigMarker,
	outcome:
		| { readonly installed: false }
		| {
				readonly installed: true;
				readonly write?: CompositionCommit;
				readonly lockedSize?: string | undefined;
				/** The receipt could not be read yet, so it may still name the size. */
				readonly sizeUnread?: boolean;
		  },
): void {
	if (outcome.installed) {
		// Saved when it applied. What was saved or started since is newer.
		if (marker.receipt?.installed && !marker.liveOutput)
			followReceiptedChange(
				{ locked_size: outcome.lockedSize },
				marker.receipt.armed,
			);
		else
			writeFields(
				marker,
				outcome.write ?? reopenedCompositionCommit(marker),
				outcome.lockedSize,
			);
	}
	if (outcome.installed && outcome.sizeUnread) keepStageForSize(marker);
	else clearStagedConfigChange();
	if (outcome.installed && !marker.liveOutput) broadcastConfig(getConfig());
}

export function abandonStagedConfigChange(attemptId: string): void {
	if (getStagedConfigChange()?.attemptId !== attemptId) return;
	try {
		clearStagedConfigChange();
	} finally {
		releaseStagedConfigChange();
	}
}

export type InflightReconciliation =
	| "no_marker"
	| "persisted_candidate"
	| "retained_previous"
	| "unconfirmed"
	| "retired_unconfirmed"
	| "already_saved"
	| "deferred";

/**
 * Crash-window recovery — MARKER-ONLY, and that scoping is the entire safety
 * property. A params-vs-config mismatch with NO marker is a legitimate
 * "apply on next start" the operator chose, and reconciling it would silently
 * overwrite their intent on every boot. Only a marker proves a transaction was
 * in flight when the process died.
 */
export function reconcileInflightConfigChange(
	engine: EngineEncodeSnapshot | undefined,
	deps: StagingDeps = defaultStagingDeps,
): InflightReconciliation {
	const marker = readInflightMarker(deps);
	if (marker === undefined) return "no_marker";
	// A marker this process staged belongs to a change still running here, not to
	// a crashed one; that change's own outcome retires it.
	if (marker.attemptId === getStagedConfigChange()?.attemptId)
		return "no_marker";

	const verdict = judgeInflightMarker(marker, engine);
	if (verdict.action === "wait") {
		logger.debug("config-change marker kept — engine state not yet decisive", {
			module: "streaming",
			attemptId: marker.attemptId,
		});
		return "deferred";
	}

	// `warn`, not `info` — the SAME reason `parkStop()` uses it. The production
	// console transport runs at `warn`, so an `info` reaches the log FILE but
	// never the journal the in-app Logs dialog downloads. Measured on a board:
	// the reconciliation ran correctly and left ZERO journal evidence that a
	// crash-window marker had ever been judged. This event happens at most once
	// per crashed transaction and is the only record that a config write was
	// completed (or deliberately not) on the operator's behalf.
	if (verdict.action === "persist_candidate") {
		writeFields(marker, reopenedCompositionCommit(marker));
		if (!marker.liveOutput) broadcastConfig(getConfig());
		logger.warn("config-change marker resolved — candidate persisted", {
			module: "streaming",
			attemptId: marker.attemptId,
		});
	} else {
		logger.warn("config-change marker resolved — previous values retained", {
			module: "streaming",
			attemptId: marker.attemptId,
		});
	}

	// Retire only the judged marker; a change running now keeps its stage.
	deps.removeMarker(deps.markerPath);

	return verdict.action === "persist_candidate"
		? "persisted_candidate"
		: "retained_previous";
}
