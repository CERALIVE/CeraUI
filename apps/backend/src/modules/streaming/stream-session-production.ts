import { logger } from "../../helpers/logger.ts";
import { emitEvent, emitEventOnce } from "../events/emit.ts";
import { reportActiveProfile } from "../remote-control/active-profile-reporter.ts";
import {
	hasStreamRuntimeObservation,
	isStreamReconciliationCompleted,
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
import { refreshResolvedAsrcPreview } from "./auto-audio.ts";
import {
	broadcastConfigChangePhase,
	changeEngineRuntimeConfig,
} from "./config-change-bridge.ts";
import { requestEngineReachabilityCheck } from "./engine-control-loss.ts";
import { queryEngineRuntimeStreaming } from "./engine-runtime-state.ts";
import { broadcastHealthIfChanged, reportStreamProcessExit } from "./health.ts";
import { noteCamerasClosed } from "./held-devices.ts";
import {
	streamingBlockingMutation,
	tryAcquireLifecycle,
} from "./lifecycle-admission.ts";
import { captureOperatorStopIntent } from "./operator-stop-intent.ts";
import {
	clearOtaStreamingMarker,
	initialOtaStreamLiveness,
	setOtaStreamingMarker,
} from "./ota-streaming-marker.ts";
import { awaitStartRecovery, isRecoveryPending } from "./recovery-barrier.ts";
import { newAttemptId } from "./start-failure-taxonomy.ts";
import { currentLaunchProof } from "./stream-launch-guard.ts";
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

/** Unconditional: a restart may own the session by the time the import resolves,
 * and the notices of the run that ended must still go. */
function clearCaptureNotices(): void {
	void import("./capture-resilience.ts")
		.then(({ noteCaptureStatus }) => noteCaptureStatus(undefined, false))
		.catch((error) =>
			logger.warn("capture notices were not cleared", { error }),
		);
}

export const streamSessionProductionDeps: StreamSessionOrchestratorDeps = {
	// Do not touch /run during module evaluation before WS bind. The boot
	// guard owns retained evidence until initial reconciliation completes.
	initialLiveness: () =>
		isStreamReconciliationCompleted() ? initialOtaStreamLiveness() : "idle",
	launchProof: currentLaunchProof,
	recoverReservation: (proof) =>
		getStreamingBackend().recoverReservation(proof),
	createAttemptId: newAttemptId,
	setStreamingStatus: (streaming) => {
		if (updateStatus(streaming) && !streaming) broadcastHealthIfChanged();
		if (!streaming) refreshResolvedAsrcPreview();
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
	locksPictureSize: () => getStreamingBackend().takesPictureShape(),
	stopTarget: () => getStreamingBackend().stopTarget(),
	captureProfileOwner: (request) =>
		getStreamingBackend().captureProfileOwner(request),
	senderSession: () => getStreamingBackend().senderSession(),
	upgradeStop: () => getStreamingBackend().upgradeBoundStop(),
	onEngineUnavailable: () => requestEngineReachabilityCheck("start"),
	seedLifecycleState: seedStreamLifecycleState,
	setLifecycleState: (state, profile, unchanged) => {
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
			unchanged !== true &&
			(state === "streaming" || state === "idle" || state === "reconciling")
		)
			recordEvent(() => emitEvent("stream_reconfigured", { outcome: state }));
		// Every run ends here. A clear at the Stop press is too early: a frame still
		// on its way would raise the notice again.
		if (state === "idle") {
			clearCaptureNotices();
			noteCamerasClosed();
		}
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
	reportRetry: (diagnostic) => {
		// The engine can have opened the cameras before that attempt failed.
		noteCamerasClosed();
		reportStartRetry(diagnostic);
	},
	reportTerminalFailure: reportStartTerminalFailure,
	changeRuntimeConfig: changeEngineRuntimeConfig,
	publishConfigChangePhase: broadcastConfigChangePhase,
	// Lazy graph edges retain initialization order; ownership is checked after import.
	onStreamCommitted: (current, source) => {
		notificationRemove("stream_autostart_skipped");
		if (source === undefined) return;
		void import("./sources.ts")
			.then(({ noteStreamedSecondCamera, noteStreamedSourceCommitted }) => {
				if (!current()) return;
				noteStreamedSourceCommitted(source);
				noteStreamedSecondCamera(source.composition);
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
	awaitRecovery: awaitStartRecovery,
	recoveryPending: isRecoveryPending,
	blockingMutation: streamingBlockingMutation,
	admitUpdate: admitAndPrepareStreamStart,
	markStreamingForOta: setOtaStreamingMarker,
	unmarkStreamingForOta: clearOtaStreamingMarker,
	onStreamStopped: (cause) => {
		noteStreamStopped(cause);
		// Its cameras are closed now. The run ends only after the restarted engine has
		// answered, and CeraUI takes in that engine's first list before.
		if (cause === "engine_loss") noteCamerasClosed();
	},
	// An older stream must not come back once the person chose to start another,
	// even if that Start fails.
	onOperatorStart: () => clearArmedStreamMarker(),
	// Wherever it was adopted, a session without a sender has to be ended. The page
	// hears dead with the status, or it would call that stream Live meanwhile.
	onStreamAdopted: (current, retryInspection) => {
		if (getStreamingProcesses().length > 0) return;
		const backend = getStreamingBackend();
		const target = backend.stopTarget();
		const intent = captureOperatorStopIntent();
		broadcastHealthIfChanged();
		void import("./stream-restoration.ts")
			.then(async ({ judgeAdoptedStream, pendingUnsentEnd }) => {
				if (retryInspection) await pendingUnsentEnd();
				if (
					intent() &&
					current?.() !== false &&
					backend === getStreamingBackend() &&
					backend.stopTarget() === target &&
					!target?.superseded
				)
					judgeAdoptedStream();
			})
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
