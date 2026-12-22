import { afterEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import type { SlotSyncProbeState } from "../modules/system/update-orchestrator/lock.ts";
import {
	loadOrchestratorState,
	orchestratorStateFilePath,
} from "../modules/system/update-orchestrator/persistence.ts";
import { reduceOrchestrator } from "../modules/system/update-orchestrator/reducer.ts";
import {
	checkUpdatesNow,
	getOrchestratorState,
	getOrchestratorWireState,
	runOrchestratorTick,
} from "../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import { getPersistentNotifications } from "../modules/ui/notifications.ts";
import {
	MINUTE,
	mirrored,
	powerLossDevice,
	removePowerLossDevices,
	START,
	stuck,
} from "./helpers/slot-sync-power-loss.ts";
import { evidence, pastGrace } from "./helpers/slot-sync-runtime-harness.ts";

afterEach(removePowerLossDevices);

const notices = () =>
	getPersistentNotifications(true)
		.show.map((notice) => notice.name)
		.filter((name) => name.startsWith("update:slot"));

for (const [reason, receipt] of [
	["slot-sync-unit-absent", evidence],
	["slot-sync-incomplete", mirrored],
] as const) {
	test(`power lost during a mirror (${reason}) is followed by a new mirror that restores the spare slot`, async () => {
		// Given a mirror CeraUI started itself, cut off by a power loss.
		const { world, boot, finishCopy } = await powerLossDevice(
			initialOrchestratorState(START),
		);
		world.receipt = receipt;
		await boot();
		expect(getOrchestratorState().phase).toBe("syncing");
		await boot();
		world.now += pastGrace(1);
		await runOrchestratorTick();
		const waiting = {
			phase: "failed",
			failureReason: reason,
			slotSync: {
				nextAttemptAt: world.now + 15 * MINUTE,
				consecutiveRefusals: 1,
			},
		};
		expect(await loadOrchestratorState()).toMatchObject(waiting);
		// When the wait passes, across one more restart.
		world.now += 10 * MINUTE;
		await boot();
		world.now += 5 * MINUTE - 1;
		await runOrchestratorTick();
		expect(await loadOrchestratorState()).toMatchObject(waiting);
		expect(world.copyStarts).toHaveLength(1);
		world.now += 1;
		await runOrchestratorTick();
		expect(getOrchestratorState().phase).toBe("syncing");
		expect(world.copyStarts).toHaveLength(2);
		// Then the finished retry settles, clears the failure and does not repeat.
		world.now += MINUTE;
		finishCopy();
		await runOrchestratorTick();
		await runOrchestratorTick();
		await runOrchestratorTick();
		expect(await loadOrchestratorState()).toMatchObject({
			phase: "idle",
			failureReason: null,
			slotSync: { nextAttemptAt: null, consecutiveRefusals: 0 },
		});
		expect(world.copyStarts).toHaveLength(2);
	});

	test(`a device an older release left at ${reason} copies on the first tick of a healthy boot`, async () => {
		const { world, boot } = await powerLossDevice(stuck(reason));
		world.receipt = receipt;
		await boot();
		await runOrchestratorTick();
		expect(world.copyStarts).toEqual([START]);
	});
}

test("a mirror that is cut off every time waits longer each time, up to six hours", async () => {
	const { world, boot } = await powerLossDevice(
		initialOrchestratorState(START),
	);
	await boot();
	for (const [index, minutes] of [15, 30, 60, 120, 240, 360, 360].entries()) {
		expect(getOrchestratorState().phase).toBe("syncing");
		expect(world.copyStarts).toHaveLength(index + 1);
		await boot();
		world.now += pastGrace(1);
		await runOrchestratorTick();
		expect(getOrchestratorState()).toMatchObject({
			phase: "failed",
			slotSync: {
				nextAttemptAt: world.now + minutes * MINUTE,
				consecutiveRefusals: index + 1,
			},
		});
		world.now += minutes * MINUTE - 1;
		await runOrchestratorTick();
		expect(world.copyStarts).toHaveLength(index + 1);
		world.now += 1;
		await runOrchestratorTick();
	}
});

for (const [gate, patch] of [
	["this boot is not proven healthy", { healthyState: null }],
	["packages changed since this boot", { statusSha256: "c".repeat(64) }],
	["the build changed", { buildId: "build-other" }],
] as const) {
	test(`a due repair starts nothing and stays owed while ${gate}`, async () => {
		const { world, boot, run } = await powerLossDevice(
			stuck("slot-sync-unit-absent"),
		);
		world.receipt = { ...evidence, ...patch };
		await boot();
		await run(60);
		expect(getOrchestratorState().phase).toBe("failed");
		expect(world.copyStarts).toEqual([]);
		world.receipt = evidence;
		await run(1);
		expect(world.copyStarts).toHaveLength(1);
	});
}

test("a repair the unit refuses (RAUC busy, or an update waiting in the spare slot) stays owed on the doubling schedule", async () => {
	const { world, boot } = await powerLossDevice(stuck("slot-sync-unit-absent"));
	await boot();
	for (const minutes of [15, 30]) {
		await runOrchestratorTick();
		expect(getOrchestratorState().phase).toBe("syncing");
		world.probe = { kind: "refused", exitCode: 75 };
		await runOrchestratorTick();
		expect(await loadOrchestratorState()).toMatchObject({
			phase: "failed",
			failureReason: "slot-sync-unit-absent",
			slotSync: { nextAttemptAt: world.now + minutes * MINUTE },
		});
		world.probe = { kind: "inactive-clean" };
		world.now += minutes * MINUTE;
	}
	expect(world.copyStarts).toHaveLength(2);
});

test("a repair whose start command got no answer is judged by the unit and retried", async () => {
	let starts = 0;
	const { world, boot } = await powerLossDevice(
		stuck("slot-sync-unit-absent"),
		{
			startSlotSync: async () => {
				starts++;
				throw new Error("systemctl timed out");
			},
		},
	);
	await boot();
	await runOrchestratorTick();
	expect(getOrchestratorState().phase).toBe("syncing");
	world.now += pastGrace(1);
	await runOrchestratorTick();
	expect(getOrchestratorState()).toMatchObject({
		phase: "failed",
		failureReason: "slot-sync-unit-absent",
	});
	world.now += 15 * MINUTE;
	await runOrchestratorTick();
	expect(starts).toBe(2);
});

for (const probe of [
	{ kind: "running" },
	{ kind: "absent" },
	{ kind: "failed", exitCode: 1 },
	{ kind: "refused", exitCode: 75 },
] satisfies SlotSyncProbeState[]) {
	test(`an interrupted mirror stays failed while its unit reads ${probe.kind}`, async () => {
		const before = stuck("slot-sync-unit-absent");
		const { world, boot } = await powerLossDevice(before, {
			inspectSlotSync: async () => probe,
		});
		await boot();
		await runOrchestratorTick();
		expect(await loadOrchestratorState()).toEqual(before);
		expect(world.copyStarts).toEqual([]);
	});
}

test("nothing is copied while the state file also claims an unsettled OS install", async () => {
	const { world, boot } = await powerLossDevice({
		...stuck("slot-sync-unit-absent"),
		osStageRecovery: {
			candidateKey: "candidate",
			activeAttemptId: "00000000-0000-4000-8000-000000000001",
			failedRounds: 0,
			nextRetryAt: null,
			mode: "automatic",
			reason: null,
		},
	});
	const bytes = await readFile(orchestratorStateFilePath(), "utf8");
	await boot();
	await runOrchestratorTick();
	expect(getOrchestratorState().phase).toBe("failed");
	expect(world.copyStarts).toEqual([]);
	expect(await readFile(orchestratorStateFilePath(), "utf8")).toBe(bytes);
});

test("an old receipt never ends the failure, even with both slots good; a new copy does", async () => {
	const before = notices();
	const { world, boot, finishCopy } = await powerLossDevice(
		stuck("slot-sync-incomplete"),
	);
	world.spare = "good";
	world.receipt = {
		...mirrored,
		receiptCompletedAt: new Date(START - 2 * MINUTE).toISOString(),
		receiptBuildId: "build-old",
		receiptImageVersion: "2026.11.0",
	};
	await boot();
	await runOrchestratorTick();
	expect(getOrchestratorState().phase).toBe("syncing");
	expect(world.copyStarts).toHaveLength(1);
	// The unit has not begun yet: the old receipt must not read as its result.
	world.spare = "good";
	world.probe = { kind: "inactive-clean" };
	await runOrchestratorTick();
	expect(getOrchestratorState().phase).toBe("syncing");
	expect(notices()).toEqual(before);
	world.now += MINUTE;
	finishCopy();
	await runOrchestratorTick();
	expect(getOrchestratorState()).toMatchObject({
		phase: "synced",
		failureReason: null,
	});
});

for (const [state, armed, spareInstall] of [
	["is armed", true, "unknown"],
	["is armed and stamped", true, "pending"],
	["finished installing and was never activated", false, "pending"],
] as const) {
	test(`nothing is copied over an OS update that ${state}`, async () => {
		const { world, boot, run } = await powerLossDevice(
			stuck("slot-sync-unit-absent"),
		);
		world.spare = "good";
		world.armed = armed;
		world.spareInstall = spareInstall;
		await boot();
		await run(30);
		expect(await checkUpdatesNow()).toEqual({
			started: false,
			reason: "repair_pending",
		});
		expect(getOrchestratorState().phase).toBe("failed");
		expect(world.copyStarts).toEqual([]);
	});
}

test("an ordinary mirror is not requested over an armed OS update either", async () => {
	const { world, boot, run } = await powerLossDevice(
		initialOrchestratorState(START),
	);
	world.armed = true;
	world.spareInstall = "pending";
	await boot();
	await run(5);
	expect(world.copyStarts).toEqual([]);
	world.armed = false;
	world.spareInstall = "consumed";
	await run(1);
	expect(world.copyStarts).toHaveLength(1);
});

for (const [name, armed, spareInstall] of [
	["was cut off or failed", false, "incomplete"],
	["was already activated", true, "consumed"],
	["was never installed", false, "unknown"],
] as const) {
	test(`an OS install that ${name} does not hold the repair back`, async () => {
		const { world, boot, run } = await powerLossDevice(
			stuck("slot-sync-unit-absent"),
		);
		world.armed = armed;
		world.spareInstall = spareInstall;
		await boot();
		await run(1);
		expect(world.copyStarts).toHaveLength(1);
	});
}

for (const reason of [
	"slot-sync failed (exit 1)",
	"slot-sync failed (exit 143)",
]) {
	test(`${reason} is never retried by itself; pressing Check copies again`, async () => {
		let resets = 0;
		const { world, boot, run } = await powerLossDevice(stuck(reason), {
			resetSlotSyncFailure: async () => {
				resets++;
				world.probe = { kind: "inactive-clean" };
			},
		});
		await boot();
		await run(24 * 60);
		expect(world.copyStarts).toEqual([]);
		world.probe = { kind: "failed", exitCode: 1 };
		expect(getOrchestratorWireState()).toMatchObject({
			phase: "failed",
			failure_reason: reason,
			can_check_now: true,
		});
		expect(await checkUpdatesNow()).toEqual({ started: true });
		expect(resets).toBe(1);
		expect(world.copyStarts).toHaveLength(1);
		await run(5);
		expect(world.spare).toBe("good");
		expect(await loadOrchestratorState()).toMatchObject({
			phase: "idle",
			failureReason: null,
		});
	});
}

test("pressing Check does not bypass a safety check, and says so", async () => {
	const { world, boot } = await powerLossDevice(stuck("slot-sync-unit-absent"));
	world.receipt = { ...evidence, healthyState: null };
	await boot();
	expect(await checkUpdatesNow()).toEqual({
		started: false,
		reason: "repair_pending",
	});
	expect(getOrchestratorState().phase).toBe("failed");
	expect(world.copyStarts).toEqual([]);
});

test("no other failure can start a mirror", () => {
	const event = { type: "SYNC_STARTED", now: 2_000 } as const;
	for (const reason of [
		"apt-exit-nonzero",
		"os_stage_outcome_unknown_after_restart",
		"commit_unit_absent_on_resume",
		"slot-sync-incomplete\n",
	]) {
		const state = stuck(reason);
		expect(reduceOrchestrator(state, event)).toBe(state);
	}
});
