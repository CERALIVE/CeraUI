import { isDeepStrictEqual } from "node:util";
import { logger } from "../../../helpers/logger.ts";
import type { SlotSyncProbeState } from "./lock.ts";
import { notifyUpdate } from "./notifications.ts";
import type { OsStageControlLease } from "./os-stage-control-lease.ts";
import {
	collectPackageRecovery,
	type PackageCollectionClock,
} from "./package-recovery-collection.ts";
import type { PackageRecoveryEvidence } from "./package-recovery-evidence.ts";
import { acquirePackageRecoveryLocks } from "./package-recovery-lock.ts";
import { toPersisted } from "./persistence.ts";
import { reduceOrchestrator } from "./reducer.ts";
import type { RootSlotStatus } from "./slot-status.ts";
import type { SlotSyncEvidence } from "./slot-sync-gate.ts";
import {
	isInterruptedSync,
	isRecordedSyncFailure,
	isRecordedSyncRefusal,
	laterSyncProven,
	slotSyncRetryDelayMs,
	syncUnitClean,
} from "./sync-failure-recovery.ts";
import type { OrchestratorState } from "./types.ts";

export interface FailedRecoveryPort {
	readonly snapshot: () => OrchestratorState;
	readonly current: () => boolean;
	readonly acquireControl: () => Promise<OsStageControlLease>;
	readonly acquireUpdateLock: () => Promise<OsStageControlLease>;
	readonly acquirePackageLocks?: () => Promise<OsStageControlLease>;
	readonly packageCollectionClock?: PackageCollectionClock;
	readonly readPersisted: () => Promise<OrchestratorState | null>;
	readonly readPackageEvidence: (
		locks: OsStageControlLease,
	) => Promise<PackageRecoveryEvidence>;
	readonly clearPending: () => Promise<void>;
	readonly persist: (state: OrchestratorState) => void;
	readonly adopt: (state: OrchestratorState) => void;
	readonly now: () => number;
	readonly inspectSync: () => Promise<SlotSyncProbeState>;
	readonly readSyncEvidence: () => Promise<SlotSyncEvidence>;
	readonly readSlots: () => Promise<readonly RootSlotStatus[]>;
	readonly readVersion: () => Promise<string | undefined>;
}

export async function recoverFailedUpdate(
	port: FailedRecoveryPort,
): Promise<boolean> {
	const before = port.snapshot();
	if (before.phase !== "failed") return false;
	if (
		before.osStageRecovery?.mode === "unsafe" ||
		before.osStageRecovery?.activeAttemptId
	)
		return false;
	const packages = before.failureReason === "commit_unit_absent_on_resume";
	const refusal = isRecordedSyncRefusal(before.failureReason);
	if (!packages && !isRecordedSyncFailure(before.failureReason)) return false;
	if (packages && !before.packageAttempt) return false;
	let mirrored = false;
	await using lease = await port.acquireControl();
	await using updateLock = await port.acquireUpdateLock();
	await using packageLocks = packages
		? await (port.acquirePackageLocks ?? acquirePackageRecoveryLocks)()
		: null;
	if (packageLocks && !packageLocks.held()) return false;
	if (packages) {
		if (
			!packageLocks ||
			!(await collectPackageRecovery(port, before, packageLocks))
		)
			return false;
	} else {
		const persisted = await port.readPersisted();
		if (
			!persisted ||
			!isDeepStrictEqual(toPersisted(before), toPersisted(persisted))
		)
			return false;
		if (!syncUnitClean(await port.inspectSync())) return false;
		if (!refusal) {
			const evidence = await port.readSyncEvidence();
			const slots = await port.readSlots();
			const version = await port.readVersion();
			mirrored = laterSyncProven({
				evidence,
				slots,
				version,
				failureAt: before.enteredAt,
				now: port.now(),
			});
			if (!mirrored && !isInterruptedSync(before.failureReason)) return false;
		}
		if (!syncUnitClean(await port.inspectSync())) return false;
	}
	if (
		!lease.held() ||
		!updateLock.held() ||
		(packageLocks !== null && !packageLocks.held()) ||
		!port.current() ||
		port.snapshot() !== before
	)
		return false;
	if (packages) await port.clearPending();
	if (
		!lease.held() ||
		!updateLock.held() ||
		(packageLocks !== null && !packageLocks.held()) ||
		!port.current() ||
		port.snapshot() !== before
	)
		return false;
	const now = port.now();
	const retryAt =
		packages || refusal || mirrored
			? null
			: now + slotSyncRetryDelayMs(before.slotSync);
	const next = reduceOrchestrator(
		before,
		retryAt === null
			? {
					type: packages
						? "COMMIT_RESUME_SETTLED_CONSISTENT"
						: refusal
							? "SYNC_REFUSAL_RELEASED"
							: "SYNC_FAILURE_SUPERSEDED",
					now,
				}
			: { type: "SYNC_INTERRUPTION_RELEASED", now, retryAt },
	);
	port.persist(next);
	port.adopt(next);
	if (retryAt !== null)
		logger.warn(
			"update-orchestrator: slot mirror was interrupted; it will run again",
			{ reason: before.failureReason, retryAt },
		);
	if (next.recoveredNotice) notifyUpdate(next.recoveredNotice);
	return true;
}
