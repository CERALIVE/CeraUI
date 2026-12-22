import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { setup } from "../modules/setup.ts";
import {
	getUpdateState,
	resetSoftwareUpdateCheckRunner,
	resetSoftwareUpdateRunner,
	resetSoftwareUpdateSizeRunner,
	resetSoftwareUpdateState,
	runUpdateDiscoveryAndReport,
	setSoftwareUpdateCheckRunner,
	setSoftwareUpdateRunner,
	setSoftwareUpdateSizeRunner,
	startSoftwareUpdate,
} from "../modules/system/software-updates.ts";
import { orchestratorStateFilePath } from "../modules/system/update-orchestrator/persistence.ts";
import {
	resetOrchestratorRuntimeForTest,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import { useIdleStreamLivenessForFile } from "./helpers/bind-session-owner.ts";
import {
	MINUTE,
	powerLossDevice,
	removePowerLossDevices,
	stuck,
} from "./helpers/slot-sync-power-loss.ts";
import { evidence } from "./helpers/slot-sync-runtime-harness.ts";
import { updateHarness } from "./software-updates-preflight-harness.ts";

useIdleStreamLivenessForFile();

const healthy = evidence.healthyState;
const HELD = { started: false, reason: "repair_pending" } as const;
const saved = { env: process.env.NODE_ENV, apt: setup.apt_update_enabled };
let installs = 0;
beforeEach(() => {
	// The mock seam must never stand in for the apt launch.
	process.env.NODE_ENV = "production";
	setup.apt_update_enabled = true;
	installs = 0;
	setOrchestratorStateForTest(initialOrchestratorState(0));
	setSoftwareUpdateRunner(() => {
		installs++;
		return { started: true };
	});
});
afterEach(async () => {
	jest.useRealTimers();
	await removePowerLossDevices();
	resetSoftwareUpdateRunner();
	resetSoftwareUpdateCheckRunner();
	resetSoftwareUpdateSizeRunner();
	resetSoftwareUpdateState();
	process.env.NODE_ENV = saved.env;
	setup.apt_update_enabled = saved.apt;
});

test("the package button installs nothing until the spare slot is repaired", async () => {
	const { boot, run, world } = await powerLossDevice(
		stuck("slot-sync-unit-absent"),
	);
	world.receipt = { ...world.receipt, healthyState: null };
	await boot();
	expect(startSoftwareUpdate()).toEqual(HELD);
	await run(1);
	expect(startSoftwareUpdate()).toEqual(HELD);
	world.receipt = { ...world.receipt, healthyState: healthy };
	await run(1);
	expect(world.copyStarts).toHaveLength(1);
	expect(startSoftwareUpdate()).toEqual(HELD);
	expect(installs).toBe(0);
	await run(5);
	expect(world.spare).toBe("good");
	expect(startSoftwareUpdate()).toEqual({ started: true });
	expect(installs).toBe(1);
});

test("the hold is closed in a new process until startup opens it", async () => {
	const path = `${import.meta.dir}/../modules/system/package-install-hold.ts`;
	const fresh = await import(`${path}?new-process`);
	expect(fresh.packageInstallHold()).toBe("check_unavailable");
});

for (const saved of [
	stuck("slot-sync-unit-absent"),
	initialOrchestratorState(0),
]) {
	test(`before startup has read a saved "${saved.phase}" state the package button installs nothing`, async () => {
		const { boot } = await powerLossDevice(saved);
		resetOrchestratorRuntimeForTest();
		const refused = { started: false, reason: "check_unavailable" } as const;
		expect(startSoftwareUpdate()).toEqual(refused);
		const reading = boot();
		expect(startSoftwareUpdate()).toEqual(refused);
		await reading;
		expect(startSoftwareUpdate()).toEqual(HELD);
		expect(installs).toBe(0);
	});
}

for (const [record, outcome] of [
	[stuck("slot-sync-unit-absent"), HELD],
	[stuck("apt-exit-nonzero"), { started: true }],
] as const) {
	test(`an invalid saved record that names ${record.failureReason} ${outcome.started ? "leaves the package button as it was" : "still holds the package button"}`, async () => {
		const { boot } = await powerLossDevice(record);
		const path = orchestratorStateFilePath();
		await writeFile(
			path,
			JSON.stringify({
				...JSON.parse(await readFile(path, "utf8")),
				osStageRecovery: { mode: "nonsense" },
			}),
		);
		await boot();
		expect(startSoftwareUpdate()).toEqual(outcome);
	});
}

test("a copy that reported its own error holds the package button too", async () => {
	const { boot } = await powerLossDevice(stuck("slot-sync failed (exit 1)"));
	await boot();
	expect(startSoftwareUpdate()).toEqual(HELD);
	expect(installs).toBe(0);
});

test("other failures leave the package button as it was", async () => {
	setOrchestratorStateForTest(stuck("apt-exit-nonzero"));
	expect(startSoftwareUpdate()).toEqual({ started: true });
});

test("an install accepted while a check runs is dropped if a repair becomes owed", async () => {
	jest.useFakeTimers();
	const discovery = Promise.withResolvers<null>();
	setSoftwareUpdateSizeRunner(() => discovery.promise);
	const running = runUpdateDiscoveryAndReport();
	expect(startSoftwareUpdate()).toEqual({ started: true });
	discovery.resolve(null);
	await running;
	setOrchestratorStateForTest(stuck("slot-sync-unit-absent"));
	jest.advanceTimersByTime(3_000);
	expect(installs).toBe(0);
	expect(getUpdateState().kind).toBe("failed");
});

test("an install already preparing does not launch once a copy has started", async () => {
	await using h = await updateHarness();
	resetSoftwareUpdateRunner();
	let checked:
		| Parameters<Parameters<typeof setSoftwareUpdateCheckRunner>[0]>[0]
		| undefined;
	setSoftwareUpdateCheckRunner((callback) => {
		checked = callback;
		return true;
	});
	h.beforeClean = async () => {
		setOrchestratorStateForTest({
			...initialOrchestratorState(MINUTE),
			phase: "syncing",
		});
	};
	expect(startSoftwareUpdate()).toEqual({ started: true });
	await checked?.(null, 0);
	expect(h.launches).toHaveLength(0);
	expect(await h.marker()).toBe(h.markerBefore);
});
