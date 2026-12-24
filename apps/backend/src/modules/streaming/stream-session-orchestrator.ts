// allow: SIZE_OK — the lifecycle state machine shares one ownership boundary.
import {
	CerastreamRpcError,
	type EventParams,
	INTERNAL_TRANSITION_WORST_CASE_BOUND_MS,
	RPC_ERROR_NUMERIC,
} from "@ceraui/cerastream";
import {
	CONFIG_CHANGE_REASON_DEADLINE,
	CONFIG_CHANGE_REASON_ENGINE_LOST,
	type ConfigChangePhase,
	type ConfigChangeResult,
	type ConfigChangeState,
	isLivePictureUnconfirmed,
	type LifecycleState,
	type StartFailure,
	type StartFailureClass,
	type StartResult,
	type StopResult,
	type StreamingConfigInput,
} from "@ceraui/rpc/schemas";

import { logger } from "../../helpers/logger.ts";
import type { PreparedRelay } from "../remote-control/relay-prepare.ts";
import type { StreamStartUpdateAdmission } from "../system/update-orchestrator/runtime.ts";
import {
	adapterReleasePending,
	retryAdapterRelease,
} from "./adapter-leases.ts";
import type { StreamStopCause } from "./armed-stream-marker.ts";
import {
	AUTHORITY_STOP_BACKSTOP_MS,
	answerStopWithin,
	type BoundStream,
	LocalStopCleanupFailed,
	needsMatchingStopRelease,
	peerChanged,
	SenderInspectionUnavailable,
	type StopFacts,
	StopPeerReplaced,
	type StopRequest,
	StreamReplacedDuringStop,
	StreamStopQuarantined,
	StreamStopUnconfirmed,
} from "./authority-stop.ts";
import { classifyConfigChangeDispatchError as classifyDispatchError } from "./config-change-bridge.ts";
import {
	captureRecoveryPending,
	getStagedConfigChange,
	inputSwitchPending,
	stagedChangeSettled,
} from "./config-change-staging.ts";
import { withRuntimeObservationOwner } from "./engine-runtime-observation.ts";
import { createFailedApplyEnds } from "./failed-apply-end.ts";
import {
	type LifecycleAdmission,
	type LifecycleLease,
	MODEM_TRANSITION_ACTIVE,
} from "./lifecycle-admission.ts";
import {
	beginAutomaticStartWait,
	captureOperatorStopIntent,
	noteOperatorStopIntent,
} from "./operator-stop-intent.ts";
import type { PairedBond } from "./paired-bond.ts";
import {
	matchesSenderLaunch,
	type SenderSession,
	sameSession,
} from "./sender-loss.ts";
import {
	managedSlot,
	mergePersistedStartConfig,
} from "./start-config-merge.ts";
import {
	classifyStartFailure,
	type RetryPolicy,
	StreamStartFailure,
	type SuppressionContext,
	typedStartFailure,
	typedUpdateInProgressFailure,
} from "./start-failure-taxonomy.ts";
import {
	ENGINE_TRANSITION_STOP_DEADLINE_MS,
	LOSS_HANDOFF_BOUND_MS,
	PICTURE_MEASURE_ALLOWANCE_MS,
	RECONFIGURE_DEADLINE_MS,
	STOP_DEADLINE_MS,
} from "./start-lifecycle-timing.ts";
import { retirementState, retirementStep } from "./stop-retirement-state.ts";
import {
	type ConfirmedLaunchSource,
	type LaunchRollback,
	withStreamLaunchOwnership,
} from "./stream-launch-ownership.ts";
import type { LaunchProof, SenderLaunch } from "./stream-launch-proof.ts";
import { LaunchRetirement } from "./stream-launch-retirement.ts";
import { bindStreamLiveness } from "./stream-liveness.ts";
import type { StreamProfile } from "./stream-profile.ts";
import { createSessionCleanup } from "./stream-session-cleanup.ts";
import {
	createSessionOwnership,
	type SessionOwner,
} from "./stream-session-ownership.ts";
import { streamSessionProductionDeps } from "./stream-session-production.ts";
import {
	type LaunchLimit,
	runStartWithRetry,
	type StartRetryDiagnostic,
} from "./stream-start-retry.ts";
import type { EngineRuntimeState } from "./streaming-backend.ts";

export {
	RECONFIGURE_STOP_TIMEOUT_REASON,
	STREAM_LAUNCH_ORIGINS,
	type StreamLaunchOrigin,
} from "./stream-session-contract.ts";

import {
	INTERNAL_LAUNCH_ORIGINS,
	RECONFIGURE_STOP_TIMEOUT_REASON,
	type StreamLaunchOrigin,
} from "./stream-session-contract.ts";

type ManagedLaunch = PreparedRelay & {
	readonly attemptId: string;
	/** A launch-time sender downgrade permanently disables paired reloads. */
	bond?: PairedBond;
};

export type StreamLaunchContext = {
	readonly launchProof?: LaunchProof;
	senderLaunch?: SenderLaunch;
	readonly senderExited?: () => void;
	retireBond?: () => Promise<void>;
	readonly registerBond?: (retire: () => Promise<void>) => void;
	readonly requireBondVacancy?: () => void;
	readonly releaseBeforeRetry?: () => Promise<boolean> | undefined;
	readonly managed?: ManagedLaunch;
	readonly attemptId: string;
	readonly generation: number;
	readonly origin: StreamLaunchOrigin;
	readonly cancelled: () => boolean;
	readonly limit?: LaunchLimit;
	readonly assertDispatch?: (rejected?: StreamStartFailure) => void;
	startSubmitted?: boolean;
	readonly registerRollback?: (rollback: LaunchRollback) => void;
	readonly confirmSource?: (source: ConfirmedLaunchSource) => void;
	readonly acceptProfile?: (profile: StreamProfile) => void;
	/** Shared by every launch retry of an admitted profile restart. */
	readonly profileRestart?: { firstWritten?: StreamProfile };
};

type SessionStartResult = StartResult & {
	readonly acceptedProfile?: StreamProfile;
};

export type StreamStartRequest = {
	/** Boot triggers allocate identity before waiting for links or replay. */
	readonly automaticAttemptId?: string;
	/** Disabling autostart revokes admission, not an already submitted Start. */
	readonly autostartSignal?: AbortSignal;
	readonly resumeAutomatic?: () => Promise<boolean>;
	readonly restoreSlot?: string | undefined;
	/** What an operator's Start asks for over the saved config. */
	readonly requested?: StreamingConfigInput;
	readonly prepareManaged?: (
		attemptId: string,
	) => Promise<ManagedLaunch | undefined>;
	readonly origin: StreamLaunchOrigin;
	readonly launch: (context: StreamLaunchContext) => Promise<void>;
	/** Validate an admitted automatic start before arming any launch deadline. */
	readonly prepare?: (attemptId: string) => Promise<StartFailure | undefined>;
	/** Fence for intent accepted before the request reaches this owner. */
	readonly admissionCurrent?: () => boolean;
	readonly onAdmitted?: () => void;
};

export type StreamSessionSnapshot = {
	readonly state: LifecycleState;
	readonly generation: number;
};

/**
 * The apply-now delta. Deliberately the fields that are baked into the graph at
 * build time — everything else is a live `reload-config`, not a transaction.
 */
export type StreamConfigChangeDelta = {
	readonly composition?:
		| import("@ceraui/cerastream").ChangeConfigParams["composition"]
		| null;
	readonly resolution?: string;
	readonly framerate?: number;
	readonly video_codec?: import("@ceraui/cerastream").ChangeConfigParams["codec"];
	readonly input_id?: import("@ceraui/cerastream").ChangeConfigParams["input_id"];
	readonly pipeline?: string;
	// The ENGINE owns the libuvc-release → re-enumeration-barrier → open
	// transaction a live mode switch needs, and rolls it back honestly. This
	// field is only how the operator's choice reaches it — never a second
	// transaction of CeraUI's own.
	readonly input_mode?: import("@ceraui/cerastream").ChangeConfigParams["input_mode"];
	readonly picture_shape?: import("@ceraui/cerastream").ChangeConfigParams["picture_shape"];
};

export type EngineConfigChangeOutcome =
	| {
			readonly phase: Exclude<ConfigChangePhase, "applying">;
			readonly reason?: string;
			readonly legacyReply?: true;
			/** The size this terminal left on air, as the reply names it. */
			readonly lockedSize?: string;
	  }
	| {
			readonly phase: "rejected";
			readonly reason: string;
	  };

export type ConfigChangePhaseEvent = {
	readonly attemptId: string;
	readonly phase: ConfigChangePhase;
	readonly reason?: string;
	/** An unscoped producer phase, not evidence for a CeraUI save. */
	readonly legacyEpoch?: number;
};

export type { StartRetryDiagnostic } from "./stream-start-retry.ts";

export type StreamSessionOrchestratorDeps = {
	readonly launchProof?: () => LaunchProof | undefined;
	readonly recoverReservation?: (proof: LaunchProof) => Promise<void>;
	readonly initialLiveness?: "idle" | "unknown" | (() => "idle" | "unknown");
	readonly createAttemptId: () => string;
	readonly setStreamingStatus: (streaming: boolean) => void;
	readonly setStopRestartRequired?: (required: boolean) => void;
	readonly noteStopHandback?: () => void;
	readonly clearStopOutcome?: () => void;
	readonly getStreamingStatus?: () => boolean;
	readonly stopRuntime: (
		generation: number,
		confirmUnknown?: boolean,
		request?: StopRequest,
	) => Promise<void>;
	/** True while the backend holds a stream negotiated with `lifecycle-authority`. */
	readonly streamAuthority?: () => boolean;
	/** The stream a Stop admitted now may write to. */
	readonly stopTarget?: () => BoundStream | undefined;
	readonly captureProfileOwner?: (request?: boolean) => () => boolean;
	readonly senderSession?: () => SenderSession | undefined;
	/** A person's press joined the running Stop: its flight writes `operator`. */
	readonly upgradeStop?: () => void;
	readonly retireRuntime?: (generation: number) => Promise<void>;
	readonly queryRuntime: () => Promise<EngineRuntimeState>;
	readonly onRuntimeObserved?: () => void;
	readonly hasRuntimeObservation?: () => boolean;
	readonly seedLifecycleState?: (state: LifecycleState) => void;
	/** `unchanged`: the engine refused a live change before it began. */
	readonly setLifecycleState?: (
		state: LifecycleState,
		profile?: StreamProfile,
		unchanged?: boolean,
	) => void;
	readonly invariantViolation?: (
		from: LifecycleState,
		to: LifecycleState,
	) => void;
	readonly stopDeadlineMs?: number;
	readonly reconfigureDeadlineMs?: number;
	readonly changeRuntimeConfig?: (
		delta: StreamConfigChangeDelta,
		attemptId: string,
		/** The attempt is still CeraUI's: false once its verdict was given up. */
		current: () => boolean,
		stageId?: string,
	) => Promise<EngineConfigChangeOutcome | undefined>;
	/** The running stream's engine locks its size, so a change's reply names one. */
	readonly locksPictureSize?: () => boolean;
	readonly publishConfigChangePhase?: (event: ConfigChangeState) => void;
	readonly scheduleTimeout?: (
		callback: () => void,
		delayMs: number,
	) => ReturnType<typeof globalThis.setTimeout> | number;
	readonly cancelTimeout?: (
		timer: ReturnType<typeof globalThis.setTimeout> | number,
	) => void;
	readonly scheduleLaunchDeadline?: (
		callback: () => void,
		delayMs: number,
	) => ReturnType<typeof globalThis.setTimeout> | number;
	readonly cancelLaunchDeadline?: (
		timer: ReturnType<typeof globalThis.setTimeout> | number,
	) => void;
	readonly pendingGateRemainingMs?: () => number;
	readonly retryPolicy?: RetryPolicy;
	readonly now?: () => number;
	readonly suppressionContext?: () => SuppressionContext;
	readonly reportRetry?: (diagnostic: StartRetryDiagnostic) => void;
	readonly reportTerminalFailure?: (diagnostic: StartRetryDiagnostic) => void;
	/** A launch could not reach the engine (see `runStartWithRetry`). */
	readonly onEngineUnavailable?: () => void;
	/**
	 * Called once a launch has cleared the engine's outcome gate — the single
	 * moment a start is known to have really delivered, for every origin. It is
	 * deliberately NOT called from `reconcile()`: adopting a session the engine
	 * was already running is not a new commitment to anything.
	 */
	readonly onStreamCommitted?: (
		current: () => boolean,
		source: ConfirmedLaunchSource | undefined,
	) => void;
	/**
	 * Called at that same commit point to ARM the restoration marker. It is a
	 * second hook rather than more work inside `onStreamCommitted` because the
	 * two answer different questions — one remembers which DEVICE went live, the
	 * other remembers that a stream WAS live — and each has to be provable on its
	 * own.
	 */
	readonly onStreamArmed?: (current: () => boolean) => void;
	/**
	 * Called with the operator-or-machine CAUSE of every stop, before the stop
	 * itself runs. Without an explicit cause the marker cannot tell "the operator
	 * is done" from "the engine died" — and would either forget every crash or
	 * restart a stream the operator deliberately ended.
	 */
	readonly onStreamStopped?: (cause: StreamStopCause) => void;
	/** The person's own Start was admitted: it replaces whatever streamed before. */
	readonly onOperatorStart?: () => void;
	/** A reconcile took over a session the engine already ran. */
	readonly onStreamAdopted?: (
		current?: () => boolean,
		retryInspection?: boolean,
	) => void;
	readonly onStopConfirmed?: (
		cause: StreamStopCause,
		durationSec?: number,
	) => void;
	readonly onStopFailed?: () => void;
	/** Stores the Events row for a failed live settings change; `true` once stored. */
	readonly onFailedApplyStreamEnd?: (stream: string) => boolean;
	/**
	 * The LifecycleInterlock acquisition (`lifecycle-admission.ts`). ABSENT means
	 * "no interlock" — the lease is PROCESS-WIDE and `bun test` runs one process,
	 * so defaulting it on here would let any unit test that leaves a start
	 * pending strand every later test's admission. It is wired at the production
	 * singleton and proven through the real `streaming.start` procedure instead.
	 */
	readonly admitLifecycle?: () => LifecycleAdmission;
	/**
	 * The modem-mutation replay barrier, wired at the production singleton for
	 * the same process-wide-state reason as `admitLifecycle`.
	 *
	 * `awaitRecovery` is what an INTERNAL boot origin does instead of failing:
	 * restoration converts an unhandled refusal into a terminal `start_failed`
	 * and retires its one-shot marker, and autostart records a failed result with
	 * no retry — so refusing either of them during replay does not defer the boot
	 * intent, it destroys it. EXTERNAL arrivals get the typed `recovery_pending`
	 * refusal instead, which costs the caller only a retry.
	 */
	readonly awaitRecovery?: (signal?: AbortSignal) => Promise<void>;
	readonly recoveryPending?: () => boolean;
	/**
	 * A modem whose failed rollback holds GLOBAL stream autostart. Fail-closed:
	 * the device cannot say what state that modem is in, so it does not bond it.
	 */
	readonly blockingMutation?: () => { readonly stableKey: string } | undefined;
	/**
	 * The update orchestrator's D8 admission check (Todo 37), consulted once
	 * every prior admission gate above has already passed — see the ordering
	 * note on `admittedStart` below for why. ABSENT means "no update
	 * orchestrator wired" (test default), matching every other admission dep
	 * on this type.
	 */
	readonly admitUpdate?: () => Promise<StreamStartUpdateAdmission>;
	/**
	 * Sets/clears `/run/ceralive/streaming` — the same sentinel the image-side
	 * `ceralive-rauc-activate.sh` (Todo 28) checks before staging an OTA
	 * activation. Set once this launch is genuinely proceeding (past every
	 * admission gate); retained through parked, failed and unknown stops.
	 * Cleared only after confirmed idle/cleanup or a failed launch that never
	 * went live; reconciliation synchronizes it with authoritative engine truth.
	 */
	readonly markStreamingForOta?: (() => boolean) | (() => void);
	readonly unmarkStreamingForOta?: (() => boolean) | (() => void);
};

type ActiveAttempt = {
	readonly attemptId: string;
	readonly generation: number;
	cancelled: boolean;
	launchAdmitted: boolean;
	/** The facts of the Stop that cancelled this Start. */
	cancelFacts?: StopFacts;
	cancelStop?: Promise<boolean>;
	cancelRetryWait?: () => void;
	cancelPrepare?: () => void;
	retirement?: LaunchRetirement;
	localCut?: boolean;
	abandoned?: boolean;
	deadlineStop?: Promise<void>;
	/** The cancelling Stop's restart claim, granted at this Start's Idle. */
	claimRestart?: ClaimRestart | undefined;
	/** Settles once this Start returned and released its lifecycle lease. */
	readonly retired: Promise<void>;
};

type ActiveConfigChange = {
	readonly attemptId: string;
	readonly deadlineMs: number;
	admitted: boolean;
	settled: boolean;
	readonly settle: (outcome: EngineConfigChangeOutcome) => void;
};

type ClaimRestart = (owner: SessionOwner) => void;

type QueuedStop = {
	readonly promise: Promise<StopResult>;
	readonly facts: StopFacts;
	readonly claimRestart: ClaimRestart | undefined;
	readonly release: (result: StopResult | Promise<StopResult>) => void;
	readonly cancelDeadline: () => void;
};

/** A profile switch's Stop, and whether its release still grants the one restart. */
export type ProfileRestart = {
	readonly stopped: Promise<StopResult>;
	readonly current: () => boolean;
	/** It ended a stream that ran, not a Start still on its way. */
	readonly endedStream: boolean;
	/** The newest switch's restart returned: this release grants nothing more. */
	readonly retire: () => void;
};

type LiveWriteFence = (() => boolean) & {
	readonly reobserved?: () => Promise<boolean>;
};
export type StreamSessionOrchestrator = {
	readonly streamLiveness: () => "streaming" | "idle" | "unknown";
	readonly start: (request: StreamStartRequest) => Promise<SessionStartResult>;
	readonly stop: (cause: StreamStopCause) => Promise<StopResult>;
	/** A press, and whether the Stop it joined was admitted on an authority peer. */
	readonly stopForCaller: (cause: StreamStopCause) => {
		readonly flight: Promise<StopResult>;
		readonly authority: boolean;
	};
	/** Undefined means confirmed idle. Unknown is not permission to retry a Stop. */
	readonly stopForProfileRestart: () =>
		| ProfileRestart
		| "unconfirmed"
		| undefined;
	readonly retireLostSession: () => Promise<void>;
	readonly reconcileLostSession: (current: () => boolean) => Promise<void>;
	readonly reconcile: (current?: () => boolean) => Promise<LifecycleState>;
	readonly snapshot: () => StreamSessionSnapshot;
	readonly captureLiveWriteFence: (
		requirement?: "settled" | "sender_loss",
	) => LiveWriteFence;
	readonly changeConfig: (
		delta: StreamConfigChangeDelta,
		stageId?: string,
	) => Promise<ConfigChangeResult>;
	/**
	 * Terminal-phase events observed on the ENGINE EVENT BUS, fed in so a
	 * transaction whose RPC never answers (the engine escalated and exited) still
	 * settles. Without this the `rollback_failed{teardown_timeout}` → engine-exit
	 * chain leaves the RPC rejecting on a dead socket and the UI stuck in
	 * `applying` until the outer deadline.
	 */
	readonly noteConfigChangePhase: (event: ConfigChangePhaseEvent) => void;
	readonly noteEngineStatus: (
		event: Extract<EventParams, { type: "status" }>,
	) => void;
};

export function createStreamSessionOrchestrator(
	deps: StreamSessionOrchestratorDeps,
): StreamSessionOrchestrator {
	const ownership = createSessionOwnership(deps);
	let active: ActiveAttempt | undefined;
	let reconciliationEpoch = 0;
	let runtimeObservations = 0;
	/** Resolves when the last read in flight has ended; replaced by the next one. */
	let observationsSettled = Promise.withResolvers<void>();
	let currentObservation: (() => boolean) | undefined;
	let activeChange: ActiveConfigChange | undefined;
	type LiveStream = {
		readonly startedAt?: number;
		readonly binding?: Pick<BoundStream, "instance" | "id"> | undefined;
		observed?: SenderSession;
		senderContinuity?: () => boolean;
		pendingProfileObservation?: true;
		awaitingSender?: {
			readonly current: () => boolean;
			/** A wire denial cannot trigger another write from its own cleanup read. */
			readonly periodicOnly?: true;
		};
	};
	type StreamRun = {
		liveApply?: "bound" | "current";
		automaticHandoff?: ReturnType<typeof Promise.withResolvers<void>>;
		live?: LiveStream;
		legacyIndicator?: { readonly id: string; readonly cancel: () => void };
		queuedStop?: QueuedStop;
		capture?: {
			readonly timer: ReturnType<typeof globalThis.setTimeout> | number;
			parked?: QueuedStop;
		};
		loss?: {
			readonly ownsIntent: () => boolean;
			readonly live: LiveStream | undefined;
			retirement?: Promise<void>;
			cleaned: boolean;
		};
	};
	let stream: StreamRun = {};
	// Adoption after loss does not give a profile switch ownership of the new run.
	let profileOwnerLost = false;
	const finishLegacyApply = (
		run: StreamRun,
		outcome: Omit<ConfigChangeState, "attemptId"> = { phase: "retired" },
	): void => {
		const ticket = run.legacyIndicator;
		if (ticket === undefined) return;
		delete run.legacyIndicator;
		ticket.cancel();
		deps.publishConfigChangePhase?.({ attemptId: ticket.id, ...outcome });
	};
	const newStream = () => {
		const retired = stream;
		stream = {};
		if (ownership.state === "idle") profileOwnerLost = false;
		retired.automaticHandoff?.resolve();
		if (retired.capture !== undefined) cancelTimeout(retired.capture.timer);
		for (const parked of [retired.capture?.parked, retired.queuedStop]) {
			parked?.cancelDeadline();
			parked?.release({
				result: "stop_failed",
				reason: "release_unproven",
				confirmation: "unconfirmed",
			});
		}
		finishLegacyApply(retired);
	};
	type StopRecord = {
		readonly facts: StopFacts;
		readonly stream: StreamRun;
		flight?: Promise<StopResult>;
		held?: true;
		probing?: true;
		reconcile?: true;
	};
	let stopRecord: StopRecord | undefined;
	const flight = () => stopRecord?.flight;
	const hold = () => (stopRecord?.held === true ? stopRecord.facts : undefined);
	const ownStop = (facts: StopFacts): StopRecord => {
		delete stream.liveApply;
		if (stopRecord?.facts !== facts) stopRecord = { facts, stream };
		return stopRecord;
	};
	const quarantineResult = {
		result: "stop_failed",
		reason: "quarantined",
		confirmation: "restart_required",
	} as const satisfies StopResult;
	const lossRetirement = () => stream.loss?.retirement;
	const stopDeadlineMs = deps.stopDeadlineMs ?? STOP_DEADLINE_MS;
	const reconfigureDeadlineMs =
		deps.reconfigureDeadlineMs ?? RECONFIGURE_DEADLINE_MS;
	const scheduleTimeout =
		deps.scheduleTimeout ??
		((callback: () => void, delayMs: number) =>
			globalThis.setTimeout(callback, delayMs));
	const cancelTimeout =
		deps.cancelTimeout ??
		((timer: ReturnType<typeof globalThis.setTimeout> | number) =>
			globalThis.clearTimeout(timer));
	const scheduleLaunchDeadline =
		deps.scheduleLaunchDeadline ??
		((callback: () => void, delayMs: number) =>
			globalThis.setTimeout(callback, delayMs));
	const cancelLaunchDeadline =
		deps.cancelLaunchDeadline ??
		((timer: ReturnType<typeof globalThis.setTimeout> | number) =>
			globalThis.clearTimeout(timer));

	const cleanup = createSessionCleanup(deps, {
		schedule: scheduleTimeout,
		cancel: cancelTimeout,
		deadlineMs: stopDeadlineMs,
		onRetired: () => {
			reconcileAfterStop();
			void resumeRetirement();
		},
	});
	let waitingForRelease = false;
	let foreignHandoff = false;
	const legacyOwnerLost = () =>
		profileOwnerLost ||
		foreignHandoff ||
		stream.live?.senderContinuity?.() === false;
	const legacyProfileBlocked = () =>
		ownership.state !== "idle" &&
		ownership.state !== "starting" &&
		(stream.live?.pendingProfileObservation || legacyOwnerLost());
	let releaseRead: Promise<LifecycleState> | undefined;
	let stopUnconfirmed = false;
	const resumeRetirement = () => {
		if (
			!waitingForRelease ||
			ownership.launchPending ||
			cleanup.pending ||
			flight() !== undefined ||
			lossRetirement() !== undefined ||
			ownership.state !== "reconciling"
		)
			return;
		waitingForRelease = false;
		releaseRead = reconcile().catch((error: unknown) => {
			logger.warn("launch retirement observation failed", { error });
			return ownership.state;
		});
		return releaseRead;
	};
	const abandon = (attempt: ActiveAttempt) => {
		if (active !== attempt) return;
		if (attempt.abandoned) return;
		foreignHandoff = true;
		attempt.abandoned = true;
		ownership.requireVacancy();
	};
	const applyEnds = createFailedApplyEnds(
		(id) => deps.onFailedApplyStreamEnd?.(id) ?? true,
	);
	const stopWithinDeadline = (
		generation: number,
		confirmUnknown = false,
		request: StopRequest = {},
	) => {
		const settled = cleanup.run(
			generation,
			confirmUnknown,
			{
				...request,
				noteQuarantined: () => {
					if (
						request.facts !== undefined &&
						stopRecord?.facts === request.facts &&
						stopRecord.stream === stream
					)
						retainQuarantine(request.facts);
				},
			},
			// Authority settlement bounds itself; this is only its backstop.
			request.facts?.authority === true
				? AUTHORITY_STOP_BACKSTOP_MS
				: undefined,
		);
		const { facts } = request;
		if (facts !== undefined) {
			// Registered before any caller's continuation, so reportStopRelease sees the claim.
			const read = () => {
				if (applyEnds.ended(facts)) facts.endClaimed = true;
			};
			void settled.then(read, read);
		}
		return settled;
	};
	const transition = ownership.transition;

	/** A Stop's facts, fixed at admission: everything later reads these, never the latest. */
	const admitStop = (
		cause: StreamStopCause | undefined,
		binding?: { readonly target: BoundStream | undefined },
	): StopFacts => {
		const held = hold();
		if (held !== undefined) {
			held.cause = cause;
			return held;
		}
		const target = binding ? binding.target : deps.stopTarget?.();
		const session =
			cause === "sender_loss" ? deps.senderSession?.() : undefined;
		const proof = deps.launchProof?.();
		const admitted = stream;
		const live = stream.live;
		const intent = captureOperatorStopIntent();
		const generation = ownership.generation;
		const physical = session && proof?.evidence?.physicalId;
		const continuous = () =>
			intent() &&
			stream === admitted &&
			stream.live === live &&
			ownership.generation === generation &&
			!foreignHandoff &&
			!target?.superseded &&
			!stream.loss &&
			!stream.capture &&
			deps.launchProof?.() === proof &&
			proof?.evidence?.physicalId === physical;
		const releaseReservation = target && proof?.releaseFor(target);
		const launch = ownership.state === "starting" ? active : undefined;
		const retiring = launch?.retirement;
		const authority = deps.streamAuthority?.() === true;
		const profile = cause === "reconfigure" && !authority && !launch && live;
		const ownsSocket = profile ? deps.captureProfileOwner?.() : undefined;
		const physicalLaunch = profile ? proof?.evidence?.physicalId : undefined;
		return {
			cause,
			...(launch && {
				currentLaunch: () =>
					ownership.state === "starting" &&
					active === launch &&
					launch.retirement === retiring &&
					!launch.abandoned &&
					!launch.cancelled &&
					!retiring?.rollingBack &&
					!retiring?.expired,
			}),
			...(profile && {
				legacyProfile: {
					submitted: false,
					current: () =>
						stream === admitted &&
						stream.live === live &&
						stopRecord?.stream === admitted &&
						flight() !== undefined &&
						ownership.generation === generation &&
						!stream.loss &&
						!profile.pendingProfileObservation &&
						!legacyOwnerLost() &&
						deps.launchProof?.() === proof &&
						proof?.evidence?.physicalId === physicalLaunch &&
						ownsSocket?.() !== false,
				},
			}),
			...(session &&
				proof && {
					senderLoss: {
						session,
						continuous,
						submitted: false,
						permission: () =>
							continuous() &&
							deps.stopTarget?.() === target &&
							matchesSenderLaunch(proof, session, target)
								? proof.senderDeparture()
								: "unproven",
					},
				}),
			beforeObservation: ownership.beforeObservation,
			...(retiring?.submitted &&
				deps.launchProof?.() && {
					retireLaunch: () => retiring.retire(),
				}),
			authority,
			target,
			...(releaseReservation && { releaseReservation }),
			retiringLive:
				deps.getStreamingStatus?.() === true ||
				ownership.state === "streaming" ||
				ownership.state === "reconfiguring",
		};
	};
	/** A release this app only watched for: nobody asked for a Stop that could fail. */
	const unasked = (facts: StopFacts): boolean =>
		facts.cause === undefined && !facts.quarantined;
	const reportStopFailure = (facts: StopFacts): void => {
		if (unasked(facts) || facts.failureReported) return;
		facts.failureReported = true;
		deps.onStopFailed?.();
	};
	const reportEnd = (cause: StreamStopCause, stream: LiveStream): void => {
		const duration =
			stream.startedAt === undefined
				? undefined
				: Math.max(0, ((deps.now ?? Date.now)() - stream.startedAt) / 1000);
		deps.onStopConfirmed?.(cause, duration);
	};
	const reportStopRelease = ({ facts, stream: stopped }: StopRecord): void => {
		if (stream !== stopped) return;
		stopUnconfirmed = false;
		foreignHandoff = false;
		newStream();
		if (!facts.retiringLive || facts.endClaimed) return;
		facts.retiringLive = false;
		reportEnd(facts.cause ?? "engine_loss", stopped.live ?? {});
	};
	const commitStopHandback = (
		record: StopRecord,
		owner: SessionOwner,
	): boolean => {
		if (
			stopRecord !== record ||
			record.stream !== stream ||
			!ownership.owns(owner)
		)
			return false;
		const asked = !unasked(record.facts);
		reportStopFailure(record.facts);
		// Historical verdict first; Idle only reopens admission.
		if (asked) deps.noteStopHandback?.();
		if (
			!ownership.commit(
				owner,
				"idle",
				"idle",
				undefined,
				record.facts.vacancy,
			) ||
			ownership.streamLiveness() !== "idle"
		)
			return false;
		stopRecord = undefined;
		active = undefined;
		// Unasked, the stream ended with the engine that was replaced.
		if (asked) newStream();
		else reportStopRelease(record);
		deps.onRuntimeObserved?.();
		deps.setStopRestartRequired?.(false);
		return true;
	};
	const rememberSender = (live: LiveStream): boolean => {
		if (live.senderContinuity) return live.senderContinuity();
		const launch = active;
		const proof = deps.launchProof?.();
		const record = proof?.evidence;
		if (
			!launch ||
			!proof?.sameBoot ||
			record?.state !== "committed" ||
			!record.engine?.instance ||
			record.engine.stage !== "answered"
		)
			return false;
		const original = deps.captureProfileOwner?.(false);
		if (!original) return false;
		live.senderContinuity = () =>
			original() &&
			active === launch &&
			!launch.abandoned &&
			!launch.cancelled &&
			deps.launchProof?.() === proof &&
			proof.sameBoot &&
			proof.evidence?.physicalId === record.physicalId;
		return live.senderContinuity();
	};
	const retainStopEvidence = (facts: StopFacts, error: unknown): void => {
		stopUnconfirmed = true;
		if (facts.legacyProfile && !facts.legacyProfile.submitted) {
			// A failed dial spends the profile, but need not have lost the sender.
			if (
				facts.legacyProfile.current() &&
				stream.live &&
				rememberSender(stream.live)
			) {
				stream.live.pendingProfileObservation = true;
				stream.live.awaitingSender = { current: captureOperatorStopIntent() };
			} else {
				foreignHandoff = true;
				profileOwnerLost = true;
			}
			ownership.requireVacancy();
			reportStopFailure(facts);
			return;
		}
		if (error instanceof StreamReplacedDuringStop || peerChanged(error))
			foreignHandoff = true;
		// There is no submitted request to settle on another engine. Keep the
		// exclusion until a fresh read, never turn a refusal into another Stop.
		if (
			facts.senderLoss &&
			!facts.senderLoss.submitted &&
			!facts.legacy &&
			!facts.quarantined &&
			!(error instanceof StreamStopQuarantined) &&
			!(error instanceof LocalStopCleanupFailed)
		) {
			const loss = facts.senderLoss;
			if (
				facts.cause === "sender_loss" &&
				!active &&
				stream.live &&
				error instanceof SenderInspectionUnavailable &&
				loss.session.instance &&
				loss.session.id &&
				!loss.revoked &&
				!facts.replacement &&
				loss.continuous()
			) {
				stream.live.awaitingSender = {
					current: loss.continuous,
					periodicOnly: true,
				};
			} else foreignHandoff = true;
			ownership.requireVacancy();
			ownStop(facts).reconcile = true;
			reportStopFailure(facts);
			return;
		}
		if (error instanceof StreamStopQuarantined) retainQuarantine(facts);
		if (error instanceof StopPeerReplaced) facts.replacement = true;
		if (
			needsMatchingStopRelease(error, facts.target) ||
			facts.legacy !== undefined
		)
			ownStop(facts).held = true;
		reportStopFailure(facts);
	};
	const retainQuarantine = (facts: StopFacts): void => {
		facts.quarantined = true;
		ownStop(facts).held = true;
		deps.setStopRestartRequired?.(true);
		reportStopFailure(facts);
	};
	/** A quarantine read from the engine, not met by this app's own Stop. Start
	 * reopens on the same proof, so its record needs the same facts. */
	const retainObservedQuarantine = (target: BoundStream): void =>
		retainQuarantine({ ...admitStop(undefined, { target }), authority: true });
	/** A replaced engine, or an exact fence, frees a Start whose reply never did. */
	const settleReservation = (): Promise<void> | undefined => {
		const proof = deps.launchProof?.();
		if (!proof?.held || !proof.sameBoot) return;
		return deps.recoverReservation?.(proof).catch((error: unknown) => {
			logger.warn("Start reservation release unconfirmed", { error });
		});
	};

	/** The Stop that cancelled a Start travels with its result. */
	const cancelledStart = (attempt: ActiveAttempt): StartResult => {
		const stopCause = attempt.cancelFacts?.cause;
		return {
			result: "cancelled",
			attemptId: attempt.attemptId,
			...(stopCause === undefined ? {} : { stopCause }),
		};
	};

	/** A cut Start's Idle is release proof: a profile switch's own Stop may restart from it. */
	const idleCancelled = (attempt: ActiveAttempt, owner: SessionOwner): void => {
		if (
			active !== attempt ||
			!ownership.commit(
				owner,
				"idle",
				"idle",
				undefined,
				attempt.cancelFacts?.vacancy,
			)
		)
			return;
		active = undefined;
		newStream();
		if (attempt.cancelFacts?.cause === "reconfigure")
			attempt.claimRestart?.(owner);
	};

	const finishCancelled = async (
		attempt: ActiveAttempt,
		liveness: "idle" | "unknown",
		byEngine = false,
	): Promise<StartResult> => {
		const cancelled = (): StartResult => cancelledStart(attempt);
		if (active !== attempt) return cancelled();
		// Cancellation must not race the engine mutex that parked the operator Stop.
		const parked = stream.capture?.parked ?? stream.queuedStop;
		const parkedResult =
			parked === undefined ? undefined : await parked.promise;
		if (active !== attempt) return cancelled();
		const owner = ownership.capture();
		if (attempt.abandoned) {
			// The original Stop (if dispatched) is the only writer. In
			// particular a late launch must not Stop a newly observed stream.
			const confirmed =
				attempt.cancelStop &&
				!attempt.retirement?.expired &&
				(await Promise.race([attempt.cancelStop, attempt.retirement?.bound()]));
			if (active !== attempt || !ownership.owns(owner)) return cancelled();
			if (
				confirmed &&
				attempt.cancelFacts?.vacancy &&
				ownership.state === "stopping"
			) {
				idleCancelled(attempt, owner);
				if (active !== attempt) return cancelled();
			}
			if (ownership.commit(owner, "reconciling", "unknown")) {
				waitingForRelease = true;
				const observation = resumeRetirement();
				if (
					observation &&
					confirmed &&
					attempt.claimRestart &&
					attempt.retirement &&
					(await Promise.race([observation, attempt.retirement.bound()])) ===
						"idle" &&
					attempt.cancelFacts?.cause === "reconfigure" &&
					ownership.streamLiveness() === "idle"
				)
					attempt.claimRestart(ownership.capture());
			}
			return cancelled();
		}
		if (byEngine) {
			// The engine ended this Start: only a Stop already ours may settle it, never a second one.
			if (
				parkedResult?.result === "stopped" ||
				(await attempt.cancelStop) === true
			)
				idleCancelled(attempt, owner);
			else if (active === attempt && ownership.owns(owner)) {
				if (ownership.state === "stopping") transition("stop_failed");
				if (ownership.commit(owner, "reconciling", "unknown")) void reconcile();
			}
			return cancelled();
		}
		const cancelFacts = attempt.cancelFacts;
		try {
			if (cancelFacts?.authority === true && attempt.cancelStop !== undefined) {
				// The Stop that cancelled this Start owns its cleanup: never a second one.
				if ((await attempt.cancelStop) !== true)
					throw new Error("stop_unconfirmed");
			} else if (parkedResult?.result !== "stopped") {
				// An unsettled launch joins its already-running cleanup. Waiting for
				// that cleanup to leave first would turn the join into another Stop.
				const joining = liveness !== "idle" && cleanup.pending;
				const stopped = joining ? undefined : await attempt.cancelStop;
				if (active !== attempt || !ownership.owns(owner)) return cancelled();
				if (liveness !== "idle" || stopped !== true) {
					if (hold()?.legacy !== undefined)
						throw new StreamStopUnconfirmed("release_unproven");
					await stopWithinDeadline(
						attempt.generation,
						cancelFacts?.cause === "operator",
						{ facts: cancelFacts ?? admitStop(undefined) },
					);
				}
			}
			idleCancelled(attempt, owner);
		} catch (error) {
			if (active === attempt && ownership.owns(owner)) {
				if (ownership.state === "stopping") transition("stop_failed");
				ownership.commit(owner, "reconciling", "unknown");
			}
			logger.warn("cancelled stream cleanup remains unknown", {
				attemptId: attempt.attemptId,
				error,
			});
		}
		return cancelled();
	};

	const refuseStart = (
		attemptId: string,
		failureClass: StartFailureClass,
		code: string,
	): StartResult => ({
		result: "failed",
		attemptId,
		failure: typedStartFailure(attemptId, "params", failureClass, code),
	});

	const admissionWaiters = new Set<() => void>();
	const waitForAdmission = async <T>(
		work: Promise<T>,
		signal?: AbortSignal,
	) => {
		const cut = Promise.withResolvers<undefined>();
		const wake = () => cut.resolve(undefined);
		admissionWaiters.add(wake);
		if (signal?.aborted) wake();
		else signal?.addEventListener("abort", wake, { once: true });
		try {
			return await Promise.race([cut.promise, work]);
		} finally {
			signal?.removeEventListener("abort", wake);
			admissionWaiters.delete(wake);
		}
	};
	const modemRefusal = (attemptId: string): StartFailure | undefined => {
		if (deps.recoveryPending?.())
			return typedStartFailure(
				attemptId,
				"params",
				"recovery_pending",
				"recovery_pending",
			);
		const blocked = deps.blockingMutation?.();
		if (blocked)
			return typedStartFailure(
				attemptId,
				"params",
				"mutation_blocked",
				blocked.stableKey,
			);
		return undefined;
	};

	const start = async (
		request: StreamStartRequest,
	): Promise<SessionStartResult> => {
		const currentIntent = captureOperatorStopIntent();
		const automatic = INTERNAL_LAUNCH_ORIGINS.has(request.origin);
		const attemptId =
			(automatic && request.automaticAttemptId) || deps.createAttemptId();
		if (!automatic) return admit(request, attemptId, currentIntent);

		let admitted = false;
		let resumed = false;
		const signal = request.autostartSignal;
		const eligible = () =>
			currentIntent() &&
			!signal?.aborted &&
			request.admissionCurrent?.() !== false;
		while (eligible()) {
			const release = beginAutomaticStartWait(currentIntent, signal);
			try {
				if (!eligible()) break;
				if (deps.awaitRecovery)
					await waitForAdmission(deps.awaitRecovery(signal), signal);
				if (!eligible()) break;
				if (deps.awaitRecovery && deps.recoveryPending?.()) continue;
				if (
					resumed &&
					active?.attemptId === attemptId &&
					ownership.state === "reconciling"
				) {
					// A failed negotiation can also leave runtime unknown without
					// a sender. Only the prior owner's turnover permits readmission.
					stream.automaticHandoff ??= Promise.withResolvers<void>();
					await waitForAdmission(stream.automaticHandoff.promise, signal);
					if (!eligible()) break;
					if (deps.recoveryPending?.()) continue;
				}
				if (resumed && request.resumeAutomatic) {
					let ready: boolean | undefined;
					let rejected: { error: unknown } | undefined;
					try {
						ready = await waitForAdmission(request.resumeAutomatic(), signal);
					} catch (error) {
						rejected = { error };
					}
					if (!eligible()) break;
					const failure = modemRefusal(attemptId);
					if (failure?.class === "recovery_pending") continue;
					if (failure) return { result: "failed", attemptId, failure };
					if (rejected) throw rejected.error;
					if (!ready) return { result: "cancelled", attemptId };
				}
				// Restoration observes the engine on replay completion. Judge
				// autostart on that answer, not on the transitional state.
				while (
					eligible() &&
					runtimeObservations > 0 &&
					ownership.state === "reconciling"
				)
					await waitForAdmission(observationsSettled.promise, signal);
				if (!eligible()) break;
				const proof = deps.launchProof?.();
				if (
					proof?.held &&
					(ownership.state === "reconciling" || ownership.state === "idle")
				) {
					// Retirement is a temporary exclusion, not a duplicate Start. The
					// reconciliation owner wakes this attempt on vacancy or live adoption.
					stream.automaticHandoff ??= Promise.withResolvers<void>();
					await waitForAdmission(stream.automaticHandoff.promise, signal);
					resumed = true;
					continue;
				}
				const result = await admit(
					{
						...request,
						onAdmitted: () => {
							release();
							if (!admitted) request.onAdmitted?.();
							admitted = true;
						},
					},
					attemptId,
					currentIntent,
				);
				if (
					result.result !== "failed" ||
					result.failure.class !== "recovery_pending" ||
					!deps.awaitRecovery
				)
					return result;
				// The lease and the physical launch have separate lifetimes.
				// Never retain the lease while waiting for the next admission.
				resumed = true;
			} finally {
				release();
			}
		}
		return currentIntent()
			? { result: "cancelled", attemptId }
			: { result: "cancelled", attemptId, stopCause: "operator" };
	};

	const admit = async (
		request: StreamStartRequest,
		attemptId: string,
		currentIntent: () => boolean,
	): Promise<SessionStartResult> => {
		const signal = request.autostartSignal;
		const interrupted = (): StartResult | undefined => {
			if (!currentIntent())
				return { result: "cancelled", attemptId, stopCause: "operator" };
			if (signal?.aborted) return { result: "cancelled", attemptId };
			return undefined;
		};
		const initialCut = interrupted();
		if (initialCut) return initialCut;
		const initial = modemRefusal(attemptId);
		if (initial) return { result: "failed", attemptId, failure: initial };
		if (
			ownership.generation === 0 &&
			ownership.state === "reconciling" &&
			runtimeObservations === 0 &&
			!cleanup.pending &&
			flight() === undefined
		)
			await waitForAdmission(reconcile(), signal);
		const afterInitial = interrupted();
		if (afterInitial) return afterInitial;
		if (
			!cleanup.pending &&
			flight() === undefined &&
			!ownership.launchPending &&
			ownership.state === "streaming" &&
			deps.getStreamingStatus?.() === false
		)
			await waitForAdmission(reconcile(), signal);
		const afterObservation = interrupted();
		if (afterObservation) return afterObservation;
		// A Stop can leave a cut change's verdict owed, whichever path idled. A Start
		// that carries a person's values (Go Live, a dashboard Start, their retries)
		// is refused until it settles, never merged with it; an internal start sends
		// no values and reads the settled config after waiting.
		const changeSettled = stagedChangeSettled();
		if (changeSettled !== undefined && ownership.state === "idle") {
			if (request.origin === "ui" || request.origin === "remote-control")
				return { result: "busy", attemptId, reason: "change_settling" };
			await waitForAdmission(changeSettled, signal);
			const afterChange = interrupted();
			if (afterChange) return afterChange;
		}
		if (captureRecoveryPending()) {
			const verdict = await waitForAdmission(
				import("./config-change-reconcile-wiring.ts").then(
					({ runInflightConfigChangeReconciliation }) =>
						runInflightConfigChangeReconciliation(),
				),
				signal,
			);
			const afterRecovery = interrupted();
			if (afterRecovery) return afterRecovery;
			// A proved install can supersede the values a caller already
			// submitted. Only permanent uncertainty leaves that intent intact. A
			// change saved when it applied owes only the old stream's size.
			if (
				verdict !== "already_saved" &&
				(captureRecoveryPending() ||
					((request.origin === "ui" || request.origin === "remote-control") &&
						verdict === "persisted_candidate"))
			)
				return { result: "busy", attemptId, reason: "change_settling" };
		}

		if (!currentIntent())
			return { result: "cancelled", attemptId, stopCause: "operator" };
		if (inputSwitchPending())
			return { result: "busy", attemptId, reason: "change_settling" };
		// The caller's own fence is not necessarily a Stop.
		if (request.admissionCurrent?.() === false)
			return { result: "cancelled", attemptId };
		if (
			ownership.state !== "idle" ||
			ownership.streamLiveness() !== "idle" ||
			hold() !== undefined ||
			cleanup.pending ||
			flight() !== undefined ||
			ownership.launchPending
		)
			return { result: "busy", attemptId };

		// The interlock is consulted HERE and nowhere else: after the
		// duplicate-start rejection above (so a genuine duplicate keeps its own
		// `busy` → START_IN_PROGRESS rather than decaying into a generic
		// lease-busy answer) and before the attempt goes in-flight below, because
		// a modem re-enumeration admitted alongside it would tear a bond link out
		// from under a launch that has already spawned the sender.
		const refusal = modemRefusal(attemptId);
		if (refusal) return { result: "failed", attemptId, failure: refusal };
		const admitLifecycle = deps.admitLifecycle;
		// A cut Start retires once its lease is free; a profile restart waits for that.
		const retirement = Promise.withResolvers<void>();
		const ticket = { attemptId, retired: retirement.promise };
		if (admitLifecycle === undefined)
			return await admittedStart(ticket, request, currentIntent).finally(
				retirement.resolve,
			);

		const admission = admitLifecycle();
		if (!admission.admitted) {
			// `start_invalid` renders as "check your settings", which is wrong
			// advice for a modem that is re-enumerating — nothing is misconfigured.
			const failureClass =
				admission.refusal === MODEM_TRANSITION_ACTIVE
					? "modem_transition_active"
					: "start_invalid";
			return {
				result: "failed",
				attemptId,
				failure: typedStartFailure(
					attemptId,
					"params",
					failureClass,
					admission.refusal,
				),
			};
		}
		return await releasingLease(admission.lease, () =>
			admittedStart(ticket, request, currentIntent),
		).finally(retirement.resolve);
	};

	/**
	 * The lease is released on EVERY exit of the admission — including a throw —
	 * so a launch that blows up mid-flight can never leave a modem transition
	 * permanently refused.
	 */
	const releasingLease = async (
		lease: LifecycleLease,
		run: () => Promise<SessionStartResult>,
	): Promise<SessionStartResult> => {
		try {
			return await run();
		} finally {
			lease.release();
		}
	};

	const admittedStart = async (
		{
			attemptId,
			retired,
		}: { readonly attemptId: string; readonly retired: Promise<void> },
		request: StreamStartRequest,
		currentIntent: () => boolean,
	): Promise<SessionStartResult> => {
		const owner = ownership.begin();
		stopRecord = undefined;
		newStream();
		deps.clearStopOutcome?.();
		const attempt: ActiveAttempt = {
			attemptId,
			generation: owner.generation,
			cancelled: false,
			launchAdmitted: false,
			retired,
		};
		active = attempt;
		foreignHandoff = false;
		stopUnconfirmed = false;
		waitingForRelease = false;
		request.onAdmitted?.();
		if (request.origin === "ui" || request.origin === "remote-control")
			deps.onOperatorStart?.();
		transition("starting");
		// D8 may yield even on an idle device. Stop must own this generation
		// before that await, and a cancelled admission must never mark or launch.
		let managed: ManagedLaunch | undefined;
		// A profile's restart grant was spent by ownership.begin(). The
		// admitted flight, not the pre-admission grant, owns it from here.
		const ownsAdmission = () =>
			!attempt.cancelled &&
			active === attempt &&
			ownership.owns(owner) &&
			currentIntent() &&
			!request.autostartSignal?.aborted &&
			(request.origin === "set-profile" ||
				request.admissionCurrent?.() !== false);
		const checkAdmission = (): StartResult | undefined => {
			if (!ownsAdmission()) return cancelledStart(attempt);
			const failure = modemRefusal(attemptId);
			if (failure) return { result: "failed", attemptId, failure };
			return undefined;
		};
		const cut = Promise.withResolvers<undefined>();
		attempt.cancelPrepare = () => cut.resolve(undefined);
		try {
			// Handing off the pending slot can synchronously revoke the caller.
			if (!ownsAdmission()) return cancelledStart(attempt);
			let updateAdmission: StreamStartUpdateAdmission | undefined;
			try {
				if (deps.admitUpdate)
					updateAdmission = await Promise.race([
						deps.admitUpdate(),
						cut.promise,
					]);
			} catch (error) {
				const refusal = checkAdmission();
				if (refusal) return refusal;
				throw error;
			}
			if (attempt.cancelled || active !== attempt || !ownership.owns(owner))
				return cancelledStart(attempt);
			if (updateAdmission !== undefined && !updateAdmission.allowed) {
				return {
					result: "failed",
					attemptId,
					failure: typedUpdateInProgressFailure(attemptId, updateAdmission),
				};
			}
			const afterUpdate = checkAdmission();
			if (afterUpdate) return afterUpdate;
			if (request.prepare !== undefined) {
				let failure: StartFailure | undefined;
				try {
					failure = await Promise.race([
						request.prepare(attemptId),
						cut.promise,
					]);
				} catch (error) {
					const refusal = checkAdmission();
					if (refusal) return refusal;
					throw error;
				}
				const afterValidation = checkAdmission();
				if (afterValidation) return afterValidation;
				if (failure !== undefined)
					return { result: "failed", attemptId, failure };
			}
			if (request.prepareManaged) {
				try {
					// The hub has seconds to answer; a Stop must not hold the lease for it.
					managed = await Promise.race([
						request.prepareManaged(attemptId),
						cut.promise,
					]);
				} catch (error) {
					const refusal = checkAdmission();
					if (refusal) return refusal;
					const reason =
						error instanceof Error &&
						[
							"managed_slot_unavailable",
							"invalid_automatic_endpoint",
							"ambiguous_managed_address",
							"invalid_managed_endpoint",
							"relay_prepare_failed",
						].includes(error.message)
							? error.message
							: "invalid_relay_response";
					logger.warn("Managed SRTLA: launch refused", { reason });
					return refuseStart(
						attemptId,
						"start_invalid",
						"relay_prepare_failed",
					);
				}
				const afterRelay = checkAdmission();
				if (afterRelay) return afterRelay;
			}
			attempt.launchAdmitted = true;
		} finally {
			delete attempt.cancelPrepare;
			if (
				!attempt.launchAdmitted &&
				active === attempt &&
				ownership.owns(owner)
			) {
				if (transition("idle")) active = undefined;
			}
		}
		if (!ownership.protect()) {
			ownership.commit(owner, "reconciling", "unknown");
			return refuseStart(attemptId, "engine_internal", "ota_protection_failed");
		}
		const proof = deps.launchProof?.();
		let physical: StreamLaunchContext | undefined;
		let liveAtRetry = false;
		let cancelledLaunch = 0;
		const changed = (context: StreamLaunchContext) => {
			if (physical !== context || active !== attempt || !attempt.abandoned)
				return;
			ownership.requireVacancy();
			if (ownership.state === "reconciling") {
				ownership.invalidate();
				waitingForRelease = true;
				void resumeRetirement();
			}
		};
		const settlePhysical = (committed: boolean) => {
			const sender = physical?.senderLaunch;
			if (sender)
				proof?.settle(
					sender.physicalId,
					committed ? "committed" : "abandoned",
					committed ? deps.stopTarget?.() : undefined,
				);
		};
		const track = (context: StreamLaunchContext) => {
			const retirement = new LaunchRetirement(
				{ schedule: scheduleLaunchDeadline, cancel: cancelLaunchDeadline },
				stopDeadlineMs,
				() => changed(context),
			);
			attempt.retirement = retirement;
			ownership.trackRetirement(retirement);
			delete attempt.deadlineStop;
		};
		const releaseBeforeRetry = (withinLaunch = false) => {
			const retirement = attempt.retirement;
			if (adapterReleasePending()) return Promise.resolve(false);
			if (!retirement || (!ownership.needsVacancy && !retirement.pending))
				return;
			const context = physical;
			settlePhysical(false);
			abandon(attempt);
			const current = () =>
				context !== undefined &&
				physical === context &&
				!attempt.cancelled &&
				(!withinLaunch || !context.cancelled()) &&
				currentIntent() &&
				ownership.owns(owner) &&
				!retirement.expired;
			const read = async () => {
				if (retirement.pending || !current()) return false;
				if (proof?.held) await deps.recoverReservation?.(proof);
				if (!current()) return false;
				const vacancy = ownership.beforeObservation(withinLaunch);
				if (!vacancy) return false;
				const runtime = await withRuntimeObservationOwner(
					{
						fresh: true,
						current,
						uncertainStatus: ownership.protect,
						quarantine: retainObservedQuarantine,
						adopt: (binding) => {
							newStream();
							stream.live = { binding };
						},
					},
					deps.queryRuntime,
				);
				if (!current()) return false;
				liveAtRetry = runtime === "streaming";
				if (
					runtime !== "idle" ||
					!ownership.clearForRetry(owner, vacancy, withinLaunch)
				)
					return false;
				retirement.finish();
				attempt.abandoned = false;
				foreignHandoff = false;
				if (withinLaunch && context) {
					delete context.senderLaunch;
					track(context);
					return ownership.protect();
				}
				physical = undefined;
				delete attempt.retirement;
				return true;
			};
			return Promise.race([
				read().catch((error: unknown) => {
					logger.warn("launch retry release unconfirmed", { error });
					return false;
				}),
				retirement.bound().then(() => false),
			]);
		};
		let confirmedSource: ConfirmedLaunchSource | undefined;
		let acceptedProfile: StreamProfile | undefined;
		let callerRevoked = false;
		const profileRestart: StreamLaunchContext["profileRestart"] =
			request.origin === "set-profile" ? {} : undefined;

		const launchResult = await runStartWithRetry({
			attemptId,
			launch: (launchNumber, limit) => {
				attempt.retirement?.finish();
				confirmedSource = undefined;
				acceptedProfile = undefined;
				const context: StreamLaunchContext = {
					...(proof && { launchProof: proof }),
					...(managed && { managed }),
					attemptId,
					generation: attempt.generation,
					origin: request.origin,
					limit,
					...(profileRestart !== undefined && { profileRestart }),
					assertDispatch: (rejected) => {
						const stale = context.cancelled();
						const refusal = stale ? undefined : checkAdmission();
						if (!stale && !refusal) return;
						if (refusal?.result === "cancelled") callerRevoked = true;
						throw new StreamStartFailure(
							refusal?.result === "failed"
								? refusal.failure
								: typedStartFailure(
										attemptId,
										"params",
										"start_invalid",
										"cancelled_launch",
									),
							rejected?.liveness,
							rejected?.observeRuntime,
						);
					},
					cancelled: () =>
						attempt.cancelled ||
						active !== attempt ||
						physical !== context ||
						cancelledLaunch === launchNumber,
					senderExited: () => changed(context),
					registerBond: (retire) => {
						if (physical === context) attempt.retirement?.registerBond(retire);
					},
					requireBondVacancy: () => {
						if (physical === context && active === attempt)
							ownership.requireVacancy();
					},
					releaseBeforeRetry: async () => {
						const release = releaseBeforeRetry(true);
						if (release && !(await release)) return false;
						context.startSubmitted = false;
						return true;
					},
					registerRollback: (rollback) => {
						if (physical === context) attempt.retirement?.register(rollback);
					},
					confirmSource: (source) => {
						confirmedSource = source;
					},
					acceptProfile: (profile) => {
						if (!context.cancelled()) acceptedProfile = profile;
					},
				};
				track(context);
				return ownership.trackLaunch(
					withStreamLaunchOwnership(context, () => {
						if (proof?.held || !ownership.protect())
							throw new StreamStartFailure(
								typedStartFailure(
									attemptId,
									"params",
									"engine_internal",
									"launch_held",
								),
								"unknown",
							);
						physical = context;
						context.assertDispatch?.();
						return request.launch(context);
					}),
					() => changed(context),
				);
			},
			classifyUnknown: (error) =>
				classifyStartFailure("start-rpc", error, attemptId, {
					warn: (message, meta) => logger.warn(message, meta),
				}),
			cancelled: () => attempt.cancelled || active !== attempt,
			launchRollback: () => attempt.retirement?.submitted,
			cleanupBound: () => {
				if (!attempt.retirement) throw new Error("missing launch retirement");
				return attempt.retirement.bound();
			},
			releaseBeforeRetry: (requireIdle) => {
				if (requireIdle) ownership.requireVacancy();
				return releaseBeforeRetry();
			},
			onLaunchTimeout: async (launchNumber, rollback) => {
				cancelledLaunch = launchNumber;
				if (active !== attempt) return;
				if (proof || rollback?.kind === "transaction") abandon(attempt);
				try {
					switch (rollback?.kind) {
						case "legacy-dispatched":
							attempt.deadlineStop = stopWithinDeadline(
								attempt.generation,
								false,
								{ facts: admitStop(undefined) },
							);
							await attempt.deadlineStop;
							break;
						case "transaction":
							await rollback.run();
							break;
						case undefined:
							await attempt.retirement?.retire();
							break;
					}
				} catch (error) {
					logger.error("Timed-out stream launch cleanup failed", {
						attemptId,
						generation: attempt.generation,
						launchNumber,
						error,
					});
					throw error;
				}
			},
			setCancelWait: (cancel) => {
				if (cancel === undefined) delete attempt.cancelRetryWait;
				else attempt.cancelRetryWait = cancel;
			},
			schedule: scheduleTimeout,
			cancelTimer: cancelTimeout,
			scheduleDeadline: scheduleLaunchDeadline,
			cancelDeadline: cancelLaunchDeadline,
			cleanupDeadlineMs: stopDeadlineMs,
			...(deps.pendingGateRemainingMs !== undefined
				? { pendingGateRemainingMs: deps.pendingGateRemainingMs }
				: {}),
			...(deps.retryPolicy !== undefined
				? { retryPolicy: deps.retryPolicy }
				: {}),
			...(deps.now !== undefined ? { now: deps.now } : {}),
			...(deps.suppressionContext !== undefined
				? { suppressionContext: deps.suppressionContext }
				: {}),
			...(deps.reportRetry !== undefined
				? { reportRetry: deps.reportRetry }
				: {}),
			reportTerminalFailure: (failure) => {
				if (
					(failure.class === "recovery_pending" &&
						INTERNAL_LAUNCH_ORIGINS.has(request.origin) &&
						deps.awaitRecovery) ||
					callerRevoked
				)
					return;
				deps.reportTerminalFailure?.(failure);
			},
			...(deps.onEngineUnavailable !== undefined
				? { onEngineUnavailable: deps.onEngineUnavailable }
				: {}),
		});
		const committed =
			currentIntent() &&
			active === attempt &&
			ownership.owns(owner) &&
			launchResult.result === "started";
		// A failed settlement write keeps the conservative pending record. It
		// cannot undo acknowledged media, its live callbacks or arming authority.
		settlePhysical(committed);
		if (!currentIntent() || launchResult.result === "cancelled") {
			if (
				ownership.needsVacancy ||
				adapterReleasePending() ||
				attempt.retirement?.pending ||
				attempt.retirement?.expired
			)
				abandon(attempt);
			return await finishCancelled(
				attempt,
				launchResult.result === "cancelled" ? launchResult.liveness : "unknown",
				launchResult.result === "cancelled" && launchResult.byEngine === true,
			).finally(() => {
				if (!attempt.localCut) attempt.retirement?.finish();
			});
		}
		attempt.retirement?.finish();
		if (launchResult.result === "failed") {
			if (active !== attempt || !ownership.owns(owner))
				return cancelledStart(attempt);
			if (
				ownership.needsVacancy ||
				attempt.retirement?.pending ||
				adapterReleasePending()
			)
				abandon(attempt);
			if (attempt.abandoned || launchResult.liveness === "unknown") {
				if (ownership.commit(owner, "reconciling", "unknown")) {
					if (
						liveAtRetry &&
						ownership.commit(owner, "streaming", "streaming")
					) {
						active = undefined;
						stream.live ??= {};
						deps.onRuntimeObserved?.();
					} else if (
						!adapterReleasePending() &&
						(launchResult.observeRuntime ||
							attempt.retirement?.pending ||
							(attempt.abandoned &&
								physical?.retireBond &&
								!physical.senderLaunch) ||
							(attempt.abandoned && launchResult.liveness === "idle"))
					) {
						waitingForRelease = true;
						void resumeRetirement();
					}
				}
			} else if (ownership.commit(owner, "idle", "idle")) active = undefined;
			if (callerRevoked) return cancelledStart(attempt);
			return {
				result: "failed",
				attemptId,
				failure: launchResult.failure,
			};
		}
		if (
			active !== attempt ||
			!ownership.commit(owner, "streaming", "streaming", acceptedProfile)
		)
			return cancelledStart(attempt);
		stream.live = {
			startedAt: (deps.now ?? Date.now)(),
			binding: deps.stopTarget?.(),
		};
		// Never let a bookkeeping failure turn a stream that IS live into a
		// reported start failure.
		try {
			deps.onStreamCommitted?.(
				() => currentIntent() && active === attempt && ownership.owns(owner),
				confirmedSource,
			);
		} catch (error) {
			logger.warn("stream commit bookkeeping failed", { attemptId, error });
		}
		try {
			deps.onStreamArmed?.(
				() => currentIntent() && active === attempt && ownership.owns(owner),
			);
		} catch (error) {
			logger.warn("stream restoration arming failed", { attemptId, error });
		}
		return {
			result: "started",
			attemptId,
			...(acceptedProfile === undefined ? {} : { acceptedProfile }),
		};
	};

	/**
	 * A parked stop is released by the settling transaction and by NOTHING else,
	 * so the wait is bounded by that transaction's own declared budget: its full
	 * bound, plus the one stop bound the released stop still gets afterwards.
	 * That is by construction the latest instant a healthy queued stop can
	 * answer, so this deadline can only ever fire on a transaction that broke
	 * its own contract — never on slow-but-working hardware.
	 *
	 * Measured on a live board (2026-07-31): an operator Stop parked here sat
	 * unanswered while the lifecycle stayed frozen on `reconfiguring` and the
	 * journal carried not one line about it. Unbounded and unlogged, that
	 * silence had no ceiling at all.
	 */
	const parkStop = (
		facts: StopFacts,
		claimRestart: ClaimRestart | undefined,
	): QueuedStop => {
		let release!: (result: StopResult | Promise<StopResult>) => void;
		const promise = new Promise<StopResult>((resolve) => {
			release = resolve;
		});
		const attemptId = activeChange?.attemptId;
		const parkedBy = stream;
		const owner = ownership.capture();
		const budgetMs =
			(activeChange?.deadlineMs ?? reconfigureDeadlineMs) + stopDeadlineMs;

		const timer = scheduleTimeout(() => {
			// Settle the waiter even when its owner moved: it must never strand.
			if (stream !== parkedBy || parkedBy.queuedStop?.promise !== promise)
				return;
			delete parkedBy.queuedStop;
			logger.error(
				"stream stop parked behind a config change was never released",
				{
					attemptId,
					budgetMs,
					state: ownership.state,
				},
			);
			// The transaction outlived every bound it declared, so the engine's
			// real state is unknown to us — adopt its truth rather than assert one.
			if (ownership.commit(owner, "reconciling", "unknown")) void reconcile();
			release({
				result: "stop_failed",
				reason: RECONFIGURE_STOP_TIMEOUT_REASON,
			});
		}, budgetMs);

		logger.warn("stream stop parked behind an in-flight config change", {
			attemptId,
			budgetMs,
		});
		return {
			promise,
			facts,
			claimRestart,
			release,
			cancelDeadline: () => cancelTimeout(timer),
		};
	};

	const clearEngineTransition = (): void => {
		const capture = stream.capture;
		if (capture === undefined) return;
		delete stream.capture;
		cancelTimeout(capture.timer);
		if (capture.parked !== undefined) releaseParked(capture.parked);
	};

	const noteEngineStatus = (
		event: Extract<EventParams, { type: "status" }>,
	): void => {
		applyEnds.retry();
		// A status edge can overtake an earlier vacancy on another socket.
		// Keep the last live projection until a new observation settles it.
		if (
			(event.streaming || event.vacant === false) &&
			currentObservation?.() &&
			deps.launchProof?.()
		)
			ownership.requireVacancy();
		const reported = event.stream_id ?? event.attempt_id;
		const previous = stream.live?.binding ?? stream.live?.observed;
		if (
			previous &&
			reported !== undefined &&
			reported !== previous.id &&
			(event.streaming || event.vacant === false)
		)
			foreignHandoff = true;
		if (event.state === "idle" && event.streaming === false) {
			// The parked ticket, not the latest capability cache, owns this
			// handoff. A legacy EOS cannot settle its authority predecessor.
			if (stream.capture?.parked?.facts.authority) {
				clearEngineTransition();
				return;
			}
			// On an authority peer an Idle frame starts release observation, not Idle.
			if (hold() !== undefined || deps.streamAuthority?.() === true) {
				if (hold() !== undefined) void reconcileStopHold(() => true);
				else if (stream.liveApply && !stream.loss) {
					// Ordinary Idle can supersede a probe, but cannot prove vacancy.
					if (currentObservation?.()) ownership.invalidate();
					else void reconcile();
				} else observeRelease();
				clearEngineTransition();
				return;
			}
			// Apply still owns its verdict, but this leg has already ended.
			if (ownership.state === "reconfiguring") profileOwnerLost = true;
			if (ownership.needsVacancy) {
				if (
					ownership.state === "streaming" &&
					flight() === undefined &&
					!cleanup.pending &&
					!ownership.launchPending &&
					!stream.loss
				) {
					// Ordinary EOS ends this leg, but says nothing about local
					// retirement or a successor. Never send a Stop to find out.
					const ended = stream;
					const parked = ended.capture?.parked;
					if (ended.capture) delete ended.capture.parked;
					// The parked Stop cannot follow this run to a live successor.
					if (parked) foreignHandoff = true;
					const release = retireLostSession()
						.then(() => reconcile(() => stream === ended))
						.then(
							(state): StopResult =>
								state === "idle" && ownership.streamLiveness() === "idle"
									? { result: "stopped" }
									: { result: "stop_failed", reason: "release_unproven" },
						)
						.catch((error: unknown): StopResult => {
							logger.warn("passive stream retirement unconfirmed", { error });
							return { result: "stop_failed", reason: "local_cleanup_failed" };
						});
					// Resolve with the verdict, not the unbounded retirement promise.
					if (parked)
						void release.then((result) => {
							parked.cancelDeadline();
							parked.release(result);
						});
				}
				return;
			}
			if (
				(ownership.state === "streaming" ||
					ownership.state === "stop_failed" ||
					ownership.state === "idle" ||
					ownership.state === "reconciling") &&
				!stopUnconfirmed &&
				!stream.loss &&
				!cleanup.pending &&
				flight() === undefined &&
				!ownership.launchPending
			) {
				const owner = ownership.invalidate();
				if (
					transition("reconciling") &&
					ownership.commit(owner, "idle", "idle")
				) {
					// This current legacy frame settled the run; no Stop was sent.
					const capture = stream.capture;
					if (capture?.parked?.facts.authority === false) {
						capture.parked.cancelDeadline();
						capture.parked.release({ result: "stopped" });
						delete capture.parked;
					}
					active = undefined;
					newStream();
				}
			}
			clearEngineTransition();
			return;
		}
		if (
			event.state === "streaming" &&
			event.streaming &&
			ownership.state === "streaming"
		)
			ownership.protect();
		if (event.active_encode?.capture?.transition !== undefined) {
			if (stream.capture === undefined) {
				const observed = stream;
				const timer = scheduleTimeout(() => {
					if (stream === observed && observed.capture?.timer === timer)
						clearEngineTransition();
				}, INTERNAL_TRANSITION_WORST_CASE_BOUND_MS);
				observed.capture = { timer };
			}
		} else if (event.streaming && event.active_encode !== undefined) {
			clearEngineTransition();
		}
	};

	const parkEngineStop = (
		facts: StopFacts,
		claimRestart: ClaimRestart | undefined,
	): QueuedStop => {
		const observed = stream;
		const { promise, resolve } = Promise.withResolvers<StopResult>();
		const timer = scheduleTimeout(() => {
			if (
				stream === observed &&
				observed.capture?.parked?.promise === promise
			) {
				clearEngineTransition();
				return;
			}
			// Passive EOS detached the ticket. Only the caller expires.
			resolve(unconfirmed);
		}, ENGINE_TRANSITION_STOP_DEADLINE_MS);
		logger.warn("stream stop parked behind an engine capture transition", {
			budgetMs: ENGINE_TRANSITION_STOP_DEADLINE_MS,
		});
		return {
			promise,
			facts,
			claimRestart,
			release: resolve,
			cancelDeadline: () => cancelTimeout(timer),
		};
	};

	const retireLostSession = async (): Promise<void> => {
		if (lossRetirement() !== undefined) return lossRetirement();
		if (flight() !== undefined || cleanup.pending || ownership.launchPending)
			return;
		const owner = ownership.invalidate();
		if (!ownership.commit(owner, "reconciling", "unknown")) return;
		// A lost run may own publication handles even without a sender
		// record. Keep modem admission closed until cleanup and a fresh read.
		if (deps.launchProof?.()) ownership.requireVacancy();
		const lost = stream;
		const loss: NonNullable<StreamRun["loss"]> = {
			ownsIntent: captureOperatorStopIntent(),
			live: lost.loss?.live ?? lost.live,
			cleaned: false,
		};
		lost.loss = loss;
		profileOwnerLost = true;
		finishLegacyApply(lost);
		deps.onStreamStopped?.("engine_loss");
		const retirement = deps.retireRuntime?.(owner.generation);
		if (retirement !== undefined) loss.retirement = retirement;
		try {
			await retirement;
			loss.cleaned = true;
		} finally {
			delete loss.retirement;
			if (stream === lost) {
				// A parked explicit Stop still belongs to the operator, not to recovery.
				clearEngineTransition();
				releaseQueuedStop();
			}
		}
	};

	/** A press's effects, before any await: every Stop already admitted becomes the person's. */
	const noteStop = (cause: StreamStopCause): void => {
		if (cause === "operator") {
			noteOperatorStopIntent();
			for (const wake of admissionWaiters) wake();
			for (const facts of [
				stopRecord?.facts,
				stream.queuedStop?.facts,
				stream.capture?.parked?.facts,
				active?.cancelFacts,
			])
				if (facts !== undefined) facts.cause = "operator";
		} else if (stopRecord !== undefined) {
			// A release this app only watched for has a Stop behind it from now on.
			stopRecord.facts.cause ??= cause;
		}
		deps.onStreamStopped?.(cause);
	};

	/** Join the running Stop; a person's press makes its flight write `operator`. */
	const joinFlight = (
		flight: Promise<StopResult>,
		cause: StreamStopCause | undefined,
	): Promise<StopResult> => {
		if (cause === "operator") deps.upgradeStop?.();
		return flight;
	};

	const ownsSenderLoss = (target: BoundStream | undefined): boolean => {
		if (foreignHandoff || target?.superseded) return false;
		const proof = deps.launchProof?.();
		if (!proof) return true;
		if (
			ownership.state !== "streaming" ||
			!stream.live ||
			stream.live.senderContinuity?.() === false ||
			stream.live.awaitingSender ||
			stream.loss ||
			(!target && deps.streamAuthority?.())
		)
			return false;
		const observed = deps.senderSession
			? deps.senderSession()
			: (target ?? { instance: undefined, id: undefined });
		const previous = stream.live.binding ?? stream.live.observed;
		if (
			!observed ||
			(previous && !sameSession(previous, observed)) ||
			!matchesSenderLaunch(proof, observed, target)
		)
			return false;
		if (proof.senderDeparted()) return true;
		// A withheld end spends no recovery intent. Use the same periodic owner
		// as a denied initial adoption; it must take another fresh engine cut.
		if (!active)
			stream.live.awaitingSender = { current: captureOperatorStopIntent() };
		return false;
	};
	const press = (
		cause: StreamStopCause,
		claimRestart?: ClaimRestart,
	): { readonly flight: Promise<StopResult>; readonly authority: boolean } => {
		const sender =
			cause === "sender_loss" ? { target: deps.stopTarget?.() } : undefined;
		if (sender && !ownsSenderLoss(sender.target))
			return {
				flight: Promise.resolve({
					result: "stop_failed",
					reason: "release_unproven",
					confirmation: "unconfirmed",
				}),
				authority: deps.streamAuthority?.() === true,
			};
		// Even a Stop the quarantine refuses is the person's answer to a restoration.
		noteStop(cause);
		const held = hold();
		if (held?.quarantined)
			return {
				flight: Promise.resolve(quarantineResult),
				authority: held.authority,
			};
		// A retry is another reader of the unresolved Stop, not another Stop
		// dispatch. Never reinterpret the original legacy reply as current Idle.
		if (held?.legacy !== undefined) {
			const flight = reconcileStopHold(() => true).then(
				(kind): StopResult =>
					kind === "matched"
						? { result: "stopped" }
						: {
								result: "stop_failed",
								reason: "release_unproven",
								confirmation: "unconfirmed",
							},
			);
			return { flight, authority: false };
		}
		const pending = flight();
		if (pending !== undefined)
			return {
				flight: joinFlight(pending, cause),
				authority: stopRecord?.facts.authority === true,
			};
		if (active?.abandoned && ownership.state !== "starting" && !held) {
			// Awaiting a local exit, Cancel receipt or a fresh observation is
			// not authority to reissue Stop. A later press can request a read.
			if (
				ownership.state === "reconciling" &&
				!ownership.launchPending &&
				!currentObservation?.()
			) {
				waitingForRelease = true;
				void resumeRetirement();
			}
			return {
				flight: Promise.resolve({ result: "stopping" }),
				authority: active.cancelFacts?.authority === true,
			};
		}
		const facts = admitStop(cause, sender);
		return { flight: fly(facts, claimRestart), authority: facts.authority };
	};
	const stop = (
		cause: StreamStopCause,
		claimRestart?: ClaimRestart,
	): Promise<StopResult> => {
		if (cause !== "sender_loss") return press(cause, claimRestart).flight;
		// Let an already resolved local exit receipt publish. Never retarget this
		// request across that turn, even if the replacement has the same generation.
		const owner = ownership.capture();
		const target = deps.stopTarget?.();
		const current = captureOperatorStopIntent();
		return Promise.resolve().then(() =>
			ownership.owns(owner) && current() && deps.stopTarget?.() === target
				? press(cause, claimRestart).flight
				: unconfirmed,
		);
	};

	/** The flight and its facts leave together. */
	const clearFlight = (): void => {
		if (stopRecord === undefined) return;
		delete stopRecord.flight;
		if (!stopRecord.held && !stopRecord.reconcile) stopRecord = undefined;
	};
	const fly = (
		facts: StopFacts,
		claimRestart: ClaimRestart | undefined,
	): Promise<StopResult> => {
		// Both parked queues re-enter here. A real press has already changed cause.
		if (
			facts.cause === "reconfigure" &&
			!facts.authority &&
			legacyProfileBlocked()
		)
			return Promise.resolve(unconfirmed);
		const reserved = Promise.withResolvers<StopResult>();
		const record = ownStop(facts);
		record.flight = reserved.promise;
		const retire = () => {
			if (flight() === reserved.promise) clearFlight();
		};
		void runStop(record, claimRestart, reserved.promise).then(
			(result) => {
				retire();
				reserved.resolve(result);
				if (waitingForRelease) void resumeRetirement();
				else if (
					result.result === "stopped" &&
					!stopRecord &&
					ownership.state === "reconciling" &&
					deps.launchProof?.()?.held
				)
					void reconcile();
				else reconcileAfterStop();
			},
			(error: unknown) => {
				retire();
				reserved.reject(error);
			},
		);
		return reserved.promise;
	};
	/** A parked machine request owns the continuous run, not a retired socket.
	 * An operator's ticket still travels unchanged. */
	const releaseParked = (pending: QueuedStop): void => {
		pending.cancelDeadline();
		let { facts } = pending;
		const { cause, senderLoss } = facts;
		if (facts.currentLaunch?.() === false) {
			if (cause !== "operator") {
				pending.release(unconfirmed);
				return;
			}
			// A press owns the current session, never an expired rollback callback.
			facts = admitStop(cause);
		}
		if (cause === "sender_loss") {
			// The snapshot itself may close capture before its owner commits Live.
			if (senderLoss && currentObservation?.()) {
				void observationsSettled.promise.then(() => releaseParked(pending));
				return;
			}
			const target = deps.stopTarget?.();
			if (
				senderLoss &&
				(!senderLoss.continuous() || senderLoss.revoked || senderLoss.submitted)
			) {
				pending.release(unconfirmed);
				return;
			}
			if (!ownsSenderLoss(target)) {
				pending.release(unconfirmed);
				return;
			}
			if (target !== facts.target) {
				if (
					!senderLoss ||
					!target ||
					!facts.target ||
					!sameSession(senderLoss.session, target)
				) {
					pending.release(unconfirmed);
					return;
				}
				facts = admitStop(cause, { target });
			}
		}
		if (cause !== undefined) noteStop(cause);
		const running = flight();
		pending.release(
			running === undefined
				? fly(facts, pending.claimRestart)
				: joinFlight(running, cause),
		);
	};
	const unconfirmed = {
		result: "stop_failed",
		reason: "release_unproven",
		confirmation: "unconfirmed",
	} as const satisfies StopResult;

	const runStop = async (
		record: StopRecord,
		claimRestart: ClaimRestart | undefined,
		/** This flight's settlement, which every Stop it takes over shares. */
		ownFlight: Promise<StopResult>,
	): Promise<StopResult> => {
		const { facts } = record;
		const ownsRun = () =>
			stopRecord === record &&
			record.flight === ownFlight &&
			stream === record.stream;
		if (hold()?.quarantined) return quarantineResult;
		if (stopRecord?.probing) {
			reportStopFailure(facts);
			return unconfirmed;
		}
		if (hold() === undefined) deps.clearStopOutcome?.();
		const retiring = lossRetirement();
		if (retiring !== undefined) {
			// A hung local retirement must not keep this Stop from the engine.
			let timer: ReturnType<typeof scheduleTimeout> | undefined;
			try {
				await Promise.race([
					retiring,
					new Promise<void>((resolve) => {
						timer = scheduleTimeout(() => {
							logger.warn("local retirement outlived its bound before Stop", {
								budgetMs: LOSS_HANDOFF_BOUND_MS,
							});
							resolve();
						}, LOSS_HANDOFF_BOUND_MS);
					}),
				]);
			} catch (error) {
				if (!(error instanceof Error)) throw error;
				logger.warn("local retirement failed before explicit Stop", { error });
			} finally {
				if (timer !== undefined) cancelTimeout(timer);
			}
		}
		if (!ownsRun()) return unconfirmed;
		const intentOwner = ownership.capture();
		void import("./capture-resilience.ts").then(({ noteCaptureStatus }) => {
			if (ownership.owns(intentOwner)) noteCaptureStatus(undefined, false);
		});
		// The browser submits immediately. Only the scoped producer can cut
		// an admitted Apply; legacy gives it the full ordered transaction budget.
		const cutsIntoChange =
			facts.authority &&
			facts.target !== undefined &&
			(facts.cause === "operator" || facts.cause === "reconfigure");
		if (ownership.state === "reconfiguring" && !cutsIntoChange) {
			clearFlight();
			stream.queuedStop ??= parkStop(facts, claimRestart);
			return stream.queuedStop.promise;
		}
		const capture = stream.capture;
		if (capture !== undefined) {
			// Only an authority peer can arbitrate a Stop inside camera recovery.
			// A parked machine Stop shares the operator's answer, never a restart.
			if (facts.cause !== "operator" || !facts.authority) {
				clearFlight();
				capture.parked ??= parkEngineStop(facts, claimRestart);
				return capture.parked.promise;
			}
			const parked = capture.parked;
			delete capture.parked;
			parked?.cancelDeadline();
			parked?.release(ownFlight);
		}
		if (ownership.state === "reconfiguring") {
			// A Stop parked behind the change rides on this one; a person's makes it theirs.
			const parked = stream.queuedStop;
			delete stream.queuedStop;
			if (parked !== undefined) {
				parked.cancelDeadline();
				if (parked.facts.cause === "operator") facts.cause = "operator";
				parked.release(ownFlight);
			}
		}
		if (ownership.state === "idle" && ownership.streamLiveness() !== "idle")
			ownership.commit(ownership.capture(), "reconciling", "unknown");
		if (ownership.state === "idle") {
			return ownership.commit(ownership.capture(), "idle", "idle")
				? { result: "stopped" }
				: unconfirmed;
		}
		let handback = false;
		const stopRequest: StopRequest = {
			facts,
			requireRelease: hold() !== undefined,
			noteAdmissionHandback: () => {
				handback = true;
			},
		};
		const settleHandback = (owner: SessionOwner): StopResult => {
			if (!commitStopHandback(record, owner) && ownsRun()) record.held = true;
			return unconfirmed;
		};
		const settleRelease = (owner: SessionOwner): StopResult => {
			delete record.held;
			if (ownership.commit(owner, "idle", "idle", undefined, facts.vacancy)) {
				active = undefined;
				reportStopRelease(record);
				if (facts.cause === "reconfigure") claimRestart?.(owner);
			} else if (ownership.needsVacancy) {
				if (facts.vacancy !== undefined) return unconfirmed;
				if (active) abandon(active);
				waitingForRelease = true;
				return { result: "stopping" };
			} else if (facts.authority) return unconfirmed;
			return { result: "stopped" };
		};
		if (ownership.state === "reconciling") {
			reconciliationEpoch += 1;
			const owner = ownership.invalidate();
			if (!facts.authority) finishLegacyApply(record.stream);
			try {
				await stopWithinDeadline(
					active?.generation ?? ownership.generation,
					facts.cause === "operator",
					stopRequest,
				);
			} catch (error) {
				if (!ownsRun()) return unconfirmed;
				retainStopEvidence(facts, error);
				if (
					error instanceof StreamReplacedDuringStop ||
					(peerChanged(error) && !facts.replacement)
				)
					record.reconcile = true;
				const reason = error instanceof Error ? error.message : "stop_failed";
				logger.error("stream stop failed during reconciliation", { reason });
				if (facts.quarantined) return quarantineResult;
				return { result: "stop_failed", reason };
			}
			if (!ownsRun()) return unconfirmed;
			if (handback) return settleHandback(owner);
			return settleRelease(owner);
		}

		const stoppedGeneration = active?.generation ?? ownership.generation;
		const cancellingStart = ownership.state === "starting";
		if (cancellingStart && active !== undefined) {
			active.cancelled = true;
			active.cancelFacts = facts;
			active.claimRestart = claimRestart;
			active.cancelRetryWait?.();
			active.cancelPrepare?.();
			if (!active.launchAdmitted || !active.retirement) {
				const idle = ownership.invalidate();
				if (transition("idle")) {
					active = undefined;
					newStream();
					// Still in admission, or the previous try already proved vacancy.
					if (facts.cause === "reconfigure") claimRestart?.(idle);
				}
				return { result: "stopped" };
			}
			const cut = active;
			const retirement = cut.retirement;
			if (
				retirement &&
				(deps.launchProof?.() ||
					facts.authority ||
					retirement.rollingBack ||
					(facts.cause !== "operator" &&
						retirement.submitted?.kind === "transaction"))
			) {
				abandon(cut);
				const bound = retirement.bound();
				if (
					cut.deadlineStop ||
					(!facts.target && retirement.submitted?.kind !== "legacy-dispatched")
				) {
					// No media write to stop. Release only the resources this
					// physical launch registered, even if a new engine is live.
					cut.localCut = true;
					transition("stopping");
					ownership.invalidate();
					try {
						await Promise.race([
							Promise.all([retirement.retire(), cut.retired, cut.deadlineStop]),
							bound,
						]);
						if (!ownsRun() || retirement.expired || ownership.launchPending)
							return { result: "stopping" };
						waitingForRelease = false;
						const state = await Promise.race([
							reconcile(undefined, false, ownFlight),
							bound,
						]);
						if (state === "idle" && ownership.streamLiveness() === "idle") {
							if (facts.cause === "reconfigure")
								claimRestart?.(ownership.capture());
							return { result: "stopped" };
						}
						return retirement.expired ? { result: "stopping" } : unconfirmed;
					} catch (error) {
						logger.warn("launch cleanup remains unconfirmed", { error });
						return unconfirmed;
					} finally {
						retirement.finish();
					}
				}
			}
		}
		if (!transition("stopping")) {
			return {
				result: "stop_failed",
				reason: "illegal_lifecycle_transition",
			};
		}
		const owner = ownership.invalidate();

		try {
			if (!facts.authority) finishLegacyApply(record.stream);
			const stopping = stopWithinDeadline(
				stoppedGeneration,
				facts.cause === "operator",
				stopRequest,
			);
			if (cancellingStart && active !== undefined)
				active.cancelStop = stopping.then(
					() => !handback,
					() => false,
				);
			await stopping;
			if (!ownsRun()) return unconfirmed;
			if (handback) return settleHandback(owner);
			// A targeted Stop can finish while the cancelled Start is waiting
			// on this same answer. Consume its post-sweep ticket here, once,
			// before either the original caller or an operator join can win.
			if (!cancellingStart || (active?.abandoned && facts.vacancy))
				return settleRelease(owner);
			delete record.held;
			if (
				active?.abandoned &&
				(ownership.launchPending || deps.launchProof?.())
			)
				return { result: "stopping" };
			return { result: "stopped" };
		} catch (error) {
			if (!ownsRun()) return unconfirmed;
			retainStopEvidence(facts, error);
			if (error instanceof StreamReplacedDuringStop) {
				// The target ended but another stream holds the device: adopt it.
				ownership.commit(owner, "reconciling", "unknown");
				record.reconcile = true;
				return { result: "stop_failed", reason: error.message };
			}
			ownership.commit(
				owner,
				facts.legacyProfile && !facts.legacyProfile.submitted
					? "reconciling"
					: "stop_failed",
				"unknown",
			);
			// Protection holds once; then the replacement peer's own state is learned.
			if (peerChanged(error) && !facts.replacement) record.reconcile = true;
			const reason = error instanceof Error ? error.message : "stop_failed";
			logger.error(
				reason === "stop_timeout"
					? "stream stop did not settle within its deadline"
					: "stream stop failed",
				{
					generation: stoppedGeneration,
					deadlineMs: stopDeadlineMs,
					reason,
				},
			);
			if (facts.quarantined) return quarantineResult;
			return { result: "stop_failed", reason };
		}
	};

	const reconcile = async (
		current: () => boolean = () => true,
		preserveProjectedIdle = false,
		afterLocalCut?: Promise<StopResult>,
		periodic?: LiveStream,
	): Promise<LifecycleState> => {
		if (
			current() &&
			currentObservation?.() &&
			releaseRead &&
			ownership.needsVacancy
		)
			return releaseRead;
		if (
			!current() ||
			currentObservation?.() === true ||
			flight() !== afterLocalCut ||
			lossRetirement() !== undefined ||
			cleanup.pending ||
			ownership.launchPending
		)
			return ownership.state;
		if (hold() !== undefined) {
			await reconcileStopHold(current);
			return ownership.state;
		}
		if (stream.loss && !stream.loss.cleaned) return ownership.state;
		// `stop_failed` is included deliberately: a stop we could not confirm
		// leaves the engine's real state UNKNOWN to us, and adopting its truth is
		// the only way out. Without this the state latches — `start` refuses while
		// the stale streaming status stands, and every later cycle is lost.
		if (
			ownership.state !== "idle" &&
			ownership.state !== "streaming" &&
			ownership.state !== "reconciling" &&
			ownership.state !== "stop_failed"
		)
			return ownership.state;
		deps.launchProof?.()?.retryRestore();
		const owner = ownership.invalidate();
		releaseRead = undefined;
		if (
			!preserveProjectedIdle &&
			!ownership.commit(owner, "reconciling", "unknown")
		)
			return ownership.state;
		const epoch = ++reconciliationEpoch;
		const currentIntent = captureOperatorStopIntent();
		const previousLive = stream.live?.binding ?? stream.live?.observed;
		const liveApply = stream.loss ? undefined : stream.liveApply;
		// Only the first check of an explicit live verdict asks about that run
		// alone. A retry must be able to learn a successor, just like a lost reply.
		if (liveApply) stream.liveApply = "current";
		let occupied = previousLive;
		let verifiedProfile = false;
		let retryInspection = false;
		let adopted = false;
		const ownsObservation = () =>
			current() && currentIntent() && ownership.owns(owner);
		currentObservation = ownsObservation;
		if (runtimeObservations++ === 0)
			observationsSettled = Promise.withResolvers<void>();
		let runtimeState: EngineRuntimeState;
		const proof = deps.launchProof?.();
		let vacancy: symbol | undefined;
		try {
			if (adapterReleasePending()) {
				ownership.requireVacancy();
				try {
					await retryAdapterRelease();
				} catch (error) {
					logger.warn("adapter release still unconfirmed", { error });
					return ownership.state;
				}
				if (!ownsObservation() || adapterReleasePending())
					return ownership.state;
			}
			const settling = settleReservation();
			if (settling) {
				await settling;
				if (!ownsObservation()) return ownership.state;
			}
			vacancy = ownership.beforeObservation();
			runtimeState = await withRuntimeObservationOwner(
				{
					fresh: !!liveApply || ownership.needsVacancy || stopUnconfirmed,
					liveApply,
					current: ownsObservation,
					uncertainStatus: ownership.protect,
					quarantine: retainObservedQuarantine,
					occupied: (session) => {
						if (occupied && !sameSession(occupied, session))
							foreignHandoff = true;
						occupied ??= session;
					},
					adopt: (binding, observed = binding) => {
						const live = stream.live;
						// After loss cleanup a scoped sender is judged by its launch
						// record and departure, not by the retired control socket.
						const retiredMatch =
							live?.senderContinuity &&
							stream.loss?.cleaned &&
							!binding &&
							observed?.instance &&
							observed.id &&
							proof?.evidence?.state === "committed" &&
							matchesSenderLaunch(proof, observed, binding);
						if (live?.senderContinuity && !retiredMatch) {
							if (
								!foreignHandoff &&
								!stream.loss &&
								!binding &&
								observed?.instance &&
								(!previousLive || sameSession(previousLive, observed)) &&
								live.senderContinuity() &&
								proof &&
								matchesSenderLaunch(proof, observed, binding)
							) {
								live.observed = observed;
								verifiedProfile = true;
								return;
							}
							foreignHandoff = true;
						}
						// A new socket need not mean a new stream. Keep the run only on
						// positive identity, including scoped peers without targeted Stop.
						if (
							!live?.senderContinuity &&
							previousLive &&
							observed?.instance &&
							observed.id &&
							sameSession(previousLive, observed) &&
							!stream.loss &&
							!!stream.live?.binding === !!binding
						)
							return;
						// An inspection retry cannot transfer to a different binding mode.
						if (stream.live?.awaitingSender?.periodicOnly)
							foreignHandoff = true;
						// Retire before delivering the new binding's first capture/Apply frame.
						active = undefined;
						newStream();
						stream.live = { binding };
						adopted = true;
					},
				},
				deps.queryRuntime,
			).catch(() => "unknown" as const);
		} finally {
			if (--runtimeObservations === 0) observationsSettled.resolve();
			if (currentObservation === ownsObservation)
				currentObservation = undefined;
		}
		if (
			epoch !== reconciliationEpoch ||
			!ownsObservation() ||
			cleanup.pending ||
			lossRetirement() !== undefined ||
			(flight() !== undefined && flight() !== afterLocalCut)
		)
			return ownership.state;
		// A passive boot probe yields to Go Live, but a current engine answer
		// (including a frame that required protection) still settles normally.
		if (
			preserveProjectedIdle &&
			(runtimeState !== "unknown" || ownership.streamLiveness() !== "idle") &&
			!ownership.commit(owner, "reconciling", "unknown")
		)
			return ownership.state;
		if (liveApply && runtimeState === "idle" && deps.streamAuthority?.()) {
			// Vacancy permits cleanup, not an Idle commit before the local sweep.
			observeRelease();
			return ownership.state;
		}
		if (runtimeState !== "unknown") deps.onRuntimeObserved?.();
		if (
			runtimeState !== "unknown" &&
			ownership.commit(owner, runtimeState, runtimeState, undefined, vacancy)
		) {
			if (runtimeState === "idle") {
				stopUnconfirmed = false;
				foreignHandoff = false;
				waitingForRelease = false;
				const loss = stream.loss;
				active = undefined;
				newStream();
				if (
					ownership.streamLiveness() === "idle" &&
					loss?.cleaned &&
					loss.live !== undefined &&
					loss.ownsIntent()
				)
					reportEnd("engine_loss", loss.live);
			} else if (stream.live === undefined || stream.loss !== undefined) {
				active = undefined;
				newStream();
				stream.live = {};
				adopted = true;
			}
			if (runtimeState === "streaming" && stream.live) {
				delete stream.liveApply;
				if (proof && (!active || stream.live.senderContinuity)) {
					proof.requireVacancy();
					if (!vacancy || !proof.senderDeparted())
						stream.live.awaitingSender ??= { current: currentIntent };
					else if (
						stream.live.awaitingSender &&
						(!stream.live.awaitingSender.periodicOnly ||
							periodic === stream.live)
					) {
						adopted = stream.live.awaitingSender.current();
						retryInspection = stream.live.awaitingSender.periodicOnly === true;
						if (adopted || !retryInspection) delete stream.live.awaitingSender;
					}
				}
				const observed = deps.senderSession?.() ?? stream.live.binding;
				if (previousLive && (!observed || !sameSession(previousLive, observed)))
					foreignHandoff = true;
				// Only this committed fresh read can admit a new request. Never
				// clear a real loss or reopen the failed request's restart grant.
				if (
					verifiedProfile &&
					stream.live.pendingProfileObservation &&
					observed &&
					stream.live.observed &&
					sameSession(stream.live.observed, observed) &&
					!legacyOwnerLost()
				)
					delete stream.live.pendingProfileObservation;
				if (observed) stream.live.observed = observed;
			}
			if (adopted) {
				deps.clearStopOutcome?.();
				const adoptedRun = stream;
				deps.onStreamAdopted?.(
					() =>
						currentIntent() &&
						stream === adoptedRun &&
						!stream.live?.awaitingSender &&
						!foreignHandoff &&
						ownership.state === "streaming",
					retryInspection,
				);
			}
		}
		if (runtimeState === "unknown") {
			// Missing picture evidence is not a request to retire the sender.
			if (hold() !== undefined || liveApply) return ownership.state;
			ownership.settleUnprotectedObservation(owner);
			observeRelease();
		}
		return ownership.state;
	};

	/**
	 * A Stop that found another stream, or lost its peer, hands the truth to
	 * reconcile; the request is kept while a flight or a cleanup owns the device.
	 */
	const reconcileAfterStop = (): void => {
		if (!stopRecord?.reconcile || flight() !== undefined || cleanup.pending)
			return;
		delete stopRecord.reconcile;
		const share =
			stopRecord.facts.senderLoss && !stopRecord.facts.senderLoss.submitted;
		if (!stopRecord.held) stopRecord = undefined;
		const read = reconcile();
		if (share) releaseRead = read;
	};

	/** This retires an admission hold, not the outcome of the original Stop. */
	const reconcileStopHold = async (
		current: () => boolean,
	): Promise<"matched" | "handback" | undefined> => {
		const record = stopRecord;
		if (
			!current() ||
			!record?.held ||
			record.probing ||
			record.flight !== undefined ||
			lossRetirement() !== undefined ||
			cleanup.pending ||
			ownership.launchPending
		)
			return;
		const { facts } = record;
		if (
			!facts.quarantined &&
			facts.target === undefined &&
			facts.legacy === undefined
		) {
			observeRelease();
			return;
		}
		const owner = ownership.capture();
		let handback = false;
		record.probing = true;
		try {
			const settling = settleReservation();
			if (settling) {
				await settling;
				if (!current() || stopRecord !== record || !ownership.owns(owner))
					return;
			}
			await stopWithinDeadline(owner.generation, false, {
				facts,
				observeOnly: true,
				requireRelease: true,
				recoverAdmission: true,
				noteAdmissionHandback: () => {
					handback = true;
				},
			});
		} catch {
			return;
		} finally {
			delete record.probing;
		}
		if (
			current() &&
			stopRecord === record &&
			record.stream === stream &&
			ownership.owns(owner)
		) {
			if (handback)
				return commitStopHandback(record, owner) ? "handback" : undefined;
			if (
				ownership.commit(owner, "idle", "idle", undefined, facts.vacancy) &&
				ownership.streamLiveness() === "idle"
			) {
				stopRecord = undefined;
				active = undefined;
				reportStopRelease(record);
				deps.onRuntimeObserved?.();
				deps.setStopRestartRequired?.(false);
				return "matched";
			}
		}
		return undefined;
	};

	/** One owner observes an engine-ended stream until its release is proved. */
	const observeRelease = (): void => {
		const held = hold();
		if (
			flight() !== undefined ||
			lossRetirement() !== undefined ||
			cleanup.pending ||
			ownership.launchPending ||
			held?.quarantined ||
			(held !== undefined &&
				retirementStep[retirementState(held)].disconnect === "fence") ||
			(held !== undefined
				? !held.authority && held.legacy?.retirement === undefined
				: deps.streamAuthority?.() !== true)
		)
			return;
		if (ownership.state === "streaming") {
			if (!transition("stopping")) return;
		} else if (
			ownership.state !== "reconciling" &&
			ownership.state !== "stop_failed"
		)
			return;
		const owner = ownership.invalidate();
		const generation = active?.generation ?? ownership.generation;
		const reserved = Promise.withResolvers<StopResult>();
		const facts = admitStop(undefined);
		const record = ownStop(facts);
		record.flight = reserved.promise;
		const ownsRelease = () => stopRecord === record && record.stream === stream;
		void stopWithinDeadline(generation, false, {
			facts,
			observeOnly: true,
			requireRelease: held !== undefined,
		})
			.then(
				(): StopResult => {
					if (!ownsRelease())
						return { result: "stop_failed", reason: "release_unproven" };
					delete record.held;
					if (
						!ownership.commit(
							owner,
							"idle",
							"idle",
							undefined,
							facts.vacancy,
						) ||
						ownership.streamLiveness() !== "idle"
					)
						return unconfirmed;
					active = undefined;
					reportStopRelease(record);
					return { result: "stopped" };
				},
				(error: unknown): StopResult => {
					if (!ownsRelease())
						return { result: "stop_failed", reason: "release_unproven" };
					retainStopEvidence(facts, error);
					if (
						error instanceof StreamReplacedDuringStop ||
						(peerChanged(error) && !facts.replacement)
					)
						record.reconcile = true;
					ownership.commit(owner, "reconciling", "unknown");
					if (facts.quarantined) return quarantineResult;
					return {
						result: "stop_failed",
						reason: error instanceof Error ? error.message : "stop_failed",
					};
				},
			)
			.then((result) => {
				if (flight() === reserved.promise) clearFlight();
				reserved.resolve(result);
				reconcileAfterStop();
			});
	};

	const releaseQueuedStop = (): boolean => {
		const pending = stream.queuedStop;
		if (pending === undefined) return false;
		delete stream.queuedStop;
		releaseParked(pending);
		return true;
	};

	const reconcileLostSession = async (
		current: () => boolean,
	): Promise<void> => {
		if (hold() !== undefined) {
			await reconcileStopHold(current);
			return;
		}
		const session = stream;
		const loss = session.loss;
		if (loss === undefined) {
			// A silent boot can leave projected idle, which is not engine evidence.
			const projectedIdle =
				ownership.state === "idle" && deps.hasRuntimeObservation?.() === false;
			if (
				ownership.state === "streaming" &&
				stream.live?.awaitingSender?.current()
			) {
				const proof = deps.launchProof?.();
				proof?.retryRestore();
				if (proof?.senderDeparted())
					await reconcile(current, false, undefined, stream.live);
				return;
			}
			if (ownership.state === "reconciling" || projectedIdle)
				await reconcile(
					current,
					projectedIdle && ownership.streamLiveness() === "idle",
				);
			return;
		}
		if (!loss.ownsIntent() || runtimeObservations > 0) return;
		await loss.retirement;
		if (
			!loss.cleaned &&
			current() &&
			loss.ownsIntent() &&
			stream === session &&
			session.loss === loss
		) {
			await retireLostSession();
			if (current() && stream === session && session.loss?.cleaned)
				await reconcile(current);
			return;
		}
		if (
			!current() ||
			!loss.ownsIntent() ||
			stream !== session ||
			session.loss !== loss ||
			runtimeObservations > 0
		)
			return;
		if (ownership.state === "reconciling" || ownership.state === "stop_failed")
			await reconcile(() => current() && loss.ownsIntent());
	};

	const noteConfigChangePhase = (event: ConfigChangePhaseEvent): void => {
		if (event.legacyEpoch !== undefined) {
			// Legacy engines reuse their counter on restart. This view has a
			// session-scoped ID and cannot settle or alter any local transaction.
			const id = `legacy-${event.legacyEpoch}-${event.attemptId}`;
			const displayed = stream;
			if (event.phase === "applying") {
				if (displayed.legacyIndicator?.id === id) return;
				finishLegacyApply(displayed);
				const ticket = { id, cancel: () => cancelTimeout(timer) };
				const timer = scheduleTimeout(() => {
					if (stream !== displayed || displayed.legacyIndicator !== ticket)
						return;
					finishLegacyApply(displayed, {
						phase: "rollback_failed",
						reason: CONFIG_CHANGE_REASON_DEADLINE,
					});
				}, reconfigureDeadlineMs);
				displayed.legacyIndicator = ticket;
			} else {
				if (displayed.legacyIndicator?.id !== id) return;
				finishLegacyApply(displayed, {
					phase: event.phase,
					...(event.reason === undefined ? {} : { reason: event.reason }),
				});
				return;
			}
			deps.publishConfigChangePhase?.({
				attemptId: id,
				phase: event.phase,
				...(event.reason === undefined ? {} : { reason: event.reason }),
			});
			return;
		}
		const change = activeChange;
		// Fence on attempt id: a phase from a superseded transaction must never
		// settle the current one.
		if (change === undefined || change.attemptId !== event.attemptId) return;
		if (event.phase === "applying") {
			if (!change.admitted && !change.settled) {
				change.admitted = true;
				deps.publishConfigChangePhase?.(event);
			}
			return;
		}
		change.settle(
			event.reason === undefined
				? { phase: event.phase }
				: { phase: event.phase, reason: event.reason },
		);
	};

	const settleConfigChangeState = (
		outcome: EngineConfigChangeOutcome,
		withheldProfile: boolean,
		unchanged: boolean,
	): LifecycleState => {
		if (withheldProfile) {
			// An ambiguous Apply cannot prove either that X is still ours or
			// that its replacement is vacant. Do not publish an interim Idle.
			profileOwnerLost = true;
			foreignHandoff = true;
			ownership.requireVacancy();
			ownership.commit(ownership.capture(), "reconciling", "unknown");
			return ownership.state;
		}
		if (outcome.phase === "applied" || outcome.phase === "reverted") {
			ownership.commit(
				ownership.capture(),
				"streaming",
				"streaming",
				undefined,
				undefined,
				unchanged,
			);
			return ownership.state;
		}
		if (
			stream.liveApply ||
			outcome.phase === "rejected" ||
			outcome.reason === CONFIG_CHANGE_REASON_DEADLINE ||
			outcome.reason === "engine_connection_lost"
		) {
			// No verdict here proves liveness or release. Ask the engine.
			ownership.commit(ownership.capture(), "reconciling", "unknown");
			return ownership.state;
		}
		// An Apply verdict is never release proof: the engine retires after it.
		if (deps.streamAuthority?.() === true) {
			ownership.commit(ownership.capture(), "reconciling", "unknown");
			return ownership.state;
		}
		// Every other rollback_failed is the engine telling us it gave up and went
		// Idle (the `teardown_timeout` escalation is the canonical case). This is
		// a genuine stream-end that never routes through stop() — clear the OTA
		// sentinel here too.
		if (ownership.commit(ownership.capture(), "idle", "idle"))
			active = undefined;
		return ownership.state;
	};

	const changeConfig = async (
		delta: StreamConfigChangeDelta,
		stageId?: string,
	): Promise<ConfigChangeResult> => {
		const runChange = deps.changeRuntimeConfig;
		if (runChange === undefined)
			return { result: "rejected", reason: "change_config_unsupported" };
		if (
			ownership.state !== "streaming" ||
			activeChange !== undefined ||
			cleanup.pending ||
			flight() !== undefined
		)
			return { result: "busy" };

		const staged = getStagedConfigChange();
		const preparedAttempt =
			staged?.attemptId === stageId
				? staged?.receipt?.key.attempt_id
				: undefined;
		const attemptId = preparedAttempt ?? deps.createAttemptId();
		if (!transition("reconfiguring")) return { result: "busy" };
		const owner = ownership.invalidate();
		const changedStream = stream;
		const reportApplyEnd = applyEnds.arm(deps.stopTarget?.());

		let settleObserved!: (outcome: EngineConfigChangeOutcome) => void;
		const observed = new Promise<EngineConfigChangeOutcome>((resolve) => {
			settleObserved = resolve;
		});
		const deadlineMs =
			reconfigureDeadlineMs +
			(delta.picture_shape === "match-feed" ? PICTURE_MEASURE_ALLOWANCE_MS : 0);
		const change: ActiveConfigChange = {
			attemptId,
			deadlineMs,
			admitted: false,
			settled: false,
			// The verdict is the engine's, even after a Stop took the lifecycle.
			settle: (outcome) => {
				if (change.settled || activeChange !== change) return;
				change.settled = true;
				settleObserved(outcome);
			},
		};
		activeChange = change;

		let timer: ReturnType<typeof globalThis.setTimeout> | number | undefined;
		type Settlement = EngineConfigChangeOutcome & {
			readonly local?: true;
			readonly invalidParams?: boolean;
		};
		const deadline = new Promise<Settlement>((resolve) => {
			timer = scheduleTimeout(
				() =>
					resolve({
						phase: "rollback_failed",
						reason: CONFIG_CHANGE_REASON_DEADLINE,
						local: true,
					}),
				deadlineMs,
			);
		});

		const dispatched = (async () =>
			runChange(
				delta,
				attemptId,
				() => activeChange === change,
				stageId,
			))().then(
			(outcome) => outcome ?? observed,
			(error: unknown): Settlement => {
				// A dead control socket rejects every in-flight call, so a rejection
				// is NOT authoritative once the bus already reported a terminal phase
				// — the race below has already picked that honest reason.
				logger.warn("config change dispatch rejected", { attemptId, error });
				const marker = getStagedConfigChange();
				return {
					...classifyDispatchError(
						error,
						marker?.attemptId === stageId && marker?.receipt !== undefined,
					),
					local: true,
					invalidParams:
						error instanceof CerastreamRpcError &&
						error.code === RPC_ERROR_NUMERIC["cerastream.params.invalid"] &&
						(error.dataCode === undefined ||
							error.dataCode === "cerastream.params.invalid"),
				};
			},
		);

		let outcome: Settlement;
		try {
			outcome = await Promise.race([observed, dispatched, deadline]);
			// The engine's event names no size; its reply to this same attempt does.
			if (
				outcome.phase === "applied" &&
				outcome.lockedSize === undefined &&
				deps.locksPictureSize?.() === true
			) {
				const reply = await Promise.race([dispatched, deadline]);
				if (reply.phase === "applied") outcome = reply;
			}
		} finally {
			if (timer !== undefined) cancelTimeout(timer);
			if (activeChange === change) activeChange = undefined;
		}
		// Only the engine's verdict confirms a failure; a local deadline or lost reply does not.
		const livePicture = isLivePictureUnconfirmed(outcome.phase, outcome.reason);
		const failedEnd = outcome.phase === "rollback_failed" && !livePicture;
		reportApplyEnd(failedEnd && outcome.local !== true);
		const reason =
			outcome.reason === undefined ? {} : { reason: outcome.reason };
		const publishVerdict = () => {
			if (
				outcome.phase === "rejected" ||
				outcome.legacyReply === true ||
				(outcome.local === true &&
					(!change.admitted ||
						(outcome.reason !== CONFIG_CHANGE_REASON_DEADLINE &&
							outcome.reason !== CONFIG_CHANGE_REASON_ENGINE_LOST)))
			) {
				if (change.admitted)
					deps.publishConfigChangePhase?.({ attemptId, phase: "retired" });
				return;
			}
			deps.publishConfigChangePhase?.({
				attemptId,
				phase: outcome.phase,
				...reason,
			});
		};
		const verdict = ((): ConfigChangeResult => {
			switch (outcome.phase) {
				case "rejected":
					return { result: "rejected", reason: outcome.reason };
				case "applied":
					return {
						result: "applied",
						attemptId,
						...(outcome.lockedSize === undefined
							? {}
							: { lockedSize: outcome.lockedSize }),
					};
				case "reverted":
					return { result: "reverted", attemptId, ...reason };
				case "rollback_failed":
					return { result: "rollback_failed", attemptId, ...reason };
			}
		})();
		if (!ownership.owns(owner)) {
			// A Stop owns the lifecycle now; the change still has the engine's verdict.
			publishVerdict();
			// Whoever moved ownership may not hold the parked Stop: never strand it.
			if (stream === changedStream) releaseQueuedStop();
			return verdict;
		}

		const releasing =
			deps.streamAuthority?.() === true &&
			failedEnd &&
			outcome.reason !== CONFIG_CHANGE_REASON_DEADLINE &&
			outcome.reason !== "engine_connection_lost";
		const pending = stream.queuedStop ?? stream.capture?.parked;
		// The engine refused the parameters before touching the live graph.
		// Other dispatch errors can share the same public "reverted" verdict.
		const refusedBeforeAdmission =
			outcome.invalidParams === true &&
			outcome.phase === "reverted" &&
			!change.admitted;
		if (
			refusedBeforeAdmission &&
			!deps.streamAuthority?.() &&
			stream.live &&
			!legacyOwnerLost()
		)
			rememberSender(stream.live);
		if (
			!deps.streamAuthority?.() &&
			((outcome.local && !refusedBeforeAdmission) ||
				outcome.phase === "rejected" ||
				failedEnd)
		)
			profileOwnerLost = true;
		const withheldProfile =
			pending?.claimRestart !== undefined &&
			pending.facts.cause === "reconfigure" &&
			pending.facts.legacyProfile !== undefined &&
			(profileOwnerLost || foreignHandoff);
		// Receipt lookup follows this reconciliation. A lost answer to a sent
		// Apply can still mean the stream is live, not waiting for release.
		const receipt = getStagedConfigChange()?.receipt;
		const awaitingReceipt =
			outcome.local &&
			failedEnd &&
			preparedAttempt !== undefined &&
			receipt?.key.attempt_id === preparedAttempt &&
			!receipt.prepared;
		if (livePicture) stream.liveApply = "bound";
		else if (awaitingReceipt) stream.liveApply = "current";
		const settled = settleConfigChangeState(
			outcome,
			withheldProfile,
			refusedBeforeAdmission,
		);
		publishVerdict();

		// One ordered handoff: verdict published, then the parked Stop owns the
		// release, else a passive observer does.
		const hadQueuedStop = releaseQueuedStop();
		if ((!hadQueuedStop || withheldProfile) && settled === "reconciling") {
			if (releasing) observeRelease();
			else await reconcile();
		}

		return verdict;
	};

	/** The one restart a profile switch may earn; a newer switch joins it until it is spent. */
	let profileRestart:
		| { readonly restart: ProfileRestart; readonly open: () => boolean }
		| undefined;
	const stopForProfileRestart: StreamSessionOrchestrator["stopForProfileRestart"] =
		() => {
			if (profileRestart?.open() === true) return profileRestart.restart;
			const cut = ownership.state === "starting" ? active : undefined;
			if (cut === undefined && flight() === undefined) {
				// A saved profile cannot turn an ended run into a blind legacy Stop.
				if (legacyProfileBlocked() && !deps.streamAuthority?.())
					return "unconfirmed";
				switch (ownership.state) {
					case "idle":
						return ownership.streamLiveness() === "idle" &&
							deps.getStreamingStatus?.() !== true
							? undefined
							: "unconfirmed";
					case "stop_failed":
						return "unconfirmed";
					case "reconciling":
						// A Stop can join an owned retirement. An unknown remainder,
						// without such a handoff, is not an idle save or a fresh cut.
						if (lossRetirement() === undefined) return "unconfirmed";
						break;
					case "starting":
					case "stopping":
					case "streaming":
					case "reconfiguring":
						break;
				}
			}
			const currentIntent = captureOperatorStopIntent();
			const generation = ownership.generation;
			let settledOwner: SessionOwner | undefined;
			let settled = false;
			let spent = false;
			// A joined Stop shares settlement, not the right to restart.
			const profileStop = stop("reconfigure", (owner) => {
				if (owner.generation === generation) settledOwner = owner;
			});
			// A cut Start grants at its own Idle and frees its lease after that.
			const stopped = Promise.all([profileStop, cut?.retired])
				.then(([result]) => result)
				.finally(() => {
					settled = true;
				});
			const current = () =>
				!spent &&
				settledOwner !== undefined &&
				currentIntent() &&
				ownership.owns(settledOwner) &&
				ownership.streamLiveness() === "idle";
			profileRestart = {
				restart: {
					stopped,
					current,
					endedStream: cut === undefined,
					retire: () => {
						spent = true;
					},
				},
				open: () => currentIntent() && (!settled || current()),
			};
			return profileRestart.restart;
		};

	return {
		streamLiveness: ownership.streamLiveness,
		start,
		stop,
		stopForCaller: (cause) => press(cause),
		stopForProfileRestart,
		retireLostSession,
		reconcileLostSession,
		reconcile,
		snapshot: () => ({
			state: ownership.state,
			generation: ownership.generation,
		}),
		captureLiveWriteFence: (requirement) => {
			const owner = ownership.capture();
			const current = () =>
				ownership.owns(owner) &&
				(requirement !== "sender_loss" ||
					ownsSenderLoss(deps.stopTarget?.())) &&
				(requirement !== "settled" ||
					(ownership.state === "streaming" &&
						flight() === undefined &&
						stream.queuedStop === undefined &&
						stream.capture === undefined));
			if (requirement !== "sender_loss") return current;
			const run = stream;
			const epoch = reconciliationEpoch;
			return Object.assign(current, {
				reobserved: async () => {
					if (runtimeObservations > 0) await observationsSettled.promise;
					return (
						epoch !== reconciliationEpoch &&
						stream === run &&
						owner.generation === ownership.generation &&
						ownsSenderLoss(deps.stopTarget?.())
					);
				},
			});
		},
		changeConfig,
		noteConfigChangePhase,
		noteEngineStatus,
	};
}

const productionOrchestrator = createStreamSessionOrchestrator(
	streamSessionProductionDeps,
);
bindStreamLiveness(productionOrchestrator.streamLiveness);

export function startStreamSession(
	request: StreamStartRequest,
): Promise<SessionStartResult> {
	return productionOrchestrator.start({
		...request,
		prepareManaged: async (attemptId) => {
			let id = request.restoreSlot;
			if (request.origin !== "restoration") {
				const config = (await import("../config.ts")).getConfig();
				id = managedSlot(
					request.requested
						? mergePersistedStartConfig(config, request.requested)
						: config,
				);
			}
			if (!id) return;
			const { prepareManagedRelay } = await import(
				"../remote-control/channel.ts"
			);
			const relay = await prepareManagedRelay(id);
			if (!relay) return;
			if (!relay.endpoint.hostIpv6) return { ...relay, attemptId };
			const { PairedBond } = await import("./paired-bond.ts");
			return { ...relay, attemptId, bond: new PairedBond() };
		},
	});
}

export function stopStreamSession(cause: StreamStopCause): Promise<StopResult> {
	return productionOrchestrator.stop(cause);
}

/** A caller's answer: settled, or `stopping` while a release runs on. */
export function stopStreamSessionForCaller(
	cause: StreamStopCause,
): Promise<StopResult> {
	const { flight } = productionOrchestrator.stopForCaller(cause);
	return answerStopWithin(
		flight,
		(callback, delayMs) => setTimeout(callback, delayMs),
		(timer) => clearTimeout(timer),
	);
}

export const stopForProfileRestart =
	productionOrchestrator.stopForProfileRestart;

export function retireLostStreamSession(): Promise<void> {
	return productionOrchestrator.retireLostSession();
}

export function reconcileLostStreamSession(
	current: () => boolean,
): Promise<void> {
	return productionOrchestrator.reconcileLostSession(current);
}

export function reconcileStreamSession(
	current?: () => boolean,
): Promise<LifecycleState> {
	return productionOrchestrator.reconcile(current);
}

export function getStreamSessionSnapshot(): StreamSessionSnapshot {
	return productionOrchestrator.snapshot();
}

export function captureLiveWriteFence(
	requirement?: "settled" | "sender_loss",
): LiveWriteFence {
	return productionOrchestrator.captureLiveWriteFence(requirement);
}

export function streamLiveness(): "streaming" | "idle" | "unknown" {
	return productionOrchestrator.streamLiveness();
}

export function changeStreamSessionConfig(
	delta: StreamConfigChangeDelta,
	stageId?: string,
): Promise<ConfigChangeResult> {
	return productionOrchestrator.changeConfig(delta, stageId);
}

export function noteStreamSessionConfigChangePhase(
	event: ConfigChangePhaseEvent,
): void {
	productionOrchestrator.noteConfigChangePhase(event);
}

export function noteStreamSessionEngineStatus(
	event: Extract<EventParams, { type: "status" }>,
): void {
	productionOrchestrator.noteEngineStatus(event);
}
