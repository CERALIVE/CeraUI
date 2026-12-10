import {
	CAPTURE_SELECTION_CLEAR_FEATURE,
	CerastreamRpcError,
	CerastreamTimeoutError,
	type ChangeConfigResult,
} from "@ceralive/cerastream";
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
		result = await dispatch.call(
			backend,
			params,
			delta.composition === null,
			attemptId,
			current,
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
	};
}

/**
 * A typed `not_streaming` means Apply never reached engine work. It says
 * nothing about release or whether the previous settings are still on air.
 * Preserve other structured refusals' existing handling and distinguish an
 * unknown outcome (lost connection or deadline) from a definite refusal.
 */
export function classifyConfigChangeDispatchError(
	error: unknown,
): EngineConfigChangeOutcome {
	if (error instanceof CerastreamRpcError) {
		if (error.dataCode === "cerastream.state.not_streaming")
			return { phase: "rejected", reason: CONFIG_CHANGE_REASON_REJECTED };
		return { phase: "reverted", reason: CONFIG_CHANGE_REASON_REJECTED };
	}
	if (error instanceof CerastreamTimeoutError)
		return { phase: "rollback_failed", reason: CONFIG_CHANGE_REASON_DEADLINE };
	return { phase: "rollback_failed", reason: CONFIG_CHANGE_REASON_ENGINE_LOST };
}

export type ApplyNowGate = {
	readonly isStreamLive: () => boolean;
	readonly prepareCaptureSelectionClear?: () => Promise<void>;
	readonly dispatch: (
		delta: StreamConfigChangeDelta,
	) => Promise<ConfigChangeResult>;
};

/** A registry binding permits the syntax; only a live engine permits the clear. */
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
): ApplyNowGate {
	return {
		isStreamLive: () => applyNowMeetsLiveSession(session.snapshot().state),
		...(prepareCaptureSelectionClear === undefined
			? {}
			: { prepareCaptureSelectionClear }),
		dispatch: (delta) =>
			(delta.input_mode === null || delta.input_id === null) &&
			!supportsCaptureSelectionClear()
				? Promise.resolve({
						result: "rejected",
						reason: "change_config_unsupported",
					})
				: session.changeConfig(delta),
	};
}

const productionGate = createApplyNowGate(
	{
		snapshot: getStreamSessionSnapshot,
		changeConfig: changeStreamSessionConfig,
	},
	() => getStreamingBackend().refreshCapabilities(),
);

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
