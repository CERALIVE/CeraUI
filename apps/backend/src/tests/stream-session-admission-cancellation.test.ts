import { afterEach, describe, expect, test } from "bun:test";
import { readMutationEntry } from "../modules/modems/mutation-journal.ts";
import {
	withJournaledModemMutation,
	withModemMutation,
} from "../modules/modems/mutation-lease.ts";
import {
	isLifecycleHeld,
	isModemMutationHeld,
	resetLifecycleInterlock,
	streamingBlockingMutation,
	tryAcquireLifecycle,
} from "../modules/streaming/lifecycle-admission.ts";
import { isRecoveryPending } from "../modules/streaming/recovery-barrier.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import {
	admitAndPrepareStreamStart,
	resetOrchestratorRuntimeForTest,
	type StreamStartUpdateAdmission,
	setOrchestratorStateForTest,
} from "../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../modules/system/update-orchestrator/types.ts";
import {
	deferred,
	seedFailedMutation,
	useJournalReconciliationHarness,
} from "./helpers/journal-reconciliation-harness.ts";
import { seedRetirement } from "./helpers/retirement-exclusion-harness.ts";

afterEach(() => {
	resetLifecycleInterlock();
	resetOrchestratorRuntimeForTest();
});

describe("Start across journal publication", () => {
	const harness = useJournalReconciliationHarness();
	const key = "usb:a";

	async function start() {
		let launches = 0;
		const session = createStreamSessionOrchestrator({
			createAttemptId: () => "publication",
			setStreamingStatus: () => {},
			stopRuntime: async () => {},
			queryRuntime: async () => "idle",
			admitLifecycle: () => tryAcquireLifecycle("streaming"),
			recoveryPending: isRecoveryPending,
			blockingMutation: streamingBlockingMutation,
			markStreamingForOta: () => true,
		});
		const result = await session.start({
			origin: "ui",
			launch: async () => {
				launches++;
			},
		});
		return {
			outcome:
				result.result === "failed" ? result.failure.class : result.result,
			launches,
		};
	}

	test("no Start or same-key write slips between a failed mutation and its published block", async () => {
		const armed = deferred();
		const finish = deferred();
		const presence = harness.pausePresence();
		const mutation = withJournaledModemMutation(
			key,
			"usb-mode",
			{},
			async () => {
				armed.release();
				await finish.promise;
				return { confirmed: false, value: "blocked" };
			},
		);
		const retry = () => withModemMutation(key, async () => "ran");
		const busy = { outcome: "modem_transition_active", launches: 0 } as const;
		const inProgress = { ok: false, refusal: "mutation_in_progress" } as const;
		try {
			await armed.promise;
			expect(await start()).toEqual(busy);
			expect(await retry()).toEqual(inProgress);
			finish.release();
			await presence.entered;
			expect((await readMutationEntry(key))?.state).toBe("failed");
			expect(streamingBlockingMutation()).toBeUndefined();
			expect(await start()).toEqual(busy);
			expect(await retry()).toEqual(inProgress);
			expect(await withModemMutation("usb:b", async () => "ran")).toEqual({
				ok: true,
				value: "ran",
			});
		} finally {
			finish.release();
			presence.release();
			await mutation;
		}
		expect(await mutation).toEqual({ ok: true, value: "blocked" });
		expect(isModemMutationHeld(key)).toBe(false);
		expect(await start()).toEqual({ outcome: "mutation_blocked", launches: 0 });
		expect(await retry()).toEqual({ ok: false, refusal: "mutation_blocked" });
	});

	test("a concurrent journal revision hands Start to recovery, not a stale block", async () => {
		const presence = harness.pausePresence();
		const operation = withJournaledModemMutation(
			key,
			"usb-mode",
			{},
			async () => ({ confirmed: false, value: "failed" }),
		);
		try {
			await presence.entered;
			await seedFailedMutation("usb:b");
			expect(isModemMutationHeld(key)).toBe(true);
		} finally {
			presence.release();
			await operation;
		}
		expect(isModemMutationHeld(key)).toBe(false);
		expect(streamingBlockingMutation()).toBeUndefined();
		expect(await start()).toEqual({ outcome: "recovery_pending", launches: 0 });
	});

	for (const [state, refusal] of [
		["decommissioned", "device_decommissioned"],
		["recommission-pending", "rebaseline_required"],
	] as const) {
		test(`confirmed retirement beside ${state} permits Start but not that device`, async () => {
			await seedRetirement(state, "usb:b");
			const result = await withJournaledModemMutation(
				key,
				"usb-mode",
				{},
				async () => ({
					confirmed: true,
					value: "unchanged",
				}),
			);
			expect(result).toEqual({ ok: true, value: "unchanged" });
			expect(await readMutationEntry(key)).toBeUndefined();
			expect(await withModemMutation("usb:b", async () => "ran")).toEqual({
				ok: false,
				refusal,
			});
			expect(await start()).toEqual({ outcome: "started", launches: 1 });
		});
	}
});

test("Stop cancels a held D8 admission before launch or OTA marking and releases its real lease", async () => {
	// Given real mutual exclusion and a pending allowed admission.
	const admission = Promise.withResolvers<StreamStartUpdateAdmission>();
	const marks: string[] = [];
	let launches = 0;
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "held-admission",
		setStreamingStatus: () => {},
		stopRuntime: async () => {},
		queryRuntime: async () => "idle",
		admitLifecycle: () => tryAcquireLifecycle("streaming"),
		admitUpdate: () => admission.promise,
		markStreamingForOta: () => marks.push("mark"),
		unmarkStreamingForOta: () => marks.push("unmark"),
	});
	const start = session.start({
		origin: "ui",
		launch: async () => {
			launches += 1;
		},
	});
	expect(isLifecycleHeld()).toBe(true);
	// When Stop precedes the admission answer.
	const stop = await session.stop("operator");
	admission.resolve({ allowed: true });
	const result = await start;
	// Then the old generation cannot create media or a later OTA sentinel.
	expect(stop).toEqual({ result: "stopped" });
	expect(result).toEqual({
		result: "cancelled",
		attemptId: "held-admission",
		stopCause: "operator",
	});
	expect(launches).toBe(0);
	expect(marks).not.toContain("mark");
	expect(session.snapshot().state).toBe("idle");
	expect(isLifecycleHeld()).toBe(false);
});

test("same-turn Stop cancels the production idle D8 hook without launching", async () => {
	// Given the actual production admission hook with no update active.
	setOrchestratorStateForTest(initialOrchestratorState(0));
	let launches = 0;
	const marks: string[] = [];
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "idle-admission",
		setStreamingStatus: () => {},
		stopRuntime: async () => {},
		queryRuntime: async () => "idle",
		admitLifecycle: () => tryAcquireLifecycle("streaming"),
		admitUpdate: admitAndPrepareStreamStart,
		markStreamingForOta: () => marks.push("mark"),
	});
	// When Start and Stop arrive in the same turn.
	const start = session.start({
		origin: "ui",
		launch: async () => {
			launches += 1;
		},
	});
	await session.stop("operator");
	const result = await start;
	// Then even an immediately allowed hook cannot resurrect the cancelled start.
	expect(result.result).toBe("cancelled");
	expect(launches).toBe(0);
	expect(marks).toEqual([]);
	expect(isLifecycleHeld()).toBe(false);
});

test("throwing D8 admission unwinds pending state and the real lifecycle lease", async () => {
	// Given a failed admission observer, not a launched engine.
	const failure = new Error("admission-observation-failed");
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "throwing-admission",
		setStreamingStatus: () => {},
		stopRuntime: async () => {},
		queryRuntime: async () => "idle",
		admitLifecycle: () => tryAcquireLifecycle("streaming"),
		admitUpdate: async () => {
			throw failure;
		},
	});
	// When admission throws.
	await expect(
		session.start({ origin: "ui", launch: async () => {} }),
	).rejects.toBe(failure);
	// Then another lifecycle operation is not stranded.
	expect(session.snapshot().state).toBe("idle");
	expect(isLifecycleHeld()).toBe(false);
});

test("Stop does not keep the lease waiting for a relay that has not answered", async () => {
	const asked = Promise.withResolvers<void>();
	let launches = 0;
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "unanswered-relay",
		setStreamingStatus: () => {},
		stopRuntime: async () => {},
		queryRuntime: async () => "idle",
		admitLifecycle: () => tryAcquireLifecycle("streaming"),
	});
	const start = session.start({
		origin: "ui",
		prepareManaged: () => {
			asked.resolve();
			return new Promise(() => {});
		},
		launch: async () => {
			launches += 1;
		},
	});
	await asked.promise;
	expect(await session.stop("operator")).toEqual({ result: "stopped" });
	expect((await start).result).toBe("cancelled");
	expect(isLifecycleHeld()).toBe(false);
	expect(launches).toBe(0);
});
