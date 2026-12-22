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
	releasedEnd,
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

async function launch(
	options: Partial<NonNullable<Parameters<typeof scopedStartPeer>[1]>> = {},
	refuse = false,
	scenario: "success" | "lost" | "legacy-success" = "success",
) {
	const dir = mkdtempSync(join(tmpdir(), "proof-"));
	const marker = join(dir, "private", "streaming");
	const prior = process.env.CERALIVE_STREAMING_MARKER;
	process.env.CERALIVE_STREAMING_MARKER = marker;
	const exited = Promise.withResolvers<number>();
	const clients: Awaited<ReturnType<typeof connect>>[] = [];
	onTestFinished(async () => {
		exited.resolve(0);
		for (const client of clients) await client.close();
		if (prior === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
		else process.env.CERALIVE_STREAMING_MARKER = prior;
		rmSync(dir, { recursive: true, force: true });
	});
	const view = {
		boot: () => instance,
		namespace: () => "pid:[1]/time:[2]",
		process: () => ({ pid: 123, parent: process.pid, birth: "4" }),
	};
	const proof = new LaunchProof(view);
	proof.restore(() => true);
	expect(proof.mark()).toBe(true);
	const writes: unknown[] = [];
	const config = {
		max_br: options.invalidStart ? 2 ** 32 : 8000,
		balancer: "adaptive" as const,
		pipeline: "test",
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
				pipeline: "test",
				host: "127.0.0.1",
				port: 9000,
				streamid: "test",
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
		const next = new LaunchProof({ ...view, process: () => undefined });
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
	const end = { ...releasedEnd(attempt), outcome: "quarantined" } as const;
	const engine = await authorityEnginePeer({ instance });
	engine.setFacts({
		state: "stopping",
		stream_id: attempt,
		vacant: false,
		last_end: end,
	});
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

	engine.setFacts({ state: "idle", vacant: true, last_end: end });
	await session.reconcileLostSession(() => true);
	// This read released the reservation; only one begun after that may clear it.
	expect(proof.evidence?.reservationReleased).toBe(true);
	expect(proof.held).toBe(true);
	await session.reconcileLostSession(() => true);
	expect(proof.held).toBe(false);
	expect(session.snapshot().state).toBe("idle");
	expect(engine.stops()).toHaveLength(1);
});
