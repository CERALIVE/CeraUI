import { expect, onTestFinished, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CerastreamClient,
	connect,
	RPC_ERROR_NUMERIC,
	STATUS_SNAPSHOT_FEATURE,
	startParamsSchema,
} from "@ceraui/cerastream";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { createLaunchTransaction } from "../modules/streaming/launch-transaction.ts";
import {
	resetLifecycleInterlock,
	tryAcquireLifecycle,
	tryAcquireModemMutation,
} from "../modules/streaming/lifecycle-admission.ts";
import {
	clearOtaStreamingMarker,
	initialOtaStreamLiveness,
	setOtaStreamingMarker,
} from "../modules/streaming/ota-streaming-marker.ts";
import { DEFAULT_START_RETRY_POLICY } from "../modules/streaming/start-failure-taxonomy.ts";
import { bindLaunchProof } from "../modules/streaming/stream-launch-guard.ts";
import { beginSenderLaunch } from "../modules/streaming/stream-launch-ownership.ts";
import { LaunchProof } from "../modules/streaming/stream-launch-proof.ts";
import { LaunchStore } from "../modules/streaming/stream-launch-record.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import * as engines from "../modules/streaming/streaming-engine.ts";
import { stopGeneration } from "../modules/streaming/streamloop/session.ts";
import {
	busy,
	cancelled,
	scopedStartPeer,
} from "./helpers/scoped-start-peer.ts";

async function launch(singleAttempt = false) {
	const negotiation = {
		instance: crypto.randomUUID(),
		offer: { features: [STATUS_SNAPSHOT_FEATURE] },
		prepare: "reply" as const,
	};
	const peer = await scopedStartPeer("legacy-race", negotiation);
	const dir = mkdtempSync(join(tmpdir(), "legacy-"));
	const previous = process.env.CERALIVE_STREAMING_MARKER;
	const marker = join(dir, "streaming");
	process.env.CERALIVE_STREAMING_MARKER = marker;
	const boot = crypto.randomUUID();
	const proof = new LaunchProof({
		boot: () => boot,
		namespace: () => "pid:[1]/time:[2]",
		process: () => ({ pid: 71, birth: "456", parent: process.pid }),
	});
	proof.restore(() => true);
	const unbind = bindLaunchProof(proof);
	const clients: CerastreamClient[] = [];
	const exit = Promise.withResolvers<number>();
	let exits = 0;
	let armed = false;
	onTestFinished(async () => {
		exit.resolve(0);
		unbind();
		resetLifecycleInterlock();
		if (previous === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
		else process.env.CERALIVE_STREAMING_MARKER = previous;
		rmSync(dir, { recursive: true, force: true });
		for (const client of clients) await client.close();
	});
	const warnings: unknown[] = [];
	const config = {
		max_br: 8000,
		balancer: "adaptive",
		pipeline: "test",
	} as const;
	const backend = new CerastreamBackend({
		getConfig: () => config,
		logger: {
			debug() {},
			info() {},
			error() {},
			warn: (_, meta) => warnings.push(meta),
		},
		connect: async (options) => {
			const client = await connect({ ...options, socketPath: peer.path });
			clients.push(client);
			return client;
		},
	});
	const registry = spyOn(engines, "getStreamingBackend").mockReturnValue(
		backend,
	);
	onTestFinished(() => {
		registry.mockRestore();
	});
	const deadline = Promise.withResolvers<() => void>();
	const launchDone = Promise.withResolvers<void>();
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "A",
		...(singleAttempt && {
			retryPolicy: { ...DEFAULT_START_RETRY_POLICY, maxAttempts: 1 },
		}),
		launchProof: () => proof,
		onStreamArmed: (current) => {
			armed = current();
		},
		admitLifecycle: () => tryAcquireLifecycle("streaming"),
		initialLiveness: initialOtaStreamLiveness,
		markStreamingForOta: setOtaStreamingMarker,
		unmarkStreamingForOta: clearOtaStreamingMarker,
		setStreamingStatus: () => {},
		queryRuntime: () => backend.reconcileRuntimeState(),
		streamAuthority: () => backend.authorityPeer(),
		stopTarget: () => backend.stopTarget(),
		stopRuntime: stopGeneration,
		scheduleLaunchDeadline: (fire, ms) => {
			if (ms === 10_000) deadline.resolve(fire);
			return setTimeout(fire, ms);
		},
	});
	const start = session.start({
		origin: "ui",
		launch: async ({ attemptId }) => {
			const tx = createLaunchTransaction(attemptId);
			const sender = beginSenderLaunch();
			if (!sender) throw new Error("missing physical launch");
			sender.observe({ pid: 71, exited: exit.promise });
			tx.register(() => {
				exits++;
				exit.resolve(0);
			}, "sender");
			try {
				await backend.start(
					config,
					{ pipeline: "test", host: "127.0.0.1", port: 9000, streamid: "test" },
					tx,
				);
			} finally {
				launchDone.resolve();
			}
		},
	});
	expect(await Promise.race([peer.entered, start])).toBeUndefined();
	expect(peer.starts()).toEqual([{ method: "start", peer: 1 }]);
	const store = new LaunchStore(marker);
	expect(store.read()?.engine).toMatchObject({
		mode: "legacy",
		stage: "start",
	});
	const protectedSuccessor = async () => {
		expect(exits).toBe(1);
		expect(peer.physical()).toBe("foreign");
		expect(proof.held && existsSync(marker)).toBe(true);
		expect(session.streamLiveness()).not.toBe("idle");
		expect(tryAcquireModemMutation("usb:a")).toEqual({
			admitted: false,
			refusal: "streaming_active",
		});
		expect(
			(await session.start({ origin: "ui", launch: async () => {} })).result,
		).toBe("busy");
	};
	const replace = async () => {
		const other = await connect({
			socketPath: peer.path,
			autoReconnect: false,
		});
		clients.push(other);
		const params = startParamsSchema.parse(
			peer.wire.find((frame) => frame.method === "start")?.params,
		);
		expect((await other.start(params)).session_id).toBe("B");
	};
	return {
		peer,
		negotiation,
		launchDone: launchDone.promise,
		closeLaunch: () => clients[0]?.close(),
		start,
		store,
		warnings,
		ownership: () => ({
			exits,
			armed,
			held: proof.held,
			marked: existsSync(marker),
		}),
		protectedSuccessor,
		session,
		deadline,
		replace,
	};
}

test.each(["before publication", "after publication"] as const)(
	"failed Start acknowledgement write %s preserves live ownership",
	async (fault) => {
		const h = await launch(true);
		const failure = new Error("answer store unavailable");
		const write = LaunchStore.prototype.write;
		let faults = 0;
		using _fault = spyOn(LaunchStore.prototype, "write").mockImplementation(
			function (this: LaunchStore, prior, next) {
				if (
					this.path === h.store.path &&
					next.engine?.stage === "answered" &&
					!faults
				) {
					faults++;
					if (fault === "after publication") write.call(this, prior, next);
					throw failure;
				}
				return write.call(this, prior, next);
			},
		);
		(await h.peer.replyStart)();
		const result = await h.start;
		expect(faults).toBe(1);
		expect(result.result).toBe("started");
		expect(h.session.streamLiveness()).toBe("streaming");
		expect(h.ownership()).toEqual({
			exits: 0,
			armed: true,
			held: true,
			marked: true,
		});
		expect(h.peer.physical()).toBe("ours");
		expect(h.peer.starts()).toHaveLength(1);
		expect(h.peer.stops()).toEqual([]);
		expect(h.peer.cancels()).toEqual([]);
		expect(h.warnings).toContainEqual({ error: failure });
		expect(h.store.read()).toMatchObject({
			state: "pending",
			engine: { stage: fault === "after publication" ? "answered" : "start" },
			restrictSuccessor: true,
		});
	},
);

test.each(["operator", "deadline", "replacement"] as const)(
	"%s: losing the original socket before rollback submission leaves the fresh Stop available only for A",
	async (trigger) => {
		const h = await launch(true);
		const gates = h.peer.holdLegacyCleanup(false);
		const stop =
			trigger === "operator" ? h.session.stop("operator") : undefined;
		if (!stop) (await h.deadline.promise)();
		const hello = await gates.hello;
		(await h.peer.disconnectLaunch)();
		await h.launchDone;
		expect(h.peer.stops()).toEqual([]);
		expect(h.peer.physical()).toBe("ours");
		expect(h.store.read()?.engine?.stage).toBe("start");
		if (trigger === "replacement") h.negotiation.instance = crypto.randomUUID();
		hello();
		const [started, stopped] = await Promise.all([h.start, stop]);
		expect(h.peer.starts()).toHaveLength(1);
		if (trigger === "replacement") {
			expect(h.peer.stops()).toEqual([]);
			expect(h.session.streamLiveness()).not.toBe("idle");
			return;
		}
		expect({ writes: h.peer.stops(), physical: h.peer.physical() }).toEqual({
			writes: [{ method: "stop", peer: 2 }],
			physical: "idle",
		});
		if (trigger === "operator") {
			expect(started.result).toBe("cancelled");
			expect(stopped?.result).toBe("stopped");
		} else expect(started.result).toBe("failed");
	},
);

test("closing the client after a Stop write cannot authorize another Stop", async () => {
	const h = await launch();
	const gates = h.peer.holdLegacyCleanup();
	(await h.deadline.promise)();
	const hello = await gates.hello;
	const stop = h.session.stop("operator");
	await gates.stop;
	await h.closeLaunch();
	await h.launchDone;
	await h.replace();
	hello();
	const [started, stopped] = await Promise.all([h.start, stop]);
	expect(started.result).toBe("cancelled");
	expect(stopped.result).not.toBe("stopped");
	expect(h.peer.stops()).toEqual([{ method: "stop", peer: 1 }]);
	await h.protectedSuccessor();
});

test.each([busy, cancelled] as const)(
	"failed refusal persistence preserves %s and never stops the successor",
	async (code) => {
		const h = await launch();
		const failure = new Error("refusal store unavailable");
		const write = LaunchStore.prototype.write;
		let faults = 0;
		using _fault = spyOn(LaunchStore.prototype, "write").mockImplementation(
			function (this: LaunchStore, prior, next) {
				if (this.path === h.store.path && next.engine?.stage === "refused") {
					faults++;
					throw failure;
				}
				return write.call(this, prior, next);
			},
		);
		(await h.peer.rejectStart)(code);
		const result = await h.start;
		expect(faults).toBe(1);
		expect(h.store.read()?.engine?.stage).toBe("start");
		expect(h.peer.stops()).toEqual([]);
		expect(h.peer.cancels()).toEqual([]);
		if (code === cancelled)
			expect(result).toEqual({ result: "cancelled", attemptId: "A" });
		else
			expect(result).toMatchObject({
				result: "failed",
				failure: { phase: "start-rpc", code: RPC_ERROR_NUMERIC[code] },
			});
		expect(h.warnings).toContainEqual({ error: failure });
		await h.protectedSuccessor();
	},
);

test("a refusal during the deadline hello vetoes the still unwritten Stop", async () => {
	const h = await launch();
	const gates = h.peer.holdLegacyCleanup(false);
	(await h.deadline.promise)();
	const hello = await gates.hello;
	(await h.peer.rejectStart)(busy);
	await h.peer.launchClosed;
	expect(h.peer.stops()).toEqual([]);
	hello();
	expect((await h.start).result).toBe("failed");
	expect(h.peer.stops()).toEqual([]);
	await h.protectedSuccessor();
});

test.each([false, true])(
	"deadline joins the rollback receipt, not just its claim, lost=%s",
	async (lost) => {
		const h = await launch();
		const gates = h.peer.holdLegacyCleanup();
		(await h.deadline.promise)();
		const hello = await gates.hello;
		const stop = h.session.stop("operator");
		const answer = await gates.stop;
		hello();
		answer(lost);
		const [started, stopped] = await Promise.all([h.start, stop]);
		expect(started.result).toBe("cancelled");
		expect(h.peer.stops()).toEqual([{ method: "stop", peer: 1 }]);
		if (lost) expect(stopped.result).not.toBe("stopped");
		else {
			expect(stopped.result).toBe("stopped");
			expect(
				h.peer.wire.some((r) => r.peer > 2 && r.method === "subscribe-events"),
			).toBe(true);
			expect(h.store.read()).toBeUndefined();
		}
	},
);

test.each([
	["operator", false],
	["operator", true],
	["inner failure", false],
	["fresh first", false],
	["fresh first", true],
	["later press", false],
] as const)(
	"one legacy Stop across launch and deadline cleanup: %s, reply lost=%s",
	async (order, lost) => {
		const h = await launch();
		const { peer, session } = h;
		const gates = peer.holdLegacyCleanup();
		(await h.deadline.promise)();
		const hello = await gates.hello;
		expect(peer.stops()).toEqual([]);
		const press = () => session.stop("operator");
		const first = order === "operator" ? press() : undefined;
		const fresh = order === "fresh first" || order === "later press";
		if (fresh) hello();
		if (order === "inner failure")
			(await peer.rejectStart)("cerastream.internal");
		const answer = await gates.stop;
		const expected = [{ method: "stop", peer: fresh ? 2 : 1 }];
		expect(peer.stops()).toEqual(expected);
		const stop = first ?? (fresh ? press() : undefined);
		const repeat = fresh ? press() : undefined;
		if (!fresh) {
			answer(lost);
			await peer.launchClosed;
			await h.replace();
			hello();
		} else {
			if (order !== "later press") await h.replace();
			answer(lost);
		}
		const [started, stopped, repeated] = await Promise.all([
			h.start,
			stop,
			repeat,
		]);
		if (fresh) expect(repeated).toEqual(stopped);
		if (order === "inner failure")
			expect(started).toEqual({
				result: "failed",
				attemptId: "A",
				failure: {
					attemptId: "A",
					phase: "connect",
					class: "start_timeout",
					code: "start_cleanup_timeout",
					retriable: false,
				},
			});
		else
			expect(started).toEqual({
				result: "cancelled",
				attemptId: "A",
				stopCause: "operator",
			});
		expect(peer.stops()).toEqual(expected);
		if (order === "later press") {
			expect(stopped).toEqual({ result: "stopped" });
			expect(h.store.read()).toBeUndefined();
			await h.replace();
			expect(await session.reconcile()).toBe("streaming");
			expect(await press()).toEqual({ result: "stopped" });
			expect(peer.stops()).toHaveLength(2);
			expect(peer.physical()).toBe("idle");
		} else {
			if (order !== "inner failure")
				expect(stopped).toEqual({
					result: "stop_failed",
					reason: "release_unproven",
					confirmation: "unconfirmed",
				});
			if (session.snapshot().state === "reconciling") await session.reconcile();
			await h.protectedSuccessor();
		}
	},
);
