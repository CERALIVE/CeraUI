import { expect, onTestFinished, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@ceraui/cerastream";
import {
	newBoundStream,
	settleBound,
} from "../modules/streaming/authority-stop.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { recoverLaunchReservation } from "../modules/streaming/cerastream-start-attempt.ts";
import { clearOtaStreamingMarker } from "../modules/streaming/ota-streaming-marker.ts";
import {
	beginSenderLaunch,
	withStreamLaunchOwnership,
} from "../modules/streaming/stream-launch-ownership.ts";
import { LaunchProof } from "../modules/streaming/stream-launch-proof.ts";
import { LaunchStore } from "../modules/streaming/stream-launch-record.ts";
import {
	createStreamSessionOrchestrator,
	type StreamSessionOrchestratorDeps,
} from "../modules/streaming/stream-session-orchestrator.ts";
import {
	authorityEnginePeer,
	type Facts,
	INSTANCE_B,
	releasedEnd,
	vacantFacts,
} from "./helpers/authority-engine-peer.ts";
import { attempt, scopedStartPeer } from "./helpers/scoped-start-peer.ts";

const instance = "10100000-1000-4100-8800-101000001001";
const pair = { instance_id: instance, prepare_handle: "18446744073709551615" };
const offer = {
	features: ["attempt-scoped-start", "prepare-start-fence"],
	prepare_handle: pair.prepare_handle,
};
const old = { features: ["attempt-scoped-start"] };
const receipt = { ...pair, outcome: "fenced" };
const intent = {
	mode: "fenced",
	instance,
	handle: pair.prepare_handle,
	stage: "prepare",
	attempt: null,
};

const senderView = {
	boot: () => instance,
	namespace: () => "pid:[1]/time:[2]",
	process: () => ({ pid: 123, parent: process.pid, birth: "4" }),
};
const engineConfig = {
	max_br: 8000,
	balancer: "adaptive" as const,
	pipeline: "test",
};
const run = {
	pipeline: "test",
	host: "127.0.0.1",
	port: 9000,
	streamid: "test",
};

/** A new launch record on disk; `close` runs before its marker goes away. */
function newProof(close: () => unknown) {
	const dir = mkdtempSync(join(tmpdir(), "proof-"));
	const marker = join(dir, "private", "streaming");
	const prior = process.env.CERALIVE_STREAMING_MARKER;
	process.env.CERALIVE_STREAMING_MARKER = marker;
	onTestFinished(async () => {
		await close();
		if (prior === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
		else process.env.CERALIVE_STREAMING_MARKER = prior;
		rmSync(dir, { recursive: true, force: true });
	});
	const proof = new LaunchProof(senderView);
	proof.restore(() => true);
	return { proof, marker };
}

async function launch(
	options: Partial<NonNullable<Parameters<typeof scopedStartPeer>[1]>> = {},
	refuse = false,
	scenario: "success" | "lost" | "legacy-success" = "success",
) {
	const exited = Promise.withResolvers<number>();
	const clients: Awaited<ReturnType<typeof connect>>[] = [];
	const { proof, marker } = newProof(async () => {
		exited.resolve(0);
		for (const client of clients) await client.close();
	});
	expect(proof.mark()).toBe(true);
	const writes: unknown[] = [];
	const config = {
		...engineConfig,
		...(options.invalidStart && { max_br: 2 ** 32 }),
	};
	const negotiation = {
		instance,
		offer,
		prepare: "drop" as const,
		fence: receipt,
		onRequest(method: string) {
			if (method === "prepare-start" || method === "start")
				writes.push(
					JSON.parse(readFileSync(`${marker}.launch.json`, "utf8")).engine,
				);
		},
		...options,
	};
	const peer = await scopedStartPeer(scenario, negotiation);
	const open = async () => {
		const client = await connect({
			socketPath: peer.path,
			requestTimeoutMs: 1500,
		});
		clients.push(client);
		return client;
	};
	const backend = new CerastreamBackend({
		connect: open,
		getConfig: () => config,
	});
	let profiles = 0;
	const starting = withStreamLaunchOwnership(
		{
			attemptId: "public",
			generation: 1,
			origin: "ui",
			cancelled: () => false,
			launchProof: proof,
		},
		async () => {
			beginSenderLaunch()?.observe({ pid: 123, exited: exited.promise });
			await backend.start(config, {
				...run,
				onStartWritten: () => {
					profiles++;
				},
				assertRelaySelection: () => {
					if (refuse) throw new Error("relay changed");
				},
			});
		},
	);
	if (
		scenario === "success" &&
		options.prepare === "reply" &&
		!refuse &&
		!options.invalidStart
	)
		await Promise.race([peer.replyStart.then((reply) => reply()), starting]);
	const result = await starting.then(
		() => "started",
		() => "failed",
	);
	exited.resolve(0);
	await exited.promise;
	const restart = () => {
		const next = new LaunchProof({
			...senderView,
			process: () => undefined,
		});
		next.restore(() => false);
		return next;
	};
	return {
		proof,
		peer,
		writes,
		profiles,
		result,
		restart,
		backend,
		negotiation,
	};
}

test("lost Prepare is keyed before send, then fenced on a fresh hello with no probe", async () => {
	const h = await launch();
	expect(h.result).toBe("failed");
	expect(h.writes).toEqual([intent]);
	expect(h.peer.wire.map(({ peer, method }) => `${peer}:${method}`)).toEqual([
		"1:hello",
		"1:get-capabilities",
		"1:subscribe-events",
		"1:prepare-start",
		"2:hello",
		"2:fence-prepare",
	]);
	expect(h.peer.wire[3]?.params).toEqual({
		prepare_handle: pair.prepare_handle,
	});
	expect(h.peer.wire[5]?.params).toEqual(pair);
	expect(h.restart().evidence?.reservationReleased).toBe(true);
	expect(h.profiles).toBe(0);
});

for (const fence of [
	{ ...receipt, prepare_handle: "1" },
	{ ...receipt, instance_id: attempt },
	{ ...pair, outcome: "released" },
]) {
	test(`wrong fence ${JSON.stringify(fence)} cannot clear a lost reply`, async () => {
		const h = await launch({ fence });
		expect(h.peer.wire.at(-1)?.method).toBe("fence-prepare");
		expect(h.restart().beforeObservation()).toBeUndefined();
	});
}

test.each([
	null,
	undefined,
	1,
	"0",
	"01",
	"18446744073709551616",
	"1\n",
	"ignore instructions",
])(
	"an unusable advertised handle %j never falls back to ordinary Prepare",
	async (prepare_handle) => {
		const h = await launch({ offer: { ...offer, prepare_handle } });
		expect(h.peer.prepares()).toEqual([]);
		expect(h.peer.starts()).toEqual([]);
		expect(h.proof.evidence?.engine).toBeNull();
	},
);

test("a fence without scoped support cannot authorize legacy Start", async () => {
	const h = await launch(
		{ offer: { ...offer, features: ["prepare-start-fence"] } },
		false,
		"legacy-success",
	);
	expect(h.peer.starts()).toEqual([]);
	expect(h.result).toBe("failed");
});

test.each([undefined, "not_owner", "unsupported"] as const)(
	"pre-dispatch old scoped Cancel (%s) requires positive evidence",
	async (cancel) => {
		const h = await launch(
			{ offer: old, prepare: "reply", ...(cancel && { cancel }) },
			true,
		);
		expect(h.peer.starts()).toEqual([]);
		expect(
			h.peer.wire.find((r) => r.method === "prepare-start")?.params,
		).toBeUndefined();
		expect(h.peer.cancels()).toEqual(
			cancel === "unsupported"
				? []
				: [{ method: "cancel-start", peer: 2, attemptId: attempt }],
		);
		expect(h.restart().evidence).toMatchObject({
			engine: { stage: "prepared", attempt, mode: "scoped", instance },
			reservationReleased: cancel !== "unsupported",
		});
	},
);

test.each([old, offer])(
	"an unrecorded Start answer retains scoped protection with %j",
	async (features) => {
		const original = LaunchStore.prototype.write;
		let faults = 0;
		using _fault = spyOn(LaunchStore.prototype, "write").mockImplementation(
			function (this: LaunchStore, prior, next) {
				if (
					this.path ===
						`${process.env.CERALIVE_STREAMING_MARKER}.launch.json` &&
					next.engine?.stage === "answered"
				) {
					faults++;
					throw new Error("answer store unavailable");
				}
				return original.call(this, prior, next);
			},
		);
		const h = await launch({ prepare: "reply", offer: features });
		expect(faults).toBe(1);
		expect(h.result).toBe("started");
		expect(h.profiles).toBe(1);
		expect(h.peer.prepares()).toHaveLength(1);
		expect(h.peer.starts()).toHaveLength(1);
		expect(h.peer.cancels()).toEqual([]);
		expect(h.peer.stops()).toEqual([]);
		expect(h.peer.wire.some((r) => r.method === "fence-prepare")).toBe(false);
		expect(h.peer.physical()).toBe("ours");
		const restarted = h.restart();
		expect(restarted.evidence).toMatchObject({
			engine: { stage: "start", attempt },
			reservationReleased: false,
			restrictSuccessor: true,
		});
		expect(restarted.held).toBe(true);
		expect(restarted.beforeObservation()).toBeUndefined();
	},
);

test("a confirmed Start remains distinct from possible consumption on disk", async () => {
	const h = await launch({ prepare: "reply" });
	expect(h.result).toBe("started");
	expect(h.writes).toEqual([intent, { ...intent, attempt, stage: "start" }]);
	expect(h.restart().evidence).toMatchObject({
		engine: { stage: "answered", attempt },
		reservationReleased: true,
	});
	expect(h.profiles).toBe(1);
	expect(h.peer.capabilityReads()).toHaveLength(1);
});

test("lost Start plus successful fence does not stop or confirm the stream", async () => {
	const h = await launch(
		{ prepare: "reply", cancel: "unsupported" },
		false,
		"lost",
	);
	expect(h.peer.physical()).toBe("ours");
	expect(h.peer.stops()).toEqual([]);
	expect(h.restart().evidence).toMatchObject({
		engine: { stage: "start", attempt },
		reservationReleased: true,
	});
	expect(h.proof.clear(undefined, clearOtaStreamingMarker)).toBe(false);
});

test("legacy raw Start records intent but never owes a reservation", async () => {
	const h = await launch({ offer: { features: [] } }, false, "legacy-success");
	expect(h.writes).toEqual([{ mode: "legacy", instance, stage: "start" }]);
	expect(h.restart().evidence?.engine).toEqual({
		mode: "legacy",
		instance,
		stage: "answered",
	});
	expect(h.profiles).toBe(1);
});

test("a wire-invalid scoped Start leaves the old reservation owed until exact Cancel", async () => {
	const h = await launch({ prepare: "reply", offer: old, invalidStart: true });
	expect(h.peer.cancels()).toEqual([
		{ method: "cancel-start", peer: 2, attemptId: attempt },
	]);
	expect(h.restart().evidence).toMatchObject({
		engine: { stage: "refused", attempt },
		reservationReleased: true,
	});
	expect(h.profiles).toBe(1);
	expect(h.peer.stops()).toEqual([]);
});

test("a lost old ID survives same-instance restarts and requires vacancy after replacement", async () => {
	const h = await launch({ offer: old });
	let observed: "idle" | "unknown" = "idle";
	const resume = (proof: LaunchProof) =>
		createStreamSessionOrchestrator({
			launchProof: () => proof,
			recoverReservation: (guard) => h.backend.recoverReservation(guard),
			initialLiveness: "unknown",
			createAttemptId: () => "new-launch",
			setStreamingStatus: () => {},
			stopRuntime: async () => {},
			queryRuntime: async () => observed,
			unmarkStreamingForOta: clearOtaStreamingMarker,
		});
	for (let i = 0; i < 2; i++) {
		const proof = h.restart();
		expect(await resume(proof).reconcile()).toBe("reconciling");
		expect(proof.held).toBe(true);
		expect(proof.evidence?.engine).toMatchObject({
			mode: "scoped",
			attempt: null,
			stage: "prepare",
		});
	}
	const next = h.restart();
	const session = resume(next);
	h.negotiation.instance = attempt;
	observed = "unknown";
	expect(await session.reconcile()).toBe("reconciling");
	expect(next.evidence?.reservationReleased).toBe(true);
	expect(next.held).toBe(true);
	observed = "idle";
	expect(await session.reconcile()).toBe("idle");
	expect(next.held).toBe(false);
	expect(h.peer.stops()).toEqual([]);
	expect(h.peer.cancels()).toEqual([]);
	expect(h.peer.starts()).toEqual([]);
});

test("a rejected fence remains recoverable after restart without replaying Start", async () => {
	const h = await launch({ fence: { ...receipt, prepare_handle: "1" } });
	const proof = h.restart();
	const stale = proof.beforeObservation();
	h.negotiation.fence = receipt;
	await h.backend.recoverReservation(proof);
	expect(h.peer.wire.slice(-2).map((r) => r.method)).toEqual([
		"hello",
		"fence-prepare",
	]);
	expect(proof.clear(stale, clearOtaStreamingMarker)).toBe(false);
	expect(proof.clear(proof.beforeObservation(), clearOtaStreamingMarker)).toBe(
		true,
	);
	expect(h.peer.starts()).toEqual([]);
});

/** A session holding one adopted stream, whose Stops really settle on `path`. */
function adoptedSession(
	proof: LaunchProof,
	path: string,
	deps: Partial<StreamSessionOrchestratorDeps> = {},
) {
	const target = newBoundStream(instance, attempt, true);
	return createStreamSessionOrchestrator({
		initialLiveness: "unknown",
		launchProof: () => proof,
		createAttemptId: () => "after-restart",
		setStreamingStatus: () => {},
		queryRuntime: async () => "unknown",
		stopTarget: () => target,
		streamAuthority: () => true,
		stopRuntime: async (_generation, _confirm, request) => {
			if (!request?.facts) throw new Error("missing Stop facts");
			await settleBound(
				{
					connect: () => connect({ socketPath: path }),
					ownsTarget: (stream) => stream === target,
					schedule: (fn, ms) => setTimeout(fn, ms),
					cancel: clearTimeout,
					warn: () => {},
				},
				request.facts,
				request.observeOnly === true,
				async () => {},
				request,
			).settled;
		},
		...deps,
	});
}

test.each(["not_started", "released", "not_target", "quarantined"] as const)(
	"after restart a targeted %s response has only its exact reservation authority",
	async (outcome) => {
		const h = await launch(
			{ offer: old, prepare: "reply", cancel: "unsupported" },
			true,
		);
		const proof = h.restart();
		expect(proof.evidence?.reservationReleased).toBe(false);
		const engine = await authorityEnginePeer({ instance });
		engine.handleStop((_params, answer) => answer(outcome));
		await adoptedSession(proof, engine.path).stop("operator");
		expect(engine.stops()).toEqual([
			{ attempt_id: attempt, cause: "operator" },
		]);
		expect(proof.evidence?.reservationReleased).toBe(
			outcome === "not_started" || outcome === "released",
		);
		expect(proof.held).toBe(true);
	},
);

const quarantinedEnd = {
	...releasedEnd(attempt),
	outcome: "quarantined",
} as const;
const stillHeld: Facts = {
	state: "stopping",
	stream_id: attempt,
	vacant: false,
	last_end: quarantinedEnd,
};
const lateReleased: Facts = {
	state: "idle",
	vacant: true,
	last_end: quarantinedEnd,
};

test("a quarantined stream's late release on the same engine settles its lost Start reservation", async () => {
	const h = await launch(
		{ offer: old, prepare: "reply", cancel: "unsupported" },
		false,
		"lost",
	);
	const proof = h.restart();
	expect(proof.evidence).toMatchObject({
		engine: { stage: "start", attempt },
		reservationReleased: false,
	});
	const engine = await authorityEnginePeer({ instance });
	engine.setFacts(stillHeld);
	engine.handleStop((_params, answer) => answer("quarantined"));
	const session = adoptedSession(proof, engine.path, {
		unmarkStreamingForOta: clearOtaStreamingMarker,
	});
	expect(await session.stop("operator")).toMatchObject({
		reason: "quarantined",
	});
	await session.reconcileLostSession(() => true);
	expect(proof.evidence?.reservationReleased).toBe(false);
	expect(proof.held).toBe(true);

	engine.setFacts(lateReleased);
	await session.reconcileLostSession(() => true);
	// This read released the reservation; only one begun after that may clear it.
	expect(proof.evidence?.reservationReleased).toBe(true);
	expect(proof.held).toBe(true);
	await session.reconcileLostSession(() => true);
	expect(proof.held).toBe(false);
	expect(session.snapshot().state).toBe("idle");
	expect(engine.stops()).toHaveLength(1);
});

test("a quarantined stream's lost Start reservation ends with the engine that owed it", async () => {
	const h = await launch(
		{ offer: old, prepare: "reply", cancel: "unsupported" },
		false,
		"lost",
	);
	const proof = h.restart();
	const engine = await authorityEnginePeer({ instance });
	engine.setFacts(stillHeld);
	engine.handleStop((_params, answer) => answer("quarantined"));
	const session = adoptedSession(proof, engine.path, {
		unmarkStreamingForOta: clearOtaStreamingMarker,
		recoverReservation: (guard) =>
			recoverLaunchReservation(guard, () =>
				connect({ socketPath: engine.path }),
			),
	});
	await session.stop("operator");
	await session.reconcileLostSession(() => true);
	expect(proof.evidence?.reservationReleased).toBe(false);
	engine.restart(INSTANCE_B);
	engine.setFacts(vacantFacts, false);
	await session.reconcileLostSession(() => true);
	expect(proof.held).toBe(false);
	expect(session.snapshot().state).toBe("idle");
	expect(engine.stops()).toHaveLength(1);
});

/** A session wired as in production: real backend, Stop settlement and record. */
function recordedSession(
	proof: LaunchProof,
	engine: Awaited<ReturnType<typeof authorityEnginePeer>>,
	initialLiveness: "idle" | "unknown",
) {
	const backend = new CerastreamBackend({
		connect: (options) => connect({ ...options, socketPath: engine.path }),
		getConfig: () => engineConfig,
	});
	const log: string[] = [];
	const held = Promise.withResolvers<void>();
	const session = createStreamSessionOrchestrator({
		initialLiveness,
		launchProof: () => proof,
		createAttemptId: () => "public",
		setStreamingStatus: () => {},
		setStopRestartRequired: (required) => {
			log.push(`restart-required:${required}`);
			if (required) held.resolve();
		},
		onStopConfirmed: () => log.push("stop-confirmed"),
		unmarkStreamingForOta: clearOtaStreamingMarker,
		recoverReservation: (guard) => backend.recoverReservation(guard),
		queryRuntime: () => backend.reconcileRuntimeState(),
		stopTarget: () => backend.stopTarget(),
		streamAuthority: () => backend.authorityPeer(),
		stopRuntime: (_generation, _confirm, request = {}) =>
			backend.settleStop(
				request,
				request.facts?.retireLaunch ?? (async () => {}),
			) ?? Promise.reject(new Error("unexpected legacy Stop")),
	});
	return { proof, engine, backend, session, log, held: held.promise };
}

const releases = ["releases it late", "is replaced"] as const;

/** Reads as the periodic monitor makes them, one for each thing the engine says. */
async function expectOnlyReleaseReopensStart(
	{ proof, engine, session, log }: ReturnType<typeof recordedSession>,
	release: (typeof releases)[number],
) {
	const start = () => session.start({ origin: "ui", launch: async () => {} });
	const read = () => session.reconcileLostSession(() => true);
	const expectBlocked = async () => {
		await read();
		expect(await start()).toMatchObject({ result: "busy" });
		expect(proof.held).toBe(true);
	};
	for (const facts of [
		stillHeld,
		{ ...lateReleased, vacant: false },
		vacantFacts,
	]) {
		engine.setFacts(facts, false);
		await expectBlocked();
	}
	const reconnect = await engine.disconnect();
	await expectBlocked();
	expect(log).toEqual(["restart-required:true"]);
	await reconnect(release === "is replaced" ? INSTANCE_B : instance);
	if (release === "releases it late") engine.setFacts(lateReleased, false);

	await read();
	expect(session.snapshot().state).toBe("idle");
	expect(proof.held).toBe(false);
	expect(log).toEqual(["restart-required:true", "restart-required:false"]);
	expect(engine.stops()).toEqual([]);
	expect((await start()).result).toBe("started");
}

for (const release of releases) {
	test.each(["answered", "lost"] as const)(
		`CeraUI restarts while the engine holds a stream whose Start was %s / Start reopens once the engine ${release}`,
		async (reply) => {
			const h = await launch(
				{ offer: old, prepare: "reply", cancel: "unsupported" },
				false,
				reply === "lost" ? "lost" : "success",
			);
			const engine = await authorityEnginePeer({ instance });
			engine.setFacts(stillHeld);
			const s = recordedSession(h.restart(), engine, "unknown");
			expect(s.proof.evidence?.reservationReleased).toBe(reply === "answered");
			await s.session.reconcile();
			await s.held;
			await expectOnlyReleaseReopensStart(s, release);
		},
	);

	test.each(["the next read", "the launch's own retry"] as const)(
		`a failed Start outlasts the engine's limit, found by %s / Start reopens once the engine ${release}`,
		async (finder) => {
			const retries = finder === "the launch's own retry";
			const exited = Promise.withResolvers<number>();
			const { proof } = newProof(() => exited.resolve(0));
			const engine = await authorityEnginePeer({ instance });
			const s = recordedSession(proof, engine, "idle");
			// An accepted Cancel leaves nothing owed, so the retry may read the engine.
			if (retries) engine.acceptCancels();
			engine.holdStarts();
			const seen = engine.nextStart();
			const started = s.session.start({
				origin: "ui",
				launch: async ({ releaseBeforeRetry }) => {
					beginSenderLaunch()?.observe({ pid: 123, exited: exited.promise });
					try {
						await s.backend.start(engineConfig, run);
					} catch (error) {
						exited.resolve(0);
						await exited.promise;
						if (retries) {
							expect(await releaseBeforeRetry?.()).toBe(false);
							expect(s.log).toEqual(["restart-required:true"]);
						}
						throw error;
					}
				},
			});
			await seen;
			engine.setFacts(stillHeld, false);
			engine.cancelHeldStart("cerastream.internal");
			expect((await started).result).toBe("failed");
			expect(proof.evidence?.reservationReleased).toBe(retries);
			await s.held;
			if (retries) {
				// The failed Start reads its own hold once; let that read finish.
				await engine.nextAuthoritySubscribe();
				await engine.closed(engine.connections());
			}
			await expectOnlyReleaseReopensStart(s, release);
		},
	);
}

/** What an engine says that does not know the refused Start any more. */
const refusedStart: Facts = { ...vacantFacts, last_end: releasedEnd(attempt) };
test.each([
	["is free and names it as released", refusedStart, true],
	["is free and names no Start", vacantFacts, false],
	[
		"is free and names another Start",
		{ ...vacantFacts, last_end: releasedEnd(INSTANCE_B) },
		false,
	],
	["is free and does not vouch for its end", lateReleased, false],
	["names it, but is not free", { ...refusedStart, vacant: false }, false],
	[
		"names it, but runs something",
		{ ...refusedStart, state: "streaming", stream_id: INSTANCE_B },
		false,
	],
] as const)(
	"a refused Start that cannot be cancelled, and the engine %s",
	async (_what, facts, released) => {
		const exited = Promise.withResolvers<number>();
		const { proof } = newProof(() => exited.resolve(0));
		const engine = await authorityEnginePeer({ instance });
		const { session, backend } = recordedSession(proof, engine, "idle");
		engine.handleStart((_params, _answer, refuse) => {
			engine.setFacts(facts, false);
			refuse("secondary-unavailable");
		});

		const refused = await session.start({
			origin: "ui",
			launch: async () => {
				beginSenderLaunch()?.observe({ pid: 123, exited: exited.promise });
				try {
					await backend.start(engineConfig, run);
				} finally {
					exited.resolve(0);
					await exited.promise;
				}
			},
		});
		expect(refused.result).toBe("failed");
		expect(proof.evidence?.reservationReleased ?? true).toBe(released);

		await session.reconcileLostSession(() => true);
		const next = await session.start({ origin: "ui", launch: async () => {} });
		expect(next.result).toBe(released ? "started" : "busy");
		expect(engine.stops()).toEqual([]);
	},
);
