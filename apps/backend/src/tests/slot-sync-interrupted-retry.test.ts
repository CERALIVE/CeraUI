import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlotSyncProbeState } from "../modules/system/update-orchestrator/lock.ts";
import {
	loadOrchestratorState,
	saveOrchestratorState,
	setOrchestratorStateFilePathForTest,
} from "../modules/system/update-orchestrator/persistence.ts";
import { reduceOrchestrator } from "../modules/system/update-orchestrator/reducer.ts";
import {
	getOrchestratorState,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	startUpdateOrchestrator,
} from "../modules/system/update-orchestrator/runtime.ts";
import type { SlotSyncEvidence } from "../modules/system/update-orchestrator/slot-sync-gate.ts";
import {
	initialOrchestratorState,
	type OrchestratorState,
} from "../modules/system/update-orchestrator/types.ts";
import { raucSlots } from "./helpers/slot-sync-rauc.ts";
import {
	evidence,
	fixture,
	pastGrace,
} from "./helpers/slot-sync-runtime-harness.ts";

const MINUTE = 60_000;
const START = 1_000_000_000;
const mirrored: SlotSyncEvidence = {
	...evidence,
	receiptStateSha256: evidence.statusSha256,
};

let root: string | undefined;
afterEach(async () => {
	resetOrchestratorRuntimeForTest();
	setOrchestratorStateFilePathForTest(null);
	if (root) await rm(root, { recursive: true, force: true });
	root = undefined;
});

/** A healthy device on slot A whose spare slot B is bad. Only agent.json, the
 * receipt and the slots outlive a boot; the unit's run and memory do not. */
async function device(
	initial: OrchestratorState,
	overrides: Parameters<typeof fixture>[0] = {},
) {
	root = await mkdtemp(join(tmpdir(), "ceraui-sync-interrupted-"));
	setOrchestratorStateFilePathForTest(join(root, "agent.json"));
	saveOrchestratorState(initial);
	const world = {
		now: START,
		starts: 0,
		spare: "bad",
		receipt: evidence,
		probe: { kind: "inactive-clean" } as SlotSyncProbeState,
	};
	const { deps } = fixture({
		now: () => world.now,
		persist: saveOrchestratorState,
		readSlotSyncEvidence: async () => world.receipt,
		readRootSlots: async () => raucSlots("A", world.spare),
		readBootedVersion: async () => "2026.12.2",
		inspectSlotSync: async () => world.probe,
		resetSlotSyncFailure: async () => {},
		startSlotSync: async () => {
			world.starts++;
			world.probe = { kind: "running" };
		},
		...overrides,
	});
	const boot = async () => {
		resetOrchestratorRuntimeForTest();
		world.probe = { kind: "inactive-clean" };
		await startUpdateOrchestrator(deps);
	};
	return { world, boot };
}

function stuck(failureReason: string): OrchestratorState {
	return {
		...initialOrchestratorState(START - MINUTE),
		phase: "failed",
		failureReason,
	};
}

for (const [reason, receipt] of [
	["slot-sync-unit-absent", evidence],
	["slot-sync-incomplete", mirrored],
] as const) {
	test(`power lost during a mirror (${reason}) is followed by a new mirror that restores the spare slot`, async () => {
		// Given a mirror CeraUI started itself, cut off by a power loss.
		const { world, boot } = await device(initialOrchestratorState(START));
		world.receipt = receipt;
		await boot();
		expect(getOrchestratorState().phase).toBe("syncing");
		await boot();
		world.now += pastGrace(1);
		await runOrchestratorTick();
		expect(getOrchestratorState()).toMatchObject({
			phase: "failed",
			failureReason: reason,
		});
		// When the device keeps running.
		await runOrchestratorTick();
		expect(await loadOrchestratorState()).toMatchObject({
			phase: "idle",
			failureReason: null,
			slotSync: {
				nextAttemptAt: world.now + 15 * MINUTE,
				consecutiveRefusals: 1,
			},
		});
		world.now += 15 * MINUTE - 1;
		await runOrchestratorTick();
		expect(world.starts).toBe(1);
		world.now += 1;
		await runOrchestratorTick();
		expect(world.starts).toBe(2);
		// Then the finished retry settles and clears the wait.
		world.receipt = mirrored;
		world.spare = "good";
		world.probe = { kind: "inactive-clean" };
		await runOrchestratorTick();
		await runOrchestratorTick();
		expect(await loadOrchestratorState()).toMatchObject({
			phase: "idle",
			slotSync: { nextAttemptAt: null, consecutiveRefusals: 0 },
		});
		expect(world.starts).toBe(2);
	});

	test(`a device an older release left at ${reason} recovers at startup, and a restart keeps its deadline`, async () => {
		const { world, boot } = await device(stuck(reason));
		world.receipt = receipt;
		await boot();
		const waiting = {
			phase: "idle",
			slotSync: { nextAttemptAt: START + 15 * MINUTE, consecutiveRefusals: 1 },
		};
		expect(await loadOrchestratorState()).toMatchObject(waiting);
		world.now += 10 * MINUTE;
		await boot();
		expect(await loadOrchestratorState()).toMatchObject(waiting);
		expect(world.starts).toBe(0);
		world.now += 5 * MINUTE;
		await runOrchestratorTick();
		expect(world.starts).toBe(1);
	});
}

test("a mirror that is cut off every time waits longer each time, up to six hours", async () => {
	const { world, boot } = await device(initialOrchestratorState(START));
	await boot();
	for (const [index, minutes] of [15, 30, 60, 120, 240, 360, 360].entries()) {
		expect(getOrchestratorState().phase).toBe("syncing");
		expect(world.starts).toBe(index + 1);
		await boot();
		world.now += pastGrace(1);
		await runOrchestratorTick();
		await runOrchestratorTick();
		expect(getOrchestratorState()).toMatchObject({
			phase: "idle",
			slotSync: {
				nextAttemptAt: world.now + minutes * MINUTE,
				consecutiveRefusals: index + 1,
			},
		});
		world.now += minutes * MINUTE;
		await runOrchestratorTick();
	}
});

for (const [gate, patch] of [
	["this boot is not proven healthy", { healthyState: null }],
	["the packages changed", { statusSha256: "c".repeat(64) }],
	["the build changed", { buildId: "build-other" }],
] as const) {
	test(`a due retry still starts nothing while ${gate}`, async () => {
		const { world, boot } = await device(stuck("slot-sync-unit-absent"));
		await boot();
		world.now += 15 * MINUTE;
		world.receipt = { ...evidence, ...patch };
		await runOrchestratorTick();
		expect(getOrchestratorState().phase).toBe("idle");
		expect(world.starts).toBe(0);
		world.receipt = evidence;
		await runOrchestratorTick();
		expect(world.starts).toBe(1);
	});
}

test("a retry the unit refuses (exit 75, RAUC busy) waits on the same doubling schedule", async () => {
	const { world, boot } = await device(stuck("slot-sync-unit-absent"));
	await boot();
	world.now += 15 * MINUTE;
	await runOrchestratorTick();
	world.probe = { kind: "refused", exitCode: 75 };
	await runOrchestratorTick();
	expect(getOrchestratorState()).toMatchObject({
		phase: "idle",
		slotSync: {
			nextAttemptAt: world.now + 30 * MINUTE,
			consecutiveRefusals: 2,
		},
	});
	expect(world.starts).toBe(1);
});

for (const probe of [
	{ kind: "running" },
	{ kind: "absent" },
	{ kind: "failed", exitCode: 1 },
	{ kind: "refused", exitCode: 75 },
] satisfies SlotSyncProbeState[]) {
	test(`an interrupted mirror stays failed while its unit reads ${probe.kind}`, async () => {
		const before = stuck("slot-sync-unit-absent");
		const { world, boot } = await device(before, {
			inspectSlotSync: async () => probe,
		});
		await boot();
		await runOrchestratorTick();
		expect(await loadOrchestratorState()).toEqual(before);
		expect(world.starts).toBe(0);
	});
}

test("an interrupted mirror no longer holds back package and OS checks", async () => {
	const checks: string[] = [];
	const { world, boot } = await device(stuck("slot-sync-unit-absent"), {
		isStreamLive: () => false,
		onlyMeteredCandidateExists: async () => false,
		loadCapabilities: async () => ({
			mode: "capable",
			features: ["apt-all-packages", "slot-sync", "rauc-verity-streaming"],
		}),
		loadSettings: async () => ({
			packagesAuto: true,
			systemAuto: true,
			schedule: { mode: "any-idle", start: "03:00", end: "05:00" },
			channel: "stable",
			allowPackagesOverCellular: true,
			allowSystemOverCellular: true,
		}),
		runPackageCheck: async () => {
			checks.push("packages");
			return null;
		},
		checkOsManifest: async () => {
			checks.push("os");
			return {
				available: false,
				rateLimited: false,
				failed: false,
				reason: "",
			};
		},
	});
	await boot();
	await runOrchestratorTick();
	await runOrchestratorTick();
	expect(checks).toEqual(["packages", "os"]);
	expect(world.starts).toBe(0);
});

test("releasing an interrupted mirror claims no repair and clears no other failure", () => {
	const event = {
		type: "SYNC_INTERRUPTION_RELEASED",
		now: 2_000,
		retryAt: 902_000,
	} as const;
	const released = reduceOrchestrator(
		{
			...stuck("slot-sync-incomplete"),
			recoveredNotice: { kind: "slot-sync-recovered", id: "sync:1" },
		},
		event,
	);
	expect(released.phase).toBe("idle");
	expect(released.recoveredNotice).toBeUndefined();
	for (const reason of [
		"slot-sync failed (exit 1)",
		"slot-sync refused (exit 75)",
		"commit_unit_absent_on_resume",
		"slot-sync-incomplete\n",
	]) {
		const state = stuck(reason);
		expect(reduceOrchestrator(state, event)).toBe(state);
	}
});
