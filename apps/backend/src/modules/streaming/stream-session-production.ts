import { logger } from "../../helpers/logger.ts";
import { emitEvent, emitEventOnce } from "../events/emit.ts";
import { reportActiveProfile } from "../remote-control/active-profile-reporter.ts";
import {
	hasStreamRuntimeObservation,
	noteStreamRuntimeObserved,
} from "../system/stream-reconciliation-latch.ts";
import { admitAndPrepareStreamStart } from "../system/update-orchestrator/runtime.ts";
import {
	notificationBroadcast,
	notificationRemove,
} from "../ui/notifications.ts";
import {
	clearArmedStreamMarker,
	noteStreamStopped,
} from "./armed-stream-marker.ts";
import { asrcProbeRemainingMs } from "./audio.ts";
import {
	broadcastConfigChangePhase,
	changeEngineRuntimeConfig,
} from "./config-change-bridge.ts";
import { requestEngineReachabilityCheck } from "./engine-control-loss.ts";
import { queryEngineRuntimeStreaming } from "./engine-runtime-state.ts";
import { broadcastHealthIfChanged, reportStreamProcessExit } from "./health.ts";
import {
	streamingBlockingMutation,
	tryAcquireLifecycle,
} from "./lifecycle-admission.ts";
import {
	clearOtaStreamingMarker,
	initialOtaStreamLiveness,
	setOtaStreamingMarker,
} from "./ota-streaming-marker.ts";
import {
	awaitRecoveryBarrier,
	recoveryAdmissionPending,
} from "./recovery-barrier.ts";
import { newAttemptId } from "./start-failure-taxonomy.ts";
import {
	clearStreamStopOutcome,
	getStreamLifecycleState,
	noteStreamStopHandback,
	seedStreamLifecycleState,
	setStreamStopRestartRequired,
	updateStreamLifecycleState,
} from "./stream-lifecycle-status.ts";
import type { StreamSessionOrchestratorDeps } from "./stream-session-orchestrator.ts";
import {
	getStartSuppressionContext,
	reportStartRetry,
	reportStartTerminalFailure,
} from "./stream-start-retry-reporting.ts";
import { getIsStreaming, updateStatus } from "./streaming.ts";
import { getStreamingBackend } from "./streaming-engine.ts";
import { getStreamingProcesses } from "./streamloop/process-runner.ts";
import {
	retireGenerationResources,
	stopGeneration,
} from "./streamloop/session.ts";

function recordEvent(publish: () => void): void {
	try {
		publish();
	} catch {
		// A record of the transition must not alter stream control or later hooks.
	}
}

function reportStreamEnded(
	cause: Parameters<typeof noteStreamStopped>[0],
	durationSec?: number,
): void {
	recordEvent(() =>
		emitEvent("stream_stopped", {
			cause,
			...(durationSec === undefined ? {} : { durationSec }),
		}),
	);
}

export const streamSessionProductionDeps: StreamSessionOrchestratorDeps = {
	initialLiveness: initialOtaStreamLiveness,
	createAttemptId: newAttemptId,
	setStreamingStatus: (streaming) => {
		if (updateStatus(streaming) && !streaming) broadcastHealthIfChanged();
	},
	noteStopHandback: noteStreamStopHandback,
	clearStopOutcome: clearStreamStopOutcome,
	setStopRestartRequired: setStreamStopRestartRequired,
	getStreamingStatus: getIsStreaming,
	stopRuntime: stopGeneration,
	retireRuntime: (generation) => {
		// Before the await: a Start admitted meanwhile clears it for its own sender.
		reportStreamProcessExit();
		broadcastHealthIfChanged();
		return retireGenerationResources(generation);
	},
	queryRuntime: queryEngineRuntimeStreaming,
	onRuntimeObserved: noteStreamRuntimeObserved,
	hasRuntimeObservation: hasStreamRuntimeObservation,
	streamAuthority: () => getStreamingBackend().authorityPeer(),
	stopTarget: () => getStreamingBackend().stopTarget(),
	upgradeStop: () => getStreamingBackend().upgradeBoundStop(),
	onEngineUnavailable: () => requestEngineReachabilityCheck("start"),
	seedLifecycleState: seedStreamLifecycleState,
	setLifecycleState: (state, profile) => {
		const previous = getStreamLifecycleState();
		updateStreamLifecycleState(
			state,
			getStreamingBackend().authorityPeer(),
			profile,
		);
		if (previous === "starting" && state === "streaming") {
			recordEvent(() => emitEvent("stream_started", {}));
		}
		if (
			previous === "reconfiguring" &&
			(state === "streaming" || state === "idle" || state === "reconciling")
		)
			recordEvent(() => emitEvent("stream_reconfigured", { outcome: state }));
		// Settled again: a hub that reconnected meanwhile hears the profile now.
		if (state === "idle" || state === "streaming")
			recordEvent(() => reportActiveProfile());
	},
	invariantViolation: (from, to) => {
		logger.error("stream-session illegal lifecycle transition", { from, to });
		notificationBroadcast(
			"stream_session_recovered",
			"warning",
			"The stream session entered an invalid lifecycle state and was recovered.",
			10,
			false,
			true,
		);
	},
	pendingGateRemainingMs: () => asrcProbeRemainingMs(),
	suppressionContext: getStartSuppressionContext,
	reportRetry: reportStartRetry,
	reportTerminalFailure: reportStartTerminalFailure,
	changeRuntimeConfig: changeEngineRuntimeConfig,
	publishConfigChangePhase: broadcastConfigChangePhase,
	// Lazy graph edges retain initialization order; ownership is checked after import.
	onStreamCommitted: (current, source) => {
		notificationRemove("stream_autostart_skipped");
		if (source === undefined) return;
		void import("./sources.ts")
			.then(({ noteStreamedSourceCommitted }) => {
				if (current()) noteStreamedSourceCommitted(source);
			})
			.catch((error) =>
				logger.warn("stream commit bookkeeping failed", { error }),
			);
	},
	onStreamArmed: (current) => {
		void import("./stream-restoration.ts")
			.then(({ armStreamRestoration }) => {
				if (current()) armStreamRestoration();
			})
			.catch((error) =>
				logger.warn("stream restoration arming failed", { error }),
			);
	},
	admitLifecycle: () => tryAcquireLifecycle("streaming"),
	awaitRecovery: awaitRecoveryBarrier,
	recoveryPending: recoveryAdmissionPending,
	blockingMutation: streamingBlockingMutation,
	admitUpdate: admitAndPrepareStreamStart,
	markStreamingForOta: setOtaStreamingMarker,
	unmarkStreamingForOta: clearOtaStreamingMarker,
	onStreamStopped: (cause) => {
		noteStreamStopped(cause);
	},
	// An older stream must not come back once the person chose to start another,
	// even if that Start fails.
	onOperatorStart: () => clearArmedStreamMarker(),
	// Wherever it was adopted, a session without a sender has to be ended. The page
	// hears dead with the status, or it would call that stream Live meanwhile.
	onStreamAdopted: () => {
		if (getStreamingProcesses().length > 0) return;
		broadcastHealthIfChanged();
		void import("./stream-restoration.ts")
			.then(({ judgeAdoptedStream }) => judgeAdoptedStream())
			.catch((error) =>
				logger.warn("adopted stream was not judged", { error }),
			);
	},
	onStopConfirmed: reportStreamEnded,
	onStopFailed: () => recordEvent(() => emitEvent("stream_stop_failed", {})),
	onFailedApplyStreamEnd: (stream) => {
		let stored = false;
		recordEvent(() => {
			stored = emitEventOnce("stream_config_change_ended", {}, stream);
		});
		return stored;
	},
};
