import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type UpdateCapabilities,
	type UpdateOrchestratorWireState,
	updateOrchestratorWireStateSchema,
} from "@ceraui/rpc/schemas";
import { SpawnTimeoutError } from "../helpers/bounded-spawn.ts";
import { logger } from "../helpers/logger.ts";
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
	KernelUpdateError,
	readKernelState,
	readSlotOverlay,
} from "../modules/system/update-orchestrator/kernel-state.ts";
import { saveOrchestratorState } from "../modules/system/update-orchestrator/persistence.ts";
import {
	checkUpdatesNow,
	getOrchestratorState,
	getOrchestratorWireState,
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
	kernelOverlay,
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

test.each([
	["staging", "kernel_interrupted"],
	["armed", "kernel_identity_mismatch"],
] as const)(
	"manual check stays closed for an unresolved %s journal",
	async (state, reason) => {
		await using device = await producer(recoverable);
		if (state === "armed") {
			await device.write("kernel-state.json", { ...kernelState, state });
			await device.write("slot-overlay-B.json", {
				status: "invalid",
				attempt: owner.id,
				reason: "kernel_staging",
			});
		}
		const pushes: UpdateOrchestratorWireState[] = [];
		setOrchestratorRuntimeDepsForTest(
			fakeDeps({
				...device.deps,
				publishWireState: (wire) => pushes.push(wire),
			}),
		);
		setOrchestratorStateForTest({
			...initialOrchestratorState(0),
			phase: "kernel-staging",
			...(state === "armed" ? { kernelAttempt: owner } : {}),
		});
		await runOrchestratorTick();
		const wire = updateOrchestratorWireStateSchema.parse(
			getOrchestratorWireState(),
		);
		expect(wire).toMatchObject({
			phase: "kernel-failed",
			failure_reason: reason,
		});
		expect(pushes.at(-1)).toEqual(wire);
		const result = await checkUpdatesNow();
		expect(result).toEqual({ started: false, reason: "busy" });
		expect(wire.can_check_now).toBe(result.started);
		expect(device.recoveries).toEqual([]);
		expect(device.arms).toEqual([]);
	},
);

test("an unrelated pending journal does not block the next manual check", async () => {
	await using device = await producer(recoverable);
	await device.write("kernel-state.json", {
		...stagingRecord,
		attempt: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
	});
	adopt(device);
	await runOrchestratorTick();
	const wire = getOrchestratorWireState();
	expect(wire.phase).toBe("idle");
	const result = await checkUpdatesNow();
	expect(result.started).toBe(true);
	expect(wire.can_check_now).toBe(result.started);
	expect(device.recoveries).toEqual([]);
});

test("a settled kernel failure permits reconciliation and discovery on the same click", async () => {
	await using device = await producer(recoverable);
	await device.settle();
	setOrchestratorRuntimeDepsForTest(fakeDeps(device.deps));
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "kernel-staging",
	});
	await runOrchestratorTick();
	const terminal = getOrchestratorWireState();
	expect(terminal.phase).toBe("kernel-failed");
	const result = await checkUpdatesNow();
	expect(result.started).toBe(true);
	expect(terminal.can_check_now).toBe(result.started);
});

test("the same kernel failure releases Check only with a settled journal", async () => {
	await using device = await producer(recoverable);
	await device.settle();
	const pushes: UpdateOrchestratorWireState[] = [];
	setOrchestratorRuntimeDepsForTest(
		fakeDeps({
			...device.deps,
			publishWireState: (wire) => pushes.push(wire),
		}),
	);
	setOrchestratorStateForTest({
		...initialOrchestratorState(0),
		phase: "kernel-staging",
	});
	await runOrchestratorTick();
	const terminal = getOrchestratorWireState();
	expect(terminal).toMatchObject({
		phase: "kernel-failed",
		failure_reason: "kernel_interrupted",
	});
	expect(terminal.can_check_now).toBe(true);
	// A new hold with identical phase and reason must still reach an open dialog.
	await device.write("kernel-state.json", stagingRecord);
	await runOrchestratorTick();
	expect(pushes.at(-1)).toEqual({ ...terminal, can_check_now: false });
	expect((await checkUpdatesNow()).started).toBe(false);
	await device.settle();
	await runOrchestratorTick();
	expect(getOrchestratorState().phase).toBe("idle");
	expect(pushes.at(-1)?.can_check_now).toBe(true);
});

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
		failureReason: "kernel_interrupted_reconnect",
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

test.each([
	["malformed JSON", '{"status":'],
	["unknown overlay member", JSON.stringify({ ...kernelOverlay, extra: true })],
	[
		"unknown kernel member",
		JSON.stringify({
			...kernelOverlay,
			kernel: { ...kernelOverlay.kernel, extra: true },
		}),
	],
	[
		"invalid base bundle identity",
		JSON.stringify({
			...kernelOverlay,
			base_bundle_identity: {
				...kernelOverlay.base_bundle_identity,
				extra: true,
			},
		}),
	],
] as const)(
	"an owned staged record with %s delegates to recovery, never activation",
	async (_label, overlay) => {
		await using device = await producer(recoverable);
		await device.write("kernel-state.json", kernelState);
		await writeFile(join(device.directory, "slot-overlay-B.json"), overlay);
		adopt(device);

		await runOrchestratorTick();

		expect(device.recoveries).toEqual([owner.id]);
		expect(device.arms).toEqual([]);
		expect(await installUpdatesNow({ scope: "kernel" })).toEqual({
			started: false,
			reason: "busy",
		});
		await device.settle();
		await runOrchestratorTick();
		await runOrchestratorTick();
		expect(getOrchestratorState().phase).toBe("idle");
		expect(device.recoveries).toEqual([owner.id]);
		expect(device.arms).toEqual([]);
	},
);

test("a legacy producer still refuses an owned staged record with an invalid overlay schema", async () => {
	await using device = await producer(kernelCapabilities);
	await device.write("kernel-state.json", kernelState);
	await device.write("slot-overlay-B.json", { ...kernelOverlay, extra: true });
	adopt(device);

	await expect(runOrchestratorTick()).rejects.toHaveProperty(
		"name",
		"ZodError",
	);
	expect(device.recoveries).toEqual([]);
	expect(device.arms).toEqual([]);
});

test.each([
	["package", "linux-image-7.2.1-ceralive-rk3588"],
	["version", "7.2.0-ceralive3"],
	["deb_sha256", "b".repeat(64)],
] as const)(
	"a same-UUID staged journal with a different %s cannot authorize recovery or activation",
	async (field, value) => {
		await using device = await producer(recoverable);
		const journal = { ...kernelState, [field]: value };
		const journalPath = join(device.directory, "kernel-state.json");
		await device.write("kernel-state.json", journal);
		await writeFile(
			join(device.directory, "slot-overlay-B.json"),
			'{"status":',
		);
		device.stage({ kind: "terminal", exitCode: 137 });
		const inspectRecovery = spyOn(device.kernel, "inspectRecovery");
		const removeDownload = spyOn(device.kernel, "removeDownload");
		adopt(device);

		await runOrchestratorTick();

		expect(device.recoveries).toEqual([]);
		await device.write("slot-overlay-B.json", {
			...kernelOverlay,
			kernel: { ...kernelOverlay.kernel, [field]: value },
		});
		expect(await installUpdatesNow({ scope: "kernel" })).toEqual({
			started: false,
			reason: "busy",
		});
		expect(getOrchestratorState()).toMatchObject({
			phase: "kernel-failed",
			failureReason: "kernel_identity_mismatch",
		});
		expect(inspectRecovery).not.toHaveBeenCalled();
		expect(device.recoveries).toEqual([]);
		expect(device.arms).toEqual([]);
		expect(removeDownload).not.toHaveBeenCalled();
		expect(device.launches()).toBe(0);
		expect(await readFile(journalPath, "utf8")).toBe(JSON.stringify(journal));
	},
);

test("a same-UUID terminal journal with a different digest cannot authorize cleanup or reopen admission", async () => {
	await using device = await producer(recoverable);
	const journal = {
		...kernelState,
		state: "failed" as const,
		reason: "kernel_staging_failed",
		deb_sha256: "b".repeat(64),
	};
	await device.write("kernel-state.json", journal);
	device.stage({ kind: "terminal", exitCode: 137 });
	const removeDownload = spyOn(device.kernel, "removeDownload");
	adopt(device);

	await runOrchestratorTick();

	expect(removeDownload).not.toHaveBeenCalled();
	expect(await readKernelState(device.directory)).toEqual(journal);
	expect(await checkUpdatesNow()).toEqual({ started: false, reason: "busy" });
	expect(await installUpdatesNow({ scope: "kernel" })).toEqual({
		started: false,
		reason: "busy",
	});
	expect(device.launches()).toBe(0);
});

test("a staged overlay read failure is not evidence of damage that authorizes recovery", async () => {
	await using device = await producer(recoverable);
	await device.write("kernel-state.json", kernelState);
	await mkdir(join(device.directory, "slot-overlay-B.json"));
	adopt(device);

	await expect(runOrchestratorTick()).rejects.toHaveProperty(
		"reason",
		"not_regular_file",
	);
	expect(device.recoveries).toEqual([]);
	expect(device.arms).toEqual([]);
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

test.each([
	new KernelUpdateError("kernel_stage_ownership_unknown"),
	new SpawnTimeoutError("systemctl show"),
	new TypeError("unexpected recovery probe fault"),
])(
	"a recovery probe failure at startup holds the staged commit until a later positive probe (%s)",
	async (probeError) => {
		await using device = await producer(recoverable);
		await device.write("kernel-state.json", kernelState);
		await device.write("slot-overlay-B.json", kernelOverlay);
		const inspect = device.kernel.inspectRecovery;
		device.kernel.inspectRecovery = async () => {
			throw probeError;
		};
		const warn = spyOn(logger, "warn");
		const runtime = runtimeFixture(device.deps);
		try {
			saveOrchestratorState(
				{
					...initialOrchestratorState(0),
					phase: "kernel-staging",
					kernelAttempt: owner,
				},
				runtime.file,
			);

			await startUpdateOrchestrator(runtime.deps);

			expect(getOrchestratorState()).toMatchObject({
				phase: "kernel-staging",
				failureReason: "kernel_stage_ownership_unknown",
			});
			expect(warn).toHaveBeenCalledWith(
				"update-orchestrator: kernel recovery unit probe failed",
				{ error: probeError },
			);
			expect(await checkUpdatesNow()).toEqual({
				started: false,
				reason: "busy",
			});
			expect(device.recoveries).toEqual([]);
			expect(device.arms).toEqual([]);
			device.kernel.inspectRecovery = inspect;
			await runOrchestratorTick();
			expect(device.arms).toEqual([false]);
		} finally {
			warn.mockRestore();
			runtime.cleanup();
		}
	},
);
