import fs from "node:fs";
import {
	type ChangeReceiptKey,
	changeReceiptKeySchema,
} from "@ceraui/cerastream";

import {
	inputModeSchema,
	normalizeFramerateToRung,
	normalizeResolutionToRung,
	pictureShapeSchema,
	savedCompositionSchema,
	videoCodecSchema,
} from "@ceraui/rpc/schemas";
import { z } from "zod";

import { writeFileAtomicSync } from "../../helpers/config-loader.ts";
import { logger } from "../../helpers/logger.ts";
import {
	armedStreamReceiptIdentity,
	liveOutputSchema,
} from "./armed-stream-marker.ts";

export const INFLIGHT_MARKER_FILE = "config.inflight.json";

const stagedFieldsSchema = z.object({
	composition: savedCompositionSchema.nullable().optional(),
	// A live layout-only edit keeps each camera: `composition` is what the
	// running stream gets, this the saved composition written instead. Never sent.
	saved_composition: savedCompositionSchema.nullable().optional(),
	source: z.string().optional(),
	pipeline: z.string().optional(),
	selected_video_input: z.string().nullable().optional(),
	// Captured from the operator's source snapshot; omission is unknown, null clears.
	source_stable_id: z.string().nullable().optional(),
	// `null` is the local storage clear a source switch derives for an override
	// the destination pipeline cannot honor — never a value sent to the engine.
	resolution: z.string().nullable().optional(),
	framerate: z.number().nullable().optional(),
	video_codec: videoCodecSchema.optional(),
	// Switching a dual-format camera between H.264 and MJPEG rebuilds the capture
	// leg, so it is a transaction like the axes above — never a live reload.
	// `null` is the clear a switch to a different camera makes, as for composition.
	input_mode: inputModeSchema.nullable().optional(),
	// A new shape locks a new output size, so it is a transaction too.
	picture_shape: pictureShapeSchema.optional(),
	// Never sent: the clear a change to another camera makes to the saved
	// orientation, written only on `applied`.
	source_orientation: z.null().optional(),
});
export type StagedConfigFields = z.infer<typeof stagedFieldsSchema>;

/**
 * What the candidate must beat: concrete geometry and capture input only. A
 * `null` clear exists only in a candidate, never in the preceding running state.
 */
const previousFieldsSchema = stagedFieldsSchema
	.omit({
		resolution: true,
		framerate: true,
		selected_video_input: true,
		saved_composition: true,
	})
	.extend({
		resolution: z.string().optional(),
		framerate: z.number().optional(),
		selected_video_input: z.string().optional(),
	});
export type PreviousConfigFields = z.infer<typeof previousFieldsSchema>;

const armedIdentity = z.object({ armedAt: z.number(), bootId: z.string() });

const inflightMarkerSchema = z.object({
	attemptId: z.string(),
	startedAt: z.number(),
	// Complete program for recovery only. The candidate remains the exact delta.
	liveOutput: liveOutputSchema.optional(),
	liveOwner: armedIdentity.optional(),
	candidate: stagedFieldsSchema,
	previous: previousFieldsSchema,
	receipt: z
		.object({
			key: changeReceiptKeySchema,
			armed: armedIdentity.optional(),
			prepared: z.literal(true).optional(),
			// Applied and saved. Only the size this receipt names is still unread.
			installed: z.literal(true).optional(),
		})
		.optional(),
});
export type InflightConfigMarker = z.infer<typeof inflightMarkerSchema>;

export type StagingDeps = {
	readonly markerPath: string;
	readonly readMarker: (path: string) => string | undefined;
	readonly writeMarker: (path: string, contents: string) => void;
	readonly removeMarker: (path: string) => void;
};

export const defaultStagingDeps: StagingDeps = {
	markerPath: INFLIGHT_MARKER_FILE,
	readMarker: (path) => {
		try {
			return fs.readFileSync(path, "utf8");
		} catch (error) {
			if (missingFile(error)) return undefined;
			throw error;
		}
	},
	writeMarker: writeFileAtomicSync,
	removeMarker: (path) => {
		try {
			fs.unlinkSync(path);
		} catch (error) {
			if (!missingFile(error)) throw error;
		}
	},
};

function missingFile(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

let staged: InflightConfigMarker | undefined;
let switching = false;
let retiredReceipt: InflightConfigMarker | undefined;
let freed:
	| { readonly promise: Promise<void>; readonly resolve: () => void }
	| undefined;

export function getStagedConfigChange(): InflightConfigMarker | undefined {
	return staged;
}

export function changesCaptureRoute(fields: StagedConfigFields): boolean {
	return (
		fields.source !== undefined ||
		fields.pipeline !== undefined ||
		fields.input_mode !== undefined ||
		fields.selected_video_input !== undefined
	);
}

/**
 * Settles when the held change is committed or abandoned; undefined when none
 * is held. Bounded by that change's own verdict deadline.
 */
export function stagedChangeSettled(): Promise<void> | undefined {
	if (staged === undefined) return undefined;
	freed ??= Promise.withResolvers<void>();
	return freed.promise;
}

function freeStage(): void {
	staged = undefined;
	freed?.resolve();
	freed = undefined;
}

/**
 * Hold an apply-now candidate WITHOUT persisting it. `config.json` keeps the
 * values that are still running on the engine, so a `reverted` costs no disk
 * write at all and a crash mid-transaction cannot leave the device booting into
 * a config the hardware never accepted.
 *
 * The stage belongs to ONE attempt at a time. While another attempt holds it,
 * this returns `false` and touches neither the held candidate nor the marker,
 * so an overlapping change can never replace, or later retire, the one in
 * flight.
 */
export function stageConfigChange(
	marker: InflightConfigMarker,
	deps: StagingDeps = defaultStagingDeps,
	receiptKey?: ChangeReceiptKey,
): boolean {
	if (captureWritePending(deps)) return false;
	const armed =
		receiptKey || marker.liveOutput ? armedStreamReceiptIdentity() : undefined;
	const prepared: InflightConfigMarker =
		receiptKey === undefined
			? marker.liveOutput
				? { ...marker, liveOwner: armed }
				: marker
			: {
					...marker,
					receipt: {
						key: changeReceiptKeySchema.parse(receiptKey),
						prepared: true,
						...(armed === undefined ? {} : { armed }),
					},
				};
	try {
		deps.writeMarker(deps.markerPath, JSON.stringify(prepared));
	} catch (err) {
		// An ambiguous camera Apply needs a disk fence even without receipts.
		if (
			prepared.receipt !== undefined ||
			changesCaptureRoute(prepared.candidate)
		)
			throw err;
		logger.warn("could not write the config-change in-flight marker", { err });
	}
	staged = prepared;
	return true;
}

/** Record possible delivery only on the socket that matches the prepared key. */
export function dispatchConfigChangeReceipt(
	attemptId: string,
	key: ChangeReceiptKey,
): void {
	const prepared = staged?.receipt;
	if (
		staged?.attemptId !== attemptId ||
		prepared?.prepared !== true ||
		prepared.key.instance_id !== key.instance_id ||
		prepared.key.stream_id !== key.stream_id ||
		prepared.key.attempt_id !== key.attempt_id
	)
		throw new Error("Apply dispatch does not match the prepared receipt");
	const { prepared: _, ...receipt } = prepared;
	const marker = { ...staged, receipt };
	defaultStagingDeps.writeMarker(
		defaultStagingDeps.markerPath,
		JSON.stringify(marker),
	);
	staged = marker;
}

/**
 * Unlike socket write order, this fence holds across dispatch, acknowledgement
 * and persistence, including Apply recovery in a reopened backend.
 */
export function captureRecoveryPending(deps = defaultStagingDeps): boolean {
	try {
		const marker = readInflightMarker(deps);
		return (
			marker !== undefined &&
			(marker.receipt !== undefined || changesCaptureRoute(marker.candidate))
		);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return true;
	}
}

export function captureWritePending(deps = defaultStagingDeps): boolean {
	return switching || staged !== undefined || captureRecoveryPending(deps);
}

export async function duringInputSwitch<T>(
	run: () => Promise<T>,
): Promise<T | undefined> {
	if (captureWritePending()) return undefined;
	switching = true;
	try {
		return await run();
	} finally {
		switching = false;
	}
}

export function inputSwitchPending(): boolean {
	return switching;
}

/**
 * Free the in-memory stage but leave the marker on disk. With no change
 * owning it any more, reconciliation judges that marker like a crash leftover.
 */
export function releaseStagedConfigChange(): void {
	freeStage();
}

/** Free the live waiter, but keep the receipt that still names the size. */
export function keepStageForSize(marker: InflightConfigMarker): void {
	defaultStagingDeps.writeMarker(
		defaultStagingDeps.markerPath,
		JSON.stringify({
			...marker,
			receipt: { ...marker.receipt, installed: true },
		}),
	);
	freeStage();
}

export function clearStagedConfigChange(
	deps: StagingDeps = defaultStagingDeps,
): void {
	deps.removeMarker(deps.markerPath);
	freeStage();
}

/** The exact marker may outlive a terminal, unknowable receipt in this process. */
export function retireUnknowableReceipt(marker: InflightConfigMarker): void {
	retiredReceipt = marker;
	try {
		defaultStagingDeps.removeMarker(defaultStagingDeps.markerPath);
		retiredReceipt = undefined;
	} catch (error) {
		logger.warn("could not remove the permanently unconfirmed Apply marker", {
			attemptId: marker.attemptId,
			error,
		});
	} finally {
		if (staged?.attemptId === marker.attemptId) freeStage();
	}
}

/** The disk fence remains after a crash, or after a live waiter returns unknown. */
export function receiptRecoveryPending(deps = defaultStagingDeps): boolean {
	try {
		return readInflightMarker(deps)?.receipt !== undefined;
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return true;
	}
}

export function readInflightMarker(
	deps: StagingDeps = defaultStagingDeps,
): InflightConfigMarker | undefined {
	const raw = deps.readMarker(deps.markerPath);
	if (raw === undefined) return undefined;
	try {
		const marker = inflightMarkerSchema.parse(JSON.parse(raw));
		const key = marker.receipt?.key;
		const retiredKey = retiredReceipt?.receipt?.key;
		if (
			deps.markerPath === defaultStagingDeps.markerPath &&
			retiredReceipt?.attemptId === marker.attemptId &&
			retiredReceipt.startedAt === marker.startedAt &&
			key !== undefined &&
			retiredKey?.instance_id === key.instance_id &&
			retiredKey.stream_id === key.stream_id &&
			retiredKey.attempt_id === key.attempt_id
		)
			return undefined;
		return marker;
	} catch (err) {
		logger.warn("discarding an unreadable config-change in-flight marker", {
			err,
		});
		deps.removeMarker(deps.markerPath);
		return undefined;
	}
}

export type EngineEncodeSnapshot = {
	readonly streaming: boolean;
	readonly switching?: boolean;
	readonly resolution?: string;
	readonly framerate?: number;
	readonly codec?: string;
	/** The running shape; absent on a stream that named none, which is widescreen. */
	readonly pictureShape?: string;
	readonly activeInput?: string;
	readonly pipelinePlaying?: boolean;
	readonly framesEmitted?: number;
};

export type ReconciliationVerdict =
	| { readonly action: "persist_candidate" }
	| { readonly action: "retain_previous" }
	| { readonly action: "wait" };

/**
 * The two axes where the marker and the engine can be RIGHT and still not be
 * `===`. `config.json` holds ladder rungs (`"2160p"`, `30`); the engine reports
 * pixels (`"3840x2160"`) and exact rates (`29.97` from `30000/1001`) — the same
 * vocabulary gap that made every apply-now resolution change fail on the dispatch
 * side (config-change-bridge.ts, "THE ENGINE SPEAKS PIXELS"). Here it would have
 * been quieter and worse: a false mismatch reads as "neither params set", i.e. an
 * eternal `wait` that never retires the marker.
 *
 * Both sides are folded onto the rung ladder, so `"4k"` vs `"3840x2160"` and
 * `30` vs `30.0` compare equal while a genuine difference still does not. Literal
 * equality is honoured first, so a value the ladder cannot place (an engine token
 * this build does not know) still matches itself and never silently widens.
 */
const resolutionMatches = (candidate: string, actual: string): boolean => {
	if (candidate === actual) return true;
	const rung = normalizeResolutionToRung(candidate);
	return rung !== undefined && rung === normalizeResolutionToRung(actual);
};

const framerateMatches = (candidate: number, actual: number): boolean => {
	if (candidate === actual) return true;
	const rung = normalizeFramerateToRung(candidate);
	return rung !== undefined && rung === normalizeFramerateToRung(actual);
};

function paramsMatch(
	fields: PreviousConfigFields,
	engine: EngineEncodeSnapshot,
	axes: PreviousConfigFields,
): boolean | undefined {
	// Compare the same transaction axes on both sides; missing facts are unknown.
	const checks = [
		axes.composition === undefined
			? true
			: fields.composition === undefined || engine.switching === undefined
				? undefined
				: fields.composition === null && engine.switching === true,
		axes.resolution === undefined
			? true
			: fields.resolution === undefined || engine.resolution === undefined
				? undefined
				: resolutionMatches(fields.resolution, engine.resolution),
		axes.framerate === undefined
			? true
			: fields.framerate === undefined || engine.framerate === undefined
				? undefined
				: framerateMatches(fields.framerate, engine.framerate),
		axes.video_codec === undefined
			? true
			: fields.video_codec === undefined || engine.codec === undefined
				? undefined
				: fields.video_codec === engine.codec,
		axes.selected_video_input === undefined
			? true
			: fields.selected_video_input === undefined ||
					engine.activeInput === undefined
				? undefined
				: fields.selected_video_input === engine.activeInput,
		axes.picture_shape === undefined
			? true
			: (fields.picture_shape ?? "widescreen") ===
				(engine.pictureShape ?? "widescreen"),
	];
	if (checks.includes(false)) return false;
	return checks.includes(undefined) ? undefined : true;
}

/**
 * A local geometry or capture-input clear is not an engine measurement. A
 * publisher may share the preceding geometry, and an absent active input cannot
 * confirm that capture selection was cleared. Keep those markers undecided.
 */
function hasConcreteParams(
	fields: StagedConfigFields,
): fields is PreviousConfigFields {
	return (
		fields.resolution !== null &&
		fields.framerate !== null &&
		fields.selected_video_input !== null
	);
}

/**
 * Decide what a marker found at boot means. PURE — the caller owns the writes.
 *
 * Three outcomes, and the third one is the whole point: a transitional or
 * unreadable engine answer writes NOTHING and leaves the marker in place to be
 * re-evaluated on the next reconnect. Guessing in either direction persists a
 * config the operator never got or discards one they did.
 */
export function judgeInflightMarker(
	marker: InflightConfigMarker,
	engine: EngineEncodeSnapshot | undefined,
): ReconciliationVerdict {
	if (marker.receipt !== undefined) return { action: "wait" };
	if (engine === undefined) return { action: "wait" };
	if (!engine.streaming) return { action: "retain_previous" };

	const gateSatisfied =
		engine.pipelinePlaying !== false && (engine.framesEmitted ?? 0) > 0;
	if (!gateSatisfied) return { action: "wait" };

	// A clear-carrying candidate is undecidable from ANY running snapshot. It
	// must stay undecided before both the candidate and previous branches, or a
	// previous-geometry match would retire evidence that cannot prove the switch
	// failed. A stopped engine was already answered above.
	const candidate = marker.candidate;
	// A source label, even unchanged, cannot recover an uncaptured hardware pick.
	if (
		candidate.source !== undefined &&
		candidate.source_stable_id === undefined
	)
		return { action: "wait" };
	if (!hasConcreteParams(candidate)) return { action: "wait" };

	// Published status measures neither capture mode nor routed pipeline.
	if (
		(candidate.input_mode !== undefined &&
			candidate.input_mode !== marker.previous.input_mode) ||
		(candidate.pipeline !== undefined &&
			candidate.pipeline !== marker.previous.pipeline)
	)
		return { action: "wait" };

	const onCandidate = paramsMatch(candidate, engine, candidate);
	const onPrevious = paramsMatch(marker.previous, engine, candidate);

	if (onCandidate === true && onPrevious === false)
		return { action: "persist_candidate" };
	if (onPrevious === true && onCandidate === false)
		return { action: "retain_previous" };
	return { action: "wait" };
}
