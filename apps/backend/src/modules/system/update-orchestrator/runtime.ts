/*
	CeraUI - web UI for the CERALIVE project
	Copyright (C) 2024-2025 CeraLive project

	This program is free software: you can redistribute it and/or modify
	it under the terms of the GNU General Public License as published by
	the Free Software Foundation, either version 3 of the License, or
	(at your option) any later version.
*/

/**
 * Update effects and scheduler. Admission detail lives in docs/DEVICE-UPDATES.md.
 */

// allow: SIZE_OK — Existing process-global scheduler composition root; preserve its admission/state owners and keep new notice I/O in separate modules.
import { randomUUID } from "node:crypto";
import type {
	InstallUpdatesNowInput,
	UpdateCapabilities,
	UpdateOrchestratorWireState,
	UpdateSettings,
	UpdateState,
} from "@ceraui/rpc/schemas";
import { OS_STAGE_CONFIRMABLE_UNSAFE_REASONS } from "@ceraui/rpc/schemas";
import { awaitUpdatePhysicalReconciliation } from "../../../helpers/boot-guard.ts";
import { logger } from "../../../helpers/logger.ts";
import { shouldUseMocks } from "../../../mocks/mock-service.ts";
import { emitEvent } from "../../events/emit.ts";
import { currentLifecycleHolder } from "../../streaming/lifecycle-admission.ts";
import { broadcastMsg } from "../../ui/websocket-server.ts";
import { cleanAptCache } from "../apt-cache-clean.ts";
import { isRealDevice } from "../device-detection.ts";
import {
	type UpdateBusyReason,
	updatePhaseBusyReasons,
} from "../disruptive-action-gate.ts";
import {
	isDisruptiveActionPending,
	resetDisruptiveActionReservationForTest,
	setDisruptiveUpdateBusySource,
} from "../disruptive-action-reservation.ts";
import { withServiceReservation } from "../disruptive-service-reservation.ts";
import { getIdleStatus } from "../idle-activity.ts";
import {
	setSavedUpdateStateRead,
	setSpareRepairSource,
} from "../package-install-hold.ts";
import {
	aptUpdatesEnabled,
	getLastInstallUnitVerdict,
	getUpdateState,
	type InstallUnitVerdict,
	isAptAllDiscovery,
	type PackageInstallTracking,
	recoverSoftwareUpdateIfRunning,
	refuseUnsupportedPackagePlan,
	runSoftwareUpdateCheck,
	type SoftwareUpdateError,
	setOrchestratorScheduleOwner,
	startSoftwareUpdate,
	type UpdateStartOutcome,
} from "../software-updates.ts";
import { isStreamConfirmedIdle } from "../stream-liveness-source.ts";
import {
	readUpdateCapabilities,
	UpdateCapabilityReadError,
} from "../update-capabilities.ts";
import {
	createSystemCellularConsentRead,
	loadUpdateSettings,
} from "../update-settings.ts";
import { UPDATE_INVENTORY_NMCLI_FIELDS } from "../update-transport/candidate-inventory.ts";
import { discoverCandidates } from "../update-transport/core.ts";
import { defaultUpdateTransportDeps } from "../update-transport/executor.ts";
import { admitStreamStart, onStreamStart } from "./admission.ts";
import { isCommitStageRunning } from "./commit-stage-probe.ts";
import { observeCredentialNotices } from "./credential-notice-observer.ts";
import {
	holdCandidateKey,
	packageDownloadAttempt,
} from "./download-paused-attempt.ts";
import type { DownloadInterruption } from "./download-paused-ledger.ts";
import {
	type DownloadPausedNotices,
	reportNoticeSafely,
} from "./download-paused-notices.ts";
import { downloadPausedNotices } from "./download-paused-runtime-notices.ts";
import { recoverFailedUpdate } from "./failed-recovery.ts";
import {
	createKernelRuntime,
	defaultKernelEffects,
	type KernelEffects,
	terminalKernelPhase,
} from "./kernel-runtime.ts";
import { KernelUpdateError } from "./kernel-state.ts";
import {
	inspectSlotSync,
	resetSlotSyncFailure,
	type SlotSyncProbeState,
	startSlotSync,
} from "./lock.ts";
import {
	clearOsStageNotices,
	hydrateOsRollbackNotices,
	notifyUpdate,
} from "./notifications.ts";
import { readActivationArmed } from "./os-activation-marker.ts";
import {
	armOsActivation,
	checkOsChannel,
	inspectOsOperation,
	OsAgentError,
	type OsStageBundleControl,
	type OsStageReceipt,
	QuarantinedOsReplayError,
	readBootId,
	readStagedReceipt,
	readStagedReceiptEvidence,
	rebindStagedReceipt,
	stageOsBundle,
} from "./os-agent.ts";
import {
	awaitPublishingIntentForStream,
	publishingIntentPending,
} from "./os-attempt-intent-admission.ts";
import {
	finishOsAttemptIntent,
	recoverOsAttemptLifecycle,
} from "./os-attempt-intent-cleanup.ts";
import type { OsAttemptIntentStore } from "./os-attempt-intent-store.ts";
import {
	OsAttemptPublicationError,
	publishOsAttempt,
} from "./os-attempt-publication.ts";
import {
	beginOsRecoverySettlement,
	saveAuthoritativeStartupState,
} from "./os-authoritative-settlement.ts";
import { readInstalledImage } from "./os-installed-image.ts";
import type { OsChannelManifest } from "./os-manifest.ts";
import { readBootedOsReleaseVersion } from "./os-manifest.ts";
import type { ReceiptFileIdentity } from "./os-receipt-file-identity.ts";
import {
	acknowledgeRetiredReceipt,
	ReceiptRetirementDurabilityError,
	retiredReceiptPresent,
} from "./os-receipt-retirement-store.ts";
import { sameOsRecoveryIdentity } from "./os-recovery-identity.ts";
import {
	hydrateOsStageRecoveryNotice,
	replaceOsStageRecoveryNotice,
} from "./os-recovery-notice.ts";
import {
	acquireRuntimeOsStageControl as acquireRuntimeControl,
	proveRuntimeOsWriterQuiescent,
} from "./os-runtime-control.ts";
import { readRuntimeOsSettlementEvidence } from "./os-runtime-evidence.ts";
import { OsSettlementPersistence } from "./os-settlement-persistence.ts";
import type {
	acquireOsStageControlLease,
	OsStageControlLease,
} from "./os-stage-control-lease.ts";
import {
	isOsStageError,
	OsStageError,
	readStageDiagnostics,
} from "./os-stage-error.ts";
import {
	recordStageFailure,
	stageFailureContext,
} from "./os-stage-failure-context.ts";
import { readOsStageJob } from "./os-stage-job-files.ts";
import { acquireOsOrphanLock } from "./os-stage-orphan-lock.ts";
import { OsStageUnpublishedSuccessError } from "./os-stage-outcome-error.ts";
import {
	OS_STAGE_FIRST_RETRY_DELAY_MS,
	type OsStageSettlementEvidence,
	osStageCandidateKey,
	osStageFailureSettledSafely,
	osStageNoticeId,
	osStagePermission,
} from "./os-stage-retry.ts";
import {
	ensureOsUpdateAdmissionReady,
	isOsStageReady,
	type OsStartupDeps,
	setOsStageLiveProducerProbe,
} from "./os-stage-startup.ts";
import {
	consumeOsUnlaunchedWitness,
	readOsUnlaunchedWitness,
} from "./os-stage-unlaunched-witness.ts";
import {
	retireConsumedStagedReceipt,
	retireStagedReceipt,
} from "./os-staged-receipt-retirement.ts";
import { settleOsUnlaunchedWitness } from "./os-unlaunched-adapter.ts";
import { hasUnlaunchedStageCandidate } from "./os-unlaunched-state.ts";
import {
	capturePendingPackageNotices,
	retireFulfilledPackageNotices,
	scheduledPackageNoticeIdentity,
} from "./package-notice-retirement.ts";
import { progressFromWire } from "./package-progress.ts";
import {
	type PackageRecoveryEvidence,
	readPackageConsistency,
} from "./package-recovery-evidence.ts";
import { pendingPackageSuccess } from "./pending-success-fence.ts";
import { fencePackageSuccessEffects } from "./pending-success-runtime.ts";
import {
	loadOrchestratorState,
	OrchestratorRecoveryLoadError,
	saveOrchestratorState,
} from "./persistence.ts";
import { UpdateQuarantine } from "./quarantine.ts";
import {
	persistRecoveredCommitSuccess,
	reserveRecoveredUpdateExit,
	resetRecoveredUpdateExitForTest,
} from "./recovery-exit-gate.ts";
import { reduceOrchestrator } from "./reducer.ts";
import {
	adjudicateInterruptedDownload,
	type DownloadResumeDecision,
	type OrchestratorResumeDeps,
	resumeOrchestratorState,
} from "./resume.ts";
import {
	canStartManualCheck,
	canStartManualInstall,
	computeNextCheckDelayMs,
	decideCellularGate,
	scheduledCheckDue,
	shouldAttemptScheduledCheck,
} from "./schedule.ts";
import {
	type RootSlotStatus,
	readBothSlotStatus,
	readRootSlots,
	readSpareInstall,
	readStagedActivation,
	type SpareInstall,
	type StagedActivation,
} from "./slot-status.ts";
import {
	dropSupersededQuarantine,
	removeRaucDownloads,
} from "./slot-sync-cleanup.ts";
import {
	judgeMirrorTarget,
	receiptConfirmsMirror,
	type SlotSyncEvidence,
	type SlotSyncGate,
	slotSyncGate,
} from "./slot-sync-gate.ts";
import {
	readHealthyState,
	readReceiptRetiredFor,
	readSlotSyncEvidence,
	retireSyncReceipt,
} from "./slot-sync-state.ts";
import { SlotSyncTargetCache } from "./slot-sync-target-cache.ts";
import {
	defaultStaleServiceDeps,
	reconcileStaleUnits,
} from "./stale-services.ts";
import { UpdateStartupCadence } from "./startup-cadence.ts";
import { normalizeStartupDiscovery } from "./startup-discovery.ts";
import { OrchestratorStartupFlight } from "./startup-flight.ts";
import { UpdateStartupReadiness } from "./startup-readiness.ts";
import type { StartupRetryClock } from "./startup-retry.ts";
import {
	killAndRestartRaucForStream,
	stopPackageInstallUnitForStream,
} from "./stream-abort.ts";
import {
	isInterruptedSync,
	isRecordedSyncFailure,
	isRecordedSyncRefusal,
	slotSyncRetryDelayMs,
	syncUnitClean,
} from "./sync-failure-recovery.ts";
import {
	initialOrchestratorState,
	type OrchestratorEvent,
	type OrchestratorPhase,
	type OrchestratorState,
} from "./types.ts";
import { armUpdateAdmissionDeadline } from "./update-admission-deadline.ts";

/** Identity and cancellation of one staging attempt, owned by the runtime. */
export type OsStageControl = OsStageBundleControl & {
	readonly controlLease?: OsStageControlLease;
};

export interface OrchestratorRuntimeDeps {
	readonly kernel?: KernelEffects;
	readonly downloadNotices?: DownloadPausedNotices;
	readonly now: () => number;
	readonly observeCredentials?: (force?: boolean) => Promise<void>;
	readonly startupRetryClock?: StartupRetryClock;
	readonly random: () => number;
	readonly loadSettings: () => Promise<UpdateSettings>;
	readonly loadCapabilities: () => Promise<UpdateCapabilities>;
	readonly isIdle: (
		schedule: UpdateSettings["schedule"],
		staleService?: string,
	) => Promise<boolean>;
	readonly isStreamLive: () => boolean;
	readonly onlyMeteredCandidateExists: () => Promise<boolean>;
	readonly runPackageCheck: () => Promise<SoftwareUpdateError>;
	readonly startPackageInstall: (
		tracking?: PackageInstallTracking,
	) => UpdateStartOutcome;
	readonly getPackageInstallWireState: () => UpdateState;
	readonly stopPackageInstallUnit: () => Promise<void>;
	readonly killAndRestartRaucForStream: () => Promise<void>;
	readonly isCommitStageRunning: () => Promise<boolean>;
	readonly checkOsManifest: (channel?: "stable" | "beta") => Promise<{
		readonly available: boolean;
		readonly rateLimited: boolean;
		readonly failed: boolean;
		readonly reason: string;
		readonly suppressNotice?: boolean;
		readonly channelUnpublished?: boolean;
		readonly manifest?: OsChannelManifest;
	}>;
	readonly stageOs: (
		manifest: OsChannelManifest,
		onProgress: (percent: number) => void,
		control?: OsStageControl,
	) => Promise<void>;
	readonly newOsAttemptId: () => string;
	readonly acquireOsStageControl?: typeof acquireOsStageControlLease;
	readonly readPersistedState?: typeof loadOrchestratorState;
	readonly osAttemptIntentStore?: OsAttemptIntentStore;
	readonly readOsUnlaunchedWitness?: typeof readOsUnlaunchedWitness;
	readonly retireOsReceipt?: typeof retireStagedReceipt;
	readonly readBootedImage?: () => ReturnType<typeof readInstalledImage>;
	readonly acknowledgeOsReceipt?: () => void;
	readonly isReceiptAckPending?: () => boolean;
	readonly consumeOsUnlaunchedWitness?: typeof consumeOsUnlaunchedWitness;
	/**
	 * Positive proof that no RAUC writer or attempt-owned resource survives a
	 * failed stage, supplied by the guarded RAUC recovery adapter.
	 */
	readonly proveOsWriterQuiescent: (
		lease?: OsStageControlLease,
	) => Promise<boolean>;
	readonly readActivationArmed: () => Promise<boolean>;
	readonly isOsStageReady?: () => Promise<boolean>;
	readonly isUpdateAdmissionReady?: () => Promise<boolean>;
	readonly readOsStageJob?: typeof readOsStageJob;
	readonly osStageStartupDeps?: Partial<OsStartupDeps>;
	readonly armOs: (now: boolean, control: OsStageControlLease) => Promise<void>;
	readonly readOsReceipt: typeof readStagedReceipt;
	readonly readOsReceiptEvidence?: typeof readStagedReceiptEvidence;
	readonly readOsReceiptIdentity?: () => ReceiptFileIdentity | null;
	readonly rebindOsReceipt: (
		receipt: OsStageReceipt,
		bootId: string,
	) => Promise<void>;
	readonly readStagedActivation: () => Promise<StagedActivation>;
	readonly readSpareInstall: () => Promise<SpareInstall>;
	readonly readBootId: typeof readBootId;
	readonly readBootedVersion: typeof readBootedOsReleaseVersion;
	readonly inspectOsOperation: typeof inspectOsOperation;
	readonly startSlotSync: () => Promise<void>;
	readonly inspectSlotSync: () => Promise<SlotSyncProbeState>;
	readonly resetSlotSyncFailure: () => Promise<void>;
	readonly readSlotSyncEvidence: () => Promise<SlotSyncEvidence>;
	readonly readReceiptRetiredFor: () => Promise<number | null>;
	readonly retireSyncReceipt: (failedAt: number) => Promise<void>;
	readonly readHealthyState: typeof readHealthyState;
	readonly readRootSlots: () => Promise<readonly RootSlotStatus[]>;
	readonly cleanSlotSyncArchives: () => Promise<boolean>;
	readonly removeRaucDownloads: () => Promise<void>;
	readonly dropSupersededQuarantine: (
		quarantine: UpdateQuarantine,
	) => Promise<void>;
	readonly refreshSlots: () => Promise<unknown>;
	readonly recoverSoftwareUpdateIfRunning: () => Promise<boolean>;
	readonly lastInstallUnitVerdict: () => InstallUnitVerdict;
	readonly readPackageAttempt?: () => Promise<
		OrchestratorState["packageAttempt"]
	>;
	readonly readPackageRecoveryEvidence?: (
		locks: OsStageControlLease,
	) => Promise<PackageRecoveryEvidence>;
	readonly acquirePackageRecoveryLocks?: () => Promise<OsStageControlLease>;
	readonly acquireUpdateRecoveryLock?: () => Promise<OsStageControlLease>;
	readonly persist: (state: OrchestratorState) => void;
	readonly quarantine: UpdateQuarantine;
	readonly restartStale: (
		isIdle: (unit: string) => Promise<boolean>,
		transactionRunning: () => boolean,
	) => Promise<boolean>;
	/**
	 * Publish on transitions so connected operators do not retain login-time state.
	 */
	readonly publishWireState?: (wire: UpdateOrchestratorWireState) => void;
}

async function defaultOnlyMeteredCandidateExists(): Promise<boolean> {
	const deps = defaultUpdateTransportDeps;
	let nmcli: { exitCode: number; stdout: string };
	try {
		nmcli = await deps.run([
			"nmcli",
			"-t",
			"-f",
			UPDATE_INVENTORY_NMCLI_FIELDS,
			"device",
			"show",
		]);
	} catch {
		return true;
	}
	if (nmcli.exitCode !== 0) return true;
	const candidates = discoverCandidates(
		deps.listIfnames(),
		nmcli.stdout,
		deps.mmIfnames(),
		deps.routerIfnames(),
		deps.dongleIfnames(),
	);
	return !candidates.some((c) => c.metered === false);
}

export async function checkOsManifestResult(
	channel: "stable" | "beta",
	check: typeof checkOsChannel = checkOsChannel,
): ReturnType<OrchestratorRuntimeDeps["checkOsManifest"]> {
	try {
		const manifest = await check(channel, new UpdateQuarantine());
		return {
			available: manifest != null,
			channelUnpublished: manifest === null,
			rateLimited: false,
			failed: false,
			reason: "",
			...(manifest ? { manifest } : {}),
		};
	} catch (error) {
		const reason =
			error instanceof Error ? error.message : "manifest_check_failed";
		return {
			available: false,
			rateLimited: reason === "rate_limited",
			failed: true,
			reason,
			...(error instanceof QuarantinedOsReplayError
				? { suppressNotice: true }
				: {}),
		};
	}
}

export const defaultOrchestratorRuntimeDeps: OrchestratorRuntimeDeps = {
	now: () => Date.now(),
	observeCredentials: observeCredentialNotices,
	random: () => Math.random(),
	loadSettings: () => loadUpdateSettings(),
	loadCapabilities: () => readUpdateCapabilities(),
	isIdle: async (schedule, staleService) =>
		(
			await getIdleStatus({
				now: Date.now(),
				schedule,
				...(staleService === undefined ? {} : { staleService }),
			})
		).idle,
	isStreamLive: () => !isStreamConfirmedIdle(),
	onlyMeteredCandidateExists: defaultOnlyMeteredCandidateExists,
	runPackageCheck: runSoftwareUpdateCheck,
	startPackageInstall: (tracking) =>
		startSoftwareUpdate(notePackageCommitSucceeded, tracking),
	getPackageInstallWireState: getUpdateState,
	stopPackageInstallUnit: stopPackageInstallUnitForStream,
	killAndRestartRaucForStream,
	isCommitStageRunning: async () =>
		shouldUseMocks() ? false : isCommitStageRunning(),
	checkOsManifest: async (channel) =>
		checkOsManifestResult(channel ?? (await loadUpdateSettings()).channel),
	stageOs: async (manifest, onProgress, control) => {
		await stageOsBundle(manifest, onProgress, control);
	},
	readActivationArmed,
	isOsStageReady: async () =>
		!(await isRealDevice()) || (await isOsStageReady()),
	isUpdateAdmissionReady: async () => {
		if (!(await isRealDevice())) return true;
		try {
			const job = await (deps.readOsStageJob ?? readOsStageJob)();
			if (osStageInProcess || activeOsStage)
				return job === null || job.attemptId === activeOsStage?.attemptId;
			return ensureOsUpdateAdmissionReady(
				job !== null,
				deps.osStageStartupDeps,
			);
		} catch (error) {
			logger.warn("update-orchestrator: OS job ownership unreadable", {
				error,
			});
			return false;
		}
	},
	newOsAttemptId: () => randomUUID(),
	proveOsWriterQuiescent: proveRuntimeOsWriterQuiescent,
	armOs: armOsActivation,
	readOsReceipt: readStagedReceipt,
	rebindOsReceipt: rebindStagedReceipt,
	readStagedActivation,
	readSpareInstall,
	readBootId,
	readBootedVersion: readBootedOsReleaseVersion,
	inspectOsOperation,
	startSlotSync,
	inspectSlotSync,
	resetSlotSyncFailure,
	readSlotSyncEvidence,
	readReceiptRetiredFor: () => readReceiptRetiredFor(),
	retireSyncReceipt: (failedAt) => retireSyncReceipt(failedAt),
	readHealthyState,
	readRootSlots,
	cleanSlotSyncArchives: cleanAptCache,
	removeRaucDownloads,
	dropSupersededQuarantine,
	refreshSlots: readBothSlotStatus,
	recoverSoftwareUpdateIfRunning,
	lastInstallUnitVerdict: getLastInstallUnitVerdict,
	acquireUpdateRecoveryLock: acquireOsOrphanLock,
	readPackageAttempt: async () => {
		const bootId = await readBootId();
		const slots = await readRootSlots();
		const booted = slots.filter((slot) => slot.state === "booted");
		return booted.length === 1 && booted[0] && bootId
			? { bootId, slot: booted[0].name }
			: undefined;
	},
	readPackageRecoveryEvidence: async (locks) => {
		const consistency = await readPackageConsistency(undefined, async () =>
			locks.held(),
		);
		const bootId = await readBootId();
		const slots = await readRootSlots();
		const booted = slots.filter((slot) => slot.state === "booted");
		return {
			...consistency,
			bootId,
			slot: booted.length === 1 ? (booted[0]?.name ?? "") : "",
		};
	},
	persist: saveOrchestratorState,
	quarantine: new UpdateQuarantine(),
	restartStale: async (isIdle, transactionRunning) => {
		if (!(await isRealDevice())) return true;
		return reconcileStaleUnits({
			...defaultStaleServiceDeps,
			isIdle,
			transactionRunning,
		});
	},
	publishWireState: (wire) =>
		broadcastMsg("status", { update_orchestrator: wire }),
};

let deps: OrchestratorRuntimeDeps = defaultOrchestratorRuntimeDeps;
let state: OrchestratorState = initialOrchestratorState(Date.now());
let tickTimer: ReturnType<typeof setTimeout> | undefined;
let started = false;
const startupFlight = new OrchestratorStartupFlight();
const startupCadence = new UpdateStartupCadence();
const startupReadiness = new UpdateStartupReadiness(
	() => !pendingPackageSuccess.pending,
);
let osCandidate: OsChannelManifest | undefined;
let osChannelUnpublished = false;
let packageCheckGeneration = 0;
let retainedNotice: ReturnType<typeof capturePendingPackageNotices> | undefined;
let packageCheckDeferral: {
	readonly reason: "metered_only";
	readonly at: number;
} | null = null;
let osStageInProcess = false;
let activeOsStage:
	| { readonly attemptId: string; readonly controller: AbortController }
	| undefined;
setOsStageLiveProducerProbe(() => activeOsStage?.attemptId ?? null);
let raucStreamAbortInProcess = false;
let packageInstallStarting = false;
let packageHoldAttempt: DownloadInterruption | undefined;
let updateAdmissionProbe: Promise<boolean> | undefined;
// A failed observation withholds the offer, never permission to probe again.
let manualCheckHold: "capabilities" | "probe" | undefined;
let osForceActivated = false;
let osActivationInFlight = false;
let slotSyncUndecidedReason: string | null = null;
let slotIdentityUnknownWarned = false;
const slotSyncTargetCache = new SlotSyncTargetCache();
let legacyOsFailureWarned = false;
let consumedReceiptWarned = false;
let recoveryPersistenceValid = true;
const osSettlementPersistence = new OsSettlementPersistence(
	() => publishingIntentPending(deps.osAttemptIntentStore),
	publishWireState,
);
let pendingCellularApproval:
	| { readonly id: string; readonly sizeBytes: number }
	| undefined;
// Bumped on every state change. A wall-clock `enteredAt` is not an identity
// (an abort and a replacement install can share a millisecond), so "is this
// still the download we deferred / did anything move while we awaited" is
// answered by the generation instead.
let stateGeneration = 0;
// Generation at which a resumed download's unit probe was inconclusive. Any
// later state change clears it: the download was left, or the poll path is
// already reading its unit (DOWNLOAD_PROGRESS is the only in-phase change).
let deferredDownloadGeneration: number | null = null;
let failedRecoveryInFlight = false;
// Boot id and booted slot cannot change while this process runs, so they are
// read outside the install launch path: an await there would reorder callers.
// Absent provenance only withholds automatic recovery of that attempt.
let packageProvenance: OrchestratorState["packageAttempt"];
const kernelRuntime = createKernelRuntime({
	onAdmissionChange: publishWireState,
	effects: () => deps.kernel ?? defaultKernelEffects,
	state: () => state,
	set: (patch) => {
		const next = { ...state, ...patch };
		deps.persist(next);
		adoptState(next);
		publishWireState();
	},
	now: () => deps.now(),
	capabilities: () => deps.loadCapabilities(),
	settings: () => deps.loadSettings(),
	idle: (schedule) => deps.isIdle(schedule),
	metered: () => deps.onlyMeteredCandidateExists(),
	busy: () =>
		isDisruptiveActionPending() ||
		osSettlementPersistence.pending ||
		pendingPackageSuccess.pending ||
		deps.isStreamLive() ||
		currentLifecycleHolder() === "streaming" ||
		osStageInProcess ||
		raucStreamAbortInProcess ||
		packageInstallStarting ||
		state.phase === "syncing" ||
		state.osStageRecovery?.mode === "unsafe" ||
		!!state.osStageRecovery?.activeAttemptId,
	bootedSlot: async () => {
		const slots = (await deps.readRootSlots()).filter(
			(slot) => slot.state === "booted",
		);
		return slots.length === 1 ? (slots[0]?.bootname ?? "") : "";
	},
	activate: async (now, action) => {
		await using control = await acquireRuntimeOsStageControl();
		const { getDisruptiveActionDecision } = await import(
			"../disruptive-action-runtime.ts"
		);
		if (
			!control.held() ||
			deps.isStreamLive() ||
			isDisruptiveActionPending() ||
			!getDisruptiveActionDecision().allowed
		)
			return false;
		if (now)
			await withServiceReservation(action, {
				unit: "ceralive-rauc-arm@now.service",
				decision: () => getDisruptiveActionDecision({ powerAction: "reboot" }),
				shutdownAction: "reboot",
			});
		else await action();
		return true;
	},
});

async function ensurePackageProvenance(): Promise<void> {
	if (packageProvenance) return;
	try {
		packageProvenance = await deps.readPackageAttempt?.();
	} catch (error) {
		logger.warn("update-orchestrator: package boot provenance unavailable", {
			error,
		});
	}
}

function acquireRuntimeOsStageControl(): Promise<OsStageControlLease> {
	return acquireRuntimeControl(deps.acquireOsStageControl);
}

function osRecoverySettlementPort() {
	return {
		snapshot: () => state,
		pending: () => osSettlementPersistence.pending,
		acquireControl: acquireRuntimeOsStageControl,
		readPersisted: deps.readPersistedState ?? loadOrchestratorState,
		persist: deps.persist,
		persistSnapshot: (
			baseline: OrchestratorState | null,
			settled: OrchestratorState,
		) =>
			osSettlementPersistence.save(baseline, settled, () =>
				deps.persist(settled),
			),
	};
}

function dispatchOsSettlement(event: OrchestratorEvent): OrchestratorState {
	return osSettlementPersistence.settle(
		{ snapshot: () => state, dispatch },
		event,
	);
}

function replayPendingOsSettlement(): Promise<boolean> {
	return osSettlementPersistence.replay(osRecoverySettlementPort());
}

const IDLE_TICK_MS = 60_000;
const ACTIVE_TICK_MS = 3_000;

export function setOrchestratorRuntimeDepsForTest(
	overrides: Partial<OrchestratorRuntimeDeps> | null,
): void {
	deps = overrides
		? { ...defaultOrchestratorRuntimeDeps, ...overrides }
		: defaultOrchestratorRuntimeDeps;
	startupReadiness.setReady(overrides !== null);
}

export function resetOrchestratorRuntimeForTest(): void {
	kernelRuntime.reset();
	deps.downloadNotices?.dispose();
	packageHoldAttempt = undefined;
	resetDisruptiveActionReservationForTest();
	if (tickTimer) clearTimeout(tickTimer);
	tickTimer = undefined;
	started = false;
	setOrchestratorScheduleOwner(false);
	setSavedUpdateStateRead(false);
	startupReadiness.setReady(false);
	startupFlight.resetForTest();
	startupCadence.resetForTest();
	resetRecoveredUpdateExitForTest();
	pendingPackageSuccess.resetForTest();
	state = initialOrchestratorState(Date.now());
	deps = defaultOrchestratorRuntimeDeps;
	osCandidate = undefined;
	osChannelUnpublished = false;
	packageCheckGeneration++;
	retainedNotice = undefined;
	packageCheckDeferral = null;
	activeOsStage?.controller.abort();
	activeOsStage = undefined;
	osStageInProcess = false;
	raucStreamAbortInProcess = false;
	packageInstallStarting = false;
	updateAdmissionProbe = undefined;
	manualCheckHold = undefined;
	osForceActivated = false;
	osActivationInFlight = false;
	slotSyncUndecidedReason = null;
	slotIdentityUnknownWarned = false;
	slotSyncTargetCache.reset();
	legacyOsFailureWarned = false;
	recoveryPersistenceValid = true;
	osSettlementPersistence.resetForTest();
	pendingCellularApproval = undefined;
	stateGeneration = 0;
	deferredDownloadGeneration = null;
	failedRecoveryInFlight = false;
	packageProvenance = undefined;
}

export function getOrchestratorState(): OrchestratorState {
	return state;
}

/** Every orchestrator-owned state in which a power or restart action loses work. */
export function getOrchestratorDisruptionBusyReasons(): readonly UpdateBusyReason[] {
	const reasons: UpdateBusyReason[] = [...updatePhaseBusyReasons(state.phase)];
	if (packageInstallStarting) reasons.push("package-install");
	if (osStageInProcess || activeOsStage) reasons.push("os-staging");
	if (osActivationInFlight) reasons.push("os-activation");
	if (pendingPackageSuccess.pending) reasons.push("pending-success");
	if (!recoveryPersistenceValid) reasons.push("update-recovery");
	if (startupFlight.inFlight) reasons.push("update-recovery");
	if (failedRecoveryInFlight) reasons.push("update-recovery");
	if (
		state.osStageRecovery?.mode === "unsafe" ||
		state.osStageRecovery?.activeAttemptId
	)
		reasons.push("update-recovery");
	if (osSettlementPersistence.pending || osSettlementPersistence.replayPending)
		reasons.push("pending-durability");
	return reasons;
}

export function isDisruptiveUpdateAuthoritySettled(): boolean {
	return (
		startupReadiness.isReady() &&
		recoveryPersistenceValid &&
		!osSettlementPersistence.pending &&
		!osSettlementPersistence.replayPending
	);
}

setDisruptiveUpdateBusySource(getOrchestratorDisruptionBusyReasons);
setSpareRepairSource(() => state.phase === "syncing" || copyFailureRecorded());

export function setOrchestratorStateForTest(next: OrchestratorState): void {
	adoptState(next);
	setSavedUpdateStateRead(true);
}

export function getOrchestratorWireState(): UpdateOrchestratorWireState {
	const rollbackAttemptId =
		state.phase === "kernel-rolled-back" ? state.kernelAttempt?.id : undefined;
	return {
		schema: 1,
		phase: state.phase,
		progress: state.progress,
		failure_reason: state.failureReason,
		can_check_now: manualCheckAdmission() === "allowed",
		cellular_override_id: state.cellularOverrideId,
		...(rollbackAttemptId === undefined ? {} : { rollbackAttemptId }),
	};
}

export type OsUpdateSummary = {
	readonly channelUnpublished?: boolean;
	readonly candidate: {
		readonly version: string;
		readonly sizeBytes: number;
	} | null;
	readonly pendingCellular: {
		readonly id: string;
		readonly sizeBytes: number;
	} | null;
};
export const getKernelUpdateSummary = () => kernelRuntime.summary();
export const getPackageCheckDeferral = () =>
	packageCheckDeferral ? { reason: packageCheckDeferral.reason } : null;

export function getOsUpdateSummary(): OsUpdateSummary {
	return {
		channelUnpublished: osChannelUnpublished,
		candidate: osCandidate
			? { version: osCandidate.version, sizeBytes: osCandidate.bundle.size }
			: null,
		pendingCellular:
			pendingCellularApproval &&
			osCandidate?.version === pendingCellularApproval.id
				? pendingCellularApproval
				: null,
	};
}

// A failed broadcast must not undo the persisted transition.
function publishWireState(): void {
	try {
		deps.publishWireState?.(getOrchestratorWireState());
	} catch (error) {
		logger.warn("update-orchestrator: wire-state publish failed", { error });
	}
}

function adoptState(next: OrchestratorState): void {
	if (next === state) return;
	if (next.phase !== "idle" && next.phase !== "sync-eligible")
		slotSyncTargetCache.reset();
	state = next;
	stateGeneration++;
}

function dispatch(event: OrchestratorEvent): OrchestratorState {
	const next = reduceOrchestrator(state, event);
	if (next !== state) {
		adoptState(next);
		try {
			switch (event.type) {
				case "DOWNLOAD_FAILED":
					emitEvent("update_failed", {
						stage: "download",
						reason: event.reason,
						...(event.failureId === undefined ? {} : { id: event.failureId }),
					});
					break;
				case "COMMIT_FAILED":
					emitEvent("update_failed", {
						stage: "commit",
						reason: event.reason,
						...(event.failureId === undefined ? {} : { id: event.failureId }),
					});
					break;
				case "SYNC_FAILED":
					emitEvent("update_failed", { stage: "sync", reason: event.reason });
					break;
				case "OS_STAGING_FAILED":
					emitEvent("update_failed", {
						stage: "os-staging",
						reason: event.reason,
					});
					break;
			}
		} catch {
			// Event history must not interrupt transition persistence or publication.
		}
		deps.persist(state);
		// Settlement owns publication until its pending and replay flags settle.
		if (!osSettlementPersistence.snapshotPending) publishWireState();
	}
	return state;
}

function notePackageCommitSucceeded(): void {
	const now = deps.now();
	if (state.phase === "downloading")
		dispatch({ type: "COMMIT_PHASE_ENTERED", now });
	if (state.phase === "committing") dispatch({ type: "COMMIT_SUCCEEDED", now });
	if (state.phase !== "restarting-services" && state.phase !== "settled")
		throw new Error("package commit success could not be persisted");
}

// ─── operator RPC actions ──────────────────────────────────────────────────
// Launch windows: root AGENTS.md D8 Known gaps (f)-(g).

export type ManualCheckOutcome =
	| { readonly started: true }
	| { readonly started: false; readonly reason: "busy" | "repair_pending" };

function updateAdmissionReady(): Promise<boolean> {
	if (osSettlementPersistence.pending)
		return maybeSettleOsUnlaunchedWitness().then(() =>
			osSettlementPersistence.pending ? false : updateAdmissionReady(),
		);
	if (updateAdmissionProbe) return updateAdmissionProbe;
	// Join only the in-flight read: independent filesystem completions must not
	// reorder callers, and a settled verdict must never become cached permission.
	const read = deps.isUpdateAdmissionReady?.() ?? Promise.resolve(true);
	const deadline = Promise.withResolvers<boolean>();
	const cancelDeadline = armUpdateAdmissionDeadline(() =>
		deadline.resolve(false),
	);
	const probe = Promise.race([read, deadline.promise])
		.then((ready) => ready && !osSettlementPersistence.pending)
		.finally(() => {
			cancelDeadline();
			if (updateAdmissionProbe === probe) updateAdmissionProbe = undefined;
		});
	updateAdmissionProbe = probe;
	return probe;
}

type ManualCheckProgress = {
	ready?: boolean;
	capable?: boolean;
	kernelHeld?: boolean;
	settled?: boolean;
	recovered?: boolean;
};

// With no request this projects the offer. A request always gathers its own
// evidence in order: neither a wire offer nor an earlier probe grants a check.
function manualCheckAdmission(request?: ManualCheckProgress) {
	const replay = osSettlementPersistence.replayPending;
	// Retain the retryable startup error at entry. A hold acquired during
	// an awaited probe is a busy refusal, not permission to continue.
	if (request && request.ready === undefined) {
		startupReadiness.assertReady(
			!replay && !publishingIntentPending(deps.osAttemptIntentStore),
		);
		return "probe";
	}
	if (!startupReadiness.isReady() || replay) return "busy";
	if (request) {
		if (!request.ready) return "busy";
		if (request.capable === undefined) return "read-capabilities";
		if (!request.capable) return "busy";
		if (request.kernelHeld === undefined) return "reconcile";
		if (request.kernelHeld) return "busy";
		if (!request.settled) return "settle";
	}
	if (osSettlementPersistence.pending) return "busy";
	if (request && !request.recovered && state.phase === "failed")
		return "recover";
	if (kernelRuntime.holdsManualCheck() || (!request && manualCheckHold))
		return "busy";
	if (canStartManualCheck(state.phase)) return "allowed";
	// Recovery is a possible entry point, not permission to start discovery.
	if (request) return "busy";
	if (
		terminalKernelPhase(state.phase) ||
		canMigrateLegacyOsFailure() ||
		confirmableOsStageRecovery() ||
		mirrorRepairOwed()
	)
		return "allowed";
	return recoveryPersistenceValid &&
		!osStageInProcess &&
		!activeOsStage &&
		hasUnlaunchedStageCandidate(state)
		? "allowed"
		: "busy";
}

export async function checkUpdatesNow(): Promise<ManualCheckOutcome> {
	const request: ManualCheckProgress = {};
	for (;;) {
		const step = manualCheckAdmission(request);
		if (step === "allowed") break;
		switch (step) {
			case "busy":
				if (request.capable === false) manualCheckHold = "capabilities";
				else if (manualCheckAdmission() === "allowed")
					manualCheckHold = "probe";
				publishWireState();
				return { started: false, reason: "busy" };
			case "probe":
				request.ready = await updateAdmissionReady();
				break;
			case "read-capabilities":
				request.capable = (await readCapabilityRegime()) !== null;
				break;
			case "reconcile":
				request.kernelHeld = await kernelRuntime.reconcile();
				break;
			case "settle":
				await maybeRetireConsumedOsReceipt();
				await maybeSettleOsUnlaunchedWitness();
				request.settled = true;
				break;
			case "recover":
				// While a repair is owed, checking again means copying again.
				if (mirrorRepairOwed()) {
					await maybeStartSlotSync(true);
					return getOrchestratorState().phase === "syncing"
						? { started: true }
						: { started: false, reason: "repair_pending" };
				}
				await maybeMigrateLegacyOsFailure();
				await maybeConfirmOsStageRecovery();
				request.recovered = true;
				break;
		}
	}
	manualCheckHold = undefined;
	await runPackageCheckCycle();
	if (state.phase === "idle") {
		const capabilities = await deps.loadCapabilities();
		if (
			capabilities.mode === "capable" &&
			capabilities.features.includes("rauc-verity-streaming")
		)
			await runOsCheckAfterCellularGate(await deps.loadSettings());
	}
	return { started: true };
}

export type ManualInstallOutcome =
	| { readonly started: true }
	| {
			readonly started: false;
			readonly reason:
				| "busy"
				| "not_available"
				| "stream_active"
				| "booted_version_unknown";
	  };

const PACKAGE_PIPELINE_BUSY_PHASES: readonly OrchestratorState["phase"][] = [
	"awaiting-idle",
	"downloading",
	"committing",
	"restarting-services",
	"settled",
];

export async function installUpdatesNow(
	input?: InstallUpdatesNowInput,
): Promise<ManualInstallOutcome> {
	const scoped = input?.scope === "packages";
	const packageRefusal = ():
		| Extract<ManualInstallOutcome, { started: false }>
		| undefined => {
		if (
			isDisruptiveActionPending() ||
			osSettlementPersistence.pending ||
			pendingPackageSuccess.pending
		)
			return { started: false, reason: "busy" };
		if (
			state.phase === "idle" &&
			state.failureReason === "booted_version_unknown"
		)
			return { started: false, reason: "booted_version_unknown" };
		if (!canStartManualInstall(state.phase, "packages"))
			return {
				started: false,
				reason: PACKAGE_PIPELINE_BUSY_PHASES.includes(state.phase)
					? "busy"
					: "not_available",
			};
		if (deps.isStreamLive()) return { started: false, reason: "stream_active" };
		return undefined;
	};
	if (isDisruptiveActionPending()) return { started: false, reason: "busy" };
	startupReadiness.assertReady(
		!osSettlementPersistence.replayPending &&
			!publishingIntentPending(deps.osAttemptIntentStore),
	);
	if (scoped) {
		const refusal = packageRefusal();
		if (refusal) return refusal;
	}
	if (!(await updateAdmissionReady()))
		return { started: false, reason: "busy" };
	if (scoped) {
		const refusal = packageRefusal();
		if (refusal) return refusal;
	}
	await maybeRetireConsumedOsReceipt();
	if (await kernelRuntime.reconcile())
		return { started: false, reason: "busy" };
	if (scoped) {
		const refusal = packageRefusal();
		if (refusal) return refusal;
	}
	await maybeSettleOsUnlaunchedWitness();
	if (scoped) {
		const refusal = packageRefusal();
		if (refusal) return refusal;
	}
	if (osSettlementPersistence.pending)
		return { started: false, reason: "busy" };
	if (
		state.phase === "idle" &&
		state.failureReason === "booted_version_unknown"
	)
		return { started: false, reason: "booted_version_unknown" };
	if (input?.scope === "kernel" || (!scoped && state.phase === "idle")) {
		if (deps.isStreamLive()) return { started: false, reason: "stream_active" };
		return (await kernelRuntime.install(true))
			? { started: true }
			: { started: false, reason: "not_available" };
	}
	if (state.phase === "os-available") {
		if (deps.isStreamLive()) return { started: false, reason: "stream_active" };
		const capabilities = await deps.loadCapabilities();
		if (
			capabilities.mode !== "capable" ||
			!capabilities.features.includes("rauc-verity-streaming")
		)
			return { started: false, reason: "not_available" };
		const refusal = await maybeStartOsStage(true);
		return ["os-staging", "os-staged", "os-activation-armed"].includes(
			getOrchestratorState().phase,
		)
			? { started: true }
			: { started: false, reason: refusal ?? "not_available" };
	}
	if (packageInstallStarting) return { started: false, reason: "busy" };
	if (!canStartManualInstall(state.phase, "packages")) {
		return {
			started: false,
			reason: PACKAGE_PIPELINE_BUSY_PHASES.includes(state.phase)
				? "busy"
				: "not_available",
		};
	}
	// Starting-stream window: root AGENTS.md D8 Known gaps (f).
	if (deps.isStreamLive()) return { started: false, reason: "stream_active" };
	if (state.phase === "available")
		dispatch({ type: "AWAIT_IDLE_FOR_INSTALL", now: deps.now() });
	const launch = await maybeStartPackageInstall({
		bypassIdle: true,
		...(scoped ? { isCurrent: () => packageRefusal() === undefined } : {}),
	});
	if (launch?.started) return { started: true };
	if (scoped) {
		const refusal = packageRefusal();
		if (refusal) return refusal;
	}
	const reason = launch?.reason;
	switch (reason) {
		case "streaming":
			return { started: false, reason: "stream_active" };
		case "check_unavailable":
			return { started: false, reason: "not_available" };
		case "already_updating":
		case "updates_disabled":
		case "repair_pending":
		case undefined:
			return { started: false, reason: "busy" };
		default: {
			const unreachable: never = reason;
			return unreachable;
		}
	}
}

export function allowCellularOnce(id: string): void {
	startupReadiness.assertReady(!osSettlementPersistence.pending);
	dispatch({ type: "CELLULAR_OVERRIDE_GRANTED", now: deps.now(), id });
}

// ─── stream-start admission (Todo 37) ──────────────────────────────────────
//
// Cached download progress can lag dpkg; interrupting dpkg risks a half-installed
// package. Keep the fresh read and probe ahead of the stop. See "D8
// stream/update admission: what it does NOT cover" under Known gaps in the
// root AGENTS.md and docs/DEVICE-UPDATES.md's D8 section. Preserve the
// single-unit/flock design and exact ExecStart identity.
export type StreamStartUpdateAdmission =
	| { readonly allowed: true }
	| {
			readonly allowed: false;
			readonly reason: "update_in_progress";
			readonly phase: OrchestratorPhase;
			readonly percent: number;
			readonly etaSeconds: number;
	  };

const COMMIT_STAGE_REFUSAL: StreamStartUpdateAdmission = {
	allowed: false,
	reason: "update_in_progress",
	phase: "committing",
	percent: 0,
	etaSeconds: 0,
};

async function commitStageRunning(): Promise<boolean> {
	try {
		return await deps.isCommitStageRunning();
	} catch (error) {
		logger.warn(
			"update-orchestrator: commit-stage probe failed; refusing the stream start rather than stopping the install",
			{ error },
		);
		return true;
	}
}

export async function admitAndPrepareStreamStart(): Promise<StreamStartUpdateAdmission> {
	if (isDisruptiveActionPending()) return COMMIT_STAGE_REFUSAL;
	if (!recoveryPersistenceValid) startupReadiness.assertReady(false);
	if (publishingIntentPending(deps.osAttemptIntentStore))
		await awaitPublishingIntentForStream({
			...(deps.osAttemptIntentStore
				? { store: deps.osAttemptIntentStore }
				: {}),
			recover: maybeSettleOsUnlaunchedWitness,
			readJob: deps.readOsStageJob ?? readOsStageJob,
		});
	if (pendingPackageSuccess.pending) return COMMIT_STAGE_REFUSAL;
	if (isDisruptiveActionPending()) return COMMIT_STAGE_REFUSAL;
	const cached = admitStreamStart(state);
	if (!cached.allowed) return cached;

	const action = onStreamStart(state);
	if (state.phase === "kernel-downloading") {
		kernelRuntime.cancelDownload();
		return { allowed: true };
	}
	if (action === "none" || action === "continue-local") {
		return { allowed: true };
	}

	if (state.phase === "downloading") {
		const freshWire = deps.getPackageInstallWireState();
		packageHoldAttempt ??= packageDownloadAttempt(freshWire);
		const interruption = packageHoldAttempt;
		if (freshWire.kind === "installing" || freshWire.kind === "success") {
			dispatch({ type: "COMMIT_PHASE_ENTERED", now: deps.now() });
			const refreshed = admitStreamStart(state);
			if (!refreshed.allowed) return refreshed;
			return COMMIT_STAGE_REFUSAL;
		}
		if (await commitStageRunning()) {
			// Probe-only: refuse, but dispatch nothing. A running second stage
			// or a thrown probe is not proof that dpkg ran, and latching
			// `committing` here would turn a later pre-dpkg failure into a
			// quarantining COMMIT_FAILED. The next start probes again.
			return COMMIT_STAGE_REFUSAL;
		}
		if (pendingPackageSuccess.pending) return COMMIT_STAGE_REFUSAL;
		await deps.stopPackageInstallUnit();
		if (pendingPackageSuccess.pending) return COMMIT_STAGE_REFUSAL;
		dispatch({ type: "DOWNLOAD_ABORTED_FOR_STREAM", now: deps.now() });
		// The notice is informational. Restart-safe dedup, rehydration and acknowledgement
		// are guaranteed for every intent that reached the ledger. If the backend dies
		// in the window after the transition and before the ledger commit, that one
		// notice is lost; the update itself is already safely back in the offer state
		// and is re-offered by the normal rules. Accepted best-effort window, not exactly-once delivery.
		if (getOrchestratorState().phase === "available")
			(deps.downloadNotices ?? downloadPausedNotices()).interrupted(
				interruption,
			);
		return { allowed: true };
	}

	if (state.phase === "os-staging") {
		const recovery = state.osStageRecovery;
		const interruption = recovery?.activeAttemptId
			? {
					id: `os:${recovery.activeAttemptId}`,
					candidate: holdCandidateKey(recovery.candidateKey),
				}
			: undefined;
		// RAUC targets the inactive slot, unlike apt's live-root transaction.
		// Leave os-staging BEFORE the kill: the SIGTERM fails the in-flight
		// install at once, and its catch must see the abort, not a failure.
		activeOsStage?.controller.abort();
		dispatch({ type: "OS_STAGING_ABORTED_FOR_STREAM", now: deps.now() });
		const interruptedForStream =
			getOrchestratorState().phase === "os-available";
		raucStreamAbortInProcess = true;
		try {
			await deps.killAndRestartRaucForStream();
		} finally {
			raucStreamAbortInProcess = false;
			// The notice is informational. Restart-safe dedup, rehydration and acknowledgement
			// are guaranteed for every intent that reached the ledger. If the backend dies
			// in the window after the transition and before the ledger commit, that one
			// notice is lost; the update itself is already safely back in the offer state
			// and is re-offered by the normal rules. Accepted best-effort window, not exactly-once delivery.
			if (interruption && interruptedForStream)
				(deps.downloadNotices ?? downloadPausedNotices()).interrupted(
					interruption,
				);
		}
		return { allowed: true };
	}

	return { allowed: true };
}

// ─── package check cycle ───────────────────────────────────────────────────

async function runPackageCheckCycle(): Promise<void> {
	if (osSettlementPersistence.pending || !aptUpdatesEnabled()) return;
	const generation = ++packageCheckGeneration;
	packageCheckDeferral = null;
	const now = deps.now();
	dispatch({ type: "PACKAGE_CHECK_STARTED", now });
	const error =
		(await readCapabilityRegime()) !== null
			? await deps.runPackageCheck()
			: "discovery_failed";
	const outcomeNow = deps.now();
	if (error === null) {
		const wire = deps.getPackageInstallWireState();
		const capableDiscovery = isAptAllDiscovery();
		const actionableCount =
			wire.kind === "available" ? (wire.actionable_count ?? 0) : 0;
		const packageRows =
			wire.kind === "available"
				? wire.packages?.map(
						(item) => `${item.name}=${item.version ?? "unknown"}`,
					)
				: undefined;
		if (wire.kind === "available") {
			await deps.quarantine.reconcileCandidates(
				wire.packages?.flatMap((item) =>
					item.version ? [{ name: item.name, version: item.version }] : [],
				) ?? [],
			);
		}
		if (
			!capableDiscovery ||
			!actionableCount ||
			!packageRows ||
			!retainedNotice?.(packageRows)
		)
			retainedNotice = undefined;
		if (wire.kind === "available" && actionableCount > 0 && !retainedNotice) {
			const id = packageRows?.sort().join(",") ?? wire.identity.version;
			notifyUpdate({
				kind: "updates-available",
				id:
					capableDiscovery && packageRows
						? scheduledPackageNoticeIdentity(id)
						: id,
			});
		}
		const nextAttemptAt =
			outcomeNow +
			computeNextCheckDelayMs({
				outcome: "success",
				consecutiveFailuresAfter: 0,
				rateLimited: false,
				kind: "packages",
				randomUnit: deps.random(),
			});
		dispatch(
			actionableCount > 0
				? {
						type: "CHECK_SUCCEEDED_PACKAGES",
						now: outcomeNow,
						nextAttemptAt,
					}
				: {
						type: "CHECK_SUCCEEDED_NONE",
						now: outcomeNow,
						kind: "packages",
						nextAttemptAt,
					},
		);
		await kernelRuntime.check();
		if (capableDiscovery)
			await retireFulfilledPackageNotices(
				packageRows ?? [],
				// Even a newer check whose announcement was deduped supersedes this proof.
				() => generation === packageCheckGeneration,
			);
		return;
	}
	if (error === "first_party_held_back" || error === "removals_required")
		retainedNotice = capturePendingPackageNotices();
	const rateLimited =
		error === "captive_portal" ? false : isRateLimitedError(error);
	const consecutiveFailuresAfter = state.packageCheck.consecutiveFailures + 1;
	const nextAttemptAt =
		outcomeNow +
		computeNextCheckDelayMs({
			outcome: "failure",
			consecutiveFailuresAfter,
			rateLimited,
			kind: "packages",
			randomUnit: deps.random(),
		});
	dispatch({
		type: "CHECK_FAILED",
		now: outcomeNow,
		kind: "packages",
		rateLimited,
		reason:
			typeof error === "string"
				? error
				: String((error as Error)?.message ?? error),
		nextAttemptAt,
	});
	notifyUpdate({
		kind: "refused",
		id: `packages:${String(error)}`,
		reason: String(error),
	});
}

// Best-effort mirror-status detection affects cadence, not the update verdict.
function isRateLimitedError(error: SoftwareUpdateError): boolean {
	if (
		error === true ||
		error === "captive_portal" ||
		error === "repos_unreachable"
	)
		return false;
	const message =
		typeof error === "string"
			? error
			: ((error as Error)?.message ?? String(error));
	return /\b(429|5\d\d)\b/.test(message);
}

// ─── package install (awaiting-idle -> downloading -> committing) ─────────

async function readCapabilityRegime(): Promise<UpdateCapabilities | null> {
	try {
		return await deps.loadCapabilities();
	} catch (error) {
		if (!(error instanceof UpdateCapabilityReadError)) throw error;
		notifyUpdate({
			kind: "refused",
			id: "package-capabilities",
			reason: error.reason,
		});
		return null;
	}
}

function releasePackageOffer(): void {
	const attempt = packageHoldAttempt;
	try {
		dispatch({ type: "PACKAGE_PREFLIGHT_REFUSED", now: deps.now() });
	} catch (error) {
		// Dispatch adopted the offer before the write. Connected clients
		// need the same phase as a reconnect to keep Retry tracked.
		if (
			packageHoldAttempt === attempt &&
			state.phase === "available" &&
			!osSettlementPersistence.pending &&
			!pendingPackageSuccess.pending
		)
			publishWireState();
		logger.warn("update-orchestrator: preflight refusal persistence failed", {
			error,
		});
	}
}

async function maybeStartPackageInstall(opts: {
	readonly bypassIdle: boolean;
	readonly isCurrent?: () => boolean;
}): Promise<UpdateStartOutcome | undefined> {
	if (state.phase !== "awaiting-idle") return;
	if (isDisruptiveActionPending())
		return { started: false, reason: "already_updating" };
	if (deps.isStreamLive()) return { started: false, reason: "streaming" };
	if ((await readCapabilityRegime()) === null)
		return { started: false, reason: "check_unavailable" };
	if (opts.isCurrent && !opts.isCurrent())
		return { started: false, reason: "check_unavailable" };
	if (!opts.bypassIdle) {
		const settings = await deps.loadSettings();
		const idle = await deps.isIdle(settings.schedule);
		if (!idle) return;
	}
	if (state.phase !== "awaiting-idle" || packageInstallStarting) return;
	packageInstallStarting = true;
	try {
		const available = deps.getPackageInstallWireState();
		if (available.kind === "available") {
			const plan =
				available.packages
					?.filter((item) => item.actionable)
					.map((item) => ({
						name: item.name,
						...(item.version ? { version: item.version } : {}),
					})) ?? available.identity.packages.map((name) => ({ name }));
			if (refuseUnsupportedPackagePlan(plan, releasePackageOffer))
				return { started: false, reason: "check_unavailable" };
			await deps.quarantine.savePending(plan);
		}
		if (opts.isCurrent && !opts.isCurrent()) {
			await deps.quarantine.clearPending();
			return { started: false, reason: "check_unavailable" };
		}
		const settings = await deps.loadSettings();
		if (opts.isCurrent && !opts.isCurrent()) {
			await deps.quarantine.clearPending();
			return { started: false, reason: "check_unavailable" };
		}
		const gate = decideCellularGate({
			onlyMeteredCandidateExists: await deps.onlyMeteredCandidateExists(),
			kind: "packages",
			stage: "install",
			allowPackagesOverCellular: settings.allowPackagesOverCellular,
			allowSystemOverCellular: settings.allowSystemOverCellular,
			cellularOverrideId: state.cellularOverrideId,
			candidateId: "",
		});
		if (
			!gate.allowed ||
			state.phase !== "awaiting-idle" ||
			(opts.isCurrent && !opts.isCurrent())
		) {
			await deps.quarantine.clearPending();
			return { started: false, reason: "updates_disabled" };
		}
		if (isDisruptiveActionPending())
			return { started: false, reason: "already_updating" };
		const attempt = packageDownloadAttempt(available);
		const ownsDownload = () =>
			packageHoldAttempt === attempt &&
			state.phase === "downloading" &&
			!pendingPackageSuccess.pending &&
			!osSettlementPersistence.pending;
		const result = deps.startPackageInstall({
			current: () =>
				ownsDownload() && !isDisruptiveActionPending() && !deps.isStreamLive(),
			savePending: (plan, current) =>
				deps.quarantine.savePending(plan, current),
			refused: () => {
				if (ownsDownload()) releasePackageOffer();
			},
		});
		if (!result.started) {
			await deps.quarantine.clearPending();
			return result; // stays awaiting-idle; retried next tick
		}
		const previousHold = packageHoldAttempt;
		packageHoldAttempt = attempt;
		dispatch({
			type: "INSTALL_UNIT_STARTED",
			now: deps.now(),
			packageAttempt: packageProvenance,
		});
		(deps.downloadNotices ?? downloadPausedNotices()).replacePackages(
			packageHoldAttempt.id,
		);
		(deps.downloadNotices ?? downloadPausedNotices()).withdraw(
			packageHoldAttempt.candidate,
			packageHoldAttempt.id,
		);
		if (previousHold && previousHold.candidate !== packageHoldAttempt.candidate)
			(deps.downloadNotices ?? downloadPausedNotices()).withdraw(
				previousHold.candidate,
				packageHoldAttempt.id,
			);
		return result;
	} finally {
		packageInstallStarting = false;
	}
}

async function pollPackageInstallProgress(): Promise<void> {
	if (state.phase !== "downloading" && state.phase !== "committing") return;
	const wire = deps.getPackageInstallWireState();
	const now = deps.now();
	if (wire.kind === "downloading") {
		if (state.phase === "committing") return; // never regress commit->download
		dispatch({
			type: "DOWNLOAD_PROGRESS",
			now,
			progress: progressFromWire(wire.progress),
		});
		return;
	}
	if (wire.kind === "installing") {
		if (state.phase === "downloading") {
			dispatch({ type: "COMMIT_PHASE_ENTERED", now });
		}
		dispatch({
			type: "COMMIT_PROGRESS",
			now,
			progress: progressFromWire(wire.progress),
		});
		return;
	}
	if (wire.kind === "success") {
		if (state.phase === "downloading")
			dispatch({ type: "COMMIT_PHASE_ENTERED", now });
		dispatch({ type: "COMMIT_SUCCEEDED", now });
		return;
	}
	if (wire.kind === "failed") {
		const failure = {
			now,
			reason: wire.reason,
			...(wire.failure_id === undefined ? {} : { failureId: wire.failure_id }),
		};
		if (state.phase === "downloading") {
			dispatch({ type: "DOWNLOAD_FAILED", ...failure });
		} else {
			const pending = await deps.quarantine.readPending();
			await deps.quarantine.recordPackageFailure(
				pending.flatMap((item) =>
					item.version ? [{ name: item.name, version: item.version }] : [],
				),
				String(state.enteredAt),
				wire.reason,
			);
			await deps.quarantine.clearPending();
			dispatch({ type: "COMMIT_FAILED", ...failure });
			notifyUpdate({
				kind: "refused",
				id: `commit:${state.enteredAt}`,
				reason: wire.reason,
			});
		}
	}
}

// ─── slot-sync (sync-eligible -> syncing -> synced) ────────────────────────

// The phase alone does not show an OS update waiting in the spare slot: it can
// be armed or installed outside this state. The marker is the image's record;
// the rest is RAUC's. Only evidence that the slot is free allows a copy.
async function judgeSpareInstall(): Promise<SlotSyncGate> {
	const install = await deps.readSpareInstall();
	switch (install) {
		case "unknown":
			return { allowed: false, reason: "slot-identity-unknown" };
		case "pending":
			return { allowed: false, reason: "os-install-pending" };
		case "none":
		case "incomplete":
			return (await deps.readActivationArmed())
				? { allowed: false, reason: "os-install-pending" }
				: { allowed: true };
		// A marker left behind by a finished activation is stale.
		case "consumed":
			return { allowed: true };
		default: {
			const unreachable: never = install;
			return unreachable;
		}
	}
}

async function checkSlotSyncGate(repair = false): Promise<SlotSyncGate> {
	const gate = await judgeSlotSyncGate();
	// After a failed copy, "already synced" is only the receipt of an older one.
	const wanted = gate.allowed || (repair && gate.reason === "already-synced");
	return wanted ? judgeSpareInstall() : gate;
}

async function judgeSlotSyncGate(): Promise<SlotSyncGate> {
	const generation = stateGeneration;
	const capabilities = await deps.loadCapabilities();
	// On a legacy image the capability refusal is already decisive; do not
	// probe paths that image never installed on every idle scheduling tick.
	const evidence: SlotSyncEvidence =
		capabilities.mode === "capable" &&
		capabilities.features.includes("slot-sync")
			? await deps.readSlotSyncEvidence()
			: {
					healthyState: null,
					bootId: "",
					statusSha256: "",
					buildId: "",
					receiptStateSha256: null,
					receiptTarget: "not-other",
					receiptTargetSlot: null,
				};
	const preliminary = slotSyncGate({
		...evidence,
		capabilities,
		phase: state.phase,
		mirrorTarget: "undecidable",
	});
	if (
		preliminary.allowed ||
		preliminary.reason !== "slot-identity-unknown" ||
		!receiptConfirmsMirror(evidence)
	)
		return preliminary;
	const mirrorTarget = await slotSyncTargetCache.read(evidence, deps);
	if (stateGeneration !== generation)
		return { allowed: false, reason: "update-busy" } as const;
	return slotSyncGate({
		...evidence,
		capabilities,
		phase: state.phase,
		mirrorTarget,
	});
}

// The gate runs on every tick and this skip never resolves on its own, so a
// debug line would leave a mirror that never runs invisible on a device.
function noteSlotIdentityGate(gate: SlotSyncGate): void {
	const unknown = !gate.allowed && gate.reason === "slot-identity-unknown";
	if (unknown && !slotIdentityUnknownWarned)
		logger.warn(
			"update-orchestrator: slot-sync skipped, receipt slot identity unknown or target health unproven",
			{ reason: "slot-identity-unknown" },
		);
	slotIdentityUnknownWarned = unknown;
}

async function maybeFindSlotSyncCandidate(): Promise<void> {
	if (state.phase !== "idle") return;
	if (deps.now() < (state.slotSync?.nextAttemptAt ?? 0)) return;
	try {
		const gate = await checkSlotSyncGate();
		noteSlotIdentityGate(gate);
		if (gate.allowed && state.phase === "idle")
			dispatch({ type: "SYNC_ELIGIBILITY_CONFIRMED", now: deps.now() });
	} catch (error) {
		logger.warn("update-orchestrator: slot-sync eligibility read deferred", {
			error,
		});
	}
}

// A failed mirror leaves the spare slot unbootable. The phase stays `failed`
// until the next copy starts, because `failed` admits no check or install:
// nothing may change the only good system, or wait in front of its repair.
function mirrorRepairOwed(): boolean {
	return recoveryPersistenceValid && copyFailureRecorded();
}

function copyFailureRecorded(): boolean {
	return state.phase === "failed" && isRecordedSyncFailure(state.failureReason);
}

// A receipt that existed before a copy failed can never clear that failure. Its
// date cannot tell, because the clock can be set back, so both ways out of a
// recorded copy failure, ordinary recovery and a repair, first pass here. The
// old receipt is removed, with a note on disk of the failure it was removed for.
// A receipt found beside that note is from a later copy, one started by hand
// included, also after a restart. Until this succeeds, neither way is open.
async function receiptBeforeFailureGone(): Promise<boolean> {
	const failedAt = state.enteredAt;
	try {
		if ((await deps.readReceiptRetiredFor()) !== failedAt)
			await deps.retireSyncReceipt(failedAt);
		return true;
	} catch (error) {
		logger.warn(
			"update-orchestrator: failed copy stays failed, its old receipt cannot be removed",
			{ error },
		);
		return false;
	}
}

// `manual` is the operator pressing Check: it skips the wait and may also retry
// a run that reported its own failure. No safety check is skipped.
async function maybeStartSlotSync(manual = false): Promise<void> {
	const { phase } = state;
	const repair =
		mirrorRepairOwed() && (manual || isInterruptedSync(state.failureReason));
	if (phase !== "sync-eligible" && !repair) return;
	if (!manual && deps.now() < (state.slotSync?.nextAttemptAt ?? 0)) {
		dispatch({ type: "SYNC_SKIPPED", now: deps.now() });
		return;
	}
	try {
		// The failure is already saved, so its systemd record may go. Only the
		// operator clears it; a running or unreadable unit is never restarted.
		if (repair && manual) await deps.resetSlotSyncFailure();
		if (repair && !syncUnitClean(await deps.inspectSlotSync())) return;
		const gate = await checkSlotSyncGate(repair);
		noteSlotIdentityGate(gate);
		if (state.phase !== phase) return;
		if (!gate.allowed) {
			logger.debug("update-orchestrator: slot-sync preflight skipped", {
				reason: gate.reason,
			});
			dispatch({ type: "SYNC_SKIPPED", now: deps.now() });
			return;
		}
		if (repair && !(await receiptBeforeFailureGone())) return;
		if (state.phase !== phase) return;
	} catch (error) {
		logger.warn("update-orchestrator: slot-sync preflight deferred", { error });
		dispatch({ type: "SYNC_SKIPPED", now: deps.now() });
		return;
	}
	if (isDisruptiveActionPending()) return;
	if (repair)
		logger.warn("update-orchestrator: copying to the spare slot again", {
			reason: state.failureReason,
			manual,
		});
	dispatch({ type: "SYNC_STARTED", now: deps.now() });
	try {
		await deps.startSlotSync();
	} catch (error) {
		// A lost reply does not say whether systemd queued the job. The poll reads
		// the unit, and a run that never happened is retried as interrupted.
		logger.warn("update-orchestrator: slot-sync start unconfirmed", { error });
	}
}

async function settleSlotSyncSucceeded(now: number): Promise<void> {
	dispatch({ type: "SYNC_SUCCEEDED", now });
	// The mirror is already committed. Each cleanup is independent and cannot
	// change its verdict; a later tick sees synced, never a second cleanup.
	const cleanups: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
		["apt archives", deps.cleanSlotSyncArchives],
		["RAUC downloads", deps.removeRaucDownloads],
		["quarantine", () => deps.dropSupersededQuarantine(deps.quarantine)],
		["slot status", deps.refreshSlots],
	];
	for (const [name, cleanup] of cleanups) {
		try {
			const result = await cleanup();
			if (result === false)
				logger.warn("update-orchestrator: slot-sync cleanup failed", {
					name,
				});
		} catch (error) {
			logger.warn("update-orchestrator: slot-sync cleanup failed", {
				name,
				error,
			});
		}
	}
	notifyUpdate({ kind: "slots-current", id: String(now) });
}

function noteSlotSyncUndecided(reason: string, error?: unknown): void {
	if (slotSyncUndecidedReason === reason) return;
	slotSyncUndecidedReason = reason;
	logger.warn("update-orchestrator: slot-sync verdict deferred", {
		reason,
		error,
	});
}

// Two clean unit reads and a matching receipt cannot tell a finished run from
// one whose power was cut between the receipt and `mark-good other`: after the
// reboot the unit reads as never run. Only RAUC says whether the target slot
// was confirmed, so success waits for it and an unreadable answer is no answer.
async function settleIfMirrorTargetGood(
	evidence: SlotSyncEvidence,
	now: number,
): Promise<void> {
	let slots: readonly RootSlotStatus[];
	try {
		slots = await deps.readRootSlots();
	} catch (error) {
		noteSlotSyncUndecided("rauc-unreadable", error);
		return;
	}
	const verdict = judgeMirrorTarget(slots, evidence.receiptTargetSlot);
	switch (verdict) {
		case "good":
			slotSyncUndecidedReason = null;
			await settleSlotSyncSucceeded(now);
			return;
		case "bad":
			slotSyncUndecidedReason = null;
			await failIncompleteUnlessRerunning(now);
			return;
		// RAUC shows the receipt is not this boot's other slot: it is not
		// evidence for this run, whatever the healthy record said.
		case "not-target":
			slotSyncUndecidedReason = null;
			await concludeWithoutMatchingReceipt(now, evidence);
			return;
		case "undecidable":
			noteSlotSyncUndecided(verdict);
			return;
		default: {
			const unreachable: never = verdict;
			return unreachable;
		}
	}
}

// A target read bad right after two clean probes is an interrupted mark-good,
// unless a new run of the unit (which un-marks its target while copying) began
// in between.
async function failIncompleteUnlessRerunning(now: number): Promise<void> {
	const recheck = await deps.inspectSlotSync();
	switch (recheck.kind) {
		case "running":
			return;
		case "refused":
		case "failed":
			await failSlotSyncFromUnit(recheck, now);
			return;
		case "absent":
		case "succeeded":
		case "inactive-clean":
			dispatch({ type: "SYNC_FAILED", now, reason: "slot-sync-incomplete" });
			return;
		default: {
			const unreachable: never = recheck;
			return unreachable;
		}
	}
}

async function failSlotSyncFromUnit(
	probe: Extract<SlotSyncProbeState, { kind: "refused" | "failed" }>,
	now: number,
): Promise<void> {
	// Persist the verdict before clearing systemd's failure record: once the
	// record is gone the unit reads inactive-clean, and a matching receipt
	// (published before mark-good) would turn a restart into a false success.
	if (probe.kind === "refused") {
		dispatch({
			type: "SYNC_REFUSED",
			now,
			retryAt: now + slotSyncRetryDelayMs(state.slotSync),
		});
	} else {
		dispatch({
			type: "SYNC_FAILED",
			now,
			reason: `slot-sync failed (exit ${probe.exitCode})`,
		});
	}
	await deps.resetSlotSyncFailure().catch((error) => {
		logger.warn("update-orchestrator: slot-sync reset-failed cleanup failed", {
			error,
		});
	});
}

/**
 * How long an unloaded or unreadable unit without this run's receipt is read
 * as a job still queued rather than a mirror that vanished. The unit has
 * Requires=/After= ceralive-healthcheck.service, but on the shipped image the
 * gate only dispatches after that healthcheck wrote this boot's healthy record
 * as its last step, the healthcheck is RemainAfterExit=yes, and a re-run is a
 * boot-id no-op (image `mkosi/runtime/ceralive-healthcheck.sh` l.444-456 and
 * l.474-476 at 36d8131), so the queue behind it lasts milliseconds. 90 s
 * (the healthcheck's own 60 s + 5 s budget with margin, 30 polls at
 * ACTIVE_TICK_MS) is a defensive bound for any delayed start job, not a
 * measured wait.
 */
export const SLOT_SYNC_QUEUED_START_GRACE_MS = 90_000;

function withinQueuedStartGrace(now: number): boolean {
	const elapsed = now - state.enteredAt;
	// A clock that stepped behind the start bounds nothing: fail closed.
	return elapsed >= 0 && elapsed < SLOT_SYNC_QUEUED_START_GRACE_MS;
}

async function readSlotSyncEvidenceOrNull(): Promise<SlotSyncEvidence | null> {
	try {
		return await deps.readSlotSyncEvidence();
	} catch (error) {
		logger.warn("update-orchestrator: slot-sync receipt unreadable", {
			error,
		});
		return null;
	}
}

// The poll, unlike the gate, may read the PREVIOUS boot's healthy record: after
// a reboot the new boot's healthcheck rewrites it only once the backend is up.
// A receipt for this dpkg state whose slot identity is therefore unknown stays
// a candidate, because RAUC is read before any success and names this boot's
// booted and inactive slots itself.
function receiptMayConfirmMirror(
	evidence: SlotSyncEvidence | null,
): evidence is SlotSyncEvidence {
	return (
		evidence !== null &&
		evidence.receiptStateSha256 === evidence.statusSha256 &&
		evidence.receiptTarget !== "not-other"
	);
}

function sameReceipt(a: SlotSyncEvidence, b: SlotSyncEvidence): boolean {
	return (
		a.receiptStateSha256 === b.receiptStateSha256 &&
		a.receiptTargetSlot === b.receiptTargetSlot
	);
}

// A terminal-clean unit without this run's receipt. Both reads may be older
// than the job, which can have started (or finished) while they ran, so the
// failure is only concluded from a re-probe and a receipt read after it.
// `rejected` is a receipt RAUC already showed is not this boot's other slot:
// reading the same one again must not defer the verdict forever.
async function concludeWithoutMatchingReceipt(
	now: number,
	rejected?: SlotSyncEvidence,
): Promise<void> {
	if (withinQueuedStartGrace(now)) return;
	const recheck = await deps.inspectSlotSync();
	switch (recheck.kind) {
		case "running":
			return;
		case "refused":
		case "failed":
			await failSlotSyncFromUnit(recheck, now);
			return;
		case "absent":
			dispatch({ type: "SYNC_FAILED", now, reason: "slot-sync-unit-absent" });
			return;
		case "succeeded":
		case "inactive-clean":
			break;
		default: {
			const unreachable: never = recheck;
			return unreachable;
		}
	}
	// A receipt that matches now is judged by the next poll, which re-probes
	// after reading it; a retained exit 0 keeps waiting as before.
	const fresh = await readSlotSyncEvidenceOrNull();
	if (
		receiptMayConfirmMirror(fresh) &&
		!(rejected !== undefined && sameReceipt(fresh, rejected))
	)
		return;
	if (recheck.kind === "succeeded") return;
	dispatch({ type: "SYNC_FAILED", now, reason: "slot-sync-unit-absent" });
}

// Each await below is a point where the process may die (nothing is persisted
// until a verdict) or where a read may still describe the PREVIOUS run.
// A Type=oneshot unit without RemainAfterExit reads inactive/dead once
// finished, and systemd 257 unloads it within about a second, resetting
// ExecMainCode, so a success reads "succeeded" or "inactive-clean". Either can
// also be the previous run's record while --no-block's job is still queued,
// which is why an unloaded or unreadable unit without this run's receipt is
// only failed after SLOT_SYNC_QUEUED_START_GRACE_MS and a fresh re-probe.
// The receipt for THIS dpkg state and the current other slot ties the verdict
// to this run, but the unit publishes it before its last step (mark-good), so
// it proves only that the run got that far: a fresh probe taken after the
// receipt must again read finished-and-clean. An unreadable probe ("absent")
// never consults the receipt.
async function pollSlotSync(): Promise<void> {
	if (state.phase !== "syncing") return;
	const probe = await deps.inspectSlotSync();
	const now = deps.now();
	switch (probe.kind) {
		case "running":
			return;
		case "refused":
		case "failed":
			await failSlotSyncFromUnit(probe, now);
			return;
		case "absent":
			if (withinQueuedStartGrace(now)) return;
			dispatch({ type: "SYNC_FAILED", now, reason: "slot-sync-unit-absent" });
			return;
		case "succeeded":
		case "inactive-clean":
			break;
		default: {
			const unreachable: never = probe;
			return unreachable;
		}
	}
	const evidence = await readSlotSyncEvidenceOrNull();
	if (!receiptMayConfirmMirror(evidence)) {
		// A retained exit 0 can be the previous run's while this one is queued.
		if (probe.kind === "succeeded") return;
		await concludeWithoutMatchingReceipt(now);
		return;
	}
	const confirmation = await deps.inspectSlotSync();
	switch (confirmation.kind) {
		case "running":
			return;
		case "refused":
		case "failed":
			await failSlotSyncFromUnit(confirmation, now);
			return;
		// One unreadable read right after a clean one is more likely a
		// transient `systemctl show` failure than a vanished unit. A later
		// poll's first probe still fails a persistent `absent` once the
		// queued-start grace has passed, so waiting never hides a real one.
		case "absent":
			return;
		case "succeeded":
		case "inactive-clean":
			await settleIfMirrorTargetGood(evidence, now);
			return;
		default: {
			const unreachable: never = confirmation;
			return unreachable;
		}
	}
}

const OS_FORCE_ACTIVATION_MS = 7 * 24 * 60 * 60_000;

// os-available is entered before a stream abort finishes restarting RAUC and
// before the aborted stage settles; a new stage in that window would race
// both, and the old stage's catch would fail the new one.
function osStageBlocked(): boolean {
	return (
		kernelRuntime.busy() ||
		isDisruptiveActionPending() ||
		osSettlementPersistence.pending ||
		state.phase !== "os-available" ||
		deps.isStreamLive() ||
		currentLifecycleHolder() === "streaming" ||
		osStageInProcess ||
		raucStreamAbortInProcess
	);
}

async function maybeStartOsStage(
	bypassIdle: boolean,
): Promise<"busy" | undefined> {
	if (osSettlementPersistence.pending) return "busy";
	if (osStageBlocked()) return "busy";
	if (!osCandidate) {
		await runOsCheckAfterCellularGate(await deps.loadSettings());
		if (state.phase !== "os-available" || !osCandidate) return;
	}
	const candidate = osCandidate;
	const candidateKey = osStageCandidateKey(candidate);
	const recovery = state.osStageRecovery;
	const permission = osStagePermission(
		recovery,
		candidateKey,
		deps.now(),
		bypassIdle,
	);
	if (permission === "wait" || permission === "paused") return;
	const capabilities = await deps.loadCapabilities();
	if (
		capabilities.mode !== "capable" ||
		!capabilities.features.includes("rauc-verity-streaming")
	)
		return;
	const readConsent = createSystemCellularConsentRead(deps.loadSettings);
	const settings = await deps.loadSettings();
	if (
		!bypassIdle &&
		(!settings.systemAuto || !(await deps.isIdle(settings.schedule)))
	)
		return;
	// A due automatic restage first re-admits the signed candidate; the round
	// itself starts on a later tick from the refreshed offer.
	if (permission === "retry" && !bypassIdle && osRetryNeedsReadmission()) {
		await runOsCheckAfterCellularGate(settings);
		return;
	}
	const onlyMetered = await deps.onlyMeteredCandidateExists();
	if (deps.isOsStageReady && !(await deps.isOsStageReady())) return;
	await using controlLease = await acquireRuntimeOsStageControl();
	if (!controlLease.held()) return;
	const persisted = await (deps.readPersistedState ?? loadOrchestratorState)();
	if (
		!sameOsRecoveryIdentity(state, persisted) &&
		!(persisted === null && !state.osStageRecovery)
	)
		return;
	const consent = await readConsent();
	// Every await above can let a manual install, a stream abort or a new
	// check run; the entry fences are only true again if re-read here, and
	// nothing may await between this re-read and taking the stage.
	if (osStageBlocked()) return "busy";
	if (
		!controlLease.held() ||
		osCandidate !== candidate ||
		state.osStageRecovery !== recovery
	)
		return;
	const gate = decideCellularGate({
		onlyMeteredCandidateExists: onlyMetered,
		kind: "os",
		stage: "install",
		allowPackagesOverCellular: settings.allowPackagesOverCellular,
		allowSystemOverCellular: consent(),
		cellularOverrideId: state.cellularOverrideId,
		candidateId: candidate.version,
	});
	if (!gate.allowed) {
		if (gate.needsOverride) {
			pendingCellularApproval = {
				id: candidate.version,
				sizeBytes: candidate.bundle.size,
			};
			notifyUpdate({
				kind: "cellular-approval",
				id: candidate.version,
				size: String(candidate.bundle.size),
			});
		}
		return;
	}
	pendingCellularApproval = undefined;
	const manifest = candidate;
	// The new attempt replaces the persisted identity, so no earlier witness can
	// match again; a leftover one would only block the guard's next write.
	const staleWitness = (
		deps.readOsUnlaunchedWitness ?? readOsUnlaunchedWitness
	)();
	if (staleWitness)
		(deps.consumeOsUnlaunchedWitness ?? consumeOsUnlaunchedWitness)(
			staleWitness.attemptId,
		);
	const token = {
		attemptId: deps.newOsAttemptId(),
		controller: new AbortController(),
	};
	const attemptId = token.attemptId;
	activeOsStage = token;
	const approvedOnce = state.cellularOverrideId === candidate.version;
	const control: OsStageControl = {
		controlLease,
		attemptId: token.attemptId,
		signal: token.controller.signal,
		cellularApproved: approvedOnce || consent(),
		readCellularApproval: async () => {
			const current = await readConsent();
			return () => approvedOnce || current();
		},
		canCommit: () =>
			activeOsStage === token &&
			getOrchestratorState().phase === "os-staging" &&
			state.osStageRecovery?.activeAttemptId === attemptId,
		commit: () => {
			if (
				token.controller.signal.aborted ||
				activeOsStage !== token ||
				getOrchestratorState().phase !== "os-staging" ||
				state.osStageRecovery?.activeAttemptId !== attemptId
			)
				throw new OsStageError("os_stage_cancelled_for_stream");
			dispatch({ type: "OS_STAGED", now: deps.now(), attemptId });
		},
	};
	osStageInProcess = true;
	scheduleNextTick();
	try {
		publishOsAttempt(
			{
				manifest,
				lease: controlLease,
				...(deps.osAttemptIntentStore
					? { intentStore: deps.osAttemptIntentStore }
					: {}),
				snapshot: () => state,
				dispatch,
				adopt: adoptState,
				persist: deps.persist,
			},
			{
				type: "OS_STAGING_STARTED",
				now: deps.now(),
				attempt: { candidateKey, attemptId },
			},
			osSettlementPersistence,
		);
		(deps.downloadNotices ?? downloadPausedNotices()).withdraw(
			holdCandidateKey(candidateKey),
			`os:${attemptId}`,
		);
		await deps.stageOs(
			manifest,
			(percent) => {
				if (
					activeOsStage === token &&
					!token.controller.signal.aborted &&
					state.phase === "os-staging" &&
					state.osStageRecovery?.activeAttemptId === attemptId
				)
					dispatch({
						type: "OS_STAGING_PROGRESS",
						now: deps.now(),
						progress: { percent, etaSeconds: 0 },
					});
			},
			control,
		);
		if (activeOsStage !== token || token.controller.signal.aborted) return;
		if (getOrchestratorState().phase === "os-staging")
			dispatch({ type: "OS_STAGED", now: deps.now() });
		if (getOrchestratorState().phase !== "os-staged") return;
		dispatch({ type: "OS_STAGE_SETTLED", now: deps.now(), attemptId });
		osCandidate = undefined;
		clearOsStageNotices(osStageNoticeId(candidateKey));
		notifyUpdate({
			kind: "os-staged",
			id: manifest.version,
			version: manifest.version,
		});
	} catch (error) {
		if (error instanceof OsAttemptPublicationError) {
			logger.warn(
				"update-orchestrator: pre-effect publication reverted; no OS stage launched",
				{ error },
			);
			return;
		}
		if (
			activeOsStage === token &&
			error instanceof OsStageError &&
			error.cause instanceof OsStageUnpublishedSuccessError &&
			state.osStageRecovery?.attemptId === attemptId &&
			state.osStageRecovery.candidateKey === candidateKey
		) {
			dispatch({
				type: "OS_STAGING_FAILED",
				now: deps.now(),
				reason: error.reason,
				recovery: { attemptId, mode: "unsafe", unpublishedSuccess: true },
			});
			replaceOsStageRecoveryNotice(state);
			return;
		}
		if (activeOsStage !== token || token.controller.signal.aborted) return;
		if (
			getOrchestratorState().phase === "os-staged" &&
			state.osStageRecovery?.activeAttemptId === attemptId
		) {
			// Publication is not safe release: even a non-unsafe late error cannot retry a receipt.
			settleOsStageFailure(
				isOsStageError(error) && error.mode === "unsafe"
					? error
					: new OsStageError("rauc_recovery_unproven", { cause: error }),
				manifest,
				attemptId,
			);
			return;
		}
		if (getOrchestratorState().phase !== "os-staging") return;
		settleOsStageFailure(error, manifest, attemptId);
	} finally {
		try {
			if (activeOsStage === token)
				await finishOsAttemptIntent(
					{ ...osRecoverySettlementPort(), lease: controlLease, attemptId },
					osSettlementPersistence,
					deps.osAttemptIntentStore,
				);
		} finally {
			if (activeOsStage === token) {
				activeOsStage = undefined;
				osStageInProcess = false;
				// Intent creation or retirement can fail without a phase change.
				if (osSettlementPersistence.pending) publishWireState();
			}
		}
	}
	return undefined;
}

// An automatic restage is preceded by a fresh signed check unless the offer
// was already re-admitted after the retry fell due.
function osRetryNeedsReadmission(): boolean {
	const retryAt = state.osStageRecovery?.nextRetryAt;
	if (retryAt === null || retryAt === undefined) return false;
	return (state.osCheck.lastSuccessAt ?? Number.NEGATIVE_INFINITY) < retryAt;
}

// Only exact pre-write admission markers invalidate an offer; typed OsStageError
// controls recovery. Other errors stay terminal; no staging error writes quarantine, which stays
// reserved for C1's activation-verification evidence.
function settleOsStageFailure(
	error: unknown,
	manifest: OsChannelManifest,
	attemptId: string,
): void {
	const now = deps.now();
	const kernelRefusal =
		error instanceof KernelUpdateError
			? error
			: isOsStageError(error) &&
					error.mode === "operator" &&
					error.reason === "rauc_install_failed" &&
					error.cause instanceof KernelUpdateError
				? error.cause
				: undefined;
	if (
		kernelRefusal &&
		["os_kernel_downgrade", "os_kernel_identity_unknown"].includes(
			kernelRefusal.reason,
		)
	) {
		dispatch({ type: "OS_STAGE_OFFER_INVALIDATED", now, attemptId });
		const refused = { ...state, failureReason: kernelRefusal.reason };
		deps.persist(refused);
		adoptState(refused);
		publishWireState();
		notifyUpdate({
			kind: "refused",
			id: `os:${manifest.version}`,
			reason: kernelRefusal.reason,
		});
		return;
	}
	const admissionError =
		error instanceof OsAgentError
			? error
			: isOsStageError(error) &&
					error.reason === "rauc_install_failed" &&
					error.mode === "operator" &&
					error.cause instanceof OsAgentError
				? error.cause
				: undefined;
	if (
		admissionError &&
		[
			"manifest_changed_before_stage",
			"expired",
			"serial_replayed",
			"version_quarantined",
			"downgrade_or_same",
		].includes(admissionError.reason)
	) {
		dispatch({ type: "OS_STAGE_OFFER_INVALIDATED", now, attemptId });
		osCandidate = undefined;
		pendingCellularApproval = undefined;
		clearOsStageNotices(osStageNoticeId(osStageCandidateKey(manifest)));
		return;
	}
	if (!isOsStageError(error)) {
		const reason = error instanceof Error ? error.message : "rauc_stage_failed";
		dispatch({ type: "OS_STAGING_FAILED", now, reason });
		clearOsStageNotices(osStageNoticeId(osStageCandidateKey(manifest)));
		notifyUpdate({ kind: "refused", id: `os:${manifest.version}`, reason });
		return;
	}
	if (!stageFailureContext(error)) recordStageFailure(error, "runner");
	logger.warn("update-orchestrator: OS staging attempt settled", {
		attemptId,
		reason: error.reason,
		mode: error.mode,
		diagnostics: readStageDiagnostics(error),
	});
	if (error.mode === "cancelled") {
		// A producer cancellation token alone does not establish a D8 admission cause.
		dispatch({ type: "OS_STAGING_ABORTED_FOR_STREAM", now });
		return;
	}
	dispatch({
		type: "OS_STAGING_FAILED",
		now,
		reason: error.reason,
		recovery: { attemptId, mode: error.mode },
	});
	replaceOsStageRecoveryNotice(state);
}

// An OS offer waiting for recovery or cellular approval must not stop packages.
async function maybeCheckPackagesWhileOsWaits(): Promise<void> {
	if (
		state.phase !== "os-available" ||
		(!state.osStageRecovery && !pendingCellularApproval)
	)
		return;
	const settings = await deps.loadSettings();
	if (state.phase !== "os-available") return;
	if (
		!scheduledCheckDue({
			now: deps.now(),
			clock: state.packageCheck,
			kind: "packages",
			settings,
		})
	)
		return;
	await runPackageCheckAfterCellularGate(settings);
}

async function reconcileOsActivation(): Promise<void> {
	if (isDisruptiveActionPending()) return;
	// OS_STAGED is published under the job lock; arming must wait for settlement.
	if (osStageInProcess) return;
	if (state.phase === "os-staged" && state.osStageRecovery?.activeAttemptId) {
		await settleInterruptedOsStage();
		return;
	}
	if (state.phase === "os-staged" && !(await updateAdmissionReady())) return;
	if (state.phase !== "os-staged" && state.phase !== "os-activation-armed")
		return;
	await using control = await acquireRuntimeOsStageControl();
	if (
		!control.held() ||
		isDisruptiveActionPending() ||
		osStageInProcess ||
		(state.phase !== "os-staged" && state.phase !== "os-activation-armed") ||
		state.osStageRecovery?.activeAttemptId
	)
		return;
	if (state.phase === "os-staged") {
		try {
			osActivationInFlight = true;
			try {
				await deps.armOs(false, control);
			} finally {
				osActivationInFlight = false;
			}
			if (!control.held()) return;
			dispatch({ type: "OS_ACTIVATION_ARMED", now: deps.now() });
		} catch (error) {
			logger.warn("update-orchestrator: activation arming deferred", { error });
		}
	}
	if (state.phase !== "os-activation-armed") return;
	const receipt = await deps.readOsReceipt();
	if (!receipt) return;
	const bootId = await deps.readBootId();
	if (receipt.bootId !== bootId) {
		if (!(await rebootFollowedActivation(receipt, bootId, control))) return;
		dispatch({ type: "OS_REBOOT_OBSERVED", now: deps.now() });
		await verifyOsBoot();
		return;
	}
	if (
		!osForceActivated &&
		deps.now() - receipt.stagedAt >= OS_FORCE_ACTIVATION_MS &&
		!deps.isStreamLive()
	) {
		if (!control.held()) return;
		const { getDisruptiveActionDecision } = await import(
			"../disruptive-action-runtime.ts"
		);
		if (
			!control.held() ||
			deps.isStreamLive() ||
			osForceActivated ||
			state.phase !== "os-activation-armed" ||
			!(deps.now() - receipt.stagedAt >= OS_FORCE_ACTIVATION_MS)
		)
			return;
		if (!getDisruptiveActionDecision().allowed) return;
		try {
			await withServiceReservation(
				() => {
					osActivationInFlight = true;
					return deps.armOs(true, control);
				},
				{
					unit: "ceralive-rauc-arm@now.service",
					decision: () =>
						getDisruptiveActionDecision({ powerAction: "reboot" }),
					shutdownAction: "reboot",
				},
			);
		} finally {
			osActivationInFlight = false;
		}
		if (!control.held()) return;
		osForceActivated = true;
		notifyUpdate({
			kind: "os-activation-requested",
			id: receipt.version,
			version: receipt.version,
		});
	}
}

// A new boot id alone does not mean the activation reboot happened: a crash,
// watchdog or power loss before the clean-shutdown hook ran `mark-active` boots
// the same slot again. Judging that boot against the staged version would
// quarantine a version that never booted and leave the arming in place.
async function rebootFollowedActivation(
	receipt: OsStageReceipt,
	bootId: string,
	control: OsStageControlLease,
): Promise<boolean> {
	if ((await deps.readBootedVersion()) === receipt.version) return true;
	let activation: StagedActivation;
	try {
		activation = await deps.readStagedActivation();
	} catch (error) {
		logger.warn("update-orchestrator: activation state unreadable", {
			error,
		});
		return false;
	}
	switch (activation) {
		case "consumed":
			return true;
		case "pending":
			logger.warn(
				"update-orchestrator: rebooted before the staged slot was activated; still armed",
				{ version: receipt.version },
			);
			try {
				if (!control.held()) return false;
				await deps.rebindOsReceipt(receipt, bootId);
			} catch (error) {
				logger.warn("update-orchestrator: staged receipt rebind deferred", {
					error,
				});
			}
			return false;
		case "unknown":
			logger.warn("update-orchestrator: activation state inconclusive");
			return false;
		default: {
			const unreachable: never = activation;
			return unreachable;
		}
	}
}

async function verifyOsBoot(): Promise<void> {
	if (state.phase !== "os-verifying") return;
	const receipt = await deps.readOsReceipt();
	if (!receipt) return;
	const booted = await deps.readBootedVersion();
	if (!booted) return; // no evidence to declare a rollback
	if (booted !== receipt.version) {
		await deps.quarantine.recordOsRollback(receipt.version, booted);
		notifyUpdate({
			kind: "os-rollback",
			id: receipt.version,
			version: receipt.version,
		});
		dispatchOsSettlement({
			type: "OS_ROLLBACK_DETECTED",
			now: deps.now(),
			reason: "os_version_mismatch",
		});
		return;
	}
	// Booting the staged version proves only that the bootloader tried the new
	// slot. A slot that fails its healthcheck boots again until its counter runs
	// out and the old slot comes back, so stay here until this boot's verdict is
	// in; the fallback boot then reaches the rollback branch above.
	if (!(await thisBootPassedHealthcheck())) return;
	dispatch({ type: "OS_VERIFIED", now: deps.now() });
	notifyUpdate({
		kind: "os-activated",
		id: receipt.version,
		version: receipt.version,
	});
}

async function maybeSettleRecordedOsRollback(): Promise<void> {
	if (
		!recoveryPersistenceValid ||
		state.phase !== "quarantined" ||
		state.failureReason !== "os_version_mismatch"
	)
		return;
	const generation = stateGeneration;
	let receipt: OsStageReceipt | undefined;
	try {
		receipt = await deps.readOsReceipt();
		if (
			!receipt ||
			!(await deps.quarantine.isOsVersionQuarantined(receipt.version))
		)
			return;
	} catch (error: unknown) {
		logger.warn(
			"update-orchestrator: rollback evidence unreadable, clearance deferred",
			{
				error: error instanceof Error ? error : String(error),
			},
		);
		return;
	}
	if (stateGeneration !== generation) return;
	notifyUpdate({
		kind: "os-rollback",
		id: receipt.version,
		version: receipt.version,
	});
	dispatchOsSettlement({ type: "OS_ROLLBACK_RECORDED", now: deps.now() });
}

// The healthcheck writes its record with the boot id only after a passing check
// and `mark-good`; a record from any earlier boot says nothing about this one.
async function thisBootPassedHealthcheck(): Promise<boolean> {
	try {
		const [healthy, bootId] = await Promise.all([
			deps.readHealthyState(),
			deps.readBootId(),
		]);
		return healthy !== null && healthy.boot_id === bootId;
	} catch (error) {
		logger.warn(
			"update-orchestrator: boot health unreadable, OS verification deferred",
			{ error },
		);
		return false;
	}
}

// ─── OS staging recovery after a restart or a manual check ─────────────────

// An attempt the backend did not survive is observed, never replayed. Once
// RAUC is idle nothing proves the outcome either way, so it settles unsafe.
// An unreadable probe throws and the tick retries it later.
async function settleInterruptedOsStage(): Promise<void> {
	const generation = stateGeneration;
	const phase = state.phase;
	const record = state.osStageRecovery;
	const attemptId = record?.activeAttemptId;
	if (await maybeSettleOsUnlaunchedWitness()) return;
	if (stateGeneration !== generation) return;
	await using settlement = await beginOsRecoverySettlement(
		osRecoverySettlementPort(),
	);
	const operation = await deps.inspectOsOperation();
	if (operation !== "idle") return;
	if (!(await deps.proveOsWriterQuiescent(settlement.lease))) return;
	if (!(await settlement.matches())) return;
	if (
		stateGeneration !== generation ||
		state.phase !== phase ||
		osStageInProcess ||
		state.osStageRecovery !== record ||
		state.osStageRecovery?.activeAttemptId !== attemptId
	)
		return;
	dispatchOsSettlement({
		type: "OS_STAGING_FAILED",
		now: deps.now(),
		reason: "os_stage_outcome_unknown_after_restart",
		...(attemptId ? { recovery: { attemptId, mode: "unsafe" as const } } : {}),
	});
	if (record && attemptId) replaceOsStageRecoveryNotice(state);
}

async function readOsStageSettlementEvidence(
	lease?: OsStageControlLease,
): Promise<OsStageSettlementEvidence | undefined> {
	return readRuntimeOsSettlementEvidence(deps, lease);
}

// The receipt of an already-running version blocks every settlement proof.
async function maybeRetireConsumedOsReceipt(): Promise<void> {
	if (!recoveryPersistenceValid) return;
	try {
		await retireConsumedStagedReceipt({
			snapshot: () => ({
				state,
				phase: state.phase,
				activeAttemptId: state.osStageRecovery?.activeAttemptId ?? null,
				generation: stateGeneration,
				producing: osStageInProcess || activeOsStage !== undefined,
			}),
			acquireControl: acquireRuntimeOsStageControl,
			readPersisted: deps.readPersistedState ?? loadOrchestratorState,
			readBootedImage:
				deps.readBootedImage ?? (() => readInstalledImage("booted")),
			readReceipt: deps.readOsReceiptEvidence ?? readStagedReceiptEvidence,
			acknowledge: deps.acknowledgeOsReceipt ?? acknowledgeRetiredReceipt,
			acknowledgementPending: deps.isReceiptAckPending ?? retiredReceiptPresent,
			readBootedVersion: () => deps.readBootedVersion(),
			readBootId: () => deps.readBootId(),
			readHealthyBootId: async () =>
				(await deps.readHealthyState())?.boot_id ?? null,
			readActivationArmed: deps.readActivationArmed,
			inspectOperation: deps.inspectOsOperation,
			retire: (receipt) =>
				(deps.retireOsReceipt ?? retireStagedReceipt)(receipt),
		});
	} catch (error) {
		if (!consumedReceiptWarned) {
			if (error instanceof ReceiptRetirementDurabilityError)
				logger.warn(
					"update-orchestrator: staged receipt retirement durability pending",
					{ renamed: error.renamed },
				);
			else
				logger.warn("update-orchestrator: consumed staged receipt kept", {
					error,
				});
		}
		consumedReceiptWarned = true;
	}
}

async function maybeSettleOsUnlaunchedWitness(): Promise<boolean> {
	if (
		!recoveryPersistenceValid ||
		osStageInProcess ||
		osSettlementPersistence.replayPending
	)
		return false;
	const restoredIntent = await recoverOsAttemptLifecycle(
		{
			...osRecoverySettlementPort(),
			...(deps.osAttemptIntentStore
				? { store: deps.osAttemptIntentStore }
				: {}),
			readJob: deps.readOsStageJob ?? readOsStageJob,
			readWitness: deps.readOsUnlaunchedWitness ?? readOsUnlaunchedWitness,
			...(deps.osStageStartupDeps?.run
				? { run: deps.osStageStartupDeps.run }
				: {}),
			readEvidence: readOsStageSettlementEvidence,
			adopt: adoptState,
		},
		osSettlementPersistence,
	);
	if (restoredIntent) {
		// The restored snapshot was written before the intent was retired.
		publishWireState();
		return true;
	}
	if (
		osSettlementPersistence.intentCleanup.pending ||
		publishingIntentPending(deps.osAttemptIntentStore)
	)
		return true;
	return settleOsUnlaunchedWitness({
		snapshot: () => ({
			state,
			generation: stateGeneration,
			candidate: osCandidate,
			producer: activeOsStage,
		}),
		readWitness: deps.readOsUnlaunchedWitness ?? readOsUnlaunchedWitness,
		readEvidence: readOsStageSettlementEvidence,
		acquireControl: acquireRuntimeOsStageControl,
		readPersisted: deps.readPersistedState ?? loadOrchestratorState,
		dispatch: (event) => {
			const settled = dispatch(event);
			replaceOsStageRecoveryNotice(settled);
			return settled;
		},
		persist: deps.persist,
		persistSettlement: (write) => osSettlementPersistence.persist(write),
		...(deps.readOsReceiptIdentity
			? { readReceiptIdentity: deps.readOsReceiptIdentity }
			: {}),
		consume: deps.consumeOsUnlaunchedWitness ?? consumeOsUnlaunchedWitness,
		now: deps.now,
	});
}

// Only the exact pre-metadata RAUC failure, and only once the device proves
// the failed stage left nothing behind. It returns through fresh discovery,
// delayed like a first automatic retry.
function canMigrateLegacyOsFailure(): boolean {
	return (
		recoveryPersistenceValid &&
		state.phase === "failed" &&
		state.failureReason === "rauc_install_failed" &&
		!state.osStageRecovery
	);
}

async function maybeMigrateLegacyOsFailure(): Promise<void> {
	if (!canMigrateLegacyOsFailure()) return;
	await using settlement = await beginOsRecoverySettlement(
		osRecoverySettlementPort(),
	);
	const generation = stateGeneration;
	const evidence = await readOsStageSettlementEvidence(settlement.lease);
	if (stateGeneration !== generation) return;
	if (!evidence || !osStageFailureSettledSafely(evidence)) {
		if (!legacyOsFailureWarned)
			logger.warn(
				"update-orchestrator: earlier OS staging failure not proven settled; staying failed",
			);
		legacyOsFailureWarned = true;
		return;
	}
	if (!(await settlement.matches())) return;
	const now = deps.now();
	dispatchOsSettlement({
		type: "OS_STAGE_LEGACY_FAILURE_MIGRATED",
		now,
		retryAt: now + OS_STAGE_FIRST_RETRY_DELAY_MS,
	});
}

function confirmableOsStageRecovery(): OrchestratorState["osStageRecovery"] {
	const record = state.osStageRecovery;
	if (
		state.phase !== "failed" ||
		record?.mode !== "unsafe" ||
		record.activeAttemptId !== null ||
		!OS_STAGE_CONFIRMABLE_UNSAFE_REASONS.some(
			(reason) => reason === record.reason,
		) ||
		state.failureReason !== record.reason
	)
		return undefined;
	return record;
}

async function maybeConfirmOsStageRecovery(): Promise<void> {
	const record = confirmableOsStageRecovery();
	if (!record) return;
	await using settlement = await beginOsRecoverySettlement(
		osRecoverySettlementPort(),
	);
	const generation = stateGeneration;
	const evidence = await readOsStageSettlementEvidence(settlement.lease);
	if (
		stateGeneration !== generation ||
		!evidence ||
		!osStageFailureSettledSafely(evidence)
	)
		return;
	if (!(await settlement.matches())) return;
	const beforeConfirmation = state;
	dispatchOsSettlement({
		type: "OS_STAGE_RECOVERY_CONFIRMED",
		now: deps.now(),
		candidateKey: record.candidateKey,
	});
	if (state !== beforeConfirmation)
		clearOsStageNotices(osStageNoticeId(record.candidateKey));
}

// ─── interrupted download (resume, then deferred re-adjudication) ──────────

function resumeDeps(): OrchestratorResumeDeps {
	return {
		recoverSoftwareUpdateIfRunning: deps.recoverSoftwareUpdateIfRunning,
		lastInstallUnitVerdict: deps.lastInstallUnitVerdict,
		getUpdateState: deps.getPackageInstallWireState,
		now: deps.now,
	};
}

// Applies a resume decision taken for the state at `generation`. Nothing here
// awaits, so the generation check and the state change are one synchronous
// step: a stream abort or a replacement install that ran while the probe was
// awaited makes the stale decision a no-op. There is deliberately no pending-
// plan cleanup here. A dropped download goes idle with the package check due
// now; the stale record has no reader before the next install start, which
// normally comes through discovery, and a start from an `available` wire
// rewrites `pending-packages.json` before its unit exists. A tracked capable
// launch also saves the admitted pins after preflight. On a legacy image a
// start without an `available` wire can still leave the earlier plan on disk.
function applyDownloadDecision(
	decision: DownloadResumeDecision,
	generation: number,
	persistNow: boolean,
): void {
	if (stateGeneration !== generation) return;
	switch (decision.kind) {
		case "unit-observed":
			deferredDownloadGeneration = null;
			return;
		case "undecided":
			if (deferredDownloadGeneration !== generation)
				logger.warn(
					"update-orchestrator: cannot tell whether the interrupted download's install unit survived; re-checking each tick",
					{ cause: decision.cause, error: decision.error },
				);
			deferredDownloadGeneration = generation;
			return;
		case "unit-absent":
			logger.warn(
				"update-orchestrator: interrupted download has no install unit; dropping the attempt and re-checking for updates",
				{ enteredAt: state.enteredAt },
			);
			if (persistNow)
				dispatch({ type: "DOWNLOAD_RESUME_UNIT_ABSENT", now: deps.now() });
			else adoptState(decision.state);
			deferredDownloadGeneration = null;
			return;
		default: {
			const unreachable: never = decision;
			throw new Error(`unhandled resume decision: ${String(unreachable)}`);
		}
	}
}

async function readjudicateDeferredDownload(): Promise<void> {
	const deferred = deferredDownloadGeneration;
	if (deferred === null) return;
	if (state.phase !== "downloading" || stateGeneration !== deferred) {
		deferredDownloadGeneration = null;
		return;
	}
	const decision = await adjudicateInterruptedDownload(state, resumeDeps());
	applyDownloadDecision(decision, deferred, true);
}

// ─── settle/sync acknowledgement ───────────────────────────────────────────

async function maybeRecoverFailedUpdate(): Promise<boolean> {
	if (
		!recoveryPersistenceValid ||
		failedRecoveryInFlight ||
		pendingPackageSuccess.pending ||
		osSettlementPersistence.pending
	)
		return false;
	if (state.phase !== "failed") return false;
	failedRecoveryInFlight = true;
	const generation = stateGeneration;
	try {
		// A refusal happened before the unit touched the slot; no receipt decides it.
		if (
			copyFailureRecorded() &&
			!isRecordedSyncRefusal(state.failureReason) &&
			!(await receiptBeforeFailureGone())
		)
			return false;
		return await recoverFailedUpdate({
			snapshot: () => state,
			current: () =>
				stateGeneration === generation &&
				!pendingPackageSuccess.pending &&
				!osSettlementPersistence.pending,
			acquireControl: acquireRuntimeOsStageControl,
			readPersisted: deps.readPersistedState ?? loadOrchestratorState,
			readPackageEvidence:
				deps.readPackageRecoveryEvidence ??
				(async () => {
					throw new Error("package recovery proof unavailable");
				}),
			acquireUpdateLock: deps.acquireUpdateRecoveryLock ?? acquireOsOrphanLock,
			...(deps.acquirePackageRecoveryLocks
				? { acquirePackageLocks: deps.acquirePackageRecoveryLocks }
				: {}),
			inspectSync: deps.inspectSlotSync,
			readSyncEvidence: deps.readSlotSyncEvidence,
			readSlots: deps.readRootSlots,
			readVersion: deps.readBootedVersion,
			clearPending: async () => {
				await deps.quarantine.readPending();
				await deps.quarantine.clearPending();
			},
			persist: deps.persist,
			adopt: (next) => {
				adoptState(next);
				publishWireState();
			},
			now: deps.now,
		});
	} catch (error) {
		logger.warn("update-orchestrator: failed update recovery deferred", {
			error,
		});
		return false;
	} finally {
		failedRecoveryInFlight = false;
	}
}

function acknowledgeTerminalRestPhases(): void {
	const now = deps.now();
	if (state.phase === "settled") dispatch({ type: "SETTLE_ACKNOWLEDGED", now });
	if (state.phase === "synced") dispatch({ type: "SYNC_SETTLED", now });
}

// ─── the scheduler tick ─────────────────────────────────────────────────────

function observeCredentialsSafely(
	runtimeDeps: OrchestratorRuntimeDeps,
	force = false,
): void {
	// Advisory work is detached before recovery/live/automation gates and never joins admission.
	void Promise.resolve()
		.then(() => runtimeDeps.observeCredentials?.(force))
		.catch(() =>
			reportNoticeSafely(() =>
				logger.warn("update-orchestrator: credential observation deferred"),
			),
		);
}

export async function runOrchestratorTick(): Promise<void> {
	observeCredentialsSafely(deps);
	(deps.downloadNotices ?? downloadPausedNotices()).hydrate();
	if (pendingPackageSuccess.pending) {
		await replayPendingOsSettlement();
		await maybeSettleOsUnlaunchedWitness();
		await pendingPackageSuccess.retry();
		scheduleNextTick();
		return;
	}
	if (
		osSettlementPersistence.replayPending &&
		(await replayPendingOsSettlement())
	) {
		await maybeSettleOsUnlaunchedWitness();
		scheduleNextTick();
		return;
	}
	if (!(await updateAdmissionReady())) {
		scheduleNextTick();
		return;
	}
	if (pendingPackageSuccess.pending) {
		scheduleNextTick();
		return;
	}
	await maybeRetireConsumedOsReceipt();
	if (await maybeSettleOsUnlaunchedWitness()) {
		scheduleNextTick();
		return;
	}
	if (osSettlementPersistence.pending) {
		scheduleNextTick();
		return;
	}
	acknowledgeTerminalRestPhases();
	if (await kernelRuntime.reconcile()) {
		scheduleNextTick();
		return;
	}
	if (
		manualCheckHold &&
		(manualCheckHold !== "capabilities" ||
			(await readCapabilityRegime()) !== null)
	) {
		manualCheckHold = undefined;
		publishWireState();
	}
	await maybeSettleRecordedOsRollback();
	if (state.phase === "available" || state.phase === "awaiting-idle")
		await ensurePackageProvenance();

	if (state.phase === "idle") {
		await maybeFindSlotSyncCandidate();
		if (getOrchestratorState().phase === "sync-eligible") {
			await maybeStartSlotSync();
			scheduleNextTick();
			return;
		}
		if (await kernelRuntime.install(false)) {
			scheduleNextTick();
			return;
		}
		const settings = await deps.loadSettings();
		const capabilities = await readCapabilityRegime();
		if (capabilities === null) {
			scheduleNextTick();
			return;
		}
		const now = deps.now();
		const retryAt =
			state.osStageRecovery?.mode === "automatic"
				? state.osStageRecovery.nextRetryAt
				: null;
		const osClock =
			retryAt !== null &&
			retryAt !== undefined &&
			state.osCheck.consecutiveFailures === 0
				? {
						...state.osCheck,
						nextAttemptAt: Math.min(
							state.osCheck.nextAttemptAt ?? retryAt,
							retryAt,
						),
					}
				: state.osCheck;
		let packageCheckRan = false;
		if (
			aptUpdatesEnabled() &&
			shouldAttemptScheduledCheck({
				now,
				phase: state.phase,
				clock: state.packageCheck,
				kind: "packages",
				settings,
			})
		) {
			packageCheckRan =
				(await runPackageCheckAfterCellularGate(settings)) === "ran";
		}
		if (
			!packageCheckRan &&
			capabilities.mode === "capable" &&
			capabilities.features.includes("rauc-verity-streaming") &&
			shouldAttemptScheduledCheck({
				now,
				phase: state.phase,
				clock: osClock,
				kind: "os",
				settings,
			})
		) {
			await runOsCheckAfterCellularGate(settings);
		}
	} else if (state.phase === "available") {
		const settings = await deps.loadSettings();
		if (settings.packagesAuto) {
			dispatch({ type: "AWAIT_IDLE_FOR_INSTALL", now: deps.now() });
		}
	} else if (state.phase === "awaiting-idle") {
		await maybeStartPackageInstall({ bypassIdle: false });
	} else if (state.phase === "downloading" || state.phase === "committing") {
		await readjudicateDeferredDownload();
		pendingPackageSuccess.assertEffectsAllowed();
		await pollPackageInstallProgress();
	} else if (state.phase === "restarting-services") {
		const settings = await deps.loadSettings();
		pendingPackageSuccess.assertEffectsAllowed();
		const done = await deps.restartStale(
			(unit) => deps.isIdle(settings.schedule, unit),
			() =>
				["downloading", "installing"].includes(
					deps.getPackageInstallWireState().kind,
				),
		);
		pendingPackageSuccess.assertEffectsAllowed();
		if (done) {
			const pending = await deps.quarantine.readPending();
			notifyUpdate({
				kind: "installed",
				id: String(state.enteredAt),
				packages: pending.map((item) => item.name),
			});
			await deps.quarantine.clearPending();
			dispatch({ type: "SERVICES_RESTARTED", now: deps.now() });
		}
	} else if (state.phase === "os-available") {
		await maybeStartOsStage(false);
		await maybeCheckPackagesWhileOsWaits();
	} else if (state.phase === "os-staging" && !osStageInProcess) {
		await settleInterruptedOsStage();
	} else if (state.phase === "failed") {
		if (!(await maybeRecoverFailedUpdate())) {
			await maybeMigrateLegacyOsFailure();
			await maybeStartSlotSync();
		}
	} else if (
		state.phase === "os-staged" ||
		state.phase === "os-activation-armed"
	) {
		await reconcileOsActivation();
		if (getOrchestratorState().phase === "sync-eligible")
			await maybeStartSlotSync();
	} else if (state.phase === "os-verifying") {
		await verifyOsBoot();
		if (getOrchestratorState().phase === "sync-eligible")
			await maybeStartSlotSync();
	} else if (state.phase === "sync-eligible") {
		await maybeStartSlotSync();
	} else if (state.phase === "syncing") {
		await pollSlotSync();
	}

	scheduleNextTick();
}

async function runPackageCheckAfterCellularGate(
	settings: UpdateSettings,
): Promise<"ran" | "deferred"> {
	const onlyMetered = await deps.onlyMeteredCandidateExists();
	if (osSettlementPersistence.pending || !aptUpdatesEnabled())
		return "deferred";
	const gate = decideCellularGate({
		onlyMeteredCandidateExists: onlyMetered,
		kind: "packages",
		stage: "check",
		allowPackagesOverCellular: settings.allowPackagesOverCellular,
		allowSystemOverCellular: settings.allowSystemOverCellular,
		cellularOverrideId: state.cellularOverrideId,
		candidateId: "",
	});
	if (!gate.allowed) {
		packageCheckDeferral = { reason: "metered_only", at: deps.now() };
		return "deferred";
	}
	await runPackageCheckCycle();
	return "ran";
}

async function runOsCheckAfterCellularGate(
	settings: UpdateSettings,
): Promise<void> {
	const onlyMetered = await deps.onlyMeteredCandidateExists();
	if (osSettlementPersistence.pending) return;
	const gate = decideCellularGate({
		onlyMeteredCandidateExists: onlyMetered,
		kind: "os",
		stage: "check",
		allowPackagesOverCellular: settings.allowPackagesOverCellular,
		allowSystemOverCellular: settings.allowSystemOverCellular,
		cellularOverrideId: state.cellularOverrideId,
		candidateId: "",
	});
	if (!gate.allowed) return;
	const now = deps.now();
	dispatch({ type: "OS_CHECK_STARTED", now });
	const result = await deps.checkOsManifest(settings.channel);
	osChannelUnpublished = result.channelUnpublished === true;
	const outcomeNow = deps.now();
	if (result.failed) {
		if (!result.suppressNotice)
			notifyUpdate({
				kind: "refused",
				id: `os-check:${result.reason}`,
				reason: result.reason,
			});
		const consecutiveFailuresAfter = state.osCheck.consecutiveFailures + 1;
		const nextAttemptAt =
			outcomeNow +
			computeNextCheckDelayMs({
				outcome: "failure",
				consecutiveFailuresAfter,
				rateLimited: result.rateLimited,
				kind: "os",
				randomUnit: deps.random(),
			});
		dispatch({
			type: "CHECK_FAILED",
			now: outcomeNow,
			kind: "os",
			rateLimited: result.rateLimited,
			reason: result.reason,
			nextAttemptAt,
		});
		return;
	}
	const nextAttemptAt =
		outcomeNow +
		computeNextCheckDelayMs({
			outcome: "success",
			consecutiveFailuresAfter: 0,
			rateLimited: false,
			kind: "os",
			randomUnit: deps.random(),
		});
	osCandidate = result.available ? result.manifest : undefined;
	if (result.manifest)
		notifyUpdate({
			kind: "updates-available",
			id: `os:${result.manifest.version}`,
		});
	const previousRecovery = state.osStageRecovery;
	dispatch(
		result.available
			? {
					type: "CHECK_SUCCEEDED_OS",
					now: outcomeNow,
					nextAttemptAt,
					...(osCandidate
						? { candidateKey: osStageCandidateKey(osCandidate) }
						: {}),
				}
			: {
					type: "CHECK_SUCCEEDED_NONE",
					now: outcomeNow,
					kind: "os",
					nextAttemptAt,
				},
	);
	if (previousRecovery && !state.osStageRecovery) {
		clearOsStageNotices(osStageNoticeId(previousRecovery.candidateKey));
		(deps.downloadNotices ?? downloadPausedNotices()).withdraw(
			holdCandidateKey(previousRecovery.candidateKey),
		);
	}
}

function isActivePhase(phase: OrchestratorState["phase"]): boolean {
	return (
		phase === "downloading" ||
		phase === "committing" ||
		phase === "restarting-services" ||
		phase === "os-staging" ||
		phase === "syncing"
	);
}

function scheduleNextTick(): void {
	if (!started) return;
	if (tickTimer) clearTimeout(tickTimer);
	const delay = isActivePhase(state.phase) ? ACTIVE_TICK_MS : IDLE_TICK_MS;
	tickTimer = setTimeout(() => {
		void runOrchestratorTick().catch((error) => {
			try {
				reportNoticeSafely(() =>
					logger.warn("update-orchestrator: tick failed", { error }),
				);
			} finally {
				scheduleNextTick();
			}
		});
	}, delay);
	tickTimer.unref?.();
}

// ─── boot ───────────────────────────────────────────────────────────────────

export function startUpdateOrchestrator(
	runtimeDeps: OrchestratorRuntimeDeps = defaultOrchestratorRuntimeDeps,
): Promise<void> {
	if (started) return Promise.resolve();
	setOrchestratorScheduleOwner(true);
	observeCredentialsSafely(runtimeDeps, true);
	return startupFlight.run(async () => {
		await awaitUpdatePhysicalReconciliation();
		await startupCadence.start(
			() => startOrchestratorRuntime(runtimeDeps),
			runtimeDeps.startupRetryClock,
		);
	});
}

/** A refusal settles the boot chain but never authorizes standalone APT cleanup. */
export async function awaitUpdateStartupAdjudication(): Promise<boolean> {
	return (
		(await startupCadence.waitForAdjudication()) && recoveryPersistenceValid
	);
}

async function startOrchestratorRuntime(
	runtimeDeps: OrchestratorRuntimeDeps,
): Promise<void> {
	startupReadiness.setReady(false);
	deps = fencePackageSuccessEffects(runtimeDeps);
	(deps.downloadNotices ?? downloadPausedNotices()).hydrate();
	await ensurePackageProvenance();
	await replayPendingOsSettlement();
	const now = deps.now();
	let persisted: OrchestratorState | null;
	try {
		persisted = await loadOrchestratorState();
		recoveryPersistenceValid = true;
	} catch (error) {
		if (!(error instanceof OrchestratorRecoveryLoadError)) throw error;
		recoveryPersistenceValid = false;
		adoptState(error.terminalState);
		started = true;
		setSavedUpdateStateRead(true);
		await hydrateOsRollbackNotices(deps.quarantine);
		scheduleNextTick();
		return;
	}
	const baseline = persisted ?? initialOrchestratorState(now);
	pendingPackageSuccess.configure(
		osRecoverySettlementPort(),
		(success) => {
			adoptState(success);
			publishWireState();
		},
		deps.now,
	);
	if (baseline.phase === "committing" || baseline.phase === "downloading") {
		pendingPackageSuccess.trackStartup(baseline);
		reserveRecoveredUpdateExit(async (signal) => {
			if (!(await awaitUpdateStartupAdjudication())) return false;
			if (signal.aborted) return false;
			return persistRecoveredCommitSuccess(
				{ ...osRecoverySettlementPort(), signal },
				(success) => {
					adoptState(success);
					publishWireState();
				},
				deps.now(),
			).catch((error: unknown) => {
				if (signal.aborted) return false;
				throw error;
			});
		});
	}
	if (baseline.phase === "downloading") {
		// Visible to D8 while the probe awaits, so a stream start meanwhile
		// still reaches the commit-stage probe; its abort then wins.
		adoptState(baseline);
		const generation = stateGeneration;
		applyDownloadDecision(
			await adjudicateInterruptedDownload(baseline, resumeDeps()),
			generation,
			false,
		);
	} else {
		adoptState(await resumeOrchestratorState(baseline, resumeDeps()));
	}
	adoptState(normalizeStartupDiscovery(state, deps.now()));
	await kernelRuntime.reconcile();
	if (
		baseline.phase === "committing" &&
		state.phase === "failed" &&
		state.failureReason === "commit_unit_absent_on_resume"
	)
		await saveAuthoritativeStartupState(osRecoverySettlementPort(), persisted);
	await maybeRetireConsumedOsReceipt();
	await maybeSettleOsUnlaunchedWitness();
	osSettlementPersistence.intentCleanup.assertAcknowledged();
	if (state.phase === "os-activation-armed" || state.phase === "os-verifying")
		await reconcileOsActivation();
	if (state.phase === "os-verifying") await verifyOsBoot();
	await maybeSettleRecordedOsRollback();
	if (state.phase === "failed") await maybeMigrateLegacyOsFailure();
	const recoveredFailure = await maybeRecoverFailedUpdate();
	if (state.phase === "idle" && !recoveredFailure)
		await maybeFindSlotSyncCandidate();
	if (state.phase === "sync-eligible") await maybeStartSlotSync();
	if (state.phase === "quarantined" && baseline.phase === "committing") {
		const pending = await deps.quarantine.readPending();
		await deps.quarantine.recordPackageFailure(
			pending.flatMap((item) =>
				item.version ? [{ name: item.name, version: item.version }] : [],
			),
			String(baseline.enteredAt),
			state.failureReason ?? "apt-exit-nonzero",
		);
		await deps.quarantine.clearPending();
	}
	await saveAuthoritativeStartupState(osRecoverySettlementPort(), persisted);
	pendingPackageSuccess.acknowledge(state);
	pendingPackageSuccess.trackStartup(undefined);
	started = true;
	setSavedUpdateStateRead(true);
	startupReadiness.setReady(true);
	publishWireState();
	hydrateOsStageRecoveryNotice(state);
	try {
		if (state.recoveredNotice) notifyUpdate(state.recoveredNotice);
	} catch (error: unknown) {
		reportNoticeSafely(() =>
			logger.warn("update-orchestrator: recovered notice deferred", {
				error: error instanceof Error ? error : String(error),
			}),
		);
	}
	await hydrateOsRollbackNotices(deps.quarantine);
	scheduleNextTick();
}
