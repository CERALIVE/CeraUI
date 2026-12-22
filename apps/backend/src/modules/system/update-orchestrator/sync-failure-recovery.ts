import type { SlotSyncProbeState } from "./lock.ts";
import type { RootSlotStatus } from "./slot-status.ts";
import {
	judgeMirrorTarget,
	receiptConfirmsMirror,
	type SlotSyncEvidence,
} from "./slot-sync-gate.ts";
import type { OrchestratorState } from "./types.ts";

/**
 * Wait before the next mirror attempt: 15 minutes, doubling to a six-hour cap.
 * Refused and interrupted runs share one counter, reset only by a proven
 * mirror. Five doublings already exceed the cap.
 */
export function slotSyncRetryDelayMs(
	slotSync: OrchestratorState["slotSync"],
): number {
	return Math.min(
		15 * 60_000 * 2 ** Math.min(slotSync?.consecutiveRefusals ?? 0, 5),
		6 * 60 * 60_000,
	);
}

export function isRecordedSyncRefusal(reason: string | null): boolean {
	return reason === "slot-sync refused (exit 75)";
}

/** The run vanished without reporting an exit, as after a power loss. Only this
 * is retried automatically; a run that reported its own failure waits for the
 * operator. */
export function isInterruptedSync(reason: string | null): boolean {
	return (
		reason === "slot-sync-incomplete" || reason === "slot-sync-unit-absent"
	);
}

export function isRecordedSyncFailure(reason: string | null): boolean {
	return (
		isInterruptedSync(reason) ||
		/^slot-sync (?:failed|refused) \(exit [1-9][0-9]{0,2}\)$/.test(reason ?? "")
	);
}

export function syncUnitClean(probe: SlotSyncProbeState): boolean {
	switch (probe.kind) {
		case "inactive-clean":
		case "succeeded":
			return true;
		case "absent":
		case "running":
		case "failed":
		case "refused":
			return false;
		default: {
			const unreachable: never = probe;
			return unreachable;
		}
	}
}

export function laterSyncProven(input: {
	readonly evidence: SlotSyncEvidence;
	readonly slots: readonly RootSlotStatus[];
	readonly version: string | undefined;
	readonly failureAt: number;
	readonly now: number;
}): boolean {
	const { evidence, slots } = input;
	const completed = evidence.receiptCompletedAt
		? Date.parse(evidence.receiptCompletedAt)
		: NaN;
	const booted = slots.find((slot) => slot.state === "booted");
	return (
		Number.isFinite(completed) &&
		completed > input.failureAt &&
		completed <= input.now &&
		receiptConfirmsMirror(evidence) &&
		evidence.buildId !== "" &&
		evidence.receiptBuildId === evidence.buildId &&
		input.version !== undefined &&
		input.version !== "" &&
		evidence.receiptImageVersion === input.version &&
		evidence.bootId !== "" &&
		evidence.healthyState?.boot_id === evidence.bootId &&
		(evidence.healthyState.slot === booted?.name ||
			evidence.healthyState.slot === booted?.bootname) &&
		judgeMirrorTarget(slots, evidence.receiptTargetSlot) === "good" &&
		slots.every((slot) => slot.bootStatus === "good")
	);
}
