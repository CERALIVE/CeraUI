import { expect, jest, onTestFinished, spyOn, test } from "bun:test";
import fs from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connect,
	type EventParams,
	type GetCapabilitiesResult,
	INTERNAL_TRANSITION_WORST_CASE_BOUND_MS,
	SCHEMA_VERSION,
	type StreamEnd,
} from "@ceraui/cerastream";
import {
	configChangePhaseSchema,
	type LifecycleState,
	type StreamingSetConfigInput,
	type StreamStopCause,
} from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import {
	type ConfigChangeView,
	reduceConfigChange,
} from "../../../frontend/src/lib/streaming/configChangePhase.ts";
import { ENGINE_STATE_RECONCILE_TIMEOUT } from "../helpers/timing-constants.ts";
import {
	getConfig,
	getConfigFilePath,
	setConfigFilePath,
} from "../modules/config.ts";
import { resetEventEmitterForTest } from "../modules/events/emit.ts";
import { appendEvent, readEvents, tailSeq } from "../modules/events/store.ts";
import {
	answerStopWithin,
	LocalStopCleanupFailed,
	STOP_CALLER_WAIT_MS,
	STOP_RELEASE_DEADLINE_MS,
	type StopRequest,
	StreamStopUnconfirmed,
} from "../modules/streaming/authority-stop.ts";
import { clearCapabilitiesCache } from "../modules/streaming/capabilities.ts";
import {
	CerastreamBackend,
	cerastreamBackend,
} from "../modules/streaming/cerastream-backend.ts";
import {
	broadcastConfigChangePhase,
	changeEngineRuntimeConfig,
	createApplyNowGate,
	setApplyNowGateForTest,
} from "../modules/streaming/config-change-bridge.ts";
import {
	clearStagedConfigChange,
	defaultStagingDeps,
	getStagedConfigChange,
} from "../modules/streaming/config-change-staging.ts";
import {
	initEngineConnection,
	settleEngineReconnect,
	stopEngineReconnect,
} from "../modules/streaming/engine-reconnect.ts";
import { captureOperatorStopIntent } from "../modules/streaming/operator-stop-intent.ts";
import { initPipelines } from "../modules/streaming/pipelines.ts";
import {
	ENGINE_TRANSITION_STOP_DEADLINE_MS,
	LOSS_HANDOFF_BOUND_MS,
	RECONFIGURE_DEADLINE_MS,
	STOP_DEADLINE_MS,
} from "../modules/streaming/start-lifecycle-timing.ts";
import { RETIREMENT_OBSERVER_LIMIT_MS } from "../modules/streaming/stop-retirement-state.ts";
import {
	createStreamSessionOrchestrator,
	RECONFIGURE_STOP_TIMEOUT_REASON,
	type StreamSessionOrchestrator,
	type StreamSessionOrchestratorDeps,
} from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import { confirmUnownedEngineStop } from "../modules/streaming/streamloop/stop-evidence.ts";
import { addClient, removeClient } from "../rpc/events.ts";
import { setConfigProcedure } from "../rpc/procedures/streaming.procedure.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";
import {
	authorityEnginePeer,
	type ChangeHandler,
	type Facts,
	INSTANCE_A,
	INSTANCE_B,
	INSTANCE_C,
	releasedEnd,
	STREAM_X,
	STREAM_Y,
	vacantFacts,
} from "./helpers/authority-engine-peer.ts";
import { flushEvidence } from "./helpers/stream-engine-evidence.ts";

type Timer = {
	readonly fire: () => void;
	readonly ms: number;
	readonly due: number;
	done: boolean;
};
type TimerHandle = ReturnType<typeof setTimeout>;

function fakeClock() {
	let now = 0;
	const timers: Timer[] = [];
	const watchers: Array<{ readonly ms: number; readonly resolve: () => void }> =
		[];
	const live = (ms: number) => timers.some((t) => t.ms === ms && !t.done);
	return {
		schedule: (fire: () => void, ms: number): TimerHandle => {
			const timer: Timer = { fire, ms, due: now + ms, done: false };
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
		advanceTo: async (end: number) => {
			for (;;) {
				const next = timers
					.filter((timer) => !timer.done && timer.due <= end)
					.sort((a, b) => a.due - b.due)[0];
				if (!next) break;
				now = next.due;
				next.done = true;
				next.fire();
				await flushEvidence();
			}
			now = end;
			await flushEvidence();
		},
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
		readonly receipts?: boolean;
		readonly legacyRetiring?: boolean;
		readonly legacyUntypedRefusal?: boolean;
		readonly probeAfterLoss?: true;
		readonly instance?: string | undefined;
		readonly beforeConnect?: () => void;
		readonly onConnect?: (client: Awaited<ReturnType<typeof connect>>) => void;
		readonly retire?: Promise<void>;
		readonly sweep?: () => Promise<void>;
		/** One local sender: loss retirement and the Stop's sweep both wait for its exit. */
		readonly sender?: Promise<void>;
		readonly onFailedApplyStreamEnd?: (stream: string) => boolean;
		readonly onStopConfirmed?: StreamSessionOrchestratorDeps["onStopConfirmed"];
		/** Read back the last streaming status, as production's `getIsStreaming` does. */
		readonly readsStreamingStatus?: boolean;
	} = {},
) {
	const engine = await authorityEnginePeer(options);
	const clock = fakeClock();
	const lifecycle: LifecycleState[] = [];
	const atIdle: Facts[] = [];
	const idleHooks: Array<() => void> = [];
	const log: string[] = [];
	const confirmedStops: Array<{
		readonly cause: string;
		readonly duration: number | undefined;
	}> = [];
	let now = 1_000;
	const logWaiters: Array<{
		readonly entry: string;
		readonly resolve: () => void;
	}> = [];
	const note = (entry: string) => {
		log.push(entry);
		for (const waiter of logWaiters.filter((w) => w.entry === entry)) {
			logWaiters.splice(logWaiters.indexOf(waiter), 1);
			waiter.resolve();
		}
	};
	const waiters: Array<{
		readonly state: LifecycleState;
		readonly resolve: () => void;
	}> = [];
	const clients: Awaited<ReturnType<typeof connect>>[] = [];
	const sweepStarted = Promise.withResolvers<void>();
	let sweepGate: Promise<void> | undefined;
	let marked = false;
	let streaming = false;
	let nextChangeId = 0;
	onTestFinished(async () => {
		for (const client of clients) await client.close();
	});
	let session!: StreamSessionOrchestrator;
	const backend = new CerastreamBackend({
		connectOptions: { socketPath: engine.path },
		connect: async (connectOptions) => {
			options.beforeConnect?.();
			const client = await connect({
				...connectOptions,
				socketPath: engine.path,
			});
			clients.push(client);
			options.onConnect?.(client);
			return client;
		},
		getConfig: () => config,
		scheduleTimeout: clock.schedule,
		cancelTimeout: clock.cancel,
		onEngineStatus: (event, current) => {
			if (current()) {
				if (event.state === "idle")
					note(`engine-idle:while:${session.snapshot().state}`);
				session.noteEngineStatus(event);
			}
		},
		onConfigChangePhase: (event, current) => {
			if (current?.() === false) return;
			session.noteConfigChangePhase(event);
			note(`engine-phase:${event.attemptId}:${event.phase}`);
		},
		onSessionConnectionLost: () => {
			if (options.probeAfterLoss) note("lost");
		},
		...(options.probeAfterLoss && { onEngineUnreachable: () => undefined }),
	});
	// Production's bridge, dispatching to this stage's backend.
	const productionChange = cerastreamBackend.changeConfig;
	cerastreamBackend.changeConfig = (...args) => backend.changeConfig(...args);
	onTestFinished(() => {
		cerastreamBackend.changeConfig = productionChange;
	});
	const sweepOnce = async () => {
		log.push("sweep");
		sweepStarted.resolve();
		await sweepGate;
		await options.sender;
		await options.sweep?.();
		log.push("swept");
	};
	const sweeps: Promise<void>[] = [];
	const sweep = () => {
		const swept = sweepOnce();
		sweeps.push(swept);
		return swept;
	};
	const retire = options.retire ?? options.sender;
	const legacyStop = (request: StopRequest) =>
		new Promise<void>((resolve, reject) => {
			if (backend.stop(resolve, reject, request.noteRetiring, request.facts))
				return;
			if (options.probeAfterLoss) {
				confirmUnownedEngineStop(
					async (outcome) => {
						if (outcome.ok) resolve();
						else reject(outcome.error);
					},
					{
						query: () => backend.reconcileRuntimeState(),
						stop: backend.stop.bind(backend),
						confirmStop: backend.confirmStop.bind(backend),
					},
					() => request.facts?.cause === "operator",
					request,
				);
				return;
			}
			void backend
				.confirmStop(request.noteRetiring, request.facts)
				.then(resolve, reject);
		}).then(
			async () => {
				await sweep().catch((error: unknown) => {
					throw new LocalStopCleanupFailed(error);
				});
				if (request.facts !== undefined) {
					request.facts.swept = true;
					if (
						(await backend.verifyLegacyStopAdmission(request.facts)) ===
						"handback"
					)
						request.noteAdmissionHandback?.();
				}
			},
			async (error: unknown) => {
				if (request.facts?.replacement === true) {
					try {
						await sweep();
						request.facts.swept = true;
					} catch (cleanupError) {
						throw new LocalStopCleanupFailed(cleanupError);
					}
				}
				throw error;
			},
		);
	session = createStreamSessionOrchestrator({
		createAttemptId: () =>
			session?.snapshot().state === "streaming" && nextChangeId++ > 0
				? `att_ui_${nextChangeId}`
				: "att_ui_1",
		initialLiveness: () => "idle",
		setStreamingStatus: (status) => {
			streaming = status;
			note(`streaming:${status}`);
		},
		...(options.readsStreamingStatus === true
			? { getStreamingStatus: () => streaming }
			: {}),
		setStopRestartRequired: (required) => note(`restart-required:${required}`),
		noteStopHandback: () => note("handback-unconfirmed"),
		now: () => now,
		onStopConfirmed: (cause, duration) => {
			confirmedStops.push({ cause, duration });
			note(`${cause}-stop-confirmed`);
			options.onStopConfirmed?.(cause, duration);
		},
		onStopFailed: () => note("stop-failed"),
		markStreamingForOta: () => {
			marked = true;
		},
		unmarkStreamingForOta: () => {
			marked = false;
		},
		setLifecycleState: (state) => {
			lifecycle.push(state);
			if (state === "idle") {
				atIdle.push(engine.facts());
				for (const hook of idleHooks) hook();
			}
			for (const waiter of waiters.filter((w) => w.state === state)) {
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.resolve();
			}
		},
		queryRuntime: () => backend.reconcileRuntimeState(),
		// The same peer selection production's stopGeneration makes.
		stopRuntime: (_generation, _confirmUnknown, request = {}) =>
			backend.settleStop(request, sweep) ?? legacyStop(request),
		...(retire === undefined ? {} : { retireRuntime: () => retire }),
		...(options.onFailedApplyStreamEnd === undefined
			? {}
			: { onFailedApplyStreamEnd: options.onFailedApplyStreamEnd }),
		streamAuthority: () => backend.authorityPeer(),
		stopTarget: () => backend.stopTarget(),
		captureProfileOwner: (request) => backend.captureProfileOwner(request),
		upgradeStop: () => backend.upgradeBoundStop(),
		changeRuntimeConfig: changeEngineRuntimeConfig,
		publishConfigChangePhase: (event) => {
			broadcastConfigChangePhase(event);
			note(`phase:${event.phase}`);
		},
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
		pollDevices: () => backend.listDevicesIfActive(),
		probe: () => backend.reconcileRuntimeState(),
		clock,
		session,
		lifecycle,
		atIdle,
		log,
		confirmedStops,
		advanceTime: (ms: number) => {
			now += ms;
		},
		sweepStarted: sweepStarted.promise,
		sweeps,
		holdSweep: () => {
			const gate = Promise.withResolvers<void>();
			sweepGate = gate.promise;
			return gate.resolve;
		},
		marked: () => marked,
		/** Run synchronously at the Idle commit, before anything after it. */
		onIdle: (hook: () => void) => {
			idleHooks.push(hook);
		},
		untilLogged: (entry: string) =>
			new Promise<void>((resolve) => {
				logWaiters.push({ entry, resolve });
			}),
		until: (state: LifecycleState) =>
			new Promise<void>((resolve) => {
				waiters.push({ state, resolve });
			}),
		/** A press, or with `admissionCurrent` a profile switch's own restart. */
		start: (admissionCurrent?: () => boolean) =>
			session.start({
				origin: admissionCurrent === undefined ? "ui" : "set-profile",
				...(admissionCurrent === undefined ? {} : { admissionCurrent }),
				launch: () => backend.start(config, runOptions),
			}),
	};
}

const APPLY_CAPS: GetCapabilitiesResult = {
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "2160p",
	},
	encoder: {
		codecs: ["h264", "h265"],
		bitrate_range: { min: 500, max: 50000, unit: "kbps" },
	},
	sources: [],
};

function rpcContext(): RPCContext {
	const ws = {
		send: () => {},
		data: { isAuthenticated: true, lastActive: Date.now() },
	} as unknown as AppWebSocket;
	return {
		ws,
		isAuthenticated: () => true,
		authenticate: () => {},
		deauthenticate: () => {},
		markActive: () => {},
		getLastActive: () => 0,
		setSenderId: () => {},
		getSenderId: () => undefined,
		clearSenderId: () => {},
	};
}

/** The real apply-now procedure over this session, saving 1080p's config to a scratch file. */
async function applyNow(session: StreamSessionOrchestrator) {
	const dir = await mkdtemp(join(tmpdir(), "stop-cut-in-"));
	const file = join(dir, "config.json");
	const priorPath = getConfigFilePath();
	setConfigFilePath(file);
	const prior = {
		resolution: getConfig().resolution,
		framerate: getConfig().framerate,
	};
	Object.assign(getConfig(), { resolution: "1080p", framerate: 30 });
	let marker: string | undefined;
	const spies = [
		spyOn(defaultStagingDeps, "readMarker").mockImplementation(() => marker),
		spyOn(defaultStagingDeps, "writeMarker").mockImplementation(
			(_path, contents) => {
				marker = contents;
			},
		),
		spyOn(defaultStagingDeps, "removeMarker").mockImplementation(() => {
			marker = undefined;
		}),
	];
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => ({
			caps: APPLY_CAPS,
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
	setApplyNowGateForTest(createApplyNowGate(session));
	onTestFinished(async () => {
		setApplyNowGateForTest(null);
		clearStagedConfigChange();
		for (const spy of spies) spy.mockRestore();
		clearCapabilitiesCache();
		Object.assign(getConfig(), prior);
		setConfigFilePath(priorPath);
		await rm(dir, { recursive: true, force: true });
	});
	return {
		save: (input: StreamingSetConfigInput, context = rpcContext()) =>
			call(setConfigProcedure, { ...input, apply_now: true }, { context }),
		/** A save for the next Start, as the idle settings send it. */
		next: (input: StreamingSetConfigInput) =>
			call(setConfigProcedure, input, { context: rpcContext() }),
		/** The resolution on disk; undefined while nothing was written. */
		persisted: async (): Promise<string | undefined> => {
			const text = await readFile(file, "utf8").catch(() => undefined);
			return text === undefined ? undefined : JSON.parse(text).resolution;
		},
		marker: () => marker,
	};
}

function retainedR2Tab() {
	const context = rpcContext();
	let view: ConfigChangeView;
	const received: NonNullable<ConfigChangeView>[] = [];
	// An r2 subscriber's phase enum does not accept newer local outcomes.
	context.ws.send = (text) => {
		if (typeof text === "string") {
			const payload = JSON.parse(text)["config-change"];
			if (payload !== undefined) {
				const phase = configChangePhaseSchema.safeParse(payload.phase);
				if (phase.success) {
					const event = { ...payload, phase: phase.data };
					received.push(event);
					view = reduceConfigChange(view, event);
				}
			}
		}
		return 1;
	};
	addClient(context.ws);
	onTestFinished(() => removeClient(context.ws));
	return { context, view: () => view, received };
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
	// A Stop that cannot cut into a change (not a person's, not a profile's) still parks.
	const stopped = s.session.stop("engine_loss");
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
	expect(s.engine.stops()).toEqual([{ attempt_id: STREAM_X, cause: "client" }]);
	expect(s.atIdle).toEqual([releasedX]);
});

/** The engine's record of who ended the stream (the first recorded cause wins). */
const endedBy = (
	cause: StreamEnd["cause"],
	outcome: StreamEnd["outcome"] = "released",
): StreamEnd => ({ ...releasedEnd(STREAM_X), cause, outcome });

/** The production Events emitter over a private ring whose disk writes can fail. */
async function eventRing() {
	const dir = await mkdtemp(join(tmpdir(), "apply-end-events-"));
	let failing = false;
	const failingFs = {
		...fs,
		appendFileSync: () => {
			throw new Error("EIO");
		},
	};
	const restart = () =>
		resetEventEmitterForTest({
			bootId: () => "0123456789abcdef0123456789abcdef",
			tailSeq: () => tailSeq({ baseDir: dir }),
			readEvents: () => readEvents({ baseDir: dir }),
			appendEvent: (row, options) =>
				appendEvent(row, {
					...options,
					baseDir: dir,
					...(failing ? { fs: failingFs } : {}),
				}),
		});
	restart();
	onTestFinished(async () => {
		resetEventEmitterForTest();
		await rm(dir, { recursive: true, force: true });
	});
	return {
		/** A restarted emitter: no sequence or window memory, the same ring. */
		restart,
		failAppends: (fail: boolean) => {
			failing = fail;
		},
		rows: () =>
			readEvents({ baseDir: dir }).map(({ code, params }) => [code, params]),
	};
}

async function changing(s: Awaited<ReturnType<typeof stage>>) {
	await s.start();
	let answer: ((phase: string, reason?: string) => void) | undefined;
	s.engine.handleChange((_params, reply) => {
		answer = reply;
	});
	const changeSeen = s.engine.nextChange();
	const change = s.session.changeConfig({ resolution: "720p" });
	await changeSeen;
	return {
		change,
		answer: (phase: string, reason?: string) => answer?.(phase, reason),
	};
}

/** Production's Events rows for a stream end (the Stop's own and the failed change's), over its streaming status. */
const productionEvents = {
	readsStreamingStatus: true,
	onStopConfirmed: streamSessionProductionDeps.onStopConfirmed,
	onFailedApplyStreamEnd: (stream: string) =>
		streamSessionProductionDeps.onFailedApplyStreamEnd?.(stream) ?? false,
};

test("a receipt-capable stream cannot send a direct Apply without its prepared stage", async () => {
	const s = await stage({ receipts: true });
	await s.start();
	s.engine.handleChange((_params, reply) => reply("applied"));
	expect(await s.session.changeConfig({ resolution: "720p" })).toMatchObject({
		result: "rollback_failed",
		reason: "engine_connection_lost",
	});
	expect(s.engine.changes()).toEqual([]);
});

test.each(["reply", "event"] as const)(
	"live picture %s rechecks the same stream and never claims a later engine end",
	async (winner) => {
		const ring = await eventRing();
		const s = await stage(productionEvents);
		const { change, answer } = await changing(s);
		const terminal = ["rollback_failed", "picture_unconfirmed_live"] as const;
		if (winner === "event") s.engine.changeEvent("att_ui_1", ...terminal);
		else answer(...terminal);
		expect(await change).toEqual({
			result: "rollback_failed",
			attemptId: "att_ui_1",
			reason: terminal[1],
		});
		if (winner === "event") answer(...terminal);
		else s.engine.changeEvent("att_ui_1", ...terminal);
		expect(s.session.snapshot().state).toBe("streaming");
		expect(s.atIdle).toEqual([]);
		expect(s.marked()).toBe(true);
		expect(s.sweeps).toEqual([]);
		expect(s.engine.changes()).toHaveLength(1);
		const idle = s.until("idle");
		s.engine.setFacts({ ...vacantFacts, last_end: endedBy("engine") });
		await idle;
		expect(
			s.log.filter((entry) => entry === "phase:rollback_failed"),
		).toHaveLength(1);
		expect(s.engine.stops()).toEqual([]);
		expect(ring.rows().map(([code]) => code)).not.toContain(
			"stream_config_change_ended",
		);
	},
);

test("a live picture verdict ignores cached production and a foreign snapshot, then retries without release", async () => {
	const s = await stage(productionEvents);
	const { change, answer } = await changing(s);
	const live = s.engine.facts();
	s.engine.setFacts({ ...live, stream_id: STREAM_Y }, false);
	answer("rollback_failed", "picture_unconfirmed_live");
	expect(
		await first({
			probe: s.clock.whenArmed(ENGINE_STATE_RECONCILE_TIMEOUT),
			settled: change,
		}),
	).toBe("probe");
	s.clock.fire(ENGINE_STATE_RECONCILE_TIMEOUT);
	await change;
	expect(s.session.snapshot().state).toBe("reconciling");
	expect(s.marked()).toBe(true);
	s.engine.setFacts(live, false);
	expect(await s.session.reconcile()).toBe("streaming");
	expect(s.atIdle).toEqual([]);
	expect(s.sweeps).toEqual([]);
	expect(s.engine.stops()).toEqual([]);

	// A foreign owner fences old writes, not a new press after recovery.
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts(releasedX);
		reply("released");
	});
	const action = first({
		sent: s.engine.nextStop(),
		waiting: s.engine.nextAuthoritySubscribe(),
	});
	const stop = s.session.stop("operator");
	expect(await action).toBe("sent");
	expect(await stop).toEqual({ result: "stopped" });
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
});

test("a live picture check overtaken by ordinary Idle still learns the new engine's live stream", async () => {
	const s = await stage();
	const { change, answer } = await changing(s);
	const probe = s.engine.holdNextHello();
	answer("rollback_failed", "picture_unconfirmed_live");
	expect(await first({ probe: probe.seen, settled: change })).toBe("probe");
	s.engine.setHelloInstance(INSTANCE_B);
	s.engine.setFacts(liveY, false);
	const idle = s.untilLogged("engine-idle:while:reconciling");
	s.engine.eosIdle();
	await idle;
	probe.drop();
	await change;
	await s.session.reconcileLostSession(() => true);
	expect(s.session.snapshot().state).toBe("streaming");
	expect(s.atIdle).toEqual([]);
	expect(s.engine.stops()).toEqual([]);
	s.engine.handleStop((_request, reply) => {
		s.engine.setFacts(releasedY);
		reply("released");
	});
	expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_Y, cause: "operator" },
	]);
});

test.each(["after", "before"] as const)(
	"a settings change that fails records one Events row when the engine ends its stream (end %s the verdict)",
	async (order) => {
		const ring = await eventRing();
		const s = await stage(productionEvents);
		const { change, answer } = await changing(s);
		const idle = s.until("idle");
		s.engine.setFacts(stoppingX);
		if (order === "before")
			s.engine.setFacts({ ...vacantFacts, last_end: endedBy("engine") });
		answer("rollback_failed", "internal_error");
		expect(await change).toMatchObject({ result: "rollback_failed" });
		if (order === "after") {
			expect(ring.rows()).toEqual([]);
			s.engine.setFacts({ ...vacantFacts, last_end: endedBy("engine") });
		}
		await idle;
		expect(ring.rows()).toEqual([["stream_config_change_ended", {}]]);
		expect(s.engine.stops()).toEqual([]);
	},
);

/** A Stop pressed around a failed change; the engine records `ender` as the one who ended the stream. */
async function stopAroundFailedChange(
	cause: StreamStopCause,
	when:
		| "cuts into the change"
		| "follows its failed verdict"
		| "waits behind the change",
	ender: StreamEnd["cause"],
) {
	const ring = await eventRing();
	const s = await stage(productionEvents);
	const { change, answer } = await changing(s);
	s.engine.handleStop((_params, reply) => {
		// The engine cuts the change when it accepts the Stop, and answers it first.
		if (when === "cuts into the change") answer("rollback_failed", "stopped");
		reply("retiring");
	});
	if (when === "follows its failed verdict") {
		answer("rollback_failed", "internal_error");
		expect(await change).toMatchObject({ result: "rollback_failed" });
	}
	const written = s.engine.nextStop();
	const stopped = s.session.stop(cause);
	// A Stop that cannot cut in parks; the failed verdict hands it the release.
	if (when === "waits behind the change")
		answer("rollback_failed", "internal_error");
	await written;
	expect(await change).toMatchObject({ result: "rollback_failed" });
	s.engine.setFacts(stoppingX);
	s.engine.setFacts({ ...vacantFacts, last_end: endedBy(ender) });
	expect(await stopped).toEqual({ result: "stopped" });
	return { stops: s.engine.stops(), rows: ring.rows() };
}

test.each([
	["operator", "cuts into the change", "operator"],
	["operator", "follows its failed verdict", "operator"],
	["reconfigure", "cuts into the change", "reconfigure"],
	["engine_loss", "waits behind the change", "client"],
] as const)(
	"%s Stop that %s ends the stream as its own (engine cause %s): its Stop row and no settings-change row",
	async (cause, when, written) => {
		expect(await stopAroundFailedChange(cause, when, written)).toEqual({
			stops: [{ attempt_id: STREAM_X, cause: written }],
			rows: [["stream_stopped", { cause, durationSec: 0 }]],
		});
	},
);

test.each([
	["operator", "follows its failed verdict", "operator"],
	["engine_loss", "waits behind the change", "client"],
] as const)(
	"%s Stop that %s after the engine already ended the stream adds no Stop row beside the settings-change row (written as %s)",
	async (cause, when, written) => {
		// The engine recorded its own end first; a later Stop does not change that cause.
		expect(await stopAroundFailedChange(cause, when, "engine")).toEqual({
			stops: [{ attempt_id: STREAM_X, cause: written }],
			rows: [["stream_config_change_ended", {}]],
		});
	},
);

test.each(["reverted", "applied"] as const)(
	"a settings change that is %s adds no settings-change row when the engine later ends its stream",
	async (verdict) => {
		const ring = await eventRing();
		const s = await stage(productionEvents);
		const { change, answer } = await changing(s);
		answer(verdict);
		expect(await change).toMatchObject({ result: verdict });
		const idle = s.until("idle");
		s.engine.setFacts(stoppingX);
		s.engine.setFacts({ ...vacantFacts, last_end: endedBy("engine") });
		await idle;
		expect(ring.rows()).toEqual([
			["stream_stopped", { cause: "engine_loss", durationSec: 0 }],
		]);
	},
);

test("a settings change that fails records no row when the engine quarantines its stream", async () => {
	const ring = await eventRing();
	const s = await stage(productionEvents);
	const { change, answer } = await changing(s);
	answer("rollback_failed", "internal_error");
	expect(await change).toMatchObject({ result: "rollback_failed" });
	// Joins the release observation the failed verdict started, without a write.
	const observed = s.session.stop("engine_loss");
	s.engine.setFacts({
		...stoppingX,
		last_end: endedBy("engine", "quarantined"),
	});
	expect(await observed).toMatchObject({
		result: "stop_failed",
		reason: "quarantined",
	});
	expect(s.engine.stops()).toEqual([]);
	expect(ring.rows()).toEqual([]);
});

test("a failed append keeps the settings-change row for the next engine status", async () => {
	const ring = await eventRing();
	const s = await stage(productionEvents);
	const { change, answer } = await changing(s);
	answer("rollback_failed", "internal_error");
	expect(await change).toMatchObject({ result: "rollback_failed" });
	ring.failAppends(true);
	const idle = s.until("idle");
	s.engine.setFacts(stoppingX);
	s.engine.setFacts({ ...vacantFacts, last_end: endedBy("engine") });
	await idle;
	expect(ring.rows()).toEqual([]);
	ring.failAppends(false);
	const status = {
		type: "status",
		seq: 90,
		state: "idle",
		streaming: false,
		vacant: true,
		last_end: endedBy("engine"),
	} as const;
	s.session.noteEngineStatus(status);
	s.session.noteEngineStatus({ ...status, seq: 91 });
	expect(ring.rows()).toEqual([["stream_config_change_ended", {}]]);
});

test("the settings-change row is stored once per stream, even after the emitter restarts", async () => {
	const ring = await eventRing();
	const publish = productionEvents.onFailedApplyStreamEnd;
	expect(publish(STREAM_X)).toBe(true);
	ring.restart();
	expect(publish(STREAM_X)).toBe(true);
	expect(publish(STREAM_Y)).toBe(true);
	expect(ring.rows()).toEqual([
		["stream_config_change_ended", {}],
		["stream_config_change_ended", {}],
	]);
});

test("a failed Apply survives a lost Stop reply without blaming the operator for an engine end", async () => {
	const ring = await eventRing();
	const s = await stage(productionEvents);
	const { change, answer } = await changing(s);
	answer("rollback_failed", "internal_error");
	expect(await change).toMatchObject({ result: "rollback_failed" });
	s.engine.handleStop((_params, _reply, drop) => {
		s.engine.setFacts({ ...vacantFacts, last_end: endedBy("engine") }, false);
		drop();
	});
	const stop = s.session.stop("operator");
	await s.clock.whenArmed(1_000);
	expect(ring.rows()).toEqual([]);
	s.clock.fire(1_000);
	expect(await stop).toEqual({ result: "stopped" });
	expect(ring.rows()).toEqual([["stream_config_change_ended", {}]]);
	ring.restart();
	expect(productionEvents.onFailedApplyStreamEnd(STREAM_X)).toBe(true);
	expect(ring.rows()).toEqual([["stream_config_change_ended", {}]]);
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
});

test("a lost Stop reply cannot transfer the request or its Events row to a successor", async () => {
	const ring = await eventRing();
	const s = await stage(productionEvents);
	expect((await s.start()).result).toBe("started");
	s.engine.handleStop((_params, _reply, drop) => {
		s.engine.setFacts(liveY, false);
		drop();
	});
	const adopted = s.until("streaming");
	const stop = s.session.stop("operator");
	await s.clock.whenArmed(1_000);
	expect(await s.start()).toMatchObject({ result: "busy" });
	s.clock.fire(1_000);
	expect(await stop).toEqual({
		result: "stop_failed",
		reason: "another_stream_live",
	});
	await adopted;
	expect(s.marked()).toBe(true);
	expect(s.atIdle).toEqual([]);
	expect(ring.rows()).toEqual([]);
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
});

test.each(["authority", "legacy"] as const)(
	"%s Stop records one operator event after reconnect and none while local cleanup is held",
	async (firmware) => {
		const legacy = firmware === "legacy";
		const ring = await eventRing();
		const s = await stage({
			...productionEvents,
			...(legacy && {
				authority: false,
				legacyRetiring: true,
				instance: undefined,
			}),
		});
		expect((await s.start()).result).toBe("started");
		const release = s.holdSweep();
		s.engine.setFacts(stoppingX, false);
		s.engine.handleStop((_params, _reply, drop) => drop());
		const watching = legacy
			? s.engine.nextOrdinarySnapshot()
			: s.clock.whenArmed(1_000);
		const stop = s.session.stop("operator");
		await watching;
		if (legacy) {
			s.engine.restart(undefined, false);
			await s.clock.whenArmed(1_000);
		}
		s.engine.setFacts(
			legacy
				? {
						...vacantFacts,
						stop_settlement: { attempt_id: STREAM_X, outcome: "released" },
					}
				: releasedX,
			false,
		);
		s.clock.fire(1_000);
		await s.sweepStarted;
		expect(ring.rows()).toEqual([]);
		expect(s.marked()).toBe(true);
		release();
		expect(await stop).toEqual({ result: "stopped" });
		const expected = [
			["stream_stopped", { cause: "operator", durationSec: 0 }],
		];
		expect(ring.rows()).toEqual(expected);
		expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
		expect(ring.rows()).toEqual(expected);
		expect(s.engine.stops()).toEqual(
			legacy ? [{}] : [{ attempt_id: STREAM_X, cause: "operator" }],
		);
	},
);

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

test("a profile switch's Stop during Start names the stream; the cut Start reports it, and its one restart follows the release", async () => {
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
	const profile = s.session.stopForProfileRestart();
	if (profile === "unconfirmed") throw new Error("Expected an owned cut");
	expect(await profile?.stopped).toEqual({ result: "stopped" });
	expect(await started).toMatchObject({
		result: "cancelled",
		stopCause: "reconfigure",
	});
	expect(profile?.current()).toBe(true);
	s.engine.holdStarts("reply");
	expect(await s.start(() => profile?.current() === true)).toMatchObject({
		result: "started",
	});
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "reconfigure" },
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
	s.advanceTime(60_000);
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
	expect(s.confirmedStops).toEqual([]);
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts(releasedY);
		reply("released");
	});
	expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
	expect(s.confirmedStops).toEqual([
		{ cause: "operator", duration: undefined },
	]);
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
		{ attempt_id: STREAM_Y, cause: "operator" },
	]);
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

test.each(["legacy", "authority"] as const)(
	"matched %s retirement remains pending past the consumer deadlines",
	async (firmware) => {
		const legacy = firmware === "legacy";
		const s = await stage(
			legacy ? { authority: false, legacyRetiring: true } : {},
		);
		expect((await s.start()).result).toBe("started");
		s.engine.setFacts(stoppingX, false);
		s.engine.handleStop((_params, reply) => reply("retiring"));
		const reading = legacy
			? s.engine.nextOrdinarySnapshot()
			: s.engine.nextAuthoritySubscribe();
		const flight = s.session.stop("operator");
		expect(await first({ reading, flight })).toBe("reading");
		const caller = fakeClock();
		const reply = answerStopWithin(flight, caller.schedule, caller.cancel);
		caller.fire(STOP_CALLER_WAIT_MS);
		expect(await reply).toEqual({ result: "stopping" });
		if (!legacy) s.clock.fire(STOP_RELEASE_DEADLINE_MS);
		expect(await s.start()).toMatchObject({ result: "busy" });
		s.engine.setFacts(
			legacy
				? {
						...vacantFacts,
						stop_settlement: { attempt_id: STREAM_X, outcome: "released" },
					}
				: releasedX,
		);
		expect(await flight).toEqual({ result: "stopped" });
		expect(s.engine.stops()).toEqual(
			legacy ? [{}] : [{ attempt_id: STREAM_X, cause: "operator" }],
		);
		expect(s.marked()).toBe(false);
	},
);

test("legacy retiring reply cannot strand a profile Stop in the post-release sweep", async () => {
	const s = await stage({ authority: false, legacyRetiring: true });
	expect((await s.start()).result).toBe("started");
	s.engine.setFacts(stoppingX, false);
	const release = s.holdSweep();
	const reading = s.engine.nextOrdinarySnapshot();
	const restart = s.session.stopForProfileRestart();
	if (!restart || restart === "unconfirmed")
		throw new Error("missing profile cut");
	const flight = restart.stopped;
	try {
		expect(await first({ reading, flight })).toBe("reading");
		await s.clock.advanceTo(12_000);
		expect(await Promise.race([flight, "pending"])).toBe("pending");
		s.engine.setFacts({
			...vacantFacts,
			stop_settlement: { attempt_id: STREAM_X, outcome: "released" },
		});
		expect(await first({ sweeping: s.sweepStarted, flight })).toBe("sweeping");
		await s.clock.advanceTo(89_999);
		expect(await Promise.race([flight, "pending"])).toBe("pending");
		await s.clock.advanceTo(90_000);
		const answer = await Promise.race([flight, "pending"]);
		expect(answer).toEqual({
			result: "stop_failed",
			reason: "retirement_unconfirmed",
		});
		expect(answer).not.toHaveProperty("confirmation");
		expect(s.marked()).toBe(true);
		expect(s.atIdle).toEqual([]);
		expect(await s.start()).toMatchObject({ result: "busy" });
		expect(s.engine.stops()).toEqual([{}]);
	} finally {
		release();
		await s.sweeps[0];
	}
	await flushEvidence();
	expect(restart.current()).toBe(false);
	expect(s.confirmedStops).toEqual([]);
});

test.each(["legacy", "authority"] as const)(
	"retirement matrix / %s / watcher drop / matching release",
	async (firmware) => {
		const legacy = firmware === "legacy";
		const s = await stage(
			legacy
				? { authority: false, legacyRetiring: true, instance: undefined }
				: {},
		);
		expect((await s.start()).result).toBe("started");
		s.engine.setFacts(stoppingX, false);
		s.engine.handleStop((_params, reply) => reply("retiring"));
		const nextRead = () =>
			legacy
				? s.engine.nextOrdinarySnapshot()
				: s.engine.nextAuthoritySubscribe();
		const firstRead = nextRead();
		const flight = s.session.stop("operator");
		expect(await first({ firstRead, flight })).toBe("firstRead");
		const reattached = nextRead();
		s.engine.restart(legacy ? undefined : INSTANCE_A, !legacy);
		const retry = s.clock.whenArmed(1_000);
		expect(await first({ retry, flight })).toBe("retry");
		expect(await s.start()).toMatchObject({ result: "busy" });
		expect(s.sweeps).toHaveLength(0);
		s.engine.setFacts(
			legacy
				? {
						...vacantFacts,
						stop_settlement: { attempt_id: STREAM_X, outcome: "released" },
					}
				: releasedX,
			false,
		);
		s.clock.fire(1_000);
		expect(await first({ reattached, flight })).toBe("reattached");
		expect(await flight).toEqual({ result: "stopped" });
		expect(s.sweeps).toHaveLength(1);
		expect(s.engine.stops()).toEqual(
			legacy ? [{}] : [{ attempt_id: STREAM_X, cause: "operator" }],
		);
		expect((await s.start()).result).toBe("started");
	},
);

test("retirement matrix / legacy / healthy Apply over 6.5 s / matching release", async () => {
	const s = await stage({ authority: false, instance: undefined });
	const apply = await applyNow(s.session);
	expect((await s.start()).result).toBe("started");
	const verdict = Promise.withResolvers<(phase: string) => void>();
	s.engine.handleChange((_params, reply) => verdict.resolve(reply));
	const saved = apply.save({ resolution: "720p" });
	const answerChange = await verdict.promise;
	const caller = fakeClock();
	const flight = s.session.stop("operator");
	const answer = answerStopWithin(flight, caller.schedule, caller.cancel);
	s.clock.fire(6_500);
	caller.fire(STOP_CALLER_WAIT_MS);
	expect(await answer).toEqual({ result: "stopping" });
	expect(s.session.snapshot().state).toBe("reconfiguring");
	expect(s.engine.stops()).toEqual([]);
	expect(await s.start()).toMatchObject({ result: "busy" });
	s.engine.handleStop((_params, reply) => reply("released"));
	answerChange("applied");
	expect((await saved).configChange).toMatchObject({ result: "applied" });
	expect(await apply.persisted()).toBe("720p");
	expect(await flight).toEqual({ result: "stopped" });
	expect(s.engine.stops()).toEqual([{}]);
	expect(s.sweeps).toHaveLength(1);
});

test.each(["legacy", "authority"] as const)(
	"retirement matrix / %s / engine replacement / replacement bare Idle",
	async (firmware) => {
		const legacy = firmware === "legacy";
		const s = await stage(
			legacy
				? { authority: false, legacyRetiring: true, instance: undefined }
				: {},
		);
		expect((await s.start()).result).toBe("started");
		s.engine.setFacts(stoppingX, false);
		s.engine.handleStop((_params, reply) => reply("retiring"));
		const reading = legacy
			? s.engine.nextOrdinarySnapshot()
			: s.engine.nextAuthoritySubscribe();
		const flight = s.session.stop("operator");
		expect(await first({ reading, flight })).toBe("reading");
		s.engine.restart(INSTANCE_B, true);
		s.engine.setFacts(vacantFacts, false);
		const reattach = s.clock.whenArmed(1_000);
		expect(await first({ reattach, flight })).toBe("reattach");
		s.clock.fire(1_000);
		expect(await flight).toEqual({
			result: "stop_failed",
			reason: "authority_lost",
		});
		const sweeps = s.sweeps.length;
		expect(await s.start()).toMatchObject({ result: "busy" });
		expect(await s.session.reconcile()).toBe("idle");
		for (let i = 0; i < 2; i++)
			await s.session.reconcileLostSession(() => true);
		expect(s.sweeps).toHaveLength(sweeps);
		expect(s.engine.stops()).toHaveLength(1);
		expect(s.engine.starts()).toHaveLength(1);
		expect(s.log).not.toContain("operator-stop-confirmed");
		expect(s.atIdle).toEqual([vacantFacts]);
		expect(await flight).toEqual({
			result: "stop_failed",
			reason: "authority_lost",
		});
		expect((await s.start()).result).toBe("started");
	},
);

const retirementCases = [
	"socket drop",
	"engine replacement",
	"failed local cleanup",
	"healthy Apply over 6.5 s",
	"tab reload",
	"retained tab",
] as const;
const observations = [
	"matching release",
	"replacement bare Idle",
	"nothing yet",
] as const;

const quarantinedX: Facts = {
	...stoppingX,
	last_end: { ...releasedEnd(STREAM_X), outcome: "quarantined" },
	stop_settlement: { attempt_id: STREAM_X, outcome: "quarantined" },
};

test.each([
	"targeted reply",
	"pending then snapshot",
	"legacy settlement",
	"cleanup failure",
] as const)(
	"Stop decision table / quarantine / %s / restart required without another Stop",
	async (source) => {
		const legacy = source === "legacy settlement";
		const s = await stage({
			...(legacy && {
				authority: false,
				legacyRetiring: true,
				instance: undefined,
			}),
			sweep: async () => {
				if (source === "cleanup failure")
					throw new Error("fixture sweep failed");
			},
		});
		expect((await s.start()).result).toBe("started");
		const pending = legacy || source === "pending then snapshot";
		s.engine.setFacts(stoppingX, false);
		s.engine.handleStop((_params, reply) =>
			reply(pending ? "retiring" : "quarantined"),
		);
		const subscribed = legacy
			? s.engine.nextOrdinarySnapshot()
			: s.engine.nextAuthoritySubscribe();
		const flight = s.session.stop("operator");
		if (pending) {
			expect(await first({ subscribed, flight })).toBe("subscribed");
			const caller = fakeClock();
			const interim = answerStopWithin(flight, caller.schedule, caller.cancel);
			caller.fire(STOP_CALLER_WAIT_MS);
			expect(await interim).toEqual({ result: "stopping" });
			s.engine.setFacts(quarantinedX, legacy);
			if (!legacy) s.engine.authoritySnapshot();
		}
		const answer = {
			result: "stop_failed",
			reason: "quarantined",
			confirmation: "restart_required",
		} as const;
		expect(await flight).toEqual(answer);
		expect(s.log).toContain("restart-required:true");
		expect(await s.start()).toMatchObject({ result: "busy" });
		expect(await s.session.stop("operator")).toEqual(answer);
		expect(s.engine.stops()).toHaveLength(1);
		expect(s.sweeps).toHaveLength(legacy ? 0 : 1);
		expect(s.log).not.toContain("operator-stop-confirmed");
		expect(s.log.filter((entry) => entry === "stop-failed")).toHaveLength(1);
	},
);

test("Stop decision table / quarantine / an operator Stop it refuses still cancels a restoration", async () => {
	const s = await stage();
	expect((await s.start()).result).toBe("started");
	s.engine.setFacts(quarantinedX, false);
	s.engine.handleStop((_params, reply) => reply("quarantined"));
	const refused = { result: "stop_failed", reason: "quarantined" };
	// The restoration's own Stop, which keeps the stream's marker.
	expect(await s.session.stop("sender_loss")).toMatchObject(refused);
	const restorationCurrent = captureOperatorStopIntent();

	expect(await s.session.stop("operator")).toMatchObject(refused);

	expect(restorationCurrent()).toBe(false);
	expect(s.engine.stops()).toHaveLength(1);
});

test.each([
	"matching vacant",
	"matching occupied",
	"missing history",
	"wrong stream",
	"wrong instance",
	"same instance",
	"sweep retry",
] as const)(
	"Stop decision table / quarantined engine service restart / %s / preserve old Stop result",
	async (mode) => {
		let sweeps = 0;
		const s = await stage({
			sweep: async () => {
				if (++sweeps === 1 && mode === "sweep retry")
					throw new Error("fixture sweep failed");
			},
		});
		expect((await s.start()).result).toBe("started");
		s.engine.setFacts(quarantinedX, false);
		s.engine.handleStop((_params, reply) => reply("quarantined"));
		const stop = s.session.stop("operator");
		expect((await stop).result).toBe("stop_failed");
		expect(await s.start()).toMatchObject({ result: "busy" });
		s.engine.restart(
			mode === "same instance" ? INSTANCE_A : INSTANCE_B,
			true,
			mode === "missing history"
				? undefined
				: {
						instance_id:
							mode === "wrong instance" || mode === "same instance"
								? INSTANCE_C
								: INSTANCE_A,
						stream_id: mode === "wrong stream" ? STREAM_Y : STREAM_X,
						cause: "operator",
						end: { outcome: "quarantined", live_ms: 1000 },
					},
		);
		s.engine.setFacts(
			mode === "matching occupied"
				? {
						state: "streaming",
						stream_id: STREAM_Y,
						vacant: false,
						settled: true,
					}
				: vacantFacts,
			false,
		);
		await s.session.reconcileLostSession(() => true);
		const recovered = mode !== "matching occupied" && mode !== "same instance";
		expect(s.session.snapshot().state === "idle").toBe(recovered);
		expect(s.engine.starts()).toHaveLength(1);
		expect(s.engine.stops()).toHaveLength(1);
		expect(s.sweeps).toHaveLength(mode === "sweep retry" ? 2 : 1);
		expect(s.log.includes("restart-required:false")).toBe(recovered);
		expect(s.marked()).toBe(!recovered);
		if (recovered)
			expect(s.log.lastIndexOf("swept")).toBeLessThan(
				s.log.lastIndexOf("streaming:false"),
			);
		expect(s.log).not.toContain("operator-stop-confirmed");
		if (
			mode === "missing history" ||
			mode === "wrong instance" ||
			mode === "wrong stream"
		)
			expect(s.log.filter((entry) => entry === "stop-failed")).toHaveLength(1);
		expect((await stop).result).toBe("stop_failed");
		expect((await s.start()).result).toBe(recovered ? "started" : "busy");
		if (mode === "matching occupied") {
			s.engine.setFacts(vacantFacts, false);
			await s.session.reconcileLostSession(() => true);
			expect(s.log).toContain("restart-required:false");
			expect((await s.start()).result).toBe("started");
		}
	},
);

const quarantinedEndX: StreamEnd = {
	...releasedEnd(STREAM_X),
	outcome: "quarantined",
};
/** A quarantined engine's own report once the work that outlasted its limit let go. */
const lateReleasedX: Facts = { ...vacantFacts, last_end: quarantinedEndX };

async function quarantinedStage(options: Parameters<typeof stage>[0] = {}) {
	const s = await stage(options);
	expect((await s.start()).result).toBe("started");
	s.engine.setFacts(quarantinedX, false);
	s.engine.handleStop((_params, reply) => reply("quarantined"));
	expect(await s.session.stop("operator")).toMatchObject({
		result: "stop_failed",
	});
	expect(s.log).toContain("restart-required:true");
	return s;
}

type Stage = Awaited<ReturnType<typeof stage>>;

async function expectStartHeld(s: Stage) {
	expect(await s.start()).toMatchObject({ result: "busy" });
	expect(s.marked()).toBe(true);
	expect(s.atIdle).toEqual([]);
	expect(s.log).not.toContain("handback-unconfirmed");
	expect(s.log).not.toContain("restart-required:false");
}

/** One read of the released engine reopens Start and leaves the old Stop failed. */
async function expectLateRelease(s: Stage) {
	s.engine.setFacts(lateReleasedX, false);
	await s.session.reconcileLostSession(() => true);
	expect(s.session.snapshot().state).toBe("idle");
	expect(s.marked()).toBe(false);
	expect(s.log).toContain("restart-required:false");
	expect(s.log.lastIndexOf("swept")).toBeLessThan(
		s.log.indexOf("handback-unconfirmed"),
	);
	expect(s.log.indexOf("handback-unconfirmed")).toBeLessThan(
		s.log.lastIndexOf("streaming:false"),
	);
	expect(s.log).not.toContain("operator-stop-confirmed");
	expect(s.log.filter((entry) => entry === "stop-failed")).toHaveLength(1);
	expect(s.engine.starts()).toHaveLength(1);
	s.engine.holdStarts("reply");
	expect((await s.start()).result).toBe("started");
}

test.each<[string, Facts | undefined]>([
	["at the first read", undefined],
	["after still holding the stream", quarantinedX],
	["after Idle without vacancy", { ...lateReleasedX, vacant: false }],
	["after a vacant report that names no end", vacantFacts],
	[
		"after a vacant report from before this stream",
		{ ...vacantFacts, last_end: releasedEnd(STREAM_Y) },
	],
])(
	"Stop decision table / quarantined engine releases late / %s / the same process reopens Start",
	async (_label, earlier) => {
		const s = await quarantinedStage();
		if (earlier !== undefined) {
			s.engine.setFacts(earlier, false);
			for (let read = 0; read < 2; read++)
				await s.session.reconcileLostSession(() => true);
			await expectStartHeld(s);
		}
		await expectLateRelease(s);
		expect(s.sweeps).toHaveLength(1);
		expect(s.engine.stops()).toHaveLength(1);
	},
);

test.each(["refuses the read", "is unreachable"] as const)(
	"Stop decision table / quarantined engine releases late / the engine %s / Start stays blocked until it answers",
	async (failure) => {
		const s = await quarantinedStage();
		s.engine.setFacts(lateReleasedX, false);
		if (failure === "refuses the read") {
			s.engine.rejectCaps();
			await s.session.reconcileLostSession(() => true);
		} else {
			const restore = await s.engine.disconnect();
			await s.session.reconcileLostSession(() => true);
			await restore(INSTANCE_A);
		}
		await expectStartHeld(s);
		await expectLateRelease(s);
	},
);

test("Stop decision table / quarantined engine releases late / the periodic monitor finds it without a reconnect", async () => {
	const s = await quarantinedStage();
	let tick: (() => void) | undefined;
	onTestFinished(stopEngineReconnect);
	await initEngineConnection({
		refreshCapabilities: async () => undefined,
		isEngineReachable: () => true,
		monitorControl: async () => true,
		reconcileLoss: s.session.reconcileLostSession,
		setTimer: (callback) => {
			tick = callback;
			const timer = setTimeout(callback, 0);
			clearTimeout(timer);
			return timer;
		},
		clearTimer: () => {},
	});
	tick?.();
	await settleEngineReconnect();
	await expectStartHeld(s);
	s.engine.setFacts(lateReleasedX, false);
	tick?.();
	await settleEngineReconnect();
	expect(s.session.snapshot().state).toBe("idle");
	expect((await s.start()).result).toBe("started");
});

test("Stop decision table / quarantined engine releases late / an answer to a superseded read cannot reopen Start", async () => {
	const s = await quarantinedStage();
	s.engine.setFacts(lateReleasedX, false);
	const hello = s.engine.holdNextHello();
	let current = true;
	const read = s.session.reconcileLostSession(() => current);
	await hello.seen;
	current = false;
	hello.release();
	await read;
	await expectStartHeld(s);
	await expectLateRelease(s);
});

test("Stop decision table / quarantined engine releases late / vacancy is read again after a retried cleanup", async () => {
	let sweeps = 0;
	const s = await quarantinedStage({
		sweep: async () => {
			if (++sweeps === 1) throw new Error("fixture sweep failed");
			s.engine.setFacts({ ...lateReleasedX, vacant: false }, false);
		},
	});
	s.engine.setFacts(lateReleasedX, false);
	await s.session.reconcileLostSession(() => true);
	expect(s.sweeps).toHaveLength(2);
	await expectStartHeld(s);
	await expectLateRelease(s);
	expect(s.sweeps).toHaveLength(2);
});

test("Stop decision table / quarantined engine never releases / only its replacement reopens Start", async () => {
	const s = await quarantinedStage();
	for (let read = 0; read < 5; read++)
		await s.session.reconcileLostSession(() => true);
	await expectStartHeld(s);
	s.engine.restart(INSTANCE_B);
	s.engine.setFacts(vacantFacts, false);
	await s.session.reconcileLostSession(() => true);
	expect(s.log).toContain("restart-required:false");
	expect(s.log).not.toContain("operator-stop-confirmed");
	expect((await s.start()).result).toBe("started");
});

test("Stop decision table / quarantined engine releases while the Stop reconnects / the Stop still fails, then Start reopens", async () => {
	const s = await stage();
	expect((await s.start()).result).toBe("started");
	s.engine.setFacts(stoppingX, false);
	s.engine.handleStop((_params, reply) => reply("retiring"));
	const subscribed = s.engine.nextAuthoritySubscribe();
	const stop = s.session.stop("operator");
	await subscribed;
	const retry = s.clock.whenArmed(1_000);
	s.engine.restart(INSTANCE_A);
	await retry;
	s.engine.setFacts(lateReleasedX, false);
	s.clock.fire(1_000);
	expect(await stop).toEqual({
		result: "stop_failed",
		reason: "quarantined",
		confirmation: "restart_required",
	});
	await expectStartHeld(s);
	await expectLateRelease(s);
	expect(s.engine.stops()).toHaveLength(1);
});

test("Stop decision table / a quarantine nobody saw / its late release still reopens Start", async () => {
	const s = await stage();
	expect((await s.start()).result).toBe("started");
	s.engine.setFacts(stoppingX, false);
	s.engine.handleStop((_params, reply) => reply("retiring"));
	const bounded = s.clock.whenArmed(RETIREMENT_OBSERVER_LIMIT_MS);
	const stop = s.session.stop("operator");
	await bounded;
	s.clock.fire(RETIREMENT_OBSERVER_LIMIT_MS);
	expect(await stop).toEqual({
		result: "stop_failed",
		reason: "retirement_unconfirmed",
	});
	await s.session.reconcileLostSession(() => true);
	await expectStartHeld(s);
	s.engine.setFacts(lateReleasedX, false);
	await s.session.reconcileLostSession(() => true);
	expect(s.session.snapshot().state).toBe("idle");
	expect(s.log).toContain("handback-unconfirmed");
	expect(s.log).not.toContain("operator-stop-confirmed");
	expect(s.engine.stops()).toHaveLength(1);
	expect((await s.start()).result).toBe("started");
});

test("successor quarantine first seen after the Stop deadline reopens Start without confirming the old Stop", async () => {
	const s = await stage();
	expect((await s.start()).result).toBe("started");
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts({ state: "stopping", vacant: false }, false);
		reply("not_target");
	});
	const reading = s.engine.nextAuthoritySubscribe();
	const stop = s.session.stop("operator");
	await reading;
	s.clock.fire(STOP_RELEASE_DEADLINE_MS);
	expect(await stop).toEqual({
		result: "stop_failed",
		reason: "release_deadline",
	});

	// A different historical end is not evidence of a new current owner.
	const end = { ...quarantinedEndX, stream_id: STREAM_Y };
	s.engine.setFacts({ ...vacantFacts, last_end: end }, false);
	await s.session.reconcileLostSession(() => true);
	await expectStartHeld(s);
	expect(s.log).not.toContain("restart-required:true");
	s.engine.setFacts(
		{ ...stoppingX, stream_id: STREAM_Y, last_end: end },
		false,
	);
	await s.session.reconcileLostSession(() => true);
	expect(s.log).toContain("restart-required:true");
	expect(await s.session.stop("operator")).toMatchObject({
		confirmation: "restart_required",
	});
	s.engine.setFacts(releasedX, false);
	await s.session.reconcileLostSession(() => true);
	await expectStartHeld(s);
	s.engine.setFacts(releasedY, false);
	await s.session.reconcileLostSession(() => true);
	expect(s.atIdle).toEqual([releasedY]);
	expect(s.log).toContain("handback-unconfirmed");
	expect(s.confirmedStops).toEqual([]);
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
	expect(s.sweeps).toHaveLength(1);
	expect((await s.start()).result).toBe("started");
});

test("Stop decision table / Start and Stop replies lost / the stream's own late release proves Start was consumed", async () => {
	const s = await stage();
	s.engine.holdStarts("unread");
	const startSeen = s.engine.nextStart();
	const started = s.start();
	await startSeen;
	s.engine.setFacts(quarantinedX, false);
	// Same process, but every connection is lost: neither reply ever arrives.
	s.engine.handleStop(() => s.engine.restart(INSTANCE_A));
	const retry = s.clock.whenArmed(1_000);
	const stopRead = s.engine.nextAuthoritySubscribe();
	const startRead = s.engine.nextAuthoritySubscribe();
	const stop = s.session.stop("operator");
	await retry;
	s.clock.fire(1_000);
	await stopRead;
	expect(await stop).toMatchObject({ reason: "quarantined" });
	expect(await started).toMatchObject({ result: "cancelled" });
	// The cut Start reads the engine once by itself; let that read finish.
	await startRead;
	await s.engine.closed(s.engine.connections());
	s.engine.setFacts(vacantFacts, false);
	await s.session.reconcileLostSession(() => true);
	await expectStartHeld(s);
	await expectLateRelease(s);
});

test("Stop decision table / Start and Stop replies lost / the stream's own release settles the Stop", async () => {
	const s = await stage();
	s.engine.holdStarts("unread");
	const startSeen = s.engine.nextStart();
	const started = s.start();
	await startSeen;
	s.engine.setFacts(releasedX, false);
	s.engine.handleStop(() => s.engine.restart(INSTANCE_A));
	const retry = s.clock.whenArmed(1_000);
	const stopRead = s.engine.nextAuthoritySubscribe();
	const stop = s.session.stop("operator");
	await retry;
	s.clock.fire(1_000);
	await stopRead;
	const idle = s.until("idle");
	s.clock.fire(STOP_RELEASE_DEADLINE_MS);
	expect(await stop).toEqual({
		result: "stop_failed",
		reason: "launch_unfenced",
	});
	expect(await started).toMatchObject({ result: "cancelled" });
	await idle;
	expect(s.atIdle).toEqual([releasedX]);
	expect(s.marked()).toBe(false);
	expect(s.log).not.toContain("handback-unconfirmed");
	expect(s.engine.starts()).toHaveLength(1);
	s.engine.holdStarts("reply");
	expect((await s.start()).result).toBe("started");
});

test("Stop decision table / same legacy engine trusts fresh Idle only after local cleanup, without confirming Stop", async () => {
	const s = await stage({
		authority: false,
		legacyRetiring: true,
		instance: undefined,
	});
	expect((await s.start()).result).toBe("started");
	s.engine.setFacts(stoppingX, false);
	const watching = s.engine.nextOrdinarySnapshot();
	const stopping = s.session.stop("operator");
	await watching;
	s.engine.setFacts(quarantinedX);
	const oldFailure = {
		result: "stop_failed",
		reason: "quarantined",
		confirmation: "restart_required",
	} as const;
	expect(await stopping).toEqual(oldFailure);
	await s.session.reconcileLostSession(() => true);
	expect((await s.start()).result).toBe("busy");
	expect(s.sweeps).toHaveLength(0);
	s.engine.setFacts(vacantFacts, false);
	await s.session.reconcileLostSession(() => true);
	expect(s.session.snapshot().state).toBe("idle");
	expect(s.sweeps).toHaveLength(1);
	expect(s.engine.starts()).toHaveLength(1);
	expect(s.engine.stops()).toHaveLength(1);
	expect(s.log).not.toContain("operator-stop-confirmed");
	expect(s.marked()).toBe(false);
	expect(await stopping).toEqual(oldFailure);
	expect((await s.start()).result).toBe("started");
});

test.each(["missing history", "wrong stream", "wrong instance"] as const)(
	"Stop decision table / authority restarts before Stop reply / %s / admission only",
	async (history) => {
		const s = await stage();
		expect((await s.start()).result).toBe("started");
		s.engine.setFacts(stoppingX, false);
		s.engine.handleStop(() => {});
		const written = s.engine.nextStop();
		const stop = s.session.stop("operator");
		await written;
		s.engine.restart(
			INSTANCE_B,
			true,
			history === "missing history"
				? undefined
				: {
						instance_id: history === "wrong instance" ? INSTANCE_C : INSTANCE_A,
						stream_id: history === "wrong stream" ? STREAM_Y : STREAM_X,
						cause: "operator",
						end: { outcome: "quarantined", live_ms: 1000 },
					},
		);
		s.engine.setFacts({ ...stoppingX, stream_id: STREAM_Y }, false);
		await s.clock.whenArmed(1_000);
		s.clock.fire(1_000);
		expect(await stop).toEqual({
			result: "stop_failed",
			reason: "authority_lost",
		});
		await s.session.reconcileLostSession(() => true);
		expect((await s.start()).result).toBe("busy");
		s.engine.setFacts(vacantFacts, false);
		await s.session.reconcileLostSession(() => true);
		expect(s.session.snapshot().state).toBe("idle");
		expect(s.sweeps).toHaveLength(1);
		expect(s.engine.stops()).toHaveLength(1);
		expect(s.engine.starts()).toHaveLength(1);
		expect(s.log).not.toContain("operator-stop-confirmed");
		expect(s.log).not.toContain("restart-required:true");
		expect(s.log.indexOf("handback-unconfirmed")).toBeGreaterThan(
			s.log.indexOf("swept"),
		);
		expect(s.log.indexOf("streaming:false")).toBeGreaterThan(
			s.log.indexOf("handback-unconfirmed"),
		);
		if (history === "missing history") {
			// Fresh vacancy opens admission but does not reserve the native engine.
			s.engine.enforceStartVacancy();
			s.engine.setFacts(liveY, false);
			expect((await s.start()).result).not.toBe("started");
			expect(s.engine.starts()).toHaveLength(2);
			expect(s.engine.facts()).toEqual(liveY);
		} else {
			expect((await s.start()).result).toBe("started");
		}
	},
);

test("Stop decision table / legacy internal refusal has no quarantine verdict; fresh Idle still hands back admission", async () => {
	const s = await stage({
		authority: false,
		legacyUntypedRefusal: true,
		instance: undefined,
	});
	expect((await s.start()).result).toBe("started");
	const stopped = s.session.stop("operator");
	const failure = await stopped;
	expect(failure).toMatchObject({ result: "stop_failed" });
	expect(failure).not.toHaveProperty("confirmation");
	await s.session.reconcileLostSession(() => true);
	expect((await s.start()).result).toBe("busy");
	expect(s.sweeps).toHaveLength(0);

	s.engine.setFacts(vacantFacts, false);
	await s.session.reconcileLostSession(() => true);
	expect(s.session.snapshot().state).toBe("idle");
	expect(await stopped).toEqual(failure);
	expect(s.log).not.toContain("operator-stop-confirmed");
	expect(s.engine.stops()).toHaveLength(1);
	expect(s.engine.starts()).toHaveLength(1);
	expect((await s.start()).result).toBe("started");
});

test("Stop decision table / cold backend / reads held quarantine without sending Stop", async () => {
	const s = await stage();
	const { stop_settlement: _settlement, ...cold } = quarantinedX;
	s.engine.setFacts(cold, false);
	await s.session.reconcile();
	expect(s.log).toContain("restart-required:true");
	expect(await s.start()).toMatchObject({ result: "busy" });
	expect(await s.session.stop("operator")).toMatchObject({
		confirmation: "restart_required",
	});
	expect(s.engine.stops()).toHaveLength(0);
	expect(s.sweeps).toHaveLength(0);
});

test("Stop decision table / cold backend / a held quarantine's late release reopens Start without sending Stop", async () => {
	const s = await stage();
	s.engine.setFacts({ ...stoppingX, last_end: quarantinedEndX }, false);
	await s.session.reconcile();
	expect(s.log).toContain("restart-required:true");
	expect(await s.start()).toMatchObject({ result: "busy" });
	s.engine.setFacts(lateReleasedX, false);
	await s.session.reconcileLostSession(() => true);
	expect(s.session.snapshot().state).toBe("idle");
	expect(s.log).toContain("restart-required:false");
	expect(s.engine.stops()).toHaveLength(0);
	expect(s.sweeps).toHaveLength(1);
	expect((await s.start()).result).toBe("started");
});

test("Stop decision table / replacement before quarantine reply / matching history preserves failure and reopens Start", async () => {
	const s = await stage();
	expect((await s.start()).result).toBe("started");
	s.engine.setFacts(stoppingX, false);
	s.engine.handleStop(() => {});
	const written = s.engine.nextStop();
	const pending = s.session.stop("operator");
	await written;
	s.engine.restart(INSTANCE_B, true, {
		instance_id: INSTANCE_A,
		stream_id: STREAM_X,
		cause: "operator",
		end: { outcome: "quarantined", live_ms: 1000 },
	});
	s.engine.setFacts(vacantFacts, false);
	await s.clock.whenArmed(1_000);
	s.clock.fire(1_000);
	expect(await pending).toEqual({
		result: "stop_failed",
		reason: "quarantined",
		confirmation: "restart_required",
	});
	expect(await s.start()).toMatchObject({ result: "busy" });
	await s.session.reconcileLostSession(() => true);
	expect(s.log).toContain("restart-required:false");
	expect(s.log).not.toContain("operator-stop-confirmed");
	expect(s.engine.stops()).toHaveLength(1);
	expect(s.sweeps).toHaveLength(1);
	expect((await s.start()).result).toBe("started");
});

test("Stop Events / confirmed profile retirement then idempotent Idle Stop", async () => {
	const s = await stage();
	expect((await s.start()).result).toBe("started");
	s.engine.handleStop((_params, reply) => reply("retiring"));
	s.engine.setFacts(stoppingX, false);
	const subscribed = s.engine.nextAuthoritySubscribe();
	const pending = s.session.stop("reconfigure");
	await subscribed;
	expect(s.log).not.toContain("reconfigure-stop-confirmed");
	s.engine.setFacts(releasedX);
	expect(await pending).toEqual({ result: "stopped" });
	expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
	expect(s.log.filter((entry) => entry.endsWith("-stop-confirmed"))).toEqual([
		"reconfigure-stop-confirmed",
	]);
});

test("Stop decision table / replacement during quarantine cleanup / keep Start fenced through cleanup", async () => {
	const s = await stage();
	expect((await s.start()).result).toBe("started");
	const releaseSweep = s.holdSweep();
	s.engine.setFacts(quarantinedX, false);
	s.engine.handleStop((_params, reply) => reply("quarantined"));
	const stop = s.session.stop("operator");
	await s.sweepStarted;
	s.engine.restart(INSTANCE_B, true, {
		instance_id: INSTANCE_A,
		stream_id: STREAM_X,
		cause: "operator",
		end: { outcome: "quarantined", live_ms: 1000 },
	});
	s.engine.setFacts(vacantFacts, false);
	await s.session.reconcileLostSession(() => true);
	expect(await s.start()).toMatchObject({ result: "busy" });
	expect(s.log).not.toContain("restart-required:false");
	releaseSweep();
	expect(await stop).toMatchObject({
		result: "stop_failed",
		confirmation: "restart_required",
	});
	await s.session.reconcileLostSession(() => true);
	expect(s.log).toContain("restart-required:false");
	expect(s.sweeps).toHaveLength(1);
	expect(s.engine.stops()).toHaveLength(1);
	expect((await s.start()).result).toBe("started");
});

test.each(
	(["legacy", "authority"] as const).flatMap((firmware) =>
		retirementCases.flatMap((event) =>
			observations.map(
				(observation) => [firmware, event, observation] as const,
			),
		),
	),
)(
	"Stop decision table / %s / %s / %s",
	async (firmware, event, observation) => {
		const legacy = firmware === "legacy";
		const failed = event === "failed local cleanup";
		const applying = event === "healthy Apply over 6.5 s";
		const replaced =
			event === "engine replacement" || observation === "replacement bare Idle";
		let localAttempts = 0;
		const s = await stage({
			...(legacy && {
				authority: false,
				instance: undefined,
				legacyRetiring: true,
			}),
			sweep: async () => {
				if (++localAttempts === 1 && failed)
					throw new Error("local_cleanup_failed");
			},
		});
		const apply = applying ? await applyNow(s.session) : undefined;
		expect((await s.start()).result).toBe("started");
		const verdict =
			Promise.withResolvers<(phase: string, reason?: string) => void>();
		s.engine.handleChange((_params, reply) => verdict.resolve(reply));
		const saved = apply?.save({ resolution: "720p" });
		const answerChange = applying ? await verdict.promise : undefined;
		const nextRead = () =>
			legacy
				? s.engine.nextOrdinarySnapshot()
				: s.engine.nextAuthoritySubscribe();
		const released = legacy
			? {
					...vacantFacts,
					stop_settlement: {
						attempt_id: STREAM_X,
						outcome: "released" as const,
					},
				}
			: releasedX;
		s.engine.setFacts(stoppingX, false);
		s.engine.handleStop((_params, reply) => reply("retiring"));
		const subscribed = nextRead();
		const flight = s.session.stop("operator");
		if (answerChange && legacy) {
			s.clock.fire(6_500);
			expect(s.engine.stops()).toHaveLength(0);
			expect(s.session.snapshot().state).toBe("reconfiguring");
			answerChange("applied");
			expect((await saved)?.configChange).toMatchObject({ result: "applied" });
		} else if (answerChange) {
			await subscribed;
			answerChange("rollback_failed", "stopped");
			expect((await saved)?.configChange).toMatchObject({
				result: "rollback_failed",
				reason: "stopped",
			});
		}
		expect(await first({ subscribed, flight })).toBe("subscribed");
		const caller = fakeClock();
		const pending = answerStopWithin(flight, caller.schedule, caller.cancel);
		caller.fire(STOP_CALLER_WAIT_MS);
		expect(await pending).toEqual({ result: "stopping" });
		expect(await s.start()).toMatchObject({ result: "busy" });

		if (event === "tab reload") {
			expect(await s.session.reconcile()).not.toBe("idle");
		} else if (event === "retained tab") {
			expect(s.session.stopForCaller("operator").flight).toBe(flight);
		}
		if (replaced || event === "socket drop") {
			const retry = s.clock.whenArmed(1_000);
			s.engine.restart(
				replaced ? INSTANCE_B : legacy ? undefined : INSTANCE_A,
				!legacy,
			);
			expect(await first({ retry, flight })).toBe("retry");
			s.engine.setFacts(
				observation === "matching release"
					? released
					: observation === "replacement bare Idle"
						? vacantFacts
						: stoppingX,
				false,
			);
			s.clock.fire(1_000);
		}
		if (replaced) {
			expect(await flight).toMatchObject({
				result: "stop_failed",
				reason: failed ? "local_cleanup_failed" : "authority_lost",
			});
			expect(s.sweeps).toHaveLength(1);
			expect(await s.start()).toMatchObject({ result: "busy" });
			const state = await s.session.reconcile();
			if (observation === "nothing yet") {
				expect(state).not.toBe("idle");
				expect(await s.start()).toMatchObject({ result: "busy" });
			} else {
				expect(state).toBe("idle");
				expect(s.log).toContain("handback-unconfirmed");
				expect(s.log).not.toContain("operator-stop-confirmed");
				expect(s.engine.starts()).toHaveLength(1);
				expect((await s.start()).result).toBe("started");
			}
		} else if (observation === "matching release" || failed) {
			s.engine.setFacts(released);
			if (failed) {
				expect(await flight).toMatchObject({
					result: "stop_failed",
					reason: "local_cleanup_failed",
				});
				expect(await s.start()).toMatchObject({ result: "busy" });
				if (observation === "matching release") {
					expect(await s.session.stop("operator")).toEqual({
						result: "stopped",
					});
					expect(s.sweeps).toHaveLength(2);
				}
			} else {
				expect(await flight).toEqual({ result: "stopped" });
				expect(s.sweeps).toHaveLength(1);
			}
			if (!failed || observation === "matching release")
				expect((await s.start()).result).toBe("started");
		} else {
			expect(s.sweeps).toHaveLength(0);
			const observerBound = 90_000;
			const bounded = s.clock.whenArmed(observerBound);
			const detached = s.engine.nextOrdinarySnapshot();
			// Observe the admitted retirement budget before firing it.
			expect(await first({ bounded, detached, flight })).toBe("bounded");
			s.clock.fire(observerBound);
			expect(await flight).toMatchObject({
				result: "stop_failed",
				reason: "retirement_unconfirmed",
			});
			expect(await s.start()).toMatchObject({ result: "busy" });
		}
		expect(s.engine.stops()).toHaveLength(1);
	},
);

test.each(["before-sweep", "after-sweep", "sweep-failed"] as const)(
	"successor vacancy hands back admission without confirming Stop / %s",
	async (ordering) => {
		const failure = ordering === "sweep-failed";
		const s = await stage(
			failure
				? {
						sweep: async () => {
							throw new Error("local sweep failed");
						},
					}
				: {},
		);
		expect((await s.start()).result).toBe("started");
		s.engine.handleStop((_params, reply, drop) => {
			s.engine.setFacts(releasedX, false);
			if (ordering === "before-sweep") {
				s.engine.setHelloInstance(INSTANCE_B);
				drop();
			} else reply("released");
		});
		const flight = s.session.stop("operator");
		if (ordering === "before-sweep") {
			await s.clock.whenArmed(1_000);
			s.clock.fire(1_000);
		} else if (ordering === "after-sweep") {
			await s.sweepStarted;
			s.engine.setHelloInstance(INSTANCE_B);
		}
		expect(await flight).toMatchObject({ result: "stop_failed" });
		s.engine.setFacts(vacantFacts, false);
		if (failure) {
			expect(await s.session.reconcile()).not.toBe("idle");
			expect(await s.start()).toMatchObject({ result: "busy" });
			expect(s.atIdle).toEqual([]);
		} else {
			expect(await s.session.reconcile()).toBe("idle");
			expect(s.atIdle).toEqual([vacantFacts]);
			expect(s.engine.starts()).toHaveLength(1);
			expect(s.log).toContain("handback-unconfirmed");
			expect(s.log).not.toContain("operator-stop-confirmed");
			expect((await s.start()).result).toBe("started");
		}
	},
);

test.each([
	["deadline then disconnect, Stopping then Idle", false, false, "monitor"],
	["disconnect then deadline, Stopping then Idle", true, false, "monitor"],
	["deadline then disconnect, Idle on reconnect", false, true, "reconcile"],
	["disconnect then deadline, Idle on reconnect", true, true, "reconcile"],
	[
		"deadline then disconnect, cleanup fails on first Idle",
		false,
		true,
		"cleanup-fails",
	],
	[
		"disconnect then deadline, cleanup fails on first Idle",
		true,
		true,
		"cleanup-fails",
	],
	[
		"disconnect and reconnect before deadline, later successor",
		true,
		true,
		"reconnect-first",
	],
	[
		"deadline then successor Idle, Stop pressed during cleanup",
		false,
		true,
		"hold-cleanup",
	],
] as const)(
	"unconfirmed authority Stop handback / %s",
	async (_label, disconnectFirst, idleFirst, ingress) => {
		let failCleanup = ingress === "cleanup-fails";
		const s = await stage({
			sweep: async () => {
				if (failCleanup) throw new Error("fixture: sender did not exit");
			},
		});
		expect((await s.start()).result).toBe("started");
		s.engine.handleStop((_params, reply) => {
			s.engine.setFacts({ state: "stopping", vacant: false });
			reply("not_target");
		});
		const reading = s.engine.nextAuthoritySubscribe();
		const stop = s.session.stop("operator");
		await reading;
		if (disconnectFirst) {
			s.engine.restart(INSTANCE_A);
			await s.clock.whenArmed(1_000);
			if (ingress === "reconnect-first") {
				const reattached = s.engine.nextAuthoritySubscribe();
				s.clock.fire(1_000);
				await reattached;
			}
		}
		s.clock.fire(STOP_RELEASE_DEADLINE_MS);
		const failure = {
			result: "stop_failed",
			reason: "release_deadline",
		} as const;
		expect(await stop).toEqual(failure);
		s.engine.setFacts(vacantFacts, false);
		await s.session.reconcileLostSession(() => true);
		expect(await s.start()).toMatchObject({ result: "busy" });
		expect(s.marked()).toBe(true);
		expect(s.sweeps).toHaveLength(0);

		s.engine.restart(INSTANCE_B);
		if (!idleFirst) {
			s.engine.setFacts({ ...stoppingX, stream_id: STREAM_Y }, false);
			await s.session.reconcileLostSession(() => true);
			expect(await s.start()).toMatchObject({ result: "busy" });
			expect(s.sweeps).toHaveLength(0);
			s.engine.setFacts(vacantFacts, false);
		}
		if (ingress === "cleanup-fails") {
			await s.session.reconcileLostSession(() => true);
			expect(s.sweeps).toHaveLength(1);
			expect(s.marked()).toBe(true);
			expect(await s.start()).toMatchObject({ result: "busy" });
			failCleanup = false;
		}
		if (ingress === "hold-cleanup") {
			const release = s.holdSweep();
			const recovering = s.session.reconcile();
			expect(await first({ sweeping: s.sweepStarted, done: recovering })).toBe(
				"sweeping",
			);
			expect(await s.start()).toMatchObject({ result: "busy" });
			expect(await s.session.stop("operator")).toMatchObject({
				result: "stop_failed",
			});
			release();
			await recovering;
		} else if (ingress === "reconcile") await s.session.reconcile();
		else await s.session.reconcileLostSession(() => true);
		expect(s.session.snapshot().state).toBe("idle");
		expect(s.sweeps).toHaveLength(ingress === "cleanup-fails" ? 2 : 1);
		expect(s.log).not.toContain("operator-stop-confirmed");
		expect(s.log.indexOf("handback-unconfirmed")).toBeGreaterThan(
			s.log.indexOf("swept"),
		);
		expect(s.log.indexOf("streaming:false")).toBeGreaterThan(
			s.log.indexOf("handback-unconfirmed"),
		);
		expect(s.marked()).toBe(false);
		expect(await stop).toEqual(failure);
		expect(s.engine.stops()).toHaveLength(1);
		expect(s.engine.starts()).toHaveLength(1);
		expect((await s.start()).result).toBe("started");
	},
);

test.each(["streaming", "stopping"] as const)(
	"two legacy Stops across cleanup failure / successor %s",
	async (occupied) => {
		let fail = true;
		const s = await stage({
			authority: false,
			instance: undefined,
			sweep: async () => {
				if (fail) throw new Error("sender did not exit");
			},
		});
		expect((await s.start()).result).toBe("started");
		const firstStop = await s.session.stop("operator");
		expect(firstStop).toMatchObject({ result: "stop_failed" });
		expect(s.sweeps).toHaveLength(1);
		fail = false;
		s.engine.setFacts({ ...liveY, state: occupied }, false);
		expect(await s.session.stop("operator")).toMatchObject({
			result: "stop_failed",
		});
		expect(s.atIdle).toEqual([]);
		expect(s.marked()).toBe(true);
		expect(await s.start()).toMatchObject({ result: "busy" });
		expect(s.log).not.toContain("operator-stop-confirmed");
		s.engine.setFacts(vacantFacts, false);
		await s.session.reconcileLostSession(() => true);
		expect(s.session.snapshot().state).toBe("idle");
		expect(s.log).toContain("handback-unconfirmed");
		expect(s.engine.stops()).toHaveLength(1);
		expect(s.engine.starts()).toHaveLength(1);
		expect((await s.start()).result).toBe("started");
		expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
		expect(s.engine.stops()).toHaveLength(2);
		expect(s.log.filter((x) => x === "operator-stop-confirmed")).toHaveLength(
			1,
		);
	},
);

test.each(["streaming", "stopping"] as const)(
	"two legacy Stops across a completed sweep / successor becomes %s during cleanup",
	async (state) => {
		const s = await stage({ authority: false, instance: undefined });
		expect((await s.start()).result).toBe("started");
		const release = s.holdSweep();
		const stopped = s.session.stop("operator");
		await s.sweepStarted;
		s.engine.setFacts({ ...liveY, state }, false);
		release();
		expect(await stopped).toMatchObject({ result: "stop_failed" });
		expect(await s.start()).toMatchObject({ result: "busy" });
		expect(s.atIdle).toEqual([]);
		expect(s.log).not.toContain("operator-stop-confirmed");
		s.engine.setFacts(vacantFacts, false);
		await s.session.reconcileLostSession(() => true);
		expect(s.session.snapshot().state).toBe("idle");
		expect(s.sweeps).toHaveLength(1);
		expect(s.engine.stops()).toHaveLength(1);
		expect(s.engine.starts()).toHaveLength(1);
		expect((await s.start()).result).toBe("started");
		expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
		expect(s.engine.stops()).toHaveLength(2);
	},
);

test.each([
	["nobody asked for a Stop", undefined],
	["a person pressed Stop meanwhile", "operator"],
	["a profile switch stopped it meanwhile", "reconfigure"],
	["a person pressed Stop during a later probe", "probe"],
] as const)(
	"an engine that crashed and was replaced while it was down / %s",
	async (_name, asked) => {
		let down = false;
		const s = await stage({
			readsStreamingStatus: true,
			beforeConnect: () => {
				if (down) throw new Error("engine is down");
			},
		});
		expect((await s.start()).result).toBe("started");
		const retry = s.clock.whenArmed(1_000);
		down = true;
		s.engine.setFacts(vacantFacts, false);
		s.engine.restart(INSTANCE_B, true);
		await s.session.retireLostSession();
		expect(await s.session.reconcile()).toBe("reconciling");
		await retry;
		const profile =
			asked === "reconfigure" ? s.session.stopForProfileRestart() : undefined;
		let press =
			asked === "operator"
				? s.session.stop("operator")
				: typeof profile === "object"
					? profile.stopped
					: undefined;
		down = false;
		s.clock.fire(1_000);
		await s.sweepStarted;
		await s.sweeps[0];
		if (press === undefined) await flushEvidence();
		if (asked === "probe") {
			expect(s.log).not.toContain("stop-failed");
			down = true;
			const probe = s.session.reconcileLostSession(() => true);
			press = s.session.stop("operator");
			await probe;
			down = false;
		}
		expect(press === undefined).toBe(asked === undefined);
		if (press !== undefined)
			expect(await press).toMatchObject({ result: "stop_failed" });
		expect(s.log.filter((entry) => entry === "stop-failed")).toHaveLength(
			asked === undefined ? 0 : 1,
		);
		await s.session.reconcileLostSession(() => true);

		expect(s.session.snapshot().state).toBe("idle");
		expect(s.log.filter((entry) => entry === "stop-failed")).toHaveLength(
			asked === undefined ? 0 : 1,
		);
		expect(s.log.includes("handback-unconfirmed")).toBe(asked !== undefined);
		expect(s.confirmedStops.map(({ cause }) => cause)).toEqual(
			asked === undefined ? ["engine_loss"] : [],
		);
		expect((await s.start()).result).toBe("started");
	},
);

test("a replacement's vacant Idle during the initial legacy sweep reopens admission without confirming the Stop", async () => {
	const s = await stage({ authority: false, instance: undefined });
	expect(await s.start()).toMatchObject({ result: "started" });
	const release = s.holdSweep();
	const stopped = s.session.stop("operator");
	await s.sweepStarted;
	s.engine.restart(INSTANCE_B, true);
	release();
	expect(await stopped).toMatchObject({
		result: "stop_failed",
		confirmation: "unconfirmed",
	});
	expect(s.session.snapshot().state).toBe("idle");
	expect(s.confirmedStops).toEqual([]);
	expect(s.log).toContain("handback-unconfirmed");
	expect(s.log.indexOf("handback-unconfirmed")).toBeLessThan(
		s.log.lastIndexOf("streaming:false"),
	);
	expect(s.engine.stops()).toEqual([{}]);
	expect(s.engine.starts()).toHaveLength(1);
	expect(await s.start()).toMatchObject({ result: "started" });
});

test("after an unconfirmed release, the next press is a bounded path to fresh proof", async () => {
	const s = await stage();
	await s.start();
	s.engine.handleStop((_params, reply) => {
		// No correlated retirement, so this is a genuine observation deadline.
		s.engine.setFacts({ state: "stopping", vacant: false });
		reply("not_target");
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

test.each(["connection", "write"] as const)(
	"a second operator press retries an upgrade after a %s failure",
	async (failure) => {
		let rejectUpgrade = false;
		let connections = 0;
		const closed = Promise.withResolvers<void>();
		const s = await stage({
			beforeConnect: () => {
				connections++;
				if (!rejectUpgrade || failure !== "connection") return;
				rejectUpgrade = false;
				throw new Error("upgrade socket unavailable");
			},
			onConnect: (client) => {
				if (!rejectUpgrade) return;
				const close = client.close.bind(client);
				spyOn(client, "close").mockImplementation(async () => {
					await close();
					closed.resolve();
				});
			},
		});
		await s.start();
		s.engine.handleStop((params, reply, drop) => {
			if (rejectUpgrade && params?.cause === "operator") {
				rejectUpgrade = false;
				drop();
			} else reply("retiring");
		});
		const watching = s.engine.nextAuthoritySubscribe();
		const profile = s.session.stop("reconfigure");
		await watching;
		const before = connections;

		rejectUpgrade = true;
		const press = s.session.stop("operator");
		if (failure === "write") await closed.promise;
		// Let the failed upgrade unwind before a later press joins the flight.
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(connections).toBe(before + 1);
		const upgrade = { attempt_id: STREAM_X, cause: "operator" };
		const firstWrites = [{ attempt_id: STREAM_X, cause: "reconfigure" }];
		if (failure === "write") firstWrites.push(upgrade);
		expect(s.engine.stops()).toEqual(firstWrites);

		const upgraded = s.engine.nextStop();
		const again = s.session.stop("operator");
		expect(connections).toBe(before + 2);
		await upgraded;
		expect(s.engine.stops()).toEqual([...firstWrites, upgrade]);
		s.engine.setFacts(releasedX);
		expect(await Promise.all([profile, press, again])).toEqual([
			{ result: "stopped" },
			{ result: "stopped" },
			{ result: "stopped" },
		]);
	},
);

test("an operator joining before the first Stop write can retry its lost reply", async () => {
	let connections = 0;
	const s = await stage({
		beforeConnect: () => {
			connections++;
		},
	});
	await s.start();
	s.engine.handleStop((_params, _reply, drop) => drop());
	const hello = s.engine.holdNextHello();
	const profile = s.session.stop("reconfigure");
	await hello.seen;
	const joined = s.session.stop("operator");
	hello.release();
	await s.clock.whenArmed(1_000);
	const operator = { attempt_id: STREAM_X, cause: "operator" };
	expect(s.engine.stops()).toEqual([operator]);

	s.engine.handleStop((_params, reply) => reply("retiring"));
	const before = connections;
	const sent = s.engine.nextStop();
	const retry = s.session.stop("operator");
	expect(connections).toBe(before + 1);
	await sent;
	expect(s.engine.stops()).toEqual([operator, operator]);

	const observing = s.engine.nextAuthoritySubscribe();
	s.clock.fire(1_000);
	await observing;
	s.engine.setFacts(releasedX);
	expect(await Promise.all([profile, joined, retry])).toEqual([
		{ result: "stopped" },
		{ result: "stopped" },
		{ result: "stopped" },
	]);
});

test.each([
	"after replacement",
	"hello already pending",
	"successor seen before settlement proof",
	"successor first seen by runtime probe",
] as const)(
	"an operator cannot write for the replaced attempt during cleanup / %s",
	async (order) => {
		let connections = 0;
		const s = await stage({
			beforeConnect: () => {
				connections++;
			},
		});
		await s.start();
		s.engine.handleStop((_params, reply) => reply("retiring"));
		const watching = s.engine.nextAuthoritySubscribe();
		const finishSweep = s.holdSweep();
		const profile = s.session.stop("reconfigure");
		await watching;
		await s.clock.whenArmed(INTERNAL_TRANSITION_WORST_CASE_BOUND_MS);
		const hello =
			order === "hello already pending" ? s.engine.holdNextHello() : undefined;
		const joined = hello === undefined ? undefined : s.session.stop("operator");
		await hello?.seen;
		const beforeProof = order === "successor seen before settlement proof";
		const probeFirst = order === "successor first seen by runtime probe";
		s.engine.setFacts(
			{
				state: "streaming",
				stream_id: STREAM_Y,
				vacant: false,
				settled: true,
			},
			beforeProof,
		);
		if (probeFirst) expect(await s.probe()).toBe("streaming");
		else if (beforeProof) await s.clock.whenArmed(STOP_RELEASE_DEADLINE_MS);
		else {
			s.engine.authoritySnapshot();
			await s.sweepStarted;
		}

		const before = connections;
		const retry = s.session.stop("operator");
		expect(connections).toBe(before);
		hello?.release();
		await hello?.closed;
		expect(s.engine.stops()).toEqual([
			{ attempt_id: STREAM_X, cause: "reconfigure" },
		]);
		if (beforeProof || probeFirst) {
			s.engine.authoritySnapshot();
			await s.sweepStarted;
		}
		finishSweep();
		const replaced = {
			result: "stop_failed",
			reason: "another_stream_live",
		} as const;
		expect(await profile).toEqual(replaced);
		expect(await retry).toEqual(replaced);
		if (joined !== undefined) expect(await joined).toEqual(replaced);
	},
);

test("a delayed operator upgrade cannot write into the next Stop for the same stream", async () => {
	const s = await stage();
	await s.start();
	s.engine.handleStop((_params, reply) => reply("not_target"));
	const profile = s.session.stop("reconfigure");
	await s.clock.whenArmed(INTERNAL_TRANSITION_WORST_CASE_BOUND_MS);
	const hello = s.engine.holdNextHello();
	const joined = s.session.stop("operator");
	await hello.seen;
	s.clock.fire(INTERNAL_TRANSITION_WORST_CASE_BOUND_MS);
	const failed = {
		result: "stop_failed",
		reason: "transaction_deadline",
	} as const;
	expect(await Promise.all([profile, joined])).toEqual([failed, failed]);

	const written = s.engine.nextStop();
	const next = s.session.stop("operator");
	await written;
	hello.release();
	await hello.closed;
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "reconfigure" },
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
	s.engine.setFacts(releasedX);
	expect(await next).toEqual({ result: "stopped" });
	expect(s.confirmedStops).toHaveLength(1);
});

test("a delayed pre-sweep reconnect cannot replace the post-sweep Stop reader", async () => {
	const s = await stage();
	await s.start();
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts(releasedX);
		reply("released");
	});
	const finishSweep = s.holdSweep();
	const stopped = s.session.stop("operator");
	await s.sweepStarted;
	s.engine.restart(INSTANCE_A, true);
	await s.clock.whenArmed(1_000);
	const hello = s.engine.holdNextHello();
	s.clock.fire(1_000);
	await hello.seen;

	s.engine.setFacts(stoppingX);
	const postSweep = s.engine.nextAuthoritySubscribe();
	finishSweep();
	await postSweep;
	const staleSubscribe = s.engine.nextAuthoritySubscribe();
	hello.release();
	expect(
		await first({ closed: hello.closed, subscribed: staleSubscribe }),
	).toBe("closed");
	s.engine.setFacts(releasedX);
	expect(await stopped).toEqual({ result: "stopped" });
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
	// A Stop that cannot cut into a change (not a person's, not a profile's) still parks.
	const stopped = s.session.stop("engine_loss");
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

test("a legacy replacement cannot certify the original Stop, but its original authority can", async () => {
	const s = await stage();
	await s.start();
	// The Stop's reply is lost: the replacement engine still reports a live stream.
	s.engine.handleStop(() => s.engine.restart(undefined, false));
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
	expect(await s.session.reconcile()).not.toBe("idle");
	expect(await s.start()).toMatchObject({ result: "busy" });
	s.engine.restart(INSTANCE_A, true);
	s.engine.setFacts(releasedX);
	s.engine.handleStop((_params, reply) => reply("not_target"));
	// Reconnect may already own the observation. The fresh press joins it.
	expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
		{ attempt_id: STREAM_X, cause: "operator" },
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
	// Cleanup alone is not engine release: the replacement never owned X.
	releaseSweep();
	await s.sweeps[0];
	expect(await s.session.reconcile()).not.toBe("idle");
	expect(await s.start()).toMatchObject({ result: "busy" });
	expect(s.atIdle).toEqual([]);
	expect(s.marked()).toBe(true);
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
});

test("a bare Idle probe cannot discharge a lost release after retry cleanup", async () => {
	const clock = fakeClock();
	const sweep = Promise.withResolvers<void>();
	const retry = Promise.withResolvers<void>();
	let stops = 0;
	let probes = 0;
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "att_ui_1",
		initialLiveness: "unknown",
		setStreamingStatus: () => undefined,
		setLifecycleState: () => undefined,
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
	await retry.promise;
	expect(await session.reconcile()).not.toBe("idle");
	expect(session.streamLiveness()).toBe("unknown");
	expect(probes).toBe(1);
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

type ProfileStage = Awaited<ReturnType<typeof stage>>;

function liveProfileCut(s: ProfileStage) {
	const profile = s.session.stopForProfileRestart();
	if (!profile || profile === "unconfirmed")
		throw new Error("expected a live profile cut");
	return profile;
}

async function expectProfileWithheld(
	s: ProfileStage,
	profile: ReturnType<StreamSessionOrchestrator["stopForProfileRestart"]>,
	live: Facts,
) {
	if (!profile) throw new Error("live stream mistaken for Idle");
	const result = profile === "unconfirmed" ? profile : await profile.stopped;
	expect(s.engine.stops()).toEqual([]);
	expect(s.engine.facts()).toEqual(live);
	expect(s.engine.starts()).toHaveLength(1);
	expect(s.atIdle).toEqual([]);
	expect(s.confirmedStops).toEqual([]);
	expect(s.marked()).toBe(true);
	if (profile !== "unconfirmed") {
		expect(result).toMatchObject({ result: "stop_failed" });
		expect(profile.current()).toBe(false);
	}
}

test.each([
	["replacement", INSTANCE_A, INSTANCE_B],
	["missing session ID", undefined, INSTANCE_B],
	["missing listener ID", INSTANCE_A, undefined],
	["both IDs missing", undefined, undefined],
] as const)("immediate legacy profile / %s", async (_name, instance, next) => {
	const s = await stage({ authority: false, instance });
	expect((await s.start()).result).toBe("started");
	// Keep the same stream UUID so it cannot mask a missing engine identity.
	const live = s.engine.facts();
	s.engine.setHelloInstance(next);
	await expectProfileWithheld(s, s.session.stopForProfileRestart(), live);
	expect(s.sweeps).toHaveLength(0);
	expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
	expect(s.engine.stops()).toEqual([{}]);
});

test("legacy profile / replacement at hello stays live until an explicit Stop", async () => {
	const s = await stage({ authority: false });
	expect((await s.start()).result).toBe("started");
	const hello = s.engine.holdNextHello();
	const profile = liveProfileCut(s);
	try {
		expect(await first({ hello: hello.seen, stop: profile.stopped })).toBe(
			"hello",
		);
		s.engine.setHelloInstance(INSTANCE_B);
		s.engine.setFacts(liveY, false);
	} finally {
		hello.release();
	}
	await expectProfileWithheld(s, profile, liveY);
	expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
	expect(s.engine.stops()).toEqual([{}]);
	expect(profile.current()).toBe(false);
});

test("legacy profile / confirmed Idle allows a new identified run to switch once", async () => {
	const s = await stage({ authority: false });
	expect((await s.start()).result).toBe("started");
	await s.session.retireLostSession();
	s.engine.restart(INSTANCE_B, false);
	s.engine.setFacts(vacantFacts, false);
	expect(await s.session.reconcile()).toBe("idle");
	expect(s.session.stopForProfileRestart()).toBeUndefined();
	expect(s.engine.stops()).toEqual([]);

	s.engine.useNextStream(STREAM_Y);
	expect((await s.start()).result).toBe("started");
	const profile = liveProfileCut(s);
	expect(await profile.stopped).toEqual({ result: "stopped" });
	expect(profile.current()).toBe(true);
	expect((await s.start(profile.current)).result).toBe("started");
	expect(profile.current()).toBe(false);
	expect(s.engine.stops()).toEqual([{}]);
	expect(s.engine.starts()).toHaveLength(3);
});

test.each([
	"timer",
	"normal clear",
	"operator takeover",
	"same owner",
] as const)(
	"legacy profile / capture before any loss poll / %s",
	async (order) => {
		const s = await stage({ authority: false });
		expect((await s.start()).result).toBe("started");
		s.session.noteEngineStatus(recovering);
		const profile = liveProfileCut(s);
		if (order !== "same owner") {
			s.engine.setHelloInstance(INSTANCE_B);
			// A can still report that recovery ended after B owns the listener.
			if (order === "normal clear") s.engine.pulse(false, 1);
			s.engine.setFacts(liveY, false);
		}
		if (order !== "normal clear") {
			await s.clock.advanceTo(64_999);
			expect(await Promise.race([profile.stopped, "pending"])).toBe("pending");
			expect(s.engine.connections()).toBe(1);
			expect(s.engine.stops()).toEqual([]);
		}
		const press =
			order === "operator takeover" ? s.session.stop("operator") : undefined;
		if (order !== "normal clear") await s.clock.advanceTo(65_000);
		if (press || order === "same owner") {
			if (press) expect(await press).toEqual({ result: "stopped" });
			expect(await profile.stopped).toEqual({ result: "stopped" });
			expect(s.engine.stops()).toEqual([{}]);
			expect(profile.current()).toBe(order === "same owner");
		} else {
			await expectProfileWithheld(s, profile, liveY);
		}
	},
);

test.each(["queued", "subsequent"] as const)(
	"legacy profile / %s switch still owns X after invalid Apply parameters",
	async (order) => {
		const s = await stage({ authority: false });
		expect((await s.start()).result).toBe("started");
		const live = s.engine.facts();
		const wire = Promise.withResolvers<Parameters<ChangeHandler>>();
		s.engine.handleChange((...args) => wire.resolve(args));
		const change = s.session.changeConfig({ resolution: "720p" });
		expect(await first({ wire: wire.promise, change })).toBe("wire");
		const [params, , , refuse] = await wire.promise;
		expect(params).toMatchObject({ resolution: "1280x720" });
		const queued = order === "queued" ? liveProfileCut(s) : undefined;
		expect(s.engine.stops()).toEqual([]);
		refuse("cerastream.params.invalid");
		expect(await change).toEqual({
			result: "reverted",
			attemptId: "att_ui_1",
			reason: "change_rejected",
		});
		expect(s.log.filter((entry) => entry.startsWith("phase:"))).toEqual([]);
		if (!queued) {
			expect(s.session.snapshot().state).toBe("streaming");
			expect(s.engine.facts()).toEqual(live);
			expect(s.engine.stops()).toEqual([]);
			expect(s.atIdle).toEqual([]);
			expect(s.marked()).toBe(true);
		}
		const profile = queued ?? liveProfileCut(s);
		expect(await profile.stopped).toEqual({ result: "stopped" });
		expect(profile.current()).toBe(true);
		expect(s.engine.starts()).toHaveLength(1);
		s.engine.useNextStream(STREAM_Y);
		expect((await s.start(profile.current)).result).toBe("started");
		expect(profile.current()).toBe(false);
		expect(s.engine.starts()).toHaveLength(2);
		expect(s.engine.facts().stream_id).toBe(STREAM_Y);
		expect(s.engine.stops()).toEqual([{}]);
	},
);

test.each([
	"replacement",
	"stopping then X",
	"not streaming",
	"deadline on X",
] as const)(
	"legacy profile / Apply withholds queued and subsequent switches on %s",
	async (order) => {
		const s = await stage({ authority: false });
		expect((await s.start()).result).toBe("started");
		const wire = Promise.withResolvers<Parameters<ChangeHandler>>();
		s.engine.handleChange((...args) => wire.resolve(args));
		const change = s.session.changeConfig({ resolution: "720p" });
		expect(await first({ wire: wire.promise, change })).toBe("wire");
		const [, , , refuse] = await wire.promise;
		const profile = liveProfileCut(s);
		expect(s.engine.stops()).toEqual([]);
		if (order === "replacement") {
			s.engine.setHelloInstance(INSTANCE_B);
			s.engine.setFacts(liveY, false);
		}
		const live = s.engine.facts();
		if (order === "deadline on X") {
			await s.clock.advanceTo(RECONFIGURE_DEADLINE_MS);
			expect(await change).toMatchObject({
				result: "rollback_failed",
				reason: "change_deadline_exceeded",
			});
		} else if (order === "not streaming") {
			refuse("cerastream.state.not_streaming");
			expect(await change).toEqual({
				result: "rejected",
				reason: "change_rejected",
			});
		} else {
			refuse(
				"cerastream.params.invalid",
				order === "stopping then X" ? ["stopping", "streaming"] : [],
			);
			expect(await change).toMatchObject({
				result: "reverted",
				reason: "change_rejected",
			});
		}
		await expectProfileWithheld(s, profile, live);
		await expectProfileWithheld(s, s.session.stopForProfileRestart(), live);
		expect(profile.current()).toBe(false);
	},
);

test.each([
	"healthy Apply",
	"Idle then refusal",
	"replacement after refusal",
	"Idle then applied",
	"rollback_failed",
	"deadline",
] as const)("legacy profile queued during Apply / %s", async (order) => {
	const s = await stage({ authority: false });
	expect((await s.start()).result).toBe("started");
	const wire = Promise.withResolvers<Parameters<ChangeHandler>>();
	s.engine.handleChange((...args) => wire.resolve(args));
	const change = s.session.changeConfig({ resolution: "720p" });
	expect(await first({ wire: wire.promise, change })).toBe("wire");
	const [, reply, , refuse] = await wire.promise;
	const profile = liveProfileCut(s);
	expect(s.engine.stops()).toEqual([]);
	if (order === "healthy Apply") {
		reply("applied");
		expect(await change).toMatchObject({ result: "applied" });
		expect(await profile.stopped).toEqual({ result: "stopped" });
		expect(s.engine.stops()).toEqual([{}]);
		expect(profile.current()).toBe(true);
		return;
	}

	// Y takes over before a fresh Stop hello, normally on the very same engine.
	if (order === "deadline") {
		s.engine.setFacts(liveY, false);
		await s.clock.advanceTo(RECONFIGURE_DEADLINE_MS);
		expect(await change).toMatchObject({
			result: "rollback_failed",
			reason: "change_deadline_exceeded",
		});
	} else if (order === "rollback_failed") {
		s.engine.setFacts(vacantFacts, false);
		reply("rollback_failed", "teardown_timeout");
		s.engine.setFacts(liveY, false);
		expect(await change).toMatchObject({
			result: "rollback_failed",
			reason: "teardown_timeout",
		});
	} else if (order === "Idle then applied") {
		s.engine.eosIdle();
		s.engine.setFacts(liveY, false);
		reply("applied");
		expect(await change).toMatchObject({ result: "applied" });
	} else {
		refuse("cerastream.state.not_streaming", ["idle"]);
		if (order === "replacement after refusal")
			s.engine.setHelloInstance(INSTANCE_B);
		s.engine.setFacts(liveY, false);
		expect(await change).toEqual({
			result: "rejected",
			reason: "change_rejected",
		});
		expect(s.log).toContain("engine-idle:while:reconfiguring");
	}
	await expectProfileWithheld(s, profile, liveY);
});

test.each([
	"Idle",
	"different stream",
	"stopping then X",
	"stopping then Y",
	"stopping then Y with operator",
] as const)(
	"legacy profile / %s during fresh negotiation / only an explicit press can write",
	async (signal) => {
		const clients: Awaited<ReturnType<typeof connect>>[] = [];
		const s = await stage({
			authority: false,
			onConnect: (client) => clients.push(client),
		});
		expect((await s.start()).result).toBe("started");
		const original = clients[0];
		if (!original) throw new Error("missing session socket");
		const live = s.engine.facts();
		const after =
			signal === "stopping then Y" || signal === "stopping then Y with operator"
				? liveY
				: live;
		const caps = s.engine.holdCaps();
		const profile = liveProfileCut(s);
		let press: ReturnType<typeof s.session.stop> | undefined;
		try {
			expect(await first({ caps: caps.seen, stop: profile.stopped })).toBe(
				"caps",
			);
			if (signal === "Idle") s.engine.eosIdle();
			else if (signal === "different stream") {
				s.engine.setFacts(liveY, false);
				s.engine.pulse(false, 1);
			} else s.engine.setFacts(stoppingX);
			s.engine.setFacts(after, false);
			s.engine.pulse(false, 1);
			// This reply follows both status frames on the original socket.
			await original.listSwitchTargets();
			expect(s.engine.stops()).toEqual([]);
			if (signal === "stopping then Y with operator")
				press = s.session.stop("operator");
		} finally {
			caps.release();
		}
		if (press) {
			expect(await press).toEqual({ result: "stopped" });
			expect(await profile.stopped).toEqual({ result: "stopped" });
		} else {
			await expectProfileWithheld(s, profile, after);
			if (signal === "Idle" || signal === "different stream") return;
			expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
		}
		expect(s.engine.stops()).toEqual([{}]);
		expect(profile.current()).toBe(false);
	},
);

test.each([
	"profile",
	"capture expires first",
	"cleanup rejected",
	"operator takeover",
] as const)(
	"legacy socket loss during capture / live replacement / %s",
	async (intent) => {
		const retirement = Promise.withResolvers<void>();
		const s = await stage({
			authority: false,
			probeAfterLoss: true,
			retire: retirement.promise,
		});
		expect((await s.start()).result).toBe("started");
		s.session.noteEngineStatus(recovering);
		const profile = s.session.stopForProfileRestart();
		if (!profile || profile === "unconfirmed")
			throw new Error("missing parked profile");
		const press =
			intent === "operator takeover" ? s.session.stop("operator") : undefined;
		expect(s.clock.armed(ENGINE_TRANSITION_STOP_DEADLINE_MS)).toBe(true);
		expect(s.engine.stops()).toEqual([]);

		s.engine.restart(INSTANCE_B, false);
		s.engine.setFacts(liveY, false);
		await s.pollDevices();
		expect(s.log).toContain("lost");
		const retiring = s.session.retireLostSession();
		if (intent === "capture expires first") {
			await s.clock.advanceTo(77_000);
			expect(await Promise.race([profile.stopped, "pending"])).toEqual({
				result: "stop_failed",
				reason: "release_unproven",
				confirmation: "unconfirmed",
			});
			expect(s.marked()).toBe(true);
		}
		if (intent === "cleanup rejected") {
			const error = new Error("sender disposal failed");
			retirement.reject(error);
			await expect(retiring).rejects.toBe(error);
		} else {
			retirement.resolve();
			await retiring;
		}
		const result = await profile.stopped;
		if (press) {
			expect(await press).toEqual({ result: "stopped" });
			expect(result).toEqual({ result: "stopped" });
		} else {
			expect(s.engine.stops()).toEqual([]);
			expect(s.engine.facts()).toEqual(liveY);
			expect(result).toEqual({
				result: "stop_failed",
				reason: "release_unproven",
				confirmation: "unconfirmed",
			});
			expect(s.marked()).toBe(true);
			expect(s.atIdle).toEqual([]);
			expect(profile.current()).toBe(false);
			expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
		}
		expect(profile.current()).toBe(false);
		expect(s.engine.stops()).toEqual([{}]);
		expect(s.engine.starts()).toHaveLength(1);
	},
);

test("confirmed Stop retires the old capture transition before a new Start", async () => {
	const s = await stage();
	await s.start();
	s.session.noteEngineStatus(recovering);
	expect(s.session.captureLiveWriteFence("settled")()).toBe(false);
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts(releasedX);
		reply("released");
	});
	expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
	expect(s.clock.armed(INTERNAL_TRANSITION_WORST_CASE_BOUND_MS)).toBe(false);

	s.engine.useNextStream(STREAM_Y);
	expect(await s.start()).toMatchObject({ result: "started" });
	expect(s.session.captureLiveWriteFence("settled")()).toBe(true);
});

test("confirmed Stop retires the old legacy Apply display deadline", async () => {
	const s = await stage({ authority: false, instance: undefined });
	const context = rpcContext();
	const phases: unknown[] = [];
	context.ws.send = (text) => {
		if (typeof text === "string") {
			const frame = JSON.parse(text)["config-change"];
			if (frame !== undefined) phases.push(frame);
		}
		return 1;
	};
	addClient(context.ws);
	onTestFinished(() => removeClient(context.ws));
	expect(await s.start()).toMatchObject({ result: "started" });
	const observed = s.untilLogged("engine-phase:old-apply:applying");
	s.engine.changeEvent("old-apply", "applying");
	await observed;
	expect(s.log).toContain("phase:applying");
	expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
	expect(await s.start()).toMatchObject({ result: "started" });
	s.clock.fire(RECONFIGURE_DEADLINE_MS);
	expect(s.log).not.toContain("phase:rollback_failed");
	expect(phases).toEqual([
		{ attemptId: "legacy-1-old-apply", phase: "applying" },
		{ attemptId: "legacy-1-old-apply", phase: "retired" },
	]);
});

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
	if (profile === "unconfirmed")
		throw new Error("Expected an owned retirement handoff");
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
	expect(await Promise.all([profile?.stopped, press])).toEqual([
		{ result: "stopped" },
		{ result: "stopped" },
	]);
	expect(profile?.current()).toBe(false);
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
});

const parkedBehindChange = RECONFIGURE_DEADLINE_MS + STOP_DEADLINE_MS;
/** A Go Live while a cut change still owes its verdict. */
const SETTLING = {
	result: "busy",
	attemptId: "att_ui_1",
	reason: "change_settling",
} as const;

test("a person's Stop during a settings change idles at release; while the verdict is owed a save for the next Start and a Go Live are refused, and the installed change, saved after the SDK's own request timer, is what the next Start runs", async () => {
	const s = await stage();
	const apply = await applyNow(s.session);
	await s.start();
	jest.useFakeTimers();
	onTestFinished(() => {
		jest.useRealTimers();
	});
	let answer: ((phase: string, reason?: string) => void) | undefined;
	s.engine.handleChange((_params, reply) => {
		answer = reply;
	});
	const changeSeen = s.engine.nextChange();
	const saved = apply.save({ resolution: "720p" });
	await changeSeen;
	s.engine.handleStop((_params, reply) => reply("retiring"));
	const written = s.engine.nextStop();
	const press = s.session.stopForCaller("operator").flight;
	expect(
		await first({ written, parked: s.clock.whenArmed(parkedBehindChange) }),
	).toBe("written");
	const off = s.untilLogged("streaming:false");
	s.engine.setFacts(stoppingX);
	s.engine.setFacts(releasedX);
	await off;
	// Released: Idle and the person's answer at once, while the change's
	// outcome is still owed.
	expect(s.lifecycle.at(-1)).toBe("idle");
	expect(await press).toEqual({ result: "stopped" });
	// A save its commit would overwrite is refused, visibly.
	expect((await apply.next({ resolution: "2160p" })).configChange).toEqual({
		result: "busy",
	});
	// So is a Go Live, which starts nothing.
	expect(await s.start()).toEqual(SETTLING);
	expect(s.lifecycle.at(-1)).toBe("idle");
	// The SDK's own request timer passes; the change keeps its receipt.
	jest.advanceTimersByTime(10_001);
	answer?.("applied");
	expect((await saved).configChange).toEqual({
		result: "applied",
		attemptId: "att_ui_1",
	});
	expect(await apply.persisted()).toBe("720p");
	const resolutionAtStart: Array<string | undefined> = [];
	void s
		.until("starting")
		.then(() => resolutionAtStart.push(getConfig().resolution));
	expect((await s.start()).result).toBe("started");
	expect(resolutionAtStart).toEqual(["720p"]);
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
});

test("a person's Stop cuts a settings change short: the engine's stopped verdict is not saved, and Idle follows its abandon", async () => {
	const s = await stage();
	const apply = await applyNow(s.session);
	await s.start();
	let answer: ((phase: string, reason?: string) => void) | undefined;
	s.engine.handleChange((_params, reply) => {
		answer = reply;
	});
	const changeSeen = s.engine.nextChange();
	const saved = apply.save({ resolution: "720p" });
	await changeSeen;
	s.engine.handleStop((_params, reply) => {
		// The engine cuts the change when it accepts the Stop, and answers it first.
		answer?.("rollback_failed", "stopped");
		reply("retiring");
	});
	const written = s.engine.nextStop();
	const stopped = s.session.stop("operator");
	expect(
		await first({ written, parked: s.clock.whenArmed(parkedBehindChange) }),
	).toBe("written");
	expect((await saved).configChange).toEqual({
		result: "rollback_failed",
		attemptId: "att_ui_1",
		reason: "stopped",
	});
	expect(getConfig().resolution).toBe("1080p");
	expect(apply.marker()).toBeUndefined();
	const resolutionAtIdle: Array<string | undefined> = [];
	s.onIdle(() => resolutionAtIdle.push(getConfig().resolution));
	s.engine.setFacts(stoppingX);
	s.engine.setFacts(releasedX);
	expect(await stopped).toEqual({ result: "stopped" });
	expect(resolutionAtIdle).toEqual(["1080p"]);
	expect(await apply.persisted()).toBe("1080p");
});

test("a profile switch's Stop cuts into a settings change and idles at release; its one restart waits for the change's outcome", async () => {
	const s = await stage();
	const apply = await applyNow(s.session);
	await s.start();
	let answer: ((phase: string, reason?: string) => void) | undefined;
	s.engine.handleChange((_params, reply) => {
		answer = reply;
	});
	const changeSeen = s.engine.nextChange();
	const saved = apply.save({ resolution: "720p" });
	await changeSeen;
	s.engine.handleStop((_params, reply) => reply("retiring"));
	const written = s.engine.nextStop();
	const profile = s.session.stopForProfileRestart();
	if (profile === "unconfirmed")
		throw new Error("Expected a cut of the active change");
	expect(
		await first({ written, parked: s.clock.whenArmed(parkedBehindChange) }),
	).toBe("written");
	const off = s.untilLogged("streaming:false");
	s.engine.setFacts(stoppingX);
	s.engine.setFacts(releasedX);
	await off;
	expect(s.lifecycle.at(-1)).toBe("idle");
	expect(await profile?.stopped).toEqual({ result: "stopped" });
	expect(profile?.current()).toBe(true);
	// The switch's restart goes to admission while the change's verdict is owed.
	const stagedAtStart: boolean[] = [];
	void s
		.until("starting")
		.then(() => stagedAtStart.push(getStagedConfigChange() !== undefined));
	const restart = s.start(() => profile?.current() === true);
	answer?.("rollback_failed", "stopped");
	expect((await saved).configChange).toEqual({
		result: "rollback_failed",
		attemptId: "att_ui_1",
		reason: "stopped",
	});
	expect((await restart).result).toBe("started");
	expect(stagedAtStart).toEqual([false]);
	expect(getConfig().resolution).toBe("1080p");
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "reconfigure" },
	]);
});

test("a cut-in Stop that misses its release bound: when reconcile later finds the device idle, a Go Live is still refused until the change's verdict, and the next Start runs the saved change", async () => {
	const s = await stage();
	const apply = await applyNow(s.session);
	await s.start();
	let answer: ((phase: string, reason?: string) => void) | undefined;
	s.engine.handleChange((_params, reply) => {
		answer = reply;
	});
	const changeSeen = s.engine.nextChange();
	const saved = apply.save({ resolution: "720p" });
	await changeSeen;
	s.engine.handleStop((_params, reply) => {
		s.engine.setFacts({ state: "stopping", vacant: false });
		reply("not_target");
	});
	const press = s.session.stop("operator");
	expect(
		await first({
			reading: s.engine.nextAuthoritySubscribe(),
			answered: press,
		}),
	).toBe("reading");
	s.clock.fire(STOP_RELEASE_DEADLINE_MS);
	expect(await press).toEqual({
		result: "stop_failed",
		reason: "release_deadline",
	});
	s.engine.setFacts(releasedX);
	expect(await s.session.reconcile()).toBe("idle");
	expect(await s.start()).toEqual(SETTLING);
	expect(s.lifecycle.at(-1)).toBe("idle");
	answer?.("applied");
	expect((await saved).configChange).toEqual({
		result: "applied",
		attemptId: "att_ui_1",
	});
	expect(await apply.persisted()).toBe("720p");
	const resolutionAtStart: Array<string | undefined> = [];
	void s
		.until("starting")
		.then(() => resolutionAtStart.push(getConfig().resolution));
	expect((await s.start()).result).toBe("started");
	expect(resolutionAtStart).toEqual(["720p"]);
});

for (const cause of ["operator", "reconfigure"] as const) {
	test(`a ${cause} Stop before Apply admission yields a refusal, not a rollback`, async () => {
		const s = await stage();
		const apply = await applyNow(s.session);
		const activeTab = retainedR2Tab();
		const passiveTab = retainedR2Tab();
		await s.start();
		const hello = s.engine.holdNextHello();
		const saved = apply.save({ resolution: "720p" }, activeTab.context);
		await hello.seen;
		expect(s.engine.changes()).toEqual([]);
		expect(s.lifecycle.at(-1)).toBe("reconfiguring");

		s.engine.handleStop((_params, reply) => {
			s.engine.setFacts(stoppingX);
			reply("retiring");
		});
		const written = s.engine.nextStop();
		const profile =
			cause === "operator" ? undefined : s.session.stopForProfileRestart();
		if (profile === "unconfirmed")
			throw new Error("Expected a cut of the active change");
		const stopped =
			cause === "operator" ? s.session.stop("operator") : profile?.stopped;
		expect(
			await first({ written, parked: s.clock.whenArmed(parkedBehindChange) }),
		).toBe("written");
		expect(s.engine.stops()).toEqual([{ attempt_id: STREAM_X, cause }]);
		expect(s.lifecycle.at(-1)).toBe("stopping");

		// Exercise both orderings of the separate Stop and Apply receipts.
		if (cause === "operator") {
			s.engine.setFacts(releasedX);
			expect(await stopped).toEqual({ result: "stopped" });
			expect(s.lifecycle.at(-1)).toBe("idle");
			expect(await s.start()).toEqual(SETTLING);
		}
		s.engine.handleChange((_params, _reply, _drop, refuse) => {
			refuse("cerastream.state.not_streaming");
		});
		expect(s.clock.armed(RECONFIGURE_DEADLINE_MS)).toBe(true);
		hello.release();

		const result = await saved;
		expect(result.configChange).toEqual({
			result: "rejected",
			reason: "change_rejected",
		});
		expect(result.success).toBe(false);
		expect([activeTab.view(), passiveTab.view()]).toEqual([
			undefined,
			undefined,
		]);
		expect(s.engine.changes().map(({ params }) => params)).toEqual([
			{
				stream_id: STREAM_X,
				attempt_id: "att_ui_1",
				resolution: "1280x720",
			},
		]);
		expect(apply.marker()).toBeUndefined();
		expect(await apply.persisted()).toBe("1080p");
		if (cause === "reconfigure") {
			expect(s.lifecycle.at(-1)).toBe("stopping");
			s.engine.setFacts(releasedX);
			expect(await stopped).toEqual({ result: "stopped" });
		}
		expect(s.lifecycle.at(-1)).toBe("idle");
		s.engine.useNextStream(STREAM_Y);
		expect((await s.start()).result).toBe("started");
		const admitted = s.engine.nextChange();
		s.engine.handleChange(() => undefined);
		const successor = apply.save({ resolution: "2160p" });
		await admitted;
		const successorId = String(s.engine.changes().at(-1)?.params?.attempt_id);
		expect(s.engine.changes().at(-1)?.params?.stream_id).toBe(STREAM_Y);
		const applying = s.untilLogged("phase:applying");
		s.engine.changeEvent(successorId, "applying");
		await applying;
		expect([activeTab.view(), passiveTab.view()]).toEqual([
			{ attemptId: successorId, phase: "applying" },
			{ attemptId: successorId, phase: "applying" },
		]);
		s.engine.changeEvent("att_ui_1", "reverted");
		s.engine.changeEvent(successorId, "applied");
		expect((await successor).configChange).toEqual({
			result: "applied",
			attemptId: successorId,
		});
		expect([activeTab.view(), passiveTab.view()]).toEqual([
			{ attemptId: successorId, phase: "applied" },
			{ attemptId: successorId, phase: "applied" },
		]);
	});
}

test.each(["started", "adopted"] as const)(
	"a no-Stop refusal cannot reuse cached Streaming on a %s session",
	async (sessionOrigin) => {
		const s = await stage();
		const apply = await applyNow(s.session);
		const streamingX = {
			state: "streaming",
			stream_id: STREAM_X,
			vacant: false,
			settled: true,
		} as const;
		if (sessionOrigin === "started") await s.start();
		else {
			s.engine.setFacts(streamingX);
			expect(await s.session.reconcile()).toBe("streaming");
		}
		const hello = s.engine.holdNextHello();
		const saved = apply.save({ resolution: "720p" });
		await hello.seen;
		// No newer frame reaches the live session socket. Only the refusal socket
		// answers before the new observer has proof.
		s.engine.setFacts(stoppingX, false);
		const freshReader = s.engine.nextAuthoritySubscribe();
		s.engine.handleChange((_params, _reply, _drop, refuse) =>
			refuse("cerastream.state.not_streaming"),
		);
		hello.release();
		expect(await first({ freshReader, saved })).toBe("freshReader");
		expect(s.session.snapshot().state).toBe("reconciling");
		expect(s.session.streamLiveness()).toBe("unknown");
		expect(s.engine.stops()).toEqual([]);

		// Another stream cannot satisfy X's proof.
		s.engine.setFacts({
			state: "streaming",
			stream_id: STREAM_Y,
			vacant: false,
			settled: true,
		});
		expect(s.session.streamLiveness()).toBe("unknown");
		const live = s.until("streaming");
		s.engine.setFacts(streamingX);
		s.engine.authoritySnapshot();
		await live;
		expect((await saved).configChange).toEqual({
			result: "rejected",
			reason: "change_rejected",
		});
		expect(s.session.streamLiveness()).toBe("streaming");
		expect(s.atIdle).toEqual([]);
		expect(s.engine.stops()).toEqual([]);
		expect(await apply.persisted()).toBe("1080p");
	},
);

test("refusal proof H1: current legacy Idle ends an otherwise unknown no-Stop session", async () => {
	const s = await stage({ authority: false, instance: undefined });
	const apply = await applyNow(s.session);
	await s.start();
	s.engine.handleChange((_params, _reply, _drop, refuse) =>
		refuse("cerastream.state.not_streaming"),
	);
	expect((await apply.save({ resolution: "720p" })).configChange?.result).toBe(
		"rejected",
	);
	expect(s.session.streamLiveness()).toBe("unknown");
	const drain = async (id: string) => {
		const seen = s.untilLogged(`engine-phase:${id}:reverted`);
		s.engine.changeEvent(id, "reverted");
		await seen;
	};
	s.engine.setFacts(stoppingX, false);
	s.engine.setFacts({ state: "streaming", vacant: false, settled: true });
	await drain("cc-8");
	expect(await s.session.reconcile()).toBe("reconciling");
	expect(s.session.streamLiveness()).toBe("unknown");

	const idled = s.until("idle");
	s.engine.setFacts(vacantFacts);
	await first({ idled, drained: drain("cc-9") });
	expect(s.session.streamLiveness()).toBe("idle");
	expect(s.marked()).toBe(false);
	expect(s.engine.stops()).toEqual([]);
	expect(await apply.persisted()).toBe("1080p");
});

test.each(["started", "adopted"] as const)(
	"legacy refusal co-delivery: only current Idle before the reply recovers a %s session",
	async (origin) => {
		const s = await stage({ authority: false, instance: undefined });
		const apply = await applyNow(s.session);
		if (origin === "started") expect((await s.start()).result).toBe("started");
		else {
			s.engine.setFacts({ state: "streaming", vacant: false, settled: true });
			expect(await s.session.reconcile()).toBe("streaming");
		}
		const connections = s.engine.connections();
		s.engine.handleChange((_params, _reply, _drop, refuse) => {
			s.engine.setFacts(vacantFacts, false);
			refuse("cerastream.state.not_streaming", ["idle"]);
		});
		expect((await apply.save({ resolution: "720p" })).configChange).toEqual({
			result: "rejected",
			reason: "change_rejected",
		});
		expect(s.log.filter((entry) => entry.startsWith("engine-idle:"))).toEqual([
			"engine-idle:while:reconfiguring",
		]);
		expect(s.session.streamLiveness()).toBe("idle");
		expect(s.marked()).toBe(false);
		expect(s.engine.connections()).toBe(connections);
		expect(s.engine.stops()).toEqual([]);
		expect(await apply.persisted()).toBe("1080p");
	},
);

test.each([
	{ label: "absent", before: [] },
	{ label: "superseded by Streaming", before: ["idle", "streaming"] },
] satisfies { label: string; before: Facts["state"][] }[])(
	"legacy refusal co-delivery: $label Idle stays unknown until operator Stop",
	async ({ before }) => {
		const s = await stage({ authority: false, instance: undefined });
		const apply = await applyNow(s.session);
		await s.start();
		const connections = s.engine.connections();
		s.engine.handleChange((_params, _reply, _drop, refuse) => {
			s.engine.setFacts(vacantFacts, false);
			refuse("cerastream.state.not_streaming", before);
		});
		expect(
			(await apply.save({ resolution: "720p" })).configChange?.result,
		).toBe("rejected");
		expect(s.session.streamLiveness()).toBe("unknown");
		expect(s.marked()).toBe(true);
		expect(s.engine.connections()).toBe(connections);
		expect(s.engine.stops()).toEqual([]);

		const hello = s.engine.holdNextHello();
		const stopped = s.session.stop("operator");
		expect(await first({ hello: hello.seen, stopped })).toBe("hello");
		expect(s.clock.armed(STOP_DEADLINE_MS)).toBe(true);
		expect(s.engine.stops()).toEqual([]);
		hello.release();
		expect(await stopped).toEqual({ result: "stopped" });
		expect(s.engine.stops()).toEqual([{}]);
		expect(s.session.streamLiveness()).toBe("idle");
	},
);

test("legacy refusal co-delivery: earlier generation's Idle cannot settle the successor", async () => {
	const s = await stage({ authority: false, instance: undefined });
	const apply = await applyNow(s.session);
	await s.start();
	const idle = s.until("idle");
	s.engine.setFacts(vacantFacts);
	await idle;
	s.engine.useNextStream(STREAM_Y);
	expect((await s.start()).result).toBe("started");
	const connections = s.engine.connections();
	s.engine.handleChange((_params, _reply, _drop, refuse) => {
		s.engine.setFacts(vacantFacts, false);
		refuse("cerastream.state.not_streaming");
	});
	expect((await apply.save({ resolution: "720p" })).configChange?.result).toBe(
		"rejected",
	);
	expect(s.session.streamLiveness()).toBe("unknown");
	expect(s.atIdle).toEqual([vacantFacts]);
	expect(s.engine.connections()).toBe(connections);
	expect(s.engine.stops()).toEqual([]);
});

test.each([
	"not producing",
	"capture transition",
	"bare edge",
	"different stream",
] as const)(
	"refusal proof H2: %s cannot restore a scoped stream before sampled production",
	async (kind) => {
		const s = await stage();
		const apply = await applyNow(s.session);
		await s.start();
		const live = {
			state: "streaming",
			stream_id: STREAM_X,
			vacant: false,
			settled: true,
		} as const;
		const reading = s.engine.nextAuthoritySubscribe();
		const negative =
			kind === "not producing"
				? { ...live, playing: false }
				: kind === "capture transition"
					? { ...live, settled: false, capture_transition_active: true }
					: kind === "different stream"
						? { ...live, stream_id: STREAM_Y }
						: { ...live, settled: false };
		const initialSnapshot =
			kind === "not producing" || kind === "different stream";
		s.engine.handleChange((_params, _reply, _drop, refuse) => {
			s.engine.setFacts(initialSnapshot ? negative : stoppingX, false);
			refuse("cerastream.state.not_streaming");
		});
		const saved = apply.save({ resolution: "720p" });
		expect(await first({ reading, saved })).toBe("reading");
		if (!initialSnapshot) s.engine.setFacts(negative);

		// Drain the prior negative input before allowing a resample to see production.
		const drained = s.untilLogged("engine-phase:cc-9:reverted");
		s.engine.changeEvent("cc-9", "reverted");
		await drained;
		const settled = s.until("streaming");
		const requested = s.engine.nextAuthoritySubscribe();
		const resample = ENGINE_STATE_RECONCILE_TIMEOUT / 5;
		expect(
			await first({ resampling: s.clock.whenArmed(resample), saved }),
		).toBe("resampling");
		expect(s.session.streamLiveness()).toBe("unknown");
		// Advancing only the sample leaves the lifecycle unchanged and emits no edge.
		s.engine.setFacts(live, false);
		s.clock.fire(resample);
		expect(await first({ requested, saved })).toBe("requested");
		await settled;
		expect((await saved).configChange?.result).toBe("rejected");
		expect(s.session.streamLiveness()).toBe("streaming");
		expect(await apply.persisted()).toBe("1080p");
		expect(s.engine.stops()).toEqual([]);
	},
);

test("refusal proof H2: another instance cannot read a positive sample for the same stream ID", async () => {
	const s = await stage();
	const apply = await applyNow(s.session);
	await s.start();
	const hello = s.engine.holdNextHello();
	const result = apply.save({ resolution: "720p" });
	await hello.seen;
	s.engine.handleChange((_params, _reply, _drop, refuse) => {
		s.engine.setHelloInstance(INSTANCE_B);
		refuse("cerastream.state.not_streaming");
	});
	const reading = s.engine.nextAuthoritySubscribe();
	hello.release();
	expect(await first({ result, reading })).toBe("result");
	expect((await result).configChange?.result).toBe("rejected");
	expect(s.session.streamLiveness()).toBe("unknown");
	expect(s.atIdle).toEqual([]);
	expect(s.engine.stops()).toEqual([]);
});

test.each(["wrong attempt", "nonterminal"] as const)(
	"refusal proof H3: a %s nested reply cannot settle a successor save",
	async (kind) => {
		const s = await stage();
		const apply = await applyNow(s.session);
		await s.start();
		s.engine.handleChange((_params, reply) => reply("applied"));
		expect(
			(await apply.save({ resolution: "720p" })).configChange?.result,
		).toBe("applied");
		const prior = s.engine.changes().at(-1)?.params?.attempt_id;
		s.engine.handleStop((_params, reply) => {
			s.engine.setFacts(releasedX);
			reply("released");
		});
		expect(await s.session.stop("operator")).toEqual({ result: "stopped" });
		s.engine.useNextStream(STREAM_Y);
		expect((await s.start()).result).toBe("started");
		const received = s.engine.nextChange();
		const closed = s.engine.nextChangeClose();
		let answer:
			| ((phase: string, reason?: string, id?: string) => void)
			| undefined;
		s.engine.handleChange((_params, reply) => {
			answer = reply;
		});
		const saved = apply.save({ resolution: "2160p" });
		await received;
		const successor = s.engine.changes().at(-1)?.params;
		expect(successor?.stream_id).toBe(STREAM_Y);
		const id = String(successor?.attempt_id);
		expect(id).not.toBe(prior);
		const applying = s.untilLogged("phase:applying");
		s.engine.changeEvent(id, "applying");
		await applying;
		if (kind === "wrong attempt") answer?.("applied", undefined, String(prior));
		else answer?.("applying");
		await closed;
		if (kind === "wrong attempt") {
			s.engine.changeEvent(id, "reverted");
			expect((await saved).configChange).toEqual({
				result: "reverted",
				attemptId: id,
			});
		} else {
			s.clock.fire(RECONFIGURE_DEADLINE_MS);
			expect((await saved).configChange).toEqual({
				result: "rollback_failed",
				attemptId: id,
				reason: "change_deadline_exceeded",
			});
		}
		expect(await apply.persisted()).toBe("720p");
		expect(apply.marker()).toBeUndefined();
	},
);

test("a no-Stop refusal without fresh evidence stays unknown when its observation expires", async () => {
	const s = await stage();
	const apply = await applyNow(s.session);
	await s.start();
	const hello = s.engine.holdNextHello();
	const saved = apply.save({ resolution: "720p" });
	await hello.seen;
	s.engine.setFacts(stoppingX, false);
	s.engine.handleChange((_params, _reply, _drop, refuse) =>
		refuse("cerastream.state.not_streaming"),
	);
	hello.release();
	const observing = s.clock.whenArmed(ENGINE_STATE_RECONCILE_TIMEOUT);
	expect(await first({ observing, saved })).toBe("observing");
	s.clock.fire(ENGINE_STATE_RECONCILE_TIMEOUT);
	expect((await saved).configChange).toEqual({
		result: "rejected",
		reason: "change_rejected",
	});
	expect(s.session.snapshot().state).toBe("reconciling");
	expect(s.session.streamLiveness()).toBe("unknown");
	expect(s.atIdle).toEqual([]);
	expect(s.engine.stops()).toEqual([]);
});

test("a settings change whose own connection opens only after CeraUI gave the attempt up is never written to the engine, and nothing is saved", async () => {
	const s = await stage();
	const apply = await applyNow(s.session);
	const passiveTab = retainedR2Tab();
	await s.start();
	s.engine.handleChange(() => undefined);
	const hello = s.engine.holdNextHello();
	const saved = apply.save({ resolution: "720p" });
	await hello.seen;
	s.clock.fire(RECONFIGURE_DEADLINE_MS);
	expect((await saved).configChange).toEqual({
		result: "rollback_failed",
		attemptId: "att_ui_1",
		reason: "change_deadline_exceeded",
	});
	const written = s.engine.nextChange();
	hello.release();
	expect(await first({ closed: hello.closed, written })).toBe("closed");
	expect(s.engine.changes()).toEqual([]);
	expect(passiveTab.received).toEqual([]);
	expect(getConfig().resolution).toBe("1080p");
	expect(await apply.persisted()).toBe("1080p");
});

test("a settings change whose own connection is lost while a person's Stop runs is unknown and not saved, and the Stop still ends in Idle", async () => {
	const s = await stage();
	const apply = await applyNow(s.session);
	await s.start();
	let lose: (() => void) | undefined;
	s.engine.handleChange((_params, _reply, drop) => {
		lose = drop;
	});
	const changeSeen = s.engine.nextChange();
	const saved = apply.save({ resolution: "720p" });
	await changeSeen;
	s.engine.handleStop((_params, reply) => reply("retiring"));
	const written = s.engine.nextStop();
	const stopped = s.session.stop("operator");
	expect(
		await first({ written, parked: s.clock.whenArmed(parkedBehindChange) }),
	).toBe("written");
	lose?.();
	expect((await saved).configChange).toEqual({
		result: "rollback_failed",
		attemptId: "att_ui_1",
		reason: "engine_connection_lost",
	});
	expect(getConfig().resolution).toBe("1080p");
	s.engine.setFacts(stoppingX);
	s.engine.setFacts(releasedX);
	expect(await stopped).toEqual({ result: "stopped" });
	expect(s.atIdle).toEqual([releasedX]);
});

test("a person's Stop takes over a Stop parked behind a settings change: one write as theirs, and both are answered", async () => {
	const s = await stage();
	await s.start();
	let answer: ((phase: string, reason?: string) => void) | undefined;
	s.engine.handleChange((_params, reply) => {
		answer = reply;
	});
	const changeSeen = s.engine.nextChange();
	const change = s.session.changeConfig({ resolution: "720p" });
	await changeSeen;
	const parked = s.session.stop("engine_loss");
	await s.clock.whenArmed(parkedBehindChange);
	expect(s.engine.stops()).toEqual([]);
	s.engine.handleStop((_params, reply) => {
		answer?.("rollback_failed", "stopped");
		reply("retiring");
	});
	const written = s.engine.nextStop();
	const press = s.session.stop("operator");
	await written;
	expect(s.clock.armed(parkedBehindChange)).toBe(false);
	expect(await change).toMatchObject({
		result: "rollback_failed",
		reason: "stopped",
	});
	s.engine.setFacts(stoppingX);
	s.engine.setFacts(releasedX);
	expect(await Promise.all([parked, press])).toEqual([
		{ result: "stopped" },
		{ result: "stopped" },
	]);
	expect(s.engine.stops()).toEqual([
		{ attempt_id: STREAM_X, cause: "operator" },
	]);
});

test("on an engine that settles its own Stop, a settings change names its stream and attempt on its own connection, and the engine's terminal event settles it", async () => {
	const s = await stage();
	await s.start();
	s.engine.handleChange(() => undefined);
	const changeSeen = s.engine.nextChange();
	const change = s.session.changeConfig({ resolution: "720p" });
	await changeSeen;
	expect(s.engine.changes().map(({ params }) => params)).toEqual([
		{ resolution: "1280x720", stream_id: STREAM_X, attempt_id: "att_ui_1" },
	]);
	expect(s.engine.conversationOf("change-config")).toEqual([
		"hello",
		"change-config",
	]);
	s.engine.changeEvent("att_ui_1", "applied");
	expect(await change).toEqual({ result: "applied", attemptId: "att_ui_1" });
});

test("on an engine without lifecycle authority a settings change keeps today's bytes on the session connection", async () => {
	const s = await stage({ authority: false });
	await s.start();
	s.engine.handleChange((_params, reply) => reply("applied"));
	expect(await s.session.changeConfig({ resolution: "720p" })).toEqual({
		result: "applied",
		attemptId: "att_ui_1",
	});
	expect(s.engine.changes().map(({ params }) => params)).toEqual([
		{ resolution: "1280x720" },
	]);
	expect(s.engine.conversationOf("change-config")).toContain("start");
});

test("retained r2 tabs see admitted Apply progress on a legacy peer without changing request bytes", async () => {
	const s = await stage({ authority: false, instance: undefined });
	const apply = await applyNow(s.session);
	const activeTab = retainedR2Tab();
	const passiveTab = retainedR2Tab();
	await s.start();
	let answer: ((phase: string) => void) | undefined;
	s.engine.handleChange((_params, reply) => {
		answer = reply;
	});
	const written = s.engine.nextChange();
	const saved = apply.save({ resolution: "720p" }, activeTab.context);
	await written;
	expect(s.engine.changes().map(({ params }) => params)).toEqual([
		{ resolution: "1280x720" },
	]);
	expect([activeTab.view(), passiveTab.view()]).toEqual([undefined, undefined]);
	const received = s.untilLogged("engine-phase:cc-1:applying");
	s.engine.changeEvent("cc-1", "applying");
	await received;

	expect(activeTab.view()?.phase).toBe("applying");
	expect(passiveTab.view()).toEqual(activeTab.view());
	const viewId = activeTab.view()?.attemptId ?? "";
	const stale = s.untilLogged("engine-phase:cc-0:reverted");
	s.engine.changeEvent("cc-0", "reverted");
	await stale;
	expect(passiveTab.view()).toEqual({ attemptId: viewId, phase: "applying" });

	// Even if the terminal push didn't reach the subscription, the successful
	// RPC has the engine-assigned ID and can settle precisely that indicator.
	answer?.("applied");
	expect((await saved).configChange?.result).toBe("applied");
	expect(await apply.persisted()).toBe("720p");
	expect([activeTab.view(), passiveTab.view()]).toEqual([
		{ attemptId: viewId, phase: "applied" },
		{ attemptId: viewId, phase: "applied" },
	]);
	expect(passiveTab.received).toEqual([
		{ attemptId: viewId, phase: "applying" },
		{ attemptId: viewId, phase: "applied" },
	]);
});

test("a refused legacy save cannot invent or clear admitted observer progress", async () => {
	const s = await stage({ authority: false, instance: undefined });
	const apply = await applyNow(s.session);
	const activeTab = retainedR2Tab();
	const passiveTab = retainedR2Tab();
	await s.start();
	s.engine.handleChange((_params, _reply, _drop, refuse) =>
		refuse("cerastream.state.not_streaming"),
	);
	const received = s.untilLogged("engine-phase:cc-9:applying");
	s.engine.changeEvent("cc-9", "applying");
	await received;
	expect(passiveTab.view()?.phase).toBe("applying");
	const viewId = passiveTab.view()?.attemptId ?? "";

	expect(
		(await apply.save({ resolution: "720p" }, activeTab.context)).configChange,
	).toEqual({
		result: "rejected",
		reason: "change_rejected",
	});
	expect(s.session.streamLiveness()).toBe("unknown");
	expect(await apply.persisted()).toBe("1080p");
	expect(s.engine.stops()).toEqual([]);
	expect([activeTab.view(), passiveTab.view()]).toEqual([
		{ attemptId: viewId, phase: "applying" },
		{ attemptId: viewId, phase: "applying" },
	]);
	const terminal = s.untilLogged("engine-phase:cc-9:reverted");
	s.engine.changeEvent("cc-9", "reverted");
	await terminal;
	expect([activeTab.view(), passiveTab.view()]).toEqual([
		{ attemptId: viewId, phase: "reverted" },
		{ attemptId: viewId, phase: "reverted" },
	]);
});

test("an unanswered legacy phase retires only its own indicator at the observation bound", async () => {
	const s = await stage({ authority: false, instance: undefined });
	const tab = retainedR2Tab();
	await s.start();
	const observed = s.untilLogged("engine-phase:cc-1:applying");
	s.engine.changeEvent("cc-1", "applying");
	await observed;
	expect(tab.view()?.phase).toBe("applying");
	const firstId = tab.view()?.attemptId;

	const stopped = await s.session.stop("operator");
	expect(stopped).toEqual({ result: "stopped" });
	expect((await s.start()).result).toBe("started");
	const successor = s.untilLogged("engine-phase:cc-1:applying");
	s.engine.changeEvent("cc-1", "applying");
	await successor;
	expect(tab.view()?.phase).toBe("applying");
	const nextId = tab.view()?.attemptId ?? "";
	expect(nextId).not.toBe(firstId);
	expect(s.engine.stops()).toEqual([{}]);

	s.clock.fire(RECONFIGURE_DEADLINE_MS);
	expect(tab.view()).toEqual({
		attemptId: nextId,
		phase: "rollback_failed",
		reason: "change_deadline_exceeded",
	});
	expect(s.session.streamLiveness()).toBe("streaming");
});
