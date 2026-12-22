import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlotSyncProbeState } from "../../modules/system/update-orchestrator/lock.ts";
import {
	saveOrchestratorState,
	setOrchestratorStateFilePathForTest,
} from "../../modules/system/update-orchestrator/persistence.ts";
import {
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	startUpdateOrchestrator,
} from "../../modules/system/update-orchestrator/runtime.ts";
import type { SpareInstall } from "../../modules/system/update-orchestrator/slot-status.ts";
import type { SlotSyncEvidence } from "../../modules/system/update-orchestrator/slot-sync-gate.ts";
import {
	initialOrchestratorState,
	type OrchestratorState,
} from "../../modules/system/update-orchestrator/types.ts";
import { raucSlots } from "./slot-sync-rauc.ts";
import { evidence, fixture, noReceipt } from "./slot-sync-runtime-harness.ts";

export const MINUTE = 60_000;
export const START = 1_000_000_000;
export const COPY_MINUTES = 3;
export const VERSION = "2026.12.2";
export const mirrored: SlotSyncEvidence = {
	...evidence,
	receiptStateSha256: evidence.statusSha256,
};

const roots: string[] = [];
export async function removePowerLossDevices(): Promise<void> {
	resetOrchestratorRuntimeForTest();
	setOrchestratorStateFilePathForTest(null);
	for (const root of roots.splice(0))
		await rm(root, { recursive: true, force: true });
}

/** A device an older release left with an interrupted mirror. */
export function stuck(failureReason: string): OrchestratorState {
	return {
		...initialOrchestratorState(START - MINUTE),
		phase: "failed",
		failureReason,
	};
}

/** A healthy device on slot A whose spare slot B is bad. Only agent.json, the
 * receipt, its retirement note and the slots outlive a boot; the unit's run and memory do not. */
export async function powerLossDevice(
	initial: OrchestratorState,
	overrides: Parameters<typeof fixture>[0] = {},
) {
	const root = await mkdtemp(join(tmpdir(), "ceraui-sync-power-loss-"));
	roots.push(root);
	setOrchestratorStateFilePathForTest(join(root, "agent.json"));
	saveOrchestratorState(initial);
	const world = {
		now: START,
		copyStarts: [] as number[],
		spare: "bad",
		armed: false,
		spareInstall: "consumed" as SpareInstall,
		receipt: evidence,
		retiredFor: null as number | null,
		probe: { kind: "inactive-clean" } as SlotSyncProbeState,
	};
	const { deps } = fixture({
		now: () => world.now,
		persist: saveOrchestratorState,
		readSlotSyncEvidence: async () => world.receipt,
		readRootSlots: async () => raucSlots("A", world.spare),
		readActivationArmed: async () => world.armed,
		readSpareInstall: async () => world.spareInstall,
		readReceiptRetiredFor: async () => world.retiredFor,
		retireSyncReceipt: async (failedAt) => {
			world.receipt = { ...world.receipt, ...noReceipt };
			world.retiredFor = failedAt;
		},
		readBootedVersion: async () => VERSION,
		inspectSlotSync: async () => world.probe,
		resetSlotSyncFailure: async () => {
			// This fake unit keeps no systemd failure record to clear.
		},
		startSlotSync: async () => {
			world.copyStarts.push(world.now);
			world.spare = "bad";
			world.probe = { kind: "running" };
		},
		...overrides,
	});
	/** CeraUI alone restarts; a running copy goes on without it. */
	const restart = async () => {
		resetOrchestratorRuntimeForTest();
		await startUpdateOrchestrator(deps);
	};
	const boot = async () => {
		world.probe = { kind: "inactive-clean" };
		await restart();
	};
	const finishCopy = () => {
		world.receipt = {
			...mirrored,
			receiptCompletedAt: new Date(world.now).toISOString(),
			receiptBuildId: evidence.buildId,
			receiptImageVersion: VERSION,
		};
		world.spare = "good";
		world.probe = { kind: "inactive-clean" };
	};
	/** One tick a minute; an undisturbed copy finishes after COPY_MINUTES. */
	const run = async (minutes: number) => {
		for (let minute = 0; minute < minutes; minute++) {
			world.now += MINUTE;
			if (
				world.probe.kind === "running" &&
				world.now - (world.copyStarts.at(-1) ?? 0) >= COPY_MINUTES * MINUTE
			)
				finishCopy();
			await runOrchestratorTick();
		}
	};
	return { world, boot, restart, run, finishCopy };
}
