import { expect, test } from "bun:test";
import {
	kernelUpdateFailureReasonSchema,
	type UpdateCapabilities,
} from "@ceraui/rpc/schemas";
import {
	createKernelRuntime,
	defaultKernelEffects,
	KERNEL_RECOVERY_RETRY_MS,
	type KernelEffects,
} from "../modules/system/update-orchestrator/kernel-runtime.ts";
import type {
	KernelAttempt,
	KernelStageObservation,
} from "../modules/system/update-orchestrator/kernel-stage-job.ts";
import {
	type KernelState,
	KernelUpdateError,
	type SlotOverlay,
} from "../modules/system/update-orchestrator/kernel-state.ts";
import {
	initialOrchestratorState,
	type OrchestratorState,
} from "../modules/system/update-orchestrator/types.ts";
import {
	kernelCapabilities,
	kernelOverlay,
	kernelRecord,
	kernelState,
} from "./helpers/kernel-update-fixture.ts";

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
const staging: KernelState = {
	...kernelState,
	state: "staging",
	timestamps: { staging: "2026-10-20T00:00:00Z" },
};
const failed: KernelState = {
	...staging,
	state: "failed",
	reason: "kernel_interrupted",
	timestamps: { ...staging.timestamps, failed: "2026-10-21T00:00:01Z" },
};
const invalid: SlotOverlay = {
	status: "invalid",
	attempt: kernelState.attempt,
	reason: "kernel_staging",
};

function device(
	record: KernelState | null,
	initial: Partial<OrchestratorState> = {},
) {
	let state: OrchestratorState = {
		...initialOrchestratorState(0),
		phase: "kernel-staging",
		kernelAttempt: owner,
		...initial,
	};
	let current = record;
	let overlay: SlotOverlay | null =
		record?.state === "staging" ? null : kernelOverlay;
	let stage: KernelStageObservation = { kind: "absent" };
	let recovery: KernelStageObservation = { kind: "absent" };
	let caps = recoverable;
	let busy = false;
	let clock = Date.parse("2026-10-21T00:00:00Z");
	let submission: () => Promise<void> = async () => {
		recovery = { kind: "running" };
	};
	const recoveries: string[] = [];
	const arms: boolean[] = [];
	const notices: string[] = [];
	let launches = 0;
	let acks = 0;
	let removals = 0;
	let recoveryReads = 0;
	const effects: KernelEffects = {
		...defaultKernelEffects,
		discover: async () => kernelRecord,
		readState: async () => current,
		readOverlay: async () => overlay,
		readBooted: async () => kernelRecord,
		ensureHealthyState: async () => {},
		download: async () => "/var/tmp/fixture/next.deb",
		launch: async () => {
			launches++;
			stage = { kind: "running" };
		},
		inspect: async () => stage,
		recover: async (attempt) => {
			recoveries.push(attempt.id);
			await submission();
		},
		inspectRecovery: async () => {
			recoveryReads++;
			return recovery;
		},
		arm: async (now) => {
			arms.push(now);
		},
		acknowledge: () => {
			acks++;
			if (current) current = { ...current, acknowledged: true };
		},
		removeDownload: async () => {
			removals++;
		},
		notify: (notice) => {
			notices.push(notice.kind);
			return true;
		},
	};
	const lane = createKernelRuntime({
		effects: () => effects,
		state: () => state,
		set: (patch) => {
			state = { ...state, ...patch };
		},
		now: () => clock,
		capabilities: async () => caps,
		settings: async () => ({
			packagesAuto: true,
			systemAuto: true,
			channel: "stable",
			schedule: { mode: "any-idle", start: "03:00", end: "05:00" },
			allowPackagesOverCellular: true,
			allowSystemOverCellular: true,
		}),
		idle: async () => true,
		metered: async () => false,
		busy: () => busy,
		bootedSlot: async () => "A",
		activate: async (_now, action) => {
			await action();
			return true;
		},
	});
	return {
		lane,
		effects,
		recoveries,
		arms,
		notices,
		state: () => state,
		launches: () => launches,
		acks: () => acks,
		removals: () => removals,
		recoveryReads: () => recoveryReads,
		record: (value: KernelState | null) => {
			current = value;
		},
		overlay: (value: SlotOverlay | null) => {
			overlay = value;
		},
		stage: (value: KernelStageObservation) => {
			stage = value;
		},
		recovery: (value: KernelStageObservation) => {
			recovery = value;
		},
		caps: (value: UpdateCapabilities) => {
			caps = value;
		},
		busy: (value: boolean) => {
			busy = value;
		},
		advance: (ms: number) => {
			clock += ms;
		},
		submission: (value: () => Promise<void>) => {
			submission = value;
		},
		/** The producer settled the record and its unit exited 0 (RemainAfterExit). */
		settle: (value: KernelState | null, next: SlotOverlay | null) => {
			current = value;
			overlay = next;
			recovery = { kind: "terminal", exitCode: 0 };
		},
		/** The producer exited 75 without settling; --collect unloads the failed unit. */
		unresolved: () => {
			recovery = { kind: "absent" };
		},
	};
}

function untouched(f: ReturnType<typeof device>) {
	expect(f.arms).toEqual([]);
	expect(f.acks()).toBe(0);
	expect(f.removals()).toBe(0);
	expect(f.launches()).toBe(0);
}

// Row 1: owned running stage; unowned or unreadable stage unit.
test.each([
	["staging", staging],
	["staged with a pending overlay", kernelState],
] as const)(
	"an owned running stage blocks recovery and arming for %s",
	async (_label, record) => {
		const f = device(record);
		f.stage({ kind: "running" });
		expect(await f.lane.reconcile()).toBe(true);
		expect(f.state().phase).toBe("kernel-staging");
		expect(f.recoveries).toEqual([]);
		expect(f.recoveryReads()).toBe(0);
		expect(await f.lane.install(true)).toBe(false);
		untouched(f);
	},
);

test("an unowned or unreadable stage unit refuses every action", async () => {
	const f = device(staging, { phase: "kernel-failed" });
	f.effects.inspect = async () => {
		throw new KernelUpdateError("kernel_stage_ownership_unknown");
	};
	await expect(f.lane.reconcile()).rejects.toHaveProperty(
		"reason",
		"kernel_stage_ownership_unknown",
	);
	expect(f.recoveries).toEqual([]);
	expect(f.lane.busy()).toBe(true);
	expect(await f.lane.install(true)).toBe(false);
	untouched(f);
});

test("an unowned or unreadable recovery unit refuses another recovery", async () => {
	const f = device(staging, { phase: "kernel-failed" });
	f.effects.inspectRecovery = async () => {
		throw new KernelUpdateError("kernel_stage_ownership_unknown");
	};
	expect(await f.lane.reconcile()).toBe(true);
	expect(f.state()).toMatchObject({
		phase: "kernel-staging",
		failureReason: "kernel_stage_ownership_unknown",
	});
	expect(kernelUpdateFailureReasonSchema.parse(f.state().failureReason)).toBe(
		"kernel_stage_ownership_unknown",
	);
	expect(f.recoveries).toEqual([]);
	expect(f.lane.busy()).toBe(true);
	expect(await f.lane.install(true)).toBe(false);
	untouched(f);
});

test.each([undefined, { ...owner, deb: null }])(
	"without a persisted stage owner the unit cannot be proven absent, so recovery stays closed (%s)",
	async (kernelAttempt) => {
		const f = device(staging, { kernelAttempt });
		expect(await f.lane.reconcile()).toBe(true);
		expect(f.state()).toMatchObject({
			phase: "kernel-failed",
			failureReason: "kernel_interrupted",
		});
		expect(f.recoveries).toEqual([]);
		expect(f.recoveryReads()).toBe(0);
	},
);

test("an armed record with an invalid overlay cannot be armed again or handed to stage recovery", async () => {
	const f = device({ ...kernelState, state: "armed" });
	f.overlay(invalid);

	expect(await f.lane.reconcile()).toBe(true);
	expect(f.state()).toMatchObject({
		phase: "kernel-failed",
		failureReason: "kernel_identity_mismatch",
	});
	expect(await f.lane.install(true)).toBe(false);
	expect(f.recoveries).toEqual([]);
	untouched(f);
});

// Rows 2 and 3: abandoned staging with and without producer settlement.
test.each([
	["absent", { kind: "absent" }],
	["terminally killed", { kind: "terminal", exitCode: 137 }],
] as const)(
	"an abandoned staging record with a %s stage unit launches one recovery",
	async (_label, stage) => {
		const f = device(staging, {
			phase: "kernel-failed",
			failureReason: "kernel_interrupted",
		});
		f.stage(stage);
		expect(await f.lane.reconcile()).toBe(true);
		expect(f.recoveries).toEqual([owner.id]);
		expect(f.state()).toMatchObject({
			phase: "kernel-staging",
			failureReason: null,
		});
		expect(f.state().kernelAttempt).toEqual(owner);
		expect(f.lane.busy()).toBe(true);
		untouched(f);
	},
);

test("an unresolved recovery keeps the interrupted status and admission closed without launching an update", async () => {
	const f = device(staging);
	await f.lane.reconcile();
	f.unresolved();
	expect(await f.lane.reconcile()).toBe(true);
	expect(f.state()).toMatchObject({
		phase: "kernel-failed",
		failureReason: "kernel_interrupted_reconnect",
	});
	expect(await f.lane.summary()).toMatchObject({ state: "staging" });
	expect(f.lane.busy()).toBe(true);
	expect(await f.lane.install(true)).toBe(false);
	await f.lane.reconcile();
	expect(f.recoveries).toEqual([owner.id]);
	expect(f.notices).toEqual([]);
	untouched(f);
	f.advance(KERNEL_RECOVERY_RETRY_MS);
	await f.lane.reconcile();
	expect(f.recoveries).toEqual([owner.id, owner.id]);
	expect(f.state().phase).toBe("kernel-staging");
});

test("a durable producer settlement is read fresh, acknowledged once and reopens admission for one attempt", async () => {
	const f = device(staging);
	await f.lane.reconcile();
	f.settle(failed, invalid);
	expect(await f.lane.reconcile()).toBe(true);
	expect(f.state()).toMatchObject({
		phase: "kernel-failed",
		failureReason: "kernel_interrupted",
	});
	expect(f.acks()).toBe(0);
	expect(await f.lane.reconcile()).toBe(false);
	expect(f.state().phase).toBe("idle");
	expect(f.acks()).toBe(1);
	expect(f.removals()).toBe(1);
	expect(f.lane.busy()).toBe(false);
	expect(f.notices).toContain("refused");
	const [first, second] = await Promise.all([
		f.lane.install(true),
		f.lane.install(true),
	]);
	expect([first, second].filter(Boolean)).toHaveLength(1);
	expect(f.launches()).toBe(1);
	expect(f.state().kernelAttempt?.id).not.toBe(owner.id);
	expect(f.recoveries).toEqual([owner.id]);
	expect(f.arms).toEqual([]);
});

test("a recoverer claiming success over an unsettled record keeps the gate closed and is not repeated", async () => {
	const f = device(staging);
	await f.lane.reconcile();
	f.settle(staging, null);
	expect(await f.lane.reconcile()).toBe(true);
	expect(f.state()).toMatchObject({
		phase: "kernel-failed",
		failureReason: "kernel_interrupted_reconnect",
	});
	f.advance(KERNEL_RECOVERY_RETRY_MS * 4);
	expect(await f.lane.reconcile()).toBe(true);
	expect(f.recoveries).toEqual([owner.id]);
	expect(f.notices).toEqual([]);
	expect(await f.lane.install(true)).toBe(false);
	untouched(f);
});

// Row 4: a durable commit with a stale or missing transient unit.
test.each([
	["terminal nonzero", { kind: "terminal", exitCode: 137 }],
	["terminal 75", { kind: "terminal", exitCode: 75 }],
	["missing", { kind: "absent" }],
] as const)(
	"a validated staged commit with a %s stage unit takes the normal arming path",
	async (_label, stage) => {
		const f = device(kernelState);
		f.stage(stage);
		expect(await f.lane.reconcile()).toBe(true);
		expect(f.state()).toMatchObject({
			phase: "kernel-staged",
			failureReason: null,
		});
		expect(f.arms).toEqual([false]);
		expect(f.recoveries).toEqual([]);
		expect(f.notices).toEqual(["kernel-staged"]);
	},
);

test("a recoverer still running over a staged record defers arming", async () => {
	const f = device(kernelState);
	f.stage({ kind: "terminal", exitCode: 137 });
	f.recovery({ kind: "running" });
	expect(await f.lane.reconcile()).toBe(true);
	expect(f.state().phase).toBe("kernel-staging");
	expect(f.arms).toEqual([]);
	expect(f.recoveries).toEqual([]);
	f.settle(kernelState, kernelOverlay);
	await f.lane.reconcile();
	expect(f.arms).toEqual([false]);
	expect(f.recoveries).toEqual([]);
});

// Row 5: staged with an invalid, missing or contradictory overlay.
test.each([
	["invalid", invalid, { kind: "absent" }, "kernel_identity_mismatch"],
	["missing", null, { kind: "absent" }, "kernel_identity_mismatch"],
	[
		"another attempt's",
		{ ...kernelOverlay, attempt: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
		{ kind: "absent" },
		"kernel_identity_mismatch",
	],
	[
		"another package's",
		{
			...kernelOverlay,
			kernel: { ...kernelOverlay.kernel, deb_sha256: "b".repeat(64) },
		},
		{ kind: "terminal", exitCode: 75 },
		"kernel_staging_failed",
	],
	[
		"confirmed",
		{ ...kernelOverlay, status: "confirmed" },
		{ kind: "terminal", exitCode: 137 },
		"kernel_staging_failed",
	],
] as const)(
	"staged with %s overlay never arms; it recovers or reports the unresolved abort",
	async (_label, overlay, stage, reason) => {
		const f = device(kernelState);
		f.overlay(overlay);
		f.stage(stage);
		expect(await f.lane.reconcile()).toBe(true);
		expect(f.recoveries).toEqual([owner.id]);
		expect(f.state().phase).toBe("kernel-staging");
		f.unresolved();
		expect(await f.lane.reconcile()).toBe(true);
		expect(f.state()).toMatchObject({
			phase: "kernel-failed",
			failureReason: reason,
		});
		expect(await f.lane.install(true)).toBe(false);
		untouched(f);
		f.advance(KERNEL_RECOVERY_RETRY_MS);
		await f.lane.reconcile();
		f.settle({ ...failed, reason: "kernel_staging_failed" }, invalid);
		await f.lane.reconcile();
		expect(await f.lane.reconcile()).toBe(false);
		expect(f.state().phase).toBe("idle");
		expect(f.recoveries).toEqual([owner.id, owner.id]);
		expect(f.arms).toEqual([]);
		expect(f.acks()).toBe(1);
	},
);

// Row 6: lock busy, state change before the lock, lost reply, repeated tick or request.
test("a busy shared lock is an unresolved run, not success, and is retried only after the pacing interval", async () => {
	const f = device(staging);
	f.submission(async () => f.unresolved());
	await f.lane.reconcile();
	expect(await f.lane.reconcile()).toBe(true);
	expect(f.state()).toMatchObject({
		phase: "kernel-failed",
		failureReason: "kernel_interrupted_reconnect",
	});
	f.advance(KERNEL_RECOVERY_RETRY_MS - 1);
	await f.lane.reconcile();
	expect(f.recoveries).toEqual([owner.id]);
	f.advance(1);
	await f.lane.reconcile();
	expect(f.recoveries).toEqual([owner.id, owner.id]);
	expect(f.notices).toEqual([]);
	untouched(f);
});

test("a failed recovery unit is not resubmitted until its name is absent", async () => {
	const f = device(staging);
	await f.lane.reconcile();
	f.recovery({ kind: "terminal", exitCode: 75 });
	f.advance(KERNEL_RECOVERY_RETRY_MS);

	expect(await f.lane.reconcile()).toBe(true);
	expect(f.recoveries).toEqual([owner.id]);
	expect(f.state().phase).toBe("kernel-failed");
	untouched(f);

	f.unresolved();
	expect(await f.lane.reconcile()).toBe(true);
	expect(f.recoveries).toEqual([owner.id, owner.id]);
	expect(f.state().phase).toBe("kernel-staging");
});

test("a record that changes before the recoverer takes the lock is decided from the fresh record", async () => {
	const f = device(staging);
	f.stage({ kind: "terminal", exitCode: 137 });
	f.submission(async () => {
		// The original writer committed before the queued recoverer ran; it exits 0 unchanged.
		f.settle(kernelState, kernelOverlay);
	});
	await f.lane.reconcile();
	expect(await f.lane.reconcile()).toBe(true);
	expect(f.state()).toMatchObject({
		phase: "kernel-staged",
		failureReason: null,
	});
	expect(f.arms).toEqual([false]);
	expect(f.notices).not.toContain("refused");
	expect(f.recoveries).toEqual([owner.id]);
});

test("a record replaced by another attempt before the lock is never this attempt's success", async () => {
	const f = device(staging);
	f.submission(async () => {
		f.settle(
			{
				...failed,
				attempt: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
				state: "succeeded",
				acknowledged: true,
			},
			null,
		);
	});
	await f.lane.reconcile();
	await f.lane.reconcile();
	expect(f.state()).toMatchObject({
		phase: "kernel-failed",
		failureReason: "kernel_interrupted",
	});
	expect(await f.lane.summary()).toMatchObject({
		state: "failed",
		version: owner.version,
		reason: "kernel_interrupted",
	});
	expect(f.notices).toEqual([]);
	expect(f.recoveries).toEqual([owner.id]);
	expect(f.arms).toEqual([]);
});

test("a lost submission reply whose unit did start is observed, never resubmitted", async () => {
	const f = device(staging);
	f.submission(async () => {
		f.recovery({ kind: "running" });
		throw new KernelUpdateError("kernel_recovery_launch_failed");
	});
	expect(await f.lane.reconcile()).toBe(true);
	expect(f.state()).toMatchObject({
		phase: "kernel-staging",
		failureReason: "kernel_stage_ownership_unknown",
	});
	f.advance(KERNEL_RECOVERY_RETRY_MS * 2);
	expect(await f.lane.reconcile()).toBe(true);
	expect(f.state()).toMatchObject({
		phase: "kernel-staging",
		failureReason: null,
	});
	expect(f.recoveries).toEqual([owner.id]);
	untouched(f);
});

test("a lost submission reply whose unit never started is retried only after the pacing interval", async () => {
	const f = device(staging);
	f.submission(async () => {
		throw new KernelUpdateError("kernel_recovery_launch_failed");
	});
	await f.lane.reconcile();
	expect(await f.lane.reconcile()).toBe(true);
	expect(f.state()).toMatchObject({
		phase: "kernel-failed",
		failureReason: "kernel_interrupted_reconnect",
	});
	expect(kernelUpdateFailureReasonSchema.parse(f.state().failureReason)).toBe(
		"kernel_interrupted_reconnect",
	);
	expect(f.recoveries).toEqual([owner.id]);
	f.advance(KERNEL_RECOVERY_RETRY_MS);
	await f.lane.reconcile();
	expect(f.recoveries).toEqual([owner.id, owner.id]);
});

test("overlapping and repeated reconciles submit one recovery while it runs", async () => {
	const f = device(staging);
	const entered = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>();
	f.submission(async () => {
		f.recovery({ kind: "running" });
		entered.resolve();
		await reply.promise;
	});
	const first = f.lane.reconcile();
	await entered.promise;
	const second = f.lane.reconcile();
	reply.resolve();
	expect(await Promise.all([first, second])).toEqual([true, true]);
	for (let tick = 0; tick < 5; tick++) {
		f.advance(KERNEL_RECOVERY_RETRY_MS);
		expect(await f.lane.reconcile()).toBe(true);
	}
	expect(f.recoveries).toEqual([owner.id]);
	expect(f.state().phase).toBe("kernel-staging");
	untouched(f);
});

test("another busy update defers recovery without hiding the interrupted status", async () => {
	const f = device(staging, {
		phase: "kernel-failed",
		failureReason: "kernel_interrupted",
	});
	f.busy(true);
	expect(await f.lane.reconcile()).toBe(true);
	expect(f.state()).toMatchObject({
		phase: "kernel-failed",
		failureReason: "kernel_interrupted_reconnect",
	});
	expect(f.recoveries).toEqual([]);
	f.busy(false);
	await f.lane.reconcile();
	expect(f.recoveries).toEqual([owner.id]);
});

// Row 8: old image or rollback into an incompatible producer.
test.each<[string, UpdateCapabilities]>([
	["an image without the feature", kernelCapabilities],
	[
		"the feature without kernel staging",
		{ mode: "capable", features: ["apt-all-packages", "kernel-stage-recover"] },
	],
	[
		"a legacy declaration",
		{ mode: "legacy", features: ["kernel-apt-stage", "kernel-stage-recover"] },
	],
])(
	"%s keeps today's dead ends and never reaches the recoverer",
	async (_label, caps) => {
		const never = async (): Promise<never> => {
			throw new Error("recovery path reached without the producer capability");
		};
		const f = device(staging, { phase: "kernel-failed" });
		f.caps(caps);
		f.effects.recover = never;
		f.effects.inspectRecovery = never;
		expect(await f.lane.reconcile()).toBe(true);
		expect(f.state()).toMatchObject({
			phase: "kernel-failed",
			failureReason: "kernel_interrupted",
		});
		f.record(kernelState);
		f.overlay(kernelOverlay);
		f.stage({ kind: "terminal", exitCode: 137 });
		expect(await f.lane.reconcile()).toBe(true);
		expect(f.state()).toMatchObject({
			phase: "kernel-failed",
			failureReason: "kernel_staging_failed",
		});
		expect(f.arms).toEqual([]);
		expect(f.recoveries).toEqual([]);
	},
);

test("a rollback into a producer without the feature stops further recovery calls", async () => {
	const f = device(staging);
	await f.lane.reconcile();
	const reads = f.recoveryReads();
	f.unresolved();
	f.caps(kernelCapabilities);
	f.advance(KERNEL_RECOVERY_RETRY_MS * 2);
	expect(await f.lane.reconcile()).toBe(true);
	expect(f.state()).toMatchObject({
		phase: "kernel-failed",
		failureReason: "kernel_interrupted",
	});
	expect(f.recoveries).toEqual([owner.id]);
	expect(f.recoveryReads()).toBe(reads);
});
