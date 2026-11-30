import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UpdateCapabilities } from "@ceraui/rpc/schemas";
import {
	defaultKernelEffects,
	KERNEL_RECOVERY_RETRY_MS,
	type KernelEffects,
} from "../modules/system/update-orchestrator/kernel-runtime.ts";
import type {
	KernelAttempt,
	KernelStageObservation,
} from "../modules/system/update-orchestrator/kernel-stage-job.ts";
import {
	acknowledgeKernelState,
	readKernelState,
	readSlotOverlay,
} from "../modules/system/update-orchestrator/kernel-state.ts";
import { saveOrchestratorState } from "../modules/system/update-orchestrator/persistence.ts";
import {
	checkUpdatesNow,
	getOrchestratorState,
	installUpdatesNow,
	resetOrchestratorRuntimeForTest,
	runOrchestratorTick,
	setOrchestratorRuntimeDepsForTest,
	setOrchestratorStateForTest,
	startUpdateOrchestrator,
} from "../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import { useSessionOwnerForFile } from "./helpers/bind-session-owner.ts";
import {
	kernelCapabilities,
	kernelRecord,
	kernelState,
} from "./helpers/kernel-update-fixture.ts";
import { fakeDeps } from "./helpers/orchestrator-runtime-harness.ts";
import { runtimeFixture } from "./helpers/os-unlaunched-runtime-fixture.ts";

useSessionOwnerForFile();
afterEach(resetOrchestratorRuntimeForTest);

const recoverable: UpdateCapabilities = {
	mode: "capable",
	features: ["apt-all-packages", "kernel-apt-stage", "kernel-stage-recover"],
};
const owner: KernelAttempt = {
	id: kernelState.attempt,
	package: kernelRecord.package,
	version: kernelRecord.version,
	deb_sha256: kernelRecord.deb_sha256,
	deb: "/var/tmp/fixture/kernel.deb",
};
const contract = new URL("./fixtures/kernel-state-contract/", import.meta.url);
const stagingRecord = {
	...kernelState,
	state: "staging",
	timestamps: { staging: "2026-10-20T00:00:00Z" },
};
const slots = [
	{
		name: "rootfs.0",
		bootname: "A",
		state: "booted",
		bootStatus: "good",
		version: "2026.10.0",
		lastSyncedAt: null,
	},
	{
		name: "rootfs.1",
		bootname: "B",
		state: "inactive",
		bootStatus: "good",
		version: "2026.10.0",
		lastSyncedAt: null,
	},
] as const;

/** Real producer files under strict readers; only the systemd units and the recoverer are injected. */
async function producer(caps: UpdateCapabilities) {
	const directory = await mkdtemp(join(tmpdir(), "kernel-recovery-runtime-"));
	let clock = Date.parse("2026-10-21T00:00:00Z");
	let stage: KernelStageObservation = { kind: "absent" };
	let recovery: KernelStageObservation = { kind: "absent" };
	let onRecover = async () => {
		recovery = { kind: "running" };
	};
	const recoveries: string[] = [];
	const arms: boolean[] = [];
	let launches = 0;
	const write = (name: string, value: unknown) =>
		writeFile(join(directory, name), JSON.stringify(value));
	await write("kernel-state.json", stagingRecord);
	const kernel: KernelEffects = {
		...defaultKernelEffects,
		discover: async () => kernelRecord,
		readState: () => readKernelState(directory),
		readOverlay: (slot) => readSlotOverlay(slot, directory),
		readBooted: async () => ({ ...kernelRecord, version: "7.2.0-ceralive1" }),
		ensureHealthyState: async () => {},
		download: async () => "/var/tmp/fixture/next.deb",
		launch: async () => {
			launches++;
			stage = { kind: "running" };
		},
		inspect: async () => stage,
		recover: async (attempt) => {
			recoveries.push(attempt.id);
			await onRecover();
		},
		inspectRecovery: async () => recovery,
		arm: async (now) => {
			arms.push(now);
		},
		acknowledge: (attempt) => acknowledgeKernelState(attempt, directory),
		removeDownload: async () => {},
		notify: () => true,
	};
	const deps = {
		now: () => clock,
		loadCapabilities: async () => caps,
		isUpdateAdmissionReady: async () => true,
		readRootSlots: async () => slots,
		kernel,
	};
	return {
		directory,
		deps,
		kernel,
		recoveries,
		arms,
		launches: () => launches,
		write,
		stage: (value: KernelStageObservation) => {
			stage = value;
		},
		onRecover: (value: () => Promise<void>) => {
			onRecover = value;
		},
		/** The recoverer wrote a durable terminal record and exited 0. */
		settle: async () => {
			await write("kernel-state.json", {
				...stagingRecord,
				state: "failed",
				reason: "kernel_interrupted",
				timestamps: {
					...stagingRecord.timestamps,
					failed: "2026-10-21T00:00:01Z",
				},
			});
			await write("slot-overlay-B.json", {
				status: "invalid",
				attempt: owner.id,
				reason: "kernel_interrupted",
			});
			recovery = { kind: "terminal", exitCode: 0 };
		},
		/** The recoverer exited 75 without settling; --collect unloads the failed unit. */
		unresolved: () => {
			recovery = { kind: "absent" };
		},
		advance: (ms: number) => {
			clock += ms;
		},
		[Symbol.asyncDispose]: () =>
			rm(directory, { recursive: true, force: true }),
	};
}

function adopt(device: Awaited<ReturnType<typeof producer>>) {
	setOrchestratorRuntimeDepsForTest(fakeDeps(device.deps));
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "kernel-failed",
		failureReason: "kernel_interrupted",
		kernelAttempt: owner,
	});
}

test("the scheduler recovers an orphaned staging record once, then the normal install path admits one new attempt", async () => {
	await using device = await producer(recoverable);
	adopt(device);
	await runOrchestratorTick();
	expect(device.recoveries).toEqual([owner.id]);
	expect(getOrchestratorState().phase).toBe("kernel-staging");
	expect(await installUpdatesNow({ scope: "kernel" })).toEqual({
		started: false,
		reason: "busy",
	});
	expect(await checkUpdatesNow()).toEqual({ started: false, reason: "busy" });
	await runOrchestratorTick();
	expect(device.recoveries).toEqual([owner.id]);
	await device.settle();
	await runOrchestratorTick();
	expect(getOrchestratorState()).toMatchObject({
		phase: "kernel-failed",
		failureReason: "kernel_interrupted",
	});
	await runOrchestratorTick();
	expect(getOrchestratorState().phase).toBe("idle");
	expect(
		JSON.parse(
			await readFile(join(device.directory, "kernel-state.json"), "utf8"),
		),
	).toEqual({
		...stagingRecord,
		state: "failed",
		reason: "kernel_interrupted",
		timestamps: { ...stagingRecord.timestamps, failed: "2026-10-21T00:00:01Z" },
		acknowledged: true,
	});
	const outcomes = await Promise.all([
		installUpdatesNow({ scope: "kernel" }),
		installUpdatesNow({ scope: "kernel" }),
	]);
	expect(outcomes.filter((outcome) => outcome.started)).toHaveLength(1);
	expect(device.launches()).toBe(1);
	expect(getOrchestratorState().kernelAttempt?.id).not.toBe(owner.id);
	expect(device.recoveries).toEqual([owner.id]);
	expect(device.arms).toEqual([]);
});

test("manual check and install enter the same recovery; an unresolved recoverer keeps admission closed without success", async () => {
	await using device = await producer(recoverable);
	adopt(device);
	expect(await checkUpdatesNow()).toEqual({ started: false, reason: "busy" });
	expect(device.recoveries).toEqual([owner.id]);
	device.unresolved();
	expect(await installUpdatesNow({ scope: "kernel" })).toEqual({
		started: false,
		reason: "busy",
	});
	expect(await installUpdatesNow()).toEqual({ started: false, reason: "busy" });
	expect(getOrchestratorState()).toMatchObject({
		phase: "kernel-failed",
		failureReason: "kernel_interrupted",
	});
	expect(device.recoveries).toEqual([owner.id]);
	expect(device.launches()).toBe(0);
	device.advance(KERNEL_RECOVERY_RETRY_MS);
	await runOrchestratorTick();
	expect(device.recoveries).toEqual([owner.id, owner.id]);
});

test("a committed staged record with a stale nonzero stage exit arms from the scheduler", async () => {
	await using device = await producer(recoverable);
	await writeFile(
		join(device.directory, "kernel-state.json"),
		await readFile(new URL("staged-state.json", contract)),
	);
	await writeFile(
		join(device.directory, "slot-overlay-B.json"),
		await readFile(new URL("pending-overlay.json", contract)),
	);
	device.stage({ kind: "terminal", exitCode: 137 });
	adopt(device);
	await runOrchestratorTick();
	expect(getOrchestratorState()).toMatchObject({
		phase: "kernel-staged",
		failureReason: null,
	});
	expect(device.arms).toEqual([false]);
	expect(device.recoveries).toEqual([]);
});

test("an image without kernel-stage-recover keeps the interrupted dead end through every entry point", async () => {
	await using device = await producer(kernelCapabilities);
	const never = async (): Promise<never> => {
		throw new Error("recovery path reached without the producer capability");
	};
	device.kernel.recover = never;
	device.kernel.inspectRecovery = never;
	adopt(device);
	await runOrchestratorTick();
	expect(await checkUpdatesNow()).toEqual({ started: false, reason: "busy" });
	expect(await installUpdatesNow({ scope: "kernel" })).toEqual({
		started: false,
		reason: "busy",
	});
	expect(getOrchestratorState()).toMatchObject({
		phase: "kernel-failed",
		failureReason: "kernel_interrupted",
	});
	expect(device.recoveries).toEqual([]);
	expect(device.launches()).toBe(0);
});

test("backend startup reconciliation launches the recovery for a persisted interrupted attempt", async () => {
	await using device = await producer(recoverable);
	const runtime = runtimeFixture({
		...device.deps,
		startSlotSync: async () => {},
	});
	try {
		saveOrchestratorState(
			{
				...initialOrchestratorState(0),
				phase: "kernel-failed",
				failureReason: "kernel_interrupted",
				kernelAttempt: owner,
			},
			runtime.file,
		);
		await startUpdateOrchestrator(runtime.deps);
		expect(device.recoveries).toEqual([owner.id]);
		expect(getOrchestratorState()).toMatchObject({
			phase: "kernel-staging",
			kernelAttempt: owner,
		});
	} finally {
		runtime.cleanup();
	}
});
