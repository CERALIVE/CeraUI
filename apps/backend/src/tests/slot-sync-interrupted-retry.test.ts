import { afterEach, expect, test } from "bun:test";
import { exists, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packageInstallHold } from "../modules/system/package-install-hold.ts";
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
import { parseSpareInstall } from "../modules/system/update-orchestrator/slot-status.ts";
import {
	readReceiptRetiredFor,
	retireSyncReceipt,
} from "../modules/system/update-orchestrator/slot-sync-state.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import { getPersistentNotifications } from "../modules/ui/notifications.ts";
import {
	MINUTE,
	mirrored,
	powerLossDevice,
	removePowerLossDevices,
	START,
	stuck,
	VERSION,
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
	["is armed", true, "none"],
	["is armed and stamped", true, "pending"],
	["finished installing and was never activated", false, "pending"],
	["may be there because RAUC's record cannot be read", false, "unknown"],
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
	world.spareInstall = "unknown";
	await run(5);
	expect(world.copyStarts).toEqual([]);
	world.spareInstall = "consumed";
	await run(1);
	expect(world.copyStarts).toHaveLength(1);
});

for (const [name, armed, spareInstall] of [
	["was cut off or failed", false, "incomplete"],
	["was already activated", true, "consumed"],
	["was never installed", false, "none"],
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

const rauc = await Bun.file(
	`${import.meta.dir}/fixtures/rauc/status-detailed-rock-5b-plus-rauc-1.15.txt`,
).json();
/** The Rock capture (booted from B, next boot B) with the spare slot A as the
 * copy script leaves it when power is lost: marked bad, the rest untouched. */
function raucAfterCut(
	change: (spare: Record<string, unknown>, document: typeof rauc) => void,
): string {
	const document = structuredClone(rauc);
	const slot = document.slots.find(
		(item: Record<string, unknown>) => "rootfs.0" in item,
	)["rootfs.0"];
	slot.boot_status = "bad";
	change(slot, document);
	return JSON.stringify(document);
}
const newerInstall = {
	installed: { timestamp: "2026-12-21T10:00:00Z", count: 4 },
	activated: { timestamp: "2026-09-30T06:00:24Z", count: 2 },
	status: "ok",
};
for (const [name, document, copies] of [
	["whose last OS update was activated", raucAfterCut(() => {}), 1],
	[
		"that never took an OS update",
		raucAfterCut((spare) => {
			spare.slot_status = { bundle: { compatible: null } };
		}),
		1,
	],
	[
		"that holds a newer OS update",
		raucAfterCut((spare) => {
			spare.slot_status = newerInstall;
		}),
		0,
	],
	[
		"that holds a newer OS update while RAUC cannot name the next boot slot",
		raucAfterCut((spare, status) => {
			spare.slot_status = newerInstall;
			status.boot_primary = null;
		}),
		0,
	],
	["whose RAUC status is cut short", "{", 0],
] as const) {
	test(`a cut-off copy into a spare slot ${name} is ${copies ? "made again" : "left alone"}`, async () => {
		const { world, boot, run } = await powerLossDevice(
			stuck("slot-sync-unit-absent"),
			{ readSpareInstall: async () => parseSpareInstall(document) },
		);
		await boot();
		await run(2);
		expect(world.copyStarts).toHaveLength(copies);
	});
}

for (const [name, receiptBuildId, receiptImageVersion] of [
	["another build", "build-old", "2026.11.0"],
	["this build", evidence.buildId, VERSION],
] as const) {
	test(`after the clock was set back, a receipt from ${name} never stands in for a copy that did not run`, async () => {
		const before = notices();
		let starts = 0;
		const { world, boot, restart, run } = await powerLossDevice(
			stuck("slot-sync-unit-absent"),
			{
				startSlotSync: async () => {
					starts++;
					throw new Error("not queued");
				},
			},
		);
		world.spare = "good";
		world.receipt = {
			...mirrored,
			receiptCompletedAt: new Date(START + 60 * MINUTE).toISOString(),
			receiptBuildId,
			receiptImageVersion,
		};
		await boot();
		// The clock passes the receipt's date at minute 60, just after a restart.
		for (let minute = 1; minute <= 12 * 60; minute++) {
			if (minute === 59) await restart();
			await run(1);
			expect(packageInstallHold()).toBe("repair_pending");
			expect(getOrchestratorState().failureReason).toBe(
				"slot-sync-unit-absent",
			);
		}
		expect(starts).toBeGreaterThan(3);
		expect(notices()).toEqual(before);
	});
}

/** Both slots read good and the receipt matches in every way, but it is older
 * than the failure: the clock was set back, and passes its date at minute 4. */
const oldReceipt = {
	...mirrored,
	receiptCompletedAt: new Date(START + 4 * MINUTE).toISOString(),
	receiptBuildId: evidence.buildId,
	receiptImageVersion: VERSION,
};

test("while a retry waits, a receipt from before the failure clears nothing, across a restart", async () => {
	const before = notices();
	const { world, boot, restart, run } = await powerLossDevice({
		...stuck("slot-sync-unit-absent"),
		slotSync: { nextAttemptAt: START + 15 * MINUTE, consecutiveRefusals: 1 },
	});
	world.spare = "good";
	world.receipt = oldReceipt;
	await boot();
	await run(3);
	await restart();
	for (let minute = 4; minute < 15; minute++) {
		await run(1);
		expect(packageInstallHold()).toBe("repair_pending");
	}
	expect(world.copyStarts).toEqual([]);
	expect(notices()).toEqual(before);
	await run(5);
	expect(world.copyStarts).toEqual([START + 15 * MINUTE]);
	expect(getOrchestratorState()).toMatchObject({
		phase: "idle",
		failureReason: null,
	});
});

test("while the old receipt cannot be removed, nothing clears the failure and nothing is copied, across a restart", async () => {
	const before = notices();
	let broken = true;
	const { world, boot, restart, run } = await powerLossDevice(
		stuck("slot-sync-unit-absent"),
		{
			retireSyncReceipt: async (failedAt) => {
				if (broken) throw new Error("EIO");
				world.receipt = evidence;
				world.retiredFor = failedAt;
			},
		},
	);
	world.spare = "good";
	world.receipt = oldReceipt;
	await boot();
	await run(3);
	await restart();
	for (let minute = 4; minute < 60; minute++) {
		await run(1);
		expect(packageInstallHold()).toBe("repair_pending");
	}
	expect(await checkUpdatesNow()).toEqual({
		started: false,
		reason: "repair_pending",
	});
	expect(world.copyStarts).toEqual([]);
	expect(notices()).toEqual(before);
	broken = false;
	await run(5);
	expect(world.copyStarts).toHaveLength(1);
	expect(getOrchestratorState().phase).toBe("idle");
});

for (const [name, content] of [
	["invalid bytes", Buffer.from([0xff, 0x0a])],
	["too much content", Buffer.alloc(5000, "1")],
] as const) {
	test(`a retirement note with ${name} is replaced, and the copy still starts`, async () => {
		const before = notices();
		const dir = await mkdtemp(join(tmpdir(), "ceraui-sync-note-"));
		try {
			const receipt = join(dir, "sync-receipt.json");
			const note = join(dir, "sync-receipt-retired-for");
			await writeFile(receipt, "{}");
			await writeFile(note, content);
			const { world, boot, run } = await powerLossDevice(
				stuck("slot-sync-unit-absent"),
				{
					readReceiptRetiredFor: () => readReceiptRetiredFor(note),
					retireSyncReceipt: async (failedAt) => {
						await retireSyncReceipt(failedAt, receipt, note);
						world.receipt = evidence;
					},
				},
			);
			world.spare = "good";
			world.receipt = oldReceipt;
			await boot();
			expect(await exists(receipt)).toBe(false);
			expect(await readReceiptRetiredFor(note)).toBe(START - MINUTE);
			expect(packageInstallHold()).toBe("repair_pending");
			expect(notices()).toEqual(before);
			await run(5);
			expect(world.copyStarts).toHaveLength(1);
			expect(getOrchestratorState().phase).toBe("idle");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
}

for (const restarts of [false, true]) {
	test(`a copy started by hand clears the failure${restarts ? ", also when CeraUI restarts before it notices" : ""}`, async () => {
		const { world, boot, restart, run, finishCopy } = await powerLossDevice(
			stuck("slot-sync failed (exit 1)"),
		);
		world.receipt = oldReceipt;
		await boot();
		await run(1);
		world.probe = { kind: "running" };
		world.copyStarts.push(world.now);
		await run(2);
		expect(getOrchestratorState().phase).toBe("failed");
		world.now += MINUTE;
		finishCopy();
		if (restarts) await restart();
		else await runOrchestratorTick();
		expect(getOrchestratorState()).toMatchObject({
			phase: "idle",
			failureReason: null,
			recoveredNotice: { kind: "slot-sync-recovered" },
		});
	});
}

test("a copy that finishes after the clock was set back still counts", async () => {
	const { world, boot, finishCopy } = await powerLossDevice(
		stuck("slot-sync-unit-absent"),
	);
	world.receipt = {
		...mirrored,
		receiptCompletedAt: new Date(START - 2 * MINUTE).toISOString(),
		receiptBuildId: evidence.buildId,
		receiptImageVersion: VERSION,
	};
	await boot();
	await runOrchestratorTick();
	expect(getOrchestratorState().phase).toBe("syncing");
	world.now -= 60 * MINUTE;
	finishCopy();
	await runOrchestratorTick();
	expect(getOrchestratorState()).toMatchObject({
		phase: "synced",
		failureReason: null,
	});
});

for (const [name, minutes, build] of [
	["dated in the future", 600, evidence.buildId],
	["from another build", 3, "build-old"],
	["dated just after the retry began", 3, evidence.buildId],
] as const) {
	test(`when CeraUI restarts during a repair that never ran, an old receipt ${name} does not settle it`, async () => {
		const { world, boot, restart } = await powerLossDevice(
			stuck("slot-sync-unit-absent"),
			{
				startSlotSync: async () => {
					throw new Error("not queued");
				},
			},
		);
		world.spare = "good";
		world.receipt = {
			...mirrored,
			receiptCompletedAt: new Date(START + minutes * MINUTE).toISOString(),
			receiptBuildId: build,
			receiptImageVersion: VERSION,
		};
		await boot();
		await runOrchestratorTick();
		expect(getOrchestratorState().phase).toBe("syncing");
		await restart();
		world.now += 5 * MINUTE;
		await runOrchestratorTick();
		expect(getOrchestratorState().phase).toBe("failed");
	});
}

test("when CeraUI restarts during a repair, the finished copy settles it", async () => {
	const { world, boot, restart, finishCopy } = await powerLossDevice(
		stuck("slot-sync-unit-absent"),
	);
	await boot();
	await runOrchestratorTick();
	await restart();
	world.now += 5 * MINUTE;
	finishCopy();
	await runOrchestratorTick();
	expect(getOrchestratorState().phase).toBe("synced");
});

test("retiring the receipt removes the file and notes the failure it was removed for", async () => {
	const dir = await mkdtemp(join(tmpdir(), "ceraui-sync-receipt-"));
	try {
		const receipt = join(dir, "sync-receipt.json");
		const note = join(dir, "sync-receipt-retired-for");
		expect(await readReceiptRetiredFor(note)).toBeNull();
		await writeFile(receipt, "{}");
		await retireSyncReceipt(START, receipt, note);
		expect(await exists(receipt)).toBe(false);
		expect(await readReceiptRetiredFor(note)).toBe(START);
		await retireSyncReceipt(START + 1, receipt, note);
		expect(await readReceiptRetiredFor(note)).toBe(START + 1);
		await writeFile(note, "yesterday\n");
		expect(await readReceiptRetiredFor(note)).toBeNull();
		// Not a damaged note but a wrong entry: refuse, never guess.
		await expect(readReceiptRetiredFor(dir)).rejects.toThrow(
			"not_regular_file",
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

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
