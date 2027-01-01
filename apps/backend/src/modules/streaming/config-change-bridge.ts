import {
	CAPTURE_SELECTION_CLEAR_FEATURE,
	CerastreamRpcError,
	CerastreamTimeoutError,
	CHANGE_RECEIPT_CAPACITY,
	CHANGE_RECEIPT_DUPLICATE,
	type ChangeConfigResult,
} from "@ceraui/cerastream";
import {
	CONFIG_CHANGE_EVENT,
	CONFIG_CHANGE_REASON_DEADLINE,
	CONFIG_CHANGE_REASON_ENGINE_LOST,
	CONFIG_CHANGE_REASON_REJECTED,
	type ConfigChangeResult,
	type ConfigChangeState,
	type LifecycleState,
	type Resolution,
	resolutionSchema,
	toEngineResolution,
} from "@ceraui/rpc/schemas";

import { logger } from "../../helpers/logger.ts";
import { shouldUseMocks } from "../../mocks/mock-service.ts";
import { changeMockComposition } from "../../mocks/providers/streaming.ts";
import { broadcastMsg } from "../../rpc/compat.ts";
import { getCurrentCapabilities } from "./capabilities.ts";
import type { CerastreamBackend } from "./cerastream-backend.ts";
import {
	dispatchConfigChangeReceipt,
	getStagedConfigChange,
} from "./config-change-staging.ts";
import {
	changeStreamSessionConfig,
	type EngineConfigChangeOutcome,
	getStreamSessionSnapshot,
	type StreamConfigChangeDelta,
	type StreamSessionOrchestrator,
} from "./stream-session-orchestrator.ts";
import { getStreamingBackend } from "./streaming-engine.ts";

type ChangeConfigCapableBackend = Partial<
	Pick<CerastreamBackend, "changeConfig">
>;

/**
 * The engine speaks PIXELS (`"1280x720"`), never the UI's rung token (`"720p"`).
 *
 * `cerastream-backend.ts` has always mapped `config.resolution` through
 * `toEngineResolution` on the START path; this bridge forwarded the raw token,
 * so EVERY apply-now resolution change was rejected by the engine with
 * `invalid params: unsupported resolution '720p' (expected pixel form WxH
 * matching a supported preset)`. Found on the live board — no unit test could
 * see it, because the fake engine the suite drives accepts whatever CeraUI
 * sends. The two paths now encode the axis identically, through the one map.
 *
 * A token outside the ladder is forwarded VERBATIM rather than dropped: the
 * engine is the authority on what it supports, and silently omitting an axis the
 * operator asked for would apply a change they did not request.
 */
function encodeResolutionForEngine(token: string): string {
	const parsed = resolutionSchema.safeParse(token);
	return parsed.success ? toEngineResolution(parsed.data as Resolution) : token;
}

/**
 * Dispatch one `change-config` transaction to the engine.
 *
 * A decoded reply that cannot prove this attempt's terminal phase has no
 * verdict. Leave the matching engine event and the transaction deadline armed.
 */
export async function changeEngineRuntimeConfig(
	delta: StreamConfigChangeDelta,
	attemptId: string,
	current?: () => boolean,
	stageId?: string,
): Promise<EngineConfigChangeOutcome | undefined> {
	const params = {
		...(delta.resolution === undefined
			? {}
			: { resolution: encodeResolutionForEngine(delta.resolution) }),
		...(delta.framerate === undefined ? {} : { framerate: delta.framerate }),
		...(delta.video_codec === undefined ? {} : { codec: delta.video_codec }),
		...(delta.input_id === undefined ? {} : { input_id: delta.input_id }),
		...(delta.pipeline === undefined ? {} : { pipeline: delta.pipeline }),
		...(delta.input_mode === undefined ? {} : { input_mode: delta.input_mode }),
		...(delta.composition == null ? {} : { composition: delta.composition }),
		...(delta.picture_shape === undefined
			? {}
			: { picture_shape: delta.picture_shape }),
	};

	// The mock engine answers a layout-only change, as it answers set-audio-mix;
	// any other live change has no mock engine and stays an engine fault.
	let result: (ChangeConfigResult & { legacyReply?: true }) | undefined;
	if (
		shouldUseMocks() &&
		params.composition !== undefined &&
		Object.keys(params).length === 1
	) {
		result = changeMockComposition(params.composition);
	} else {
		const backend: ChangeConfigCapableBackend = getStreamingBackend();
		const dispatch = backend.changeConfig;
		if (dispatch === undefined)
			throw new Error("engine does not support change-config");
		const staged = getStagedConfigChange();
		result = await dispatch.call(
			backend,
			params,
			delta.composition === null,
			attemptId,
			current,
			stageId !== undefined &&
				staged?.attemptId === stageId &&
				staged.receipt !== undefined
				? (key) => dispatchConfigChangeReceipt(stageId, key)
				: undefined,
		);
	}

	if (result === undefined || result.phase === "applying") return undefined;

	logger.info("config change transaction settled", {
		module: "streaming",
		attemptId,
		engineAttemptId: result.attempt_id,
		phase: result.phase,
		reason: result.reason,
	});

	return {
		phase: result.phase,
		...(result.reason === undefined ? {} : { reason: result.reason }),
		...(result.legacyReply === true ? { legacyReply: true } : {}),
		...(result.phase === "applied" && result.locked_size !== undefined
			? { lockedSize: result.locked_size }
			: {}),
	};
}

/**
 * The SDK correlates this reply with the actual change-config call. Only codes
 * that cannot come from applying the change prove a refusal, not on-air state.
 */
export function classifyConfigChangeDispatchError(
	error: unknown,
	keepsReceipt = false,
): EngineConfigChangeOutcome {
	if (error instanceof CerastreamRpcError) {
		if (error.dataCode === "cerastream.state.not_streaming")
			return { phase: "rejected", reason: CONFIG_CHANGE_REASON_REJECTED };
		if (
			error.dataCode === "cerastream.state.change_receipt_capacity" ||
			(error.dataCode === "cerastream.state.attempt_capacity" &&
				typeof error.data === "object" &&
				error.data !== null &&
				"reason" in error.data &&
				error.data.reason === CHANGE_RECEIPT_CAPACITY)
		)
			return { phase: "rejected", reason: CHANGE_RECEIPT_CAPACITY };
		// The engine answers with an error only before it begins a change, so the
		// stream runs as it did. Its typed reason tells the operator what to do.
		const refusal = error.reason();
		if (error.dataCode === "cerastream.params.invalid" && refusal !== undefined)
			return { phase: "reverted", reason: refusal };
		if (
			keepsReceipt &&
			(error.dataCode === "cerastream.state.already_streaming" ||
				error.dataCode === "cerastream.state.start_cancelled" ||
				error.dataCode === "cerastream.device.not_found" ||
				(error.dataCode === "cerastream.params.invalid" &&
					!error.message.startsWith(
						`invalid params: ${CHANGE_RECEIPT_DUPLICATE}`,
					) &&
					!error.message.startsWith(CHANGE_RECEIPT_DUPLICATE)))
		)
			return { phase: "rejected", reason: CONFIG_CHANGE_REASON_REJECTED };
		// A duplicate is a refusal of this delivery, but the exact key has
		// evidence from an earlier delivery. Use the lookup path.
		if (keepsReceipt)
			return {
				phase: "rollback_failed",
				reason: CONFIG_CHANGE_REASON_ENGINE_LOST,
			};
		return { phase: "reverted", reason: CONFIG_CHANGE_REASON_REJECTED };
	}
	if (error instanceof CerastreamTimeoutError)
		return { phase: "rollback_failed", reason: CONFIG_CHANGE_REASON_DEADLINE };
	return { phase: "rollback_failed", reason: CONFIG_CHANGE_REASON_ENGINE_LOST };
}

export type ApplyNowGate = {
	readonly isStreamLive: () => boolean;
	readonly liveProgram?: CerastreamBackend["liveProgram"];
	/** The running stream's engine takes a live `picture_shape`; absent means it does not. */
	readonly takesPictureShape?: () => boolean;
	readonly prepareCaptureSelectionClear?: () => Promise<void>;
	readonly dispatch: (
		delta: StreamConfigChangeDelta,
		stageId?: string,
	) => Promise<ConfigChangeResult>;
};

/** The in-repo @ceraui/cerastream binding permits the syntax; only a live engine permits the clear. */
export function supportsCaptureSelectionClear(): boolean {
	const caps = getCurrentCapabilities();
	return (
		caps?.engineUnavailable === false &&
		caps.features?.includes(CAPTURE_SELECTION_CLEAR_FEATURE) === true
	);
}

/**
 * Only a settled `idle` turns an apply-now save into an ordinary next-start
 * save. Every other state is a stream on air, an engine transaction in flight
 * or a session not yet settled, so the save keeps its restart fields back and
 * goes to admission, which applies it only while `streaming` and answers
 * `busy` otherwise. Exhaustive on purpose: a new state must choose a side.
 */
function applyNowMeetsLiveSession(state: LifecycleState): boolean {
	switch (state) {
		case "idle":
			return false;
		case "starting":
		case "streaming":
		case "reconfiguring":
		case "stopping":
		case "stop_failed":
		case "reconciling":
			return true;
	}
}

/** The apply-now gate over one stream session's lifecycle and admission. */
export function createApplyNowGate(
	session: Pick<StreamSessionOrchestrator, "snapshot" | "changeConfig">,
	prepareCaptureSelectionClear?: () => Promise<void>,
	takesPictureShape?: () => boolean,
): ApplyNowGate {
	return {
		isStreamLive: () => applyNowMeetsLiveSession(session.snapshot().state),
		...(takesPictureShape === undefined ? {} : { takesPictureShape }),
		...(prepareCaptureSelectionClear === undefined
			? {}
			: { prepareCaptureSelectionClear }),
		dispatch: (delta, stageId) =>
			(delta.input_mode === null || delta.input_id === null) &&
			!supportsCaptureSelectionClear()
				? Promise.resolve({
						result: "rejected",
						reason: "change_config_unsupported",
					})
				: session.changeConfig(delta, stageId),
	};
}

const productionGate: ApplyNowGate = {
	liveProgram: () => {
		const program = getStreamingBackend().liveProgram();
		if (program && getStreamSessionSnapshot().state !== "streaming")
			return { caps: program.caps, encode: program.encode };
		return program;
	},
	...createApplyNowGate(
		{
			snapshot: getStreamSessionSnapshot,
			changeConfig: changeStreamSessionConfig,
		},
		() => getStreamingBackend().refreshCapabilities(),
		() => getStreamingBackend().takesPictureShape(),
	),
};

let activeGate: ApplyNowGate = productionGate;

export function getApplyNowGate(): ApplyNowGate {
	return activeGate;
}

export function setApplyNowGateForTest(gate: ApplyNowGate | null): void {
	activeGate = gate ?? productionGate;
}

export function broadcastConfigChangePhase(event: ConfigChangeState): void {
	broadcastMsg(CONFIG_CHANGE_EVENT, {
		attemptId: event.attemptId,
		phase: event.phase,
		...(event.reason === undefined ? {} : { reason: event.reason }),
	});
}
