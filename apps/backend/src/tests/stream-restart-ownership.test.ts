import { expect, jest, onTestFinished, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newBoundStream } from "../modules/streaming/authority-stop.ts";
import * as judgement from "../modules/streaming/config-change-reconcile-wiring.ts";
import { reportRuntimeAdoption } from "../modules/streaming/engine-runtime-observation.ts";
import {
	automaticStartPending,
	noteOperatorStopIntent,
} from "../modules/streaming/operator-stop-intent.ts";
import {
	clearOtaStreamingMarker,
	setOtaStreamingMarker,
} from "../modules/streaming/ota-streaming-marker.ts";
import {
	beginRecoveryBarrier,
	resetRecoveryBarrier,
} from "../modules/streaming/recovery-barrier.ts";
import {
	priorServiceEmpty,
	type SenderView,
	type ServiceView,
} from "../modules/streaming/sender-identity.ts";
import { bindLaunchProof } from "../modules/streaming/stream-launch-guard.ts";
import { LaunchProof } from "../modules/streaming/stream-launch-proof.ts";
import * as restoration from "../modules/streaming/stream-restoration.ts";
import {
	judgeAdoptedStream,
	runStreamRestoration,
} from "../modules/streaming/stream-restoration.ts";
import * as owner from "../modules/streaming/stream-session-orchestrator.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import { getStreamingBackend } from "../modules/streaming/streaming-engine.ts";
import { isStreamConfirmedIdle } from "../modules/system/stream-liveness-source.ts";
import { flushEvidence } from "./helpers/stream-engine-evidence.ts";

const boot = crypto.randomUUID();
const target = newBoundStream(crypto.randomUUID(), crypto.randomUUID(), true);
const child = { pid: 71, parent: process.pid, birth: "456" };
function restart(
	mode: "scoped" | "legacy" | "none" = "scoped",
	committed = true,
) {
	const dir = mkdtempSync(join(tmpdir(), "restart-"));
	const previous = process.env.CERALIVE_STREAMING_MARKER;
	const marker = join(dir, "streaming");
	let unbind: (() => void) | undefined;
	onTestFinished(() => {
		noteOperatorStopIntent();
		unbind?.();
		if (previous === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
		else process.env.CERALIVE_STREAMING_MARKER = previous;
		rmSync(dir, { recursive: true, force: true });
	});
	process.env.CERALIVE_STREAMING_MARKER = marker;
	const state: {
		boot: string;
		sender: typeof child | undefined;
		absent: boolean;
		target: typeof target | undefined;
		live: boolean;
	} = {
		boot,
		sender: undefined,
		absent: true,
		target: mode === "legacy" ? undefined : target,
		live: true,
	};
	const io: SenderView = {
		boot: () => state.boot,
		namespace: () => "pid:[1]/time:[2]",
		process: () => state.sender,
	};
	if (mode !== "none") {
		const prior = new LaunchProof({ ...io, process: () => child });
		prior.restore(() => true);
		expect(prior.mark()).toBe(true);
		const launch = prior.begin("original");
		launch.observe({ pid: child.pid, exited: new Promise<number>(() => {}) });
		if (mode === "legacy")
			launch.beforeWrite({ mode, instance: null, stage: "start" });
		else {
			const base = { mode, instance: target.instance, handle: null };
			launch.beforeWrite({ ...base, attempt: null, stage: "prepare" });
			launch.beforeWrite({ ...base, attempt: target.id, stage: "prepared" });
			launch.beforeWrite({ ...base, attempt: target.id, stage: "start" });
		}
		launch.startReply("answered");
		prior.settle(
			launch.physicalId,
			committed ? "committed" : "abandoned",
			state.target,
		);
	}
	const proof = new LaunchProof(io);
	unbind = bindLaunchProof(proof);
	const stops: string[] = [];
	const statuses: boolean[] = [];
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "next",
		launchProof: () => proof,
		markStreamingForOta: setOtaStreamingMarker,
		unmarkStreamingForOta: clearOtaStreamingMarker,
		setStreamingStatus: (live) => statuses.push(live),
		stopTarget: () => state.target,
		streamAuthority: () => !!state.target,
		stopRuntime: async (_generation, _confirm, request) => {
			stops.push(request?.facts?.target?.id ?? "legacy");
		},
		queryRuntime: async () => {
			if (!state.live) return "idle";
			reportRuntimeAdoption(state.target);
			return "streaming";
		},
	});
	return {
		state,
		session,
		proof,
		stops,
		statuses,
		marker,
		inspect: () => proof.restore(() => state.absent),
	};
}

test("reconnect retries a denied upgrade census and needs an observation after absence", async () => {
	const h = restart("none");
	h.state.absent = false;
	h.state.live = false;
	h.inspect();
	expect(await h.session.reconcile()).toBe("reconciling");
	expect(isStreamConfirmedIdle()).toBe(false);
	const stale = h.session.reconcile();
	h.state.absent = true;
	expect(await stale).toBe("reconciling");
	expect(existsSync(h.marker)).toBe(true);
	await h.session.reconcileLostSession(() => true);
	expect(h.session.streamLiveness()).toBe("idle");
	expect(h.statuses).toEqual([false]);
	expect(existsSync(h.marker)).toBe(false);
});

for (const scenario of [
	"surviving",
	"reboot",
	"replaced",
	"legacy",
	"same",
	"abandoned",
] as const) {
	test(`restart sender_loss: ${scenario}`, async () => {
		const h = restart(
			scenario === "legacy" ? "legacy" : "scoped",
			scenario !== "abandoned",
		);
		if (scenario === "surviving") h.state.sender = child;
		if (scenario === "reboot") h.state.boot = crypto.randomUUID();
		if (scenario === "replaced")
			h.state.target = newBoundStream(crypto.randomUUID(), target.id, true);
		h.inspect();
		await h.session.reconcile();
		await h.session.stop("sender_loss");
		const owned = scenario === "same" || scenario === "legacy";
		expect(h.stops).toEqual(
			owned ? [scenario === "legacy" ? "legacy" : target.id] : [],
		);
		if (!owned) {
			expect(h.statuses).toEqual([true]);
			expect(existsSync(h.marker)).toBe(true);
			await h.session.stop("operator");
			expect(h.stops).toEqual([target.id]);
		}
	});
}

test("without a launch record a later adoption cannot inherit the first stream's automatic Stop", async () => {
	const h = restart("none");
	h.inspect();
	await h.session.reconcile();
	h.state.target = newBoundStream(target.instance, crypto.randomUUID(), true);
	await h.session.reconcile();
	await h.session.stop("sender_loss");
	expect(h.stops).toEqual([]);
	await h.session.stop("operator");
	expect(h.stops).toEqual([h.state.target.id]);
});

for (const origin of ["autostart", "restoration"] as const) {
	for (const action of ["clear", "stop"] as const) {
		test(`${origin} waits for retirement then ${action}`, async () => {
			const h = restart();
			h.state.sender = child;
			h.state.live = false;
			h.inspect();
			await h.session.reconcile();
			let starts = 0;
			const work = h.session.start({
				origin,
				launch: async () => {
					starts++;
				},
			});
			await flushEvidence();
			jest.useFakeTimers();
			try {
				jest.advanceTimersByTime(22000);
				await flushEvidence();
			} finally {
				jest.useRealTimers();
			}
			const pending = automaticStartPending();
			if (action === "stop") await h.session.stop("operator");
			h.state.sender = undefined;
			await h.session.reconcileLostSession(() => true);
			const result = await work;
			expect({ pending, starts, result: result.result }).toEqual({
				pending: true,
				starts: action === "clear" ? 1 : 0,
				result: action === "clear" ? "started" : "cancelled",
			});
			expect(automaticStartPending()).toBe(false);
		});
	}
}
function runner() {
	const writes: string[] = [];
	const reports: string[] = [];
	const stops: string[] = [];
	let clock = 0;
	const state = {
		live: true,
		target: newBoundStream(target.instance, target.id, true),
	};
	const deps = {
		marker: {
			markerPath: "memory",
			readBootId: () => boot,
			readMarker: () =>
				JSON.stringify({ armedAt: 1, bootId: boot, config: {} }),
			writeMarker: (_: string, text: string) => writes.push(text),
			removeMarker: () => writes.push("removed"),
		},
		lifecycleState: () =>
			state.live ? ("streaming" as const) : ("idle" as const),
		runtimeState: async () => deps.lifecycleState(),
		senderRunning: () => false,
		linksReady: async () => true,
		endSession: async () => {
			stops.push(state.target.id);
			state.live = false;
			return { result: "stopped" as const };
		},
		launch: async () => ({ ok: true as const }),
		publish: (event: { result: string }) => reports.push(event.result),
		now: () => clock,
		wait: async (ms: number) => {
			clock += ms;
		},
	};
	const bound = spyOn(getStreamingBackend(), "stopTarget").mockImplementation(
		() => state.target,
	);
	onTestFinished(() => bound.mockRestore());
	return { deps, stops, reports, writes, state };
}
for (const when of ["initial", "second"] as const) {
	test(`replacement during ${when} config judgement is not ended or replayed`, async () => {
		const h = runner();
		h.state.live = when === "initial";
		using _judge = spyOn(
			judgement,
			"runInflightConfigChangeReconciliation",
		).mockImplementation(async () => {
			h.state.target = newBoundStream(
				target.instance,
				crypto.randomUUID(),
				true,
			);
			return "no_marker";
		});
		await runStreamRestoration({
			...h.deps,
			awaitRecovery: async () => {
				h.state.live = true;
			},
		});
		expect([h.stops, h.writes, h.reports]).toEqual([[], [], []]);
	});
}

test("a refused sender_loss is not retried or stamped as a failed restoration", async () => {
	const h = runner();
	await runStreamRestoration({
		...h.deps,
		endSession: async () => {
			h.stops.push(target.id);
			return { result: "stop_failed", reason: "release_unproven" };
		},
	});
	expect([h.stops, h.writes, h.reports]).toEqual([[target.id], [], []]);
});

test("production late adoption retires once before modem replay can finish", async () => {
	const h = runner();
	h.state.live = false;
	beginRecoveryBarrier();
	const entered = Promise.withResolvers<void>();
	const replay = Promise.withResolvers<void>();
	const work = runStreamRestoration({
		...h.deps,
		awaitRecovery: () => {
			entered.resolve();
			return replay.promise;
		},
	});
	try {
		await entered.promise;
		h.state.live = true;
		streamSessionProductionDeps.onStreamAdopted?.();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(h.stops).toEqual([target.id]);
		expect(h.writes).toEqual([]);
	} finally {
		resetRecoveryBarrier();
		replay.resolve();
		await work;
	}
	expect(h.stops).toEqual([target.id]);
	expect(h.reports).toEqual(["recovered"]);
});

test("a temporary launch hold outlives the unknown deadline without spending the marker", async () => {
	const h = restart();
	h.state.sender = child;
	h.state.live = false;
	h.inspect();
	await h.session.reconcile();
	const r = runner();
	r.state.live = false;
	let now = 0;
	await runStreamRestoration({
		...r.deps,
		now: () => now,
		lifecycleState: () => h.session.snapshot().state,
		runtimeState: async () =>
			(await h.session.reconcile()) === "idle" ? "idle" : "unknown",
		wait: async () => {
			now += 11000;
			if (now >= 22000) h.state.sender = undefined;
		},
	});
	expect(r.reports).toEqual(["recovered"]);
	expect(now).toBe(22000);
	expect(r.writes).toHaveLength(1);
});
test("a probe begun before the first census cannot mint silent idle", async () => {
	const h = restart("none");
	h.state.live = false;
	const old = h.session.reconcile();
	h.inspect();
	expect(await old).toBe("reconciling");
	expect(h.statuses).toEqual([]);
	expect(await h.session.reconcile()).toBe("idle");
});

test("operator cancellation while judging does not send a machine Stop", async () => {
	const h = runner();
	using _judge = spyOn(
		judgement,
		"runInflightConfigChangeReconciliation",
	).mockImplementation(async () => {
		noteOperatorStopIntent();
		return "no_marker";
	});
	await runStreamRestoration(h.deps);
	expect([h.stops, h.writes, h.reports]).toEqual([[], [], []]);
});

test("an occupied successor frame cancels automatic Stop before adoption catches up", async () => {
	const h = restart();
	h.inspect();
	await h.session.reconcile();
	h.session.noteEngineStatus({
		type: "status",
		seq: 2,
		state: "streaming",
		streaming: true,
		vacant: false,
		stream_id: crypto.randomUUID(),
	});
	await h.session.stop("sender_loss");
	expect(h.stops).toEqual([]);
});
for (const scenario of [
	"clean",
	"descendant",
	"escaped",
	"disappeared",
	"bad birth",
	"empty namespace",
	"pid reused",
	"masked",
	"subgroup",
	"changed",
	"foreign",
] as const) {
	test(`upgrade service census: ${scenario}`, async () => {
		const h = restart("none");
		h.state.live = false;
		let reads = 0;
		let generation = 0;
		const view: ServiceView = {
			self: 70,
			namespace: () =>
				scenario === "empty namespace" ? "" : "pid:[1]/time:[2]",
			membership: () =>
				scenario === "foreign"
					? "0::/elsewhere"
					: "0::/system.slice/ceralive.service\n",
			mounts: () =>
				"20 1 0:12 / /sys/fs/cgroup rw - cgroup2 cgroup2 rw\n" +
				(scenario === "masked"
					? "21 20 0:12 / /sys/fs/cgroup/system.slice rw - tmpfs tmpfs rw"
					: ""),
			stats: () => `nr_descendants ${scenario === "subgroup" ? 1 : 0}\n`,
			members: () =>
				scenario === "clean" || (scenario === "changed" && reads++ % 2 === 1)
					? "70\n"
					: "70\n71\n",
			process: () =>
				scenario === "disappeared"
					? undefined
					: {
							...child,
							birth:
								scenario === "bad birth"
									? ""
									: scenario === "pid reused"
										? String(++generation)
										: child.birth,
							parent: scenario === "escaped" ? 1 : 70,
						},
		};
		h.proof.restore(() => priorServiceEmpty(view));
		const empty = scenario === "clean" || scenario === "descendant";
		expect(h.proof.held).toBe(!empty);
		expect(await h.session.reconcile()).toBe(empty ? "idle" : "reconciling");
		expect(h.stops).toEqual([]);
	});
}
for (const gap of ["before wait", "second barrier"] as const) {
	test(`adoption during ${gap} interrupts only the restoration wait`, async () => {
		const h = runner();
		h.state.live = false;
		const gate = Promise.withResolvers<void>();
		const enter = Promise.withResolvers<void>();
		if (gap === "before wait") beginRecoveryBarrier();
		const work = runStreamRestoration({
			...h.deps,
			awaitRecovery: () =>
				gap === "before wait" ? gate.promise : Promise.resolve(),
			runtimeState: async () => {
				if (!enterResolved) {
					enterResolved = true;
					beginRecoveryBarrier();
					enter.resolve();
				}
				return "idle";
			},
		});
		let enterResolved = gap === "before wait";
		try {
			if (gap === "second barrier") await enter.promise;
			h.state.live = true;
			judgeAdoptedStream();
			judgeAdoptedStream();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(h.stops).toEqual([target.id]);
			expect(h.reports).toEqual([]);
		} finally {
			resetRecoveryBarrier();
			gate.resolve();
			await work;
		}
		expect(h.reports).toEqual(["recovered"]);
		expect(h.stops).toEqual([target.id]);
	});
}
test("a no-record live adoption holds physical admission until fresh idle", async () => {
	const h = restart("none");
	h.inspect();
	await h.session.reconcile();
	expect(h.proof.held).toBe(true);
	expect(isStreamConfirmedIdle()).toBe(false);
	h.state.live = false;
	expect(await h.session.reconcile()).toBe("idle");
	expect(h.proof.held).toBe(false);
});

test("a silent census-approved boot without a sentinel does not invent protection", async () => {
	const h = restart("none");
	h.inspect();
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "boot",
		launchProof: () => h.proof,
		setStreamingStatus: () => {},
		queryRuntime: async () => "unknown",
		stopRuntime: async () => {},
	});
	expect(await session.reconcile()).toBe("idle");
	expect(existsSync(h.marker)).toBe(false);
	expect(session.streamLiveness()).toBe("idle");
});

test("a new boot during a runtime read invalidates its vacancy", async () => {
	const h = restart();
	h.inspect();
	h.state.live = false;
	const stale = h.session.reconcile();
	h.state.boot = crypto.randomUUID();
	expect(await stale).toBe("reconciling");
	expect(h.statuses).toEqual([]);
	expect(await h.session.reconcile()).toBe("idle");
});

test("a genuine duplicate autostart remains busy beside an adopted live stream", async () => {
	const h = restart();
	h.inspect();
	await h.session.reconcile();
	expect(
		await h.session.start({
			origin: "autostart",
			launch: async () => {
				throw new Error("duplicate");
			},
		}),
	).toEqual({ result: "busy", attemptId: "next" });
});
test("sender departure during a live snapshot needs a new read before automatic Stop", async () => {
	const h = restart();
	h.state.sender = child;
	h.inspect();
	const stale = h.session.reconcile();
	h.state.sender = undefined;
	await stale;
	await h.session.stop("sender_loss");
	expect(h.stops).toEqual([]);
	await h.session.reconcileLostSession(() => true);
	await h.session.stop("sender_loss");
	expect(h.stops).toEqual([target.id]);
});

test("a cancelled lazy adoption cannot judge the next stream", async () => {
	const h = runner();
	const judge = restoration.judgeAdoptedStream;
	using _judge = spyOn(restoration, "judgeAdoptedStream").mockImplementation(
		() => judge(h.deps),
	);
	streamSessionProductionDeps.onStreamAdopted?.();
	h.state.target = newBoundStream(target.instance, crypto.randomUUID(), true);
	await new Promise<void>((resolve) => setImmediate(resolve));
	await restoration.settleStreamRestoration();
	expect([h.stops, h.writes, h.reports]).toEqual([[], [], []]);
});
test("a second live observation after confirmed Stop cannot inherit that restoration", async () => {
	const h = runner();
	let first = true;
	await runStreamRestoration({
		...h.deps,
		endSession: async () => {
			const result = await h.deps.endSession();
			if (first) {
				first = false;
				h.state.target = newBoundStream(crypto.randomUUID(), target.id, true);
				h.state.live = true;
			}
			return result;
		},
	});
	expect([h.stops, h.writes, h.reports]).toEqual([[target.id], [], []]);
});

test("the first observed live stream after a denied census stays protected through same-boot retry", async () => {
	const h = restart("none");
	h.state.absent = false;
	h.inspect();
	await h.session.reconcile();
	h.state.absent = true;
	h.state.target = newBoundStream(crypto.randomUUID(), target.id, true);
	await h.session.reconcileLostSession(() => true);
	await h.session.stop("sender_loss");
	expect(h.stops).toEqual([]);
});
test("an occupied successor status invalidates an in-flight vacancy on the same generation", async () => {
	const h = restart();
	h.inspect();
	await h.session.reconcile();
	h.state.live = false;
	const old = h.session.reconcile();
	h.session.noteEngineStatus({
		type: "status",
		seq: 3,
		state: "streaming",
		streaming: true,
		vacant: false,
		stream_id: crypto.randomUUID(),
	});
	await old;
	expect(h.statuses).toEqual([true]);
	expect(h.proof.held).toBe(true);
	expect(existsSync(h.marker)).toBe(true);
	expect(await h.session.reconcile()).toBe("idle");
});

test("an upgrade without verified boot identity cannot authorize an automatic Stop", async () => {
	const h = restart("none");
	h.state.boot = "";
	h.inspect();
	await h.session.reconcile();
	await h.session.stop("sender_loss");
	expect(h.stops).toEqual([]);
});
test("a no-record replacement cannot enter config judgement on the boot runner", async () => {
	const h = restart("none");
	h.inspect();
	await h.session.reconcile();
	const r = runner();
	h.state.target = r.state.target = newBoundStream(
		target.instance,
		crypto.randomUUID(),
		true,
	);
	await h.session.reconcile();
	using _fence = spyOn(owner, "captureLiveWriteFence").mockImplementation(
		h.session.captureLiveWriteFence,
	);
	using check = spyOn(
		judgement,
		"runInflightConfigChangeReconciliation",
	).mockResolvedValue("no_marker");
	await runStreamRestoration({
		...r.deps,
		endSession: async () => {
			r.stops.push(r.state.target.id);
			return h.session.stop("sender_loss");
		},
	});
	expect(check).not.toHaveBeenCalled();
	expect([r.stops, r.reports, r.writes]).toEqual([[], [], []]);
});
