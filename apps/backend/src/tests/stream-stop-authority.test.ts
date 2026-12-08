import { expect, onTestFinished, test } from "bun:test";
import {
	connect,
	type EventParams,
	INTERNAL_TRANSITION_WORST_CASE_BOUND_MS,
} from "@ceralive/cerastream";
import type { LifecycleState } from "@ceraui/rpc/schemas";
import {
	answerStopWithin,
	STOP_CALLER_WAIT_MS,
	STOP_RELEASE_DEADLINE_MS,
	StreamStopUnconfirmed,
} from "../modules/streaming/authority-stop.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import {
	ENGINE_TRANSITION_STOP_DEADLINE_MS,
	LOSS_HANDOFF_BOUND_MS,
	RECONFIGURE_DEADLINE_MS,
	STOP_DEADLINE_MS,
} from "../modules/streaming/start-lifecycle-timing.ts";
import {
	createStreamSessionOrchestrator,
	RECONFIGURE_STOP_TIMEOUT_REASON,
	type StreamSessionOrchestrator,
} from "../modules/streaming/stream-session-orchestrator.ts";
import {
	authorityEnginePeer,
	type Facts,
	INSTANCE_B,
	releasedEnd,
	STREAM_X,
	STREAM_Y,
	vacantFacts,
} from "./helpers/authority-engine-peer.ts";

type Timer = { readonly fire: () => void; readonly ms: number; done: boolean };
type TimerHandle = ReturnType<typeof setTimeout>;

function fakeClock() {
	const timers: Timer[] = [];
	const watchers: Array<{ readonly ms: number; readonly resolve: () => void }> =
		[];
	const live = (ms: number) => timers.some((t) => t.ms === ms && !t.done);
	return {
		schedule: (fire: () => void, ms: number): TimerHandle => {
			const timer: Timer = { fire, ms, done: false };
			timers.push(timer);
			for (const watcher of watchers.filter((w) => w.ms === ms)) {
				watchers.splice(watchers.indexOf(watcher), 1);
				watcher.resolve();
			}
			return timer as unknown as TimerHandle;
		},
		cancel: (timer: TimerHandle | number) => {
			(timer as unknown as Timer).done = true;
		},
		armed: live,
		whenArmed: (ms: number) =>
			live(ms)
				? Promise.resolve()
				: new Promise<void>((resolve) => {
						watchers.push({ ms, resolve });
					}),
		fire: (ms: number) => {
			for (const timer of timers.filter((t) => t.ms === ms && !t.done)) {
				timer.done = true;
				timer.fire();
			}
		},
	};
}

const first = (named: Record<string, Promise<unknown>>) =>
	Promise.race(
		Object.entries(named).map(([name, promise]) => promise.then(() => name)),
	);

const config = {
	max_br: 8000,
	balancer: "adaptive" as const,
	pipeline: "test",
};
const runOptions = {
	pipeline: "test",
	host: "127.0.0.1",
	port: 9000,
	streamid: "test",
};
const releasedX = { ...vacantFacts, last_end: releasedEnd(STREAM_X) };
const stoppingX: Facts = {
	state: "stopping",
	stream_id: STREAM_X,
	vacant: false,
};

async function stage(
	options: {
		readonly authority?: boolean;
		readonly instance?: string | undefined;
		readonly retire?: Promise<void>;
		/** One local sender: loss retirement and the Stop's sweep both wait for its exit. */
		readonly sender?: Promise<void>;
	} = {},
) {
	const engine = await authorityEnginePeer(options);
	const clock = fakeClock();
	const lifecycle: LifecycleState[] = [];
	const atIdle: Facts[] = [];
	const log: string[] = [];
	const waiters: Array<{
		readonly state: LifecycleState;
		readonly resolve: () => void;
	}> = [];
	const clients: Awaited<ReturnType<typeof connect>>[] = [];
	const sweepStarted = Promise.withResolvers<void>();
	let sweepGate: Promise<void> | undefined;
	let marked = false;
	onTestFinished(async () => {
		for (const client of clients) await client.close();
	});
	let session!: StreamSessionOrchestrator;
	const backend = new CerastreamBackend({
		connect: async (options) => {
			const client = await connect({ ...options, socketPath: engine.path });
			clients.push(client);
			return client;
		},
		getConfig: () => config,
		scheduleTimeout: clock.schedule,
		cancelTimeout: clock.cancel,
		onEngineStatus: (event, current) => {
			if (current()) session.noteEngineStatus(event);
		},
		onConfigChangePhase: (event) => session.noteConfigChangePhase(event),
		onSessionConnectionLost: () => undefined,
	});
	const sweepOnce = async () => {
		log.push("sweep");
		sweepStarted.resolve();
		await sweepGate;
		await options.sender;
		log.push("swept");
	};
	const sweeps: Promise<void>[] = [];
	const sweep = () => {
		const swept = sweepOnce();
		sweeps.push(swept);
		return swept;
	};
	const retire = options.retire ?? options.sender;
	const legacyStop = () =>
		new Promise<void>((resolve, reject) => {
			if (!backend.stop(resolve, reject))
				void backend.confirmStop().then(resolve, reject);
		});
	session = createStreamSessionOrchestrator({
		createAttemptId: () => "att_ui_1",
		initialLiveness: () => "idle",
		setStreamingStatus: (streaming) => log.push(`streaming:${streaming}`),
		markStreamingForOta: () => {
			marked = true;
		},
		unmarkStreamingForOta: () => {
			marked = false;
		},
		setLifecycleState: (state) => {
			lifecycle.push(state);
			if (state === "idle") atIdle.push(engine.facts());
			for (const waiter of waiters.filter((w) => w.state === state)) {
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.resolve();
			}
		},
		queryRuntime: () => backend.reconcileRuntimeState(),
		// The same peer selection production's stopGeneration makes.
		stopRuntime: (_generation, _confirmUnknown, request = {}) =>
			backend.settleStop(request, sweep) ?? legacyStop(),
		...(retire === undefined ? {} : { retireRuntime: () => retire }),
		streamAuthority: () => backend.authorityPeer(),
		stopTarget: () => backend.stopTarget(),
		upgradeStop: () => backend.upgradeBoundStop(),
		changeRuntimeConfig: async () => {
			const result = await backend.changeConfig({ resolution: "1280x720" });
			return result.reason === undefined
				? { phase: result.phase }
				: { phase: result.phase, reason: result.reason };
		},
		publishConfigChangePhase: (event) => log.push(`phase:${event.phase}`),
		scheduleTimeout: clock.schedule,
		cancelTimeout: clock.cancel,
		scheduleLaunchDeadline: clock.schedule,
		cancelLaunchDeadline: clock.cancel,
		retryPolicy: {
			maxAttempts: 1,
			totalBudgetMs: 30_000,
			baseDelayMs: 1,
			maxDelayMs: 1,
			attemptTimeoutMs: 15_000,
		},
	});
	return {
		engine,
		clock,
		session,
		lifecycle,
		atIdle,
		log,
		sweepStarted: sweepStarted.promise,
		sweeps,
		holdSweep: () => {
			const gate = Promise.withResolvers<void>();
			sweepGate = gate.promise;
			return gate.resolve;
		},
		marked: () => marked,
		until: (state: LifecycleState) =>
			new Promise<void>((resolve) => {
				waiters.push({ state, resolve });
			}),
		start: () =>
			session.start({
				origin: "ui",
				launch: () => backend.start(config, runOptions),
			}),
	};
}

test("a slow release ends in Idle after one targeted Stop, holding protection until the device is vacant", async () => {
	const s = await stage();
	expect((await s.start()).result).toBe("started");
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts(stoppingX);
		reply("retiring");
	});
	const stopped = s.session.stop("operator");
	expect(
		await first({
			reading: s.engine.nextAuthoritySubscribe(),
			answered: stopped,
		}),
	).toBe("reading");
	expect(s.marked()).toBe(true);
	s.engine.setFacts(releasedX);
	expect(await stopped).toEqual({ result: "stopped" });
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
	expect(s.atIdle).toEqual([releasedX]);
	expect(s.marked()).toBe(false);
	expect(s.log).toContain("sweep");
});

test("an EOS Idle without vacancy keeps protection until the engine reports the device vacant", async () => {
	const s = await stage();
	await s.start();
	const idle = s.until("idle");
	const reading = s.engine.nextAuthoritySubscribe();
	s.engine.eosIdle();
	expect(await first({ reading, idle })).toBe("reading");
	expect(s.marked()).toBe(true);
	s.engine.setFacts(stoppingX);
	s.engine.setFacts(releasedX);
	await idle;
	expect(s.atIdle).toEqual([releasedX]);
	expect(s.engine.stops()).toEqual([]);
	expect(s.marked()).toBe(false);
});

test("a failed Apply publishes its verdict, then hands the parked Stop the release, and idles only on vacancy", async () => {
	const s = await stage();
	await s.start();
	let answerChange: ((phase: string, reason?: string) => void) | undefined;
	s.engine.handleChange((_params, reply) => {
		answerChange = reply;
	});
	const changeSeen = s.engine.nextChange();
	const change = s.session.changeConfig({ resolution: "720p" });
	await changeSeen;
	const stopped = s.session.stop("operator");
	s.engine.handleStop((_params, reply) => {
		s.log.push("stop-write");
		reply("retiring");
	});
	s.engine.setFacts(stoppingX);
	const written = s.engine.nextStop();
	answerChange?.("rollback_failed", "internal_error");
	expect(await change).toMatchObject({
		result: "rollback_failed",
		reason: "internal_error",
	});
	expect(await first({ written, settled: stopped })).toBe("written");
	expect(
		s.log.filter((e) => e === "phase:rollback_failed" || e === "stop-write"),
	).toEqual(["phase:rollback_failed", "stop-write"]);
	expect(s.lifecycle).not.toContain("idle");
	s.engine.setFacts(releasedX);
	expect(await stopped).toEqual({ result: "stopped" });
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
	expect(s.atIdle).toEqual([releasedX]);
});

test("a released reply while the engine still holds the slot waits for vacancy", async () => {
	const s = await stage();
	await s.start();
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts({
			state: "idle",
			vacant: false,
			last_end: releasedEnd(STREAM_X),
		});
		reply("released");
	});
	const stopped = s.session.stop("operator");
	expect(
		await first({
			reading: s.engine.nextAuthoritySubscribe(),
			answered: stopped,
		}),
	).toBe("reading");
	s.engine.setFacts(releasedX);
	expect(await stopped).toEqual({ result: "stopped" });
	expect(s.atIdle).toEqual([releasedX]);
});

test("a Stop during Start writes one targeted Stop, cedes cancel-start, and the Start reports the Stop", async () => {
	const s = await stage();
	s.engine.holdStarts();
	const startSeen = s.engine.nextStart();
	const started = s.start();
	await startSeen;
	s.engine.handleStop((_params, reply) => {
		s.engine.cancelHeldStart();
		s.engine.setFacts({
			...vacantFacts,
			last_end: { ...releasedEnd(STREAM_X), live_ms: 0 },
		});
		reply("released");
	});
	expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
	expect(await started).toMatchObject({
		result: "cancelled",
		stopCause: "operator",
	});
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
	expect(s.engine.cancels()).toEqual([]);
});

test("a vacant snapshot cannot idle a Stop whose launch is unfenced", async () => {
	const s = await stage();
	s.engine.holdStarts("unread");
	const startSeen = s.engine.nextStart();
	const started = s.start();
	await startSeen;
	s.engine.handleStop((_params, _reply, drop) => drop());
	const stopped = s.session.stop("operator");
	expect(
		await first({ reconnecting: s.clock.whenArmed(1_000), answered: stopped }),
	).toBe("reconnecting");
	const reading = s.engine.nextAuthoritySubscribe();
	s.clock.fire(1_000);
	await reading;
	s.clock.fire(STOP_RELEASE_DEADLINE_MS);
	expect(await stopped).toEqual({
		result: "stop_failed",
		reason: "launch_unfenced",
	});
	expect(await started).toMatchObject({ result: "cancelled" });
	expect(s.atIdle).toEqual([]);
	expect(s.marked()).toBe(true);
	expect(s.engine.cancels()).toEqual([]);
});

test("a Stop whose reply is lost across an engine without lifecycle authority never falls back to bare Idle", async () => {
	const s = await stage();
	await s.start();
	s.engine.setFacts(vacantFacts, false);
	s.engine.handleStop(() => s.engine.restart(INSTANCE_B, false));
	const stopped = s.session.stop("operator");
	expect(
		await first({ reconnecting: s.clock.whenArmed(1_000), answered: stopped }),
	).toBe("reconnecting");
	s.clock.fire(1_000);
	expect(await stopped).toEqual({
		result: "stop_failed",
		reason: "authority_lost",
	});
	expect(s.atIdle).toEqual([]);
	expect(s.marked()).toBe(true);
});

test("a profile Stop behind a camera recovery waits past the release bound while the same stream stays live", async () => {
	const s = await stage();
	await s.start();
	s.engine.handleStop((_params, reply) => reply("retiring"));
	const stopped = s.session.stop("reconfigure");
	expect(
		await first({
			waiting: s.clock.whenArmed(INTERNAL_TRANSITION_WORST_CASE_BOUND_MS),
			answered: stopped,
		}),
	).toBe("waiting");
	expect(s.clock.armed(STOP_RELEASE_DEADLINE_MS)).toBe(false);
	s.engine.setFacts(stoppingX);
	await s.clock.whenArmed(STOP_RELEASE_DEADLINE_MS);
	s.engine.setFacts(releasedX);
	expect(await stopped).toEqual({ result: "stopped" });
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "reconfigure" },
	]);
});

test("another stream confirmed live after the target ended is adopted through reconcile, keeping protection", async () => {
	const s = await stage();
	await s.start();
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts({
			state: "streaming",
			stream_id: STREAM_Y,
			vacant: false,
			settled: true,
		});
		reply("released");
	});
	const adopted = s.until("streaming");
	expect(await s.session.stop("operator")).toEqual({
		result: "stop_failed",
		reason: "another_stream_live",
	});
	await adopted;
	expect(s.lifecycle.slice(-3)).toEqual([
		"stopping",
		"reconciling",
		"streaming",
	]);
	expect(s.marked()).toBe(true);
	expect(s.atIdle).toEqual([]);
});

test("an expired caller wait answers pending while the device observation continues to Idle", async () => {
	const s = await stage();
	await s.start();
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts(stoppingX);
		reply("retiring");
	});
	const caller = fakeClock();
	const written = s.engine.nextStop();
	const flight = s.session.stop("operator");
	const answer = answerStopWithin(flight, caller.schedule, caller.cancel);
	expect(await first({ written, answered: answer })).toBe("written");
	caller.fire(STOP_CALLER_WAIT_MS);
	expect(await answer).toEqual({ result: "stopping" });
	expect(s.lifecycle.at(-1)).toBe("stopping");
	s.engine.setFacts(releasedX);
	expect(await flight).toEqual({ result: "stopped" });
	expect(s.marked()).toBe(false);
});

test("after an unconfirmed release, the next press is a bounded path to fresh proof", async () => {
	const s = await stage();
	await s.start();
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts(stoppingX);
		reply("retiring");
	});
	const firstPress = s.session.stop("operator");
	expect(
		await first({
			reading: s.engine.nextAuthoritySubscribe(),
			answered: firstPress,
		}),
	).toBe("reading");
	s.clock.fire(STOP_RELEASE_DEADLINE_MS);
	expect(await firstPress).toEqual({
		result: "stop_failed",
		reason: "release_deadline",
	});
	expect(s.marked()).toBe(true);
	s.engine.setFacts(releasedX);
	s.engine.handleStop((_params, reply) => reply("not_target"));
	expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
	expect(s.marked()).toBe(false);
});

test("a person's press overrides a profile Stop with one operator write and no duplicate", async () => {
	const s = await stage();
	await s.start();
	s.engine.handleStop((_params, reply) => reply("retiring"));
	const profile = s.session.stop("reconfigure");
	expect(
		await first({
			waiting: s.clock.whenArmed(INTERNAL_TRANSITION_WORST_CASE_BOUND_MS),
			answered: profile,
		}),
	).toBe("waiting");
	const upgraded = s.engine.nextStop();
	const press = s.session.stop("operator");
	await upgraded;
	const again = s.session.stop("operator");
	s.engine.setFacts(stoppingX);
	s.engine.setFacts(releasedX);
	expect(await Promise.all([profile, press, again])).toEqual([
		{ result: "stopped" },
		{ result: "stopped" },
		{ result: "stopped" },
	]);
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "reconfigure" },
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
});

test("admission is read again after the local sweep before Idle", async () => {
	const s = await stage();
	await s.start();
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts(releasedX);
		reply("released");
	});
	const release = s.holdSweep();
	const stopped = s.session.stop("operator");
	expect(await first({ sweeping: s.sweepStarted, answered: stopped })).toBe(
		"sweeping",
	);
	s.engine.setFacts({ state: "starting", stream_id: STREAM_Y, vacant: false });
	const recheck = s.engine.nextAuthoritySubscribe();
	release();
	await recheck;
	const releasedY = { ...vacantFacts, last_end: releasedEnd(STREAM_Y) };
	s.engine.setFacts(releasedY);
	expect(await stopped).toEqual({ result: "stopped" });
	expect(s.atIdle).toEqual([releasedY]);
});

test("a sweep that outlives the release bound commits nothing late", async () => {
	const s = await stage();
	await s.start();
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts(releasedX);
		reply("released");
	});
	const release = s.holdSweep();
	const stopped = s.session.stop("operator");
	expect(await first({ sweeping: s.sweepStarted, answered: stopped })).toBe(
		"sweeping",
	);
	s.clock.fire(STOP_RELEASE_DEADLINE_MS);
	expect(await stopped).toEqual({
		result: "stop_failed",
		reason: "sweep_deadline",
	});
	// Awaiting the sweep itself resumes after the cleanup that held it has let go.
	release();
	await s.sweeps[0];
	s.engine.handleStop((_params, reply) => reply("not_target"));
	expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
	expect(s.lifecycle.slice(-4)).toEqual([
		"stopping",
		"stop_failed",
		"stopping",
		"idle",
	]);
	expect(s.log.filter((e) => e === "streaming:false")).toHaveLength(1);
});

test("a parked Stop settles at its deadline even after its owner was invalidated", async () => {
	const s = await stage({ retire: new Promise<void>(() => undefined) });
	await s.start();
	s.engine.handleChange(() => undefined);
	const changeSeen = s.engine.nextChange();
	void s.session.changeConfig({ resolution: "720p" });
	await changeSeen;
	const stopped = s.session.stop("operator");
	void s.session.retireLostSession();
	s.clock.fire(RECONFIGURE_DEADLINE_MS + STOP_DEADLINE_MS);
	expect(await stopped).toEqual({
		result: "stop_failed",
		reason: RECONFIGURE_STOP_TIMEOUT_REASON,
	});
});

test("an engine without lifecycle authority keeps today's untargeted Stop, byte for byte", async () => {
	// A 0.26 engine: no instance id in its hello, no lifecycle authority.
	const s = await stage({ authority: false, instance: undefined });
	await s.start();
	s.engine.setFacts(vacantFacts, false);
	expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
	expect(s.engine.stops()).toEqual([{}]);
	// The socket that carries the Stop carries exactly today's requests.
	expect(s.engine.conversationOf("stop")).toEqual(["hello", "stop"]);
});

test("a cached legacy decision never sends an untargeted Stop to an engine that now settles its own Stop", async () => {
	const s = await stage({ authority: false });
	await s.start();
	// The engine is replaced in place by one that speaks lifecycle authority.
	s.engine.restart(INSTANCE_B, true);
	const adopted = s.until("streaming");
	expect(await s.session.stop("operator")).toEqual({
		result: "stop_failed",
		reason: "authority_negotiated",
	});
	expect(s.engine.stops()).toEqual([]);
	// Reconcile learns the new engine and binds its stream; a fresh press targets it.
	await adopted;
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts(releasedX);
		reply("released");
	});
	expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
});

const liveY: Facts = {
	state: "streaming",
	stream_id: STREAM_Y,
	vacant: false,
	settled: true,
};
const releasedY = { ...vacantFacts, last_end: releasedEnd(STREAM_Y) };

test("a Stop admitted with no target observes and adopts, and only a fresh press stops the stream it found", async () => {
	const s = await stage();
	await s.start();
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts(liveY);
		reply("released");
	});
	// The reconcile that would bind Y is held, so the next press is admitted with no target.
	const releaseProbe = s.engine.holdOrdinarySnapshots();
	const anotherLive = {
		result: "stop_failed",
		reason: "another_stream_live",
	} as const;
	expect(await s.session.stop("operator")).toEqual(anotherLive);
	expect(await s.session.stop("operator")).toEqual(anotherLive);
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
	// Adoption binds Y; only a press after it may stop Y.
	const adopted = s.until("streaming");
	releaseProbe();
	await adopted;
	s.engine.handleStop((params, reply) => {
		if (params?.attempt_id === STREAM_Y) s.engine.setFacts(releasedY);
		reply("released");
	});
	expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
		{ attempt_id: STREAM_Y, cause: "operator" },
	]);
	expect(s.atIdle).toEqual([releasedY]);
});

test("after a rollback to an engine without lifecycle authority, protection holds once and then Stop works on the replacement", async () => {
	const s = await stage();
	await s.start();
	// The Stop's reply is lost: the replacement engine still reports a live stream.
	s.engine.handleStop(() => s.engine.restart(undefined, false));
	const adopted = s.until("streaming");
	const stopped = s.session.stop("operator");
	expect(
		await first({ reconnecting: s.clock.whenArmed(1_000), answered: stopped }),
	).toBe("reconnecting");
	s.clock.fire(1_000);
	expect(await stopped).toEqual({
		result: "stop_failed",
		reason: "authority_lost",
	});
	expect(s.lifecycle).toContain("stop_failed");
	expect(s.atIdle).toEqual([]);
	await adopted;
	expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
		{},
	]);
	expect(s.lifecycle.at(-1)).toBe("idle");
});

test("a lost authority stays authority_lost while the sender lives, and nothing learns the replacement until it exits", async () => {
	const s = await stage();
	await s.start();
	const releaseSweep = s.holdSweep();
	// The Stop's reply is lost; the replacement is an older engine, and idle.
	s.engine.handleStop(() => {
		s.engine.setFacts(vacantFacts, false);
		s.engine.restart(undefined, false);
	});
	const idle = s.until("idle");
	const stopped = s.session.stop("operator");
	expect(
		await first({ reconnecting: s.clock.whenArmed(1_000), answered: stopped }),
	).toBe("reconnecting");
	s.clock.fire(1_000);
	await s.sweepStarted;
	s.clock.fire(STOP_RELEASE_DEADLINE_MS);
	expect(await stopped).toEqual({
		result: "stop_failed",
		reason: "authority_lost",
	});
	// The peer changed, but the old sender may still hold its port.
	expect(s.lifecycle.at(-1)).toBe("stop_failed");
	expect(s.marked()).toBe(true);
	expect(await s.start()).toMatchObject({ result: "busy" });
	// Once it exits, reconcile learns the replacement and only then publishes Idle.
	releaseSweep();
	await idle;
	expect(s.log.indexOf("swept")).toBeLessThan(s.log.indexOf("streaming:false"));
	expect(s.marked()).toBe(false);
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
});

test("a reconcile a lost peer asked for is kept through a retry's pending cleanup and runs once the old sender is gone", async () => {
	const clock = fakeClock();
	const sweep = Promise.withResolvers<void>();
	const retry = Promise.withResolvers<void>();
	const idle = Promise.withResolvers<void>();
	let stops = 0;
	let probes = 0;
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "att_ui_1",
		initialLiveness: "unknown",
		setStreamingStatus: () => undefined,
		setLifecycleState: (state) => {
			if (state === "idle") idle.resolve();
		},
		// The stream is adopted first; the replacement engine is idle afterwards.
		queryRuntime: async () => (++probes === 1 ? "streaming" : "idle"),
		// The first Stop lost its peer while its sweep runs on; a retry's cleanup hangs.
		stopRuntime: () =>
			++stops === 1
				? Promise.reject(
						new StreamStopUnconfirmed("authority_lost", sweep.promise),
					)
				: retry.promise,
		scheduleTimeout: clock.schedule,
		cancelTimeout: clock.cancel,
	});
	await session.reconcile();
	expect(await session.stop("operator")).toEqual({
		result: "stop_failed",
		reason: "authority_lost",
	});
	const second = session.stop("operator");
	clock.fire(STOP_DEADLINE_MS);
	await second;
	sweep.resolve();
	await sweep.promise;
	retry.resolve();
	await idle.promise;
	expect(probes).toBe(2);
});

test("a hung sender holds back neither the engine Stop nor the truth: Idle waits for that same sender to exit", async () => {
	const sender = Promise.withResolvers<void>();
	const s = await stage({ sender: sender.promise });
	await s.start();
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts(releasedX);
		reply("released");
	});
	void s.session.retireLostSession();
	const written = s.engine.nextStop();
	const stopped = s.session.stop("operator");
	await s.clock.whenArmed(LOSS_HANDOFF_BOUND_MS);
	s.clock.fire(LOSS_HANDOFF_BOUND_MS);
	await written;
	// The engine released X, but the sweep waits on the sender loss retirement could not end.
	await s.sweepStarted;
	s.clock.fire(STOP_RELEASE_DEADLINE_MS);
	expect(await stopped).toEqual({
		result: "stop_failed",
		reason: "sweep_deadline",
	});
	expect(s.atIdle).toEqual([]);
	expect(s.marked()).toBe(true);
	// While it lives, a press gets that same answer and Start stays refused.
	const held = s.session.stop("operator");
	await s.clock.whenArmed(LOSS_HANDOFF_BOUND_MS);
	s.clock.fire(LOSS_HANDOFF_BOUND_MS);
	expect(await held).toEqual({
		result: "stop_failed",
		reason: "sweep_deadline",
	});
	expect(await s.start()).toMatchObject({ result: "busy" });
	// Once that sender exits, a fresh press proves release. Awaiting the sweep itself
	// resumes after the cleanup that held it has let go.
	sender.resolve();
	await s.sweeps[0];
	s.engine.handleStop((_params, reply) => reply("not_target"));
	expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
	expect(s.atIdle).toEqual([releasedX]);
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
});

const recovering: Extract<EventParams, { type: "status" }> = {
	type: "status",
	seq: 1,
	state: "streaming",
	streaming: true,
	active_encode: {
		codec: "h264",
		resolution: "1920x1080",
		framerate: 30,
		capture: {
			state: "normal",
			live_inputs: [],
			degraded_inputs: [],
			transition: { kind: "resume", since_ms: 0 },
			failover_rate_policy: "retime",
		},
	},
};

test("a person's Stop is sent at once through a camera recovery, and the parked profile Stop joins it", async () => {
	const s = await stage();
	await s.start();
	s.session.noteEngineStatus(recovering);
	s.engine.handleStop((_params, reply) => reply("retiring"));
	const profile = s.session.stop("reconfigure");
	// A machine Stop still waits for the recovery.
	expect(s.clock.armed(ENGINE_TRANSITION_STOP_DEADLINE_MS)).toBe(true);
	expect(s.engine.stops()).toEqual([]);
	const written = s.engine.nextStop();
	const press = s.session.stop("operator");
	await written;
	s.engine.setFacts(stoppingX);
	s.engine.setFacts(releasedX);
	expect(await Promise.all([profile, press])).toEqual([
		{ result: "stopped" },
		{ result: "stopped" },
	]);
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
});

test("a person's press joining a Stop still held by a slow local retirement makes it theirs: sent at once, never parked behind a camera recovery", async () => {
	const s = await stage({ retire: new Promise<void>(() => undefined) });
	await s.start();
	s.session.noteEngineStatus(recovering);
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts(releasedX);
		reply("released");
	});
	void s.session.retireLostSession();
	const profile = s.session.stopForProfileRestart();
	const press = s.session.stop("operator");
	const written = s.engine.nextStop();
	await s.clock.whenArmed(LOSS_HANDOFF_BOUND_MS);
	s.clock.fire(LOSS_HANDOFF_BOUND_MS);
	expect(
		await first({
			written,
			parked: s.clock.whenArmed(ENGINE_TRANSITION_STOP_DEADLINE_MS),
		}),
	).toBe("written");
	expect(await Promise.all([profile.stopped, press])).toEqual([
		{ result: "stopped" },
		{ result: "stopped" },
	]);
	expect(profile.current()).toBe(false);
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
});
