import { expect, onTestFinished, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CerastreamClient,
	connect,
	type EventParams,
	INTERNAL_TRANSITION_WORST_CASE_BOUND_MS,
} from "@ceraui/cerastream";
import { ENGINE_STATE_RECONCILE_TIMEOUT } from "../helpers/timing-constants.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { ENGINE_STOP_REQUEST_DEADLINE_MS } from "../modules/streaming/start-lifecycle-timing.ts";
import { bindLaunchProof } from "../modules/streaming/stream-launch-guard.ts";
import { LaunchProof } from "../modules/streaming/stream-launch-proof.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import * as registry from "../modules/streaming/streaming-engine.ts";
import {
	authorityEnginePeer,
	INSTANCE_A,
	INSTANCE_B,
	releasedEnd,
	STREAM_X,
	STREAM_Y,
	vacantFacts,
} from "./helpers/authority-engine-peer.ts";
import { flushEvidence } from "./helpers/stream-engine-evidence.ts";

const live = (id: string) => ({
	state: "streaming" as const,
	vacant: false,
	stream_id: id,
	settled: true,
});
async function stage(authority = false) {
	const peer = await authorityEnginePeer({ authority });
	const dir = mkdtempSync(join(tmpdir(), "handoff-"));
	const old = process.env.CERALIVE_STREAMING_MARKER;
	const marker = join(dir, "streaming");
	process.env.CERALIVE_STREAMING_MARKER = marker;
	const boot = crypto.randomUUID();
	const proof = new LaunchProof({
		boot: () => boot,
		namespace: () => "pid:[1]/time:[2]",
		process: () => undefined,
	});
	proof.restore(() => true);
	const unbind = bindLaunchProof(proof);
	const clients: CerastreamClient[] = [];
	const closed: number[] = [];
	const detached: number[] = [];
	const statuses: string[] = [];
	const writes: boolean[] = [];
	const events: string[] = [];
	let alarm = 0;
	const timers = new Map<number, { fn: () => void; ms: number }>();
	let signal = Promise.withResolvers<void>();
	let failConnect = false;
	const alarms = new Map<
		ReturnType<typeof setTimeout>,
		{ fn: () => void; ms: number }
	>();
	const expire = (ms: number) => {
		const timer = [...alarms.values()].find((v) => v.ms === ms);
		if (!timer) throw new Error(`deadline ${ms} not installed`);
		timer.fn();
	};
	const successorSeen = Promise.withResolvers<void>();
	const waitingSnapshot = Promise.withResolvers<void>();
	const backend = new CerastreamBackend({
		scheduleTimeout: (fn, ms) => {
			const t = setTimeout(() => {}, 60000);
			t.unref();
			alarms.set(t, { fn, ms });
			if (ms === ENGINE_STATE_RECONCILE_TIMEOUT && clients.length === 2)
				waitingSnapshot.resolve();
			return t;
		},
		cancelTimeout: (t) => {
			alarms.delete(t);
			clearTimeout(t);
		},
		connect: async () => {
			if (failConnect) {
				failConnect = false;
				throw new Error("injected connect failure");
			}
			const c = await connect({
				socketPath: peer.path,
				requestTimeoutMs: 1200,
				autoReconnect: false,
			});
			const i = clients.push(c);
			const close = c.close.bind(c);
			c.close = async () => {
				closed.push(i);
				return close();
			};
			const subscribe = c.subscribeEvents.bind(c);
			c.subscribeEvents = async (...args) => {
				const [params, handler, options] = args;
				const sub = await subscribe(
					params,
					(event) => {
						handler(event);
						if (
							i === 1 &&
							event.type === "status" &&
							event.stream_id === STREAM_Y
						)
							successorSeen.resolve();
					},
					options,
				);
				const off = sub.close.bind(sub);
				sub.close = () => {
					detached.push(i);
					off();
				};
				return sub;
			};
			return c;
		},
		onEngineUnreachable: () => {},
		onSessionConnectionLost: () => {},
		onEngineStatus: (
			event: Extract<EventParams, { type: "status" }>,
			current,
		) => {
			if (!current()) return;
			statuses.push(event.stream_id ?? event.attempt_id ?? event.state);
			session.noteEngineStatus(event);
			signal.resolve();
		},
	});
	const binding = spyOn(registry, "getStreamingBackend").mockReturnValue(
		backend,
	);
	const session = createStreamSessionOrchestrator({
		...streamSessionProductionDeps,
		setLifecycleState: (state) => events.push(state),
		seedLifecycleState: () => {},
		setStreamingStatus: (v) => writes.push(v),
		getStreamingStatus: () => writes.at(-1) ?? false,
		onStreamAdopted: () => {},
		onStreamStopped: () => {},
		onStopConfirmed: () => {},
		onStopFailed: () => {},
		clearStopOutcome: () => {},
		scheduleTimeout: (fn, ms) => {
			timers.set(++alarm, { fn, ms });
			return alarm;
		},
		cancelTimeout: (id) => {
			if (typeof id === "number") timers.delete(id);
		},
	});
	onTestFinished(async () => {
		for (const t of alarms.keys()) clearTimeout(t);
		binding.mockRestore();
		unbind();
		if (old === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
		else process.env.CERALIVE_STREAMING_MARKER = old;
		await Promise.all(clients.map((c) => c.close()));
		rmSync(dir, { recursive: true, force: true });
	});
	peer.handleStop((params, reply) => {
		peer.setFacts(
			{ ...vacantFacts, last_end: releasedEnd(String(params?.attempt_id)) },
			false,
		);
		reply("released");
	});
	const pulse = async (recovering = false, index = peer.connections()) => {
		signal = Promise.withResolvers<void>();
		peer.pulse(recovering, index);
		await signal.promise;
	};
	const view = () => ({
		state: session.snapshot().state,
		liveness: session.streamLiveness(),
		held: proof.held,
		marked: existsSync(marker),
		events: [...events],
		writes: [...writes],
		statuses: [...statuses],
		open: peer.open(),
		closed: [...closed],
		detached: [...detached],
		stops: peer.stops(),
		current: backend.senderSession(),
	});
	const expireCapture = () => {
		const t = [...timers.values()].find(
			(t) => t.ms === INTERNAL_TRANSITION_WORST_CASE_BOUND_MS,
		);
		if (!t) throw new Error("no capture timer");
		t.fn();
	};
	const adopt = async (id = STREAM_X) => {
		peer.setFacts(live(id), false);
		expect(await session.reconcile()).toBe("streaming");
	};
	return {
		session,
		backend,
		peer,
		successorSeen: successorSeen.promise,
		waitingSnapshot: waitingSnapshot.promise,
		view,
		adopt,
		pulse,
		expireCapture,
		timers,
		expire,
		fail: () => {
			failConnect = true;
		},
	};
}
for (const kind of ["normal", "replacement", "deadline", "operator"] as const) {
	test(`real callback: parked ${kind}`, async () => {
		const h = await stage();
		await h.adopt();
		await h.pulse(true);
		expect(h.session.captureLiveWriteFence("settled")()).toBe(false);
		const machine = h.session.stop("sender_loss");
		await flushEvidence();
		expect(h.peer.stops()).toEqual([]);
		expect(h.timers.size).toBe(2);
		const next = kind === "normal" ? STREAM_X : STREAM_Y;
		h.peer.setFacts(live(next), false);
		const press = kind === "operator" ? h.session.stop("operator") : undefined;
		if (kind === "deadline") {
			await h.pulse(true);
			h.expireCapture();
		} else await h.pulse(false);
		const result = await machine;
		const before = h.view();
		const operator = press
			? await press
			: kind !== "normal"
				? await h.session.stop("operator")
				: undefined;
		expect(before.statuses.at(-1)).toBe(next);
		if (kind === "normal" || kind === "operator") {
			expect(before.stops).toEqual([{}]);
			expect(result.result).toBe("stopped");
		} else {
			expect(before.stops).toEqual([]);
			expect(before.marked).toBe(true);
			expect(before.writes).toEqual([true]);
			expect(result.result).toBe("stop_failed");
		}
		if (operator) expect(operator.result).toBe("stopped");
		expect(h.peer.stops()).toEqual([{}]);
	}, 4000);
}
for (const failure of ["instance", "capabilities", "connect"] as const)
	for (const successor of [false, true]) {
		test(`failed fresh negotiation: ${failure} then ${successor ? "operator" : "vacancy"}`, async () => {
			const h = await stage();
			await h.adopt();
			if (failure === "instance") h.peer.setHelloInstance(INSTANCE_B);
			if (failure === "capabilities") h.peer.rejectCaps();
			if (failure === "connect") h.fail();
			h.peer.setFacts(successor ? live(STREAM_Y) : vacantFacts, false);
			const refused = await h.session.stop("sender_loss");
			await flushEvidence();
			const before = h.view();
			await h.session.reconcileLostSession(() => true);
			const periodic = h.view();
			await h.session.reconcile();
			await flushEvidence();
			const read = h.view();
			const retry = await h.session.stop("operator");
			await flushEvidence();
			const final = h.view();
			expect(refused.result).toBe("stop_failed");
			expect(before.stops).toEqual([]);
			expect(read.stops).toEqual([]);
			expect({
				periodic: periodic.liveness,
				read: read.liveness,
				retry: retry.result,
				stops: final.stops,
				held: final.held,
			}).toEqual({
				periodic: successor ? "streaming" : "idle",
				read: successor ? "streaming" : "idle",
				retry: "stopped",
				stops: successor ? [{}] : [],
				held: false,
			});
		}, 4000);
	}
for (const suspension of ["hello", "capabilities", "operator-join"] as const) {
	test(`successor while Stop suspended at ${suspension}`, async () => {
		const h = await stage();
		await h.adopt();
		const gate =
			suspension === "hello" ? h.peer.holdNextHello() : h.peer.holdCaps();
		const stopping = h.session.stop("sender_loss");
		await gate.seen;
		h.peer.setFacts(live(STREAM_Y), false);
		h.peer.pulse(false, 1);
		const join =
			suspension === "operator-join" ? h.session.stop("operator") : undefined;
		gate.release();
		const result = await stopping;
		const operator = await join;
		const settled = h.view();
		expect(settled.stops).toEqual(join ? [{}] : []);
		expect(result.result).toBe(join ? "stopped" : "stop_failed");
		if (join) expect(operator?.result).toBe("stopped");
		else expect(settled.held).toBe(true);
	}, 4000);
}
for (const mode of [
	"same",
	"successor",
	"authority",
	"vacancy",
	"failed",
	"concurrent",
	"cancelled",
] as const) {
	test(`adoption ownership: ${mode}`, async () => {
		const h = await stage(mode === "authority");
		await h.adopt();
		const next = mode === "successor" ? STREAM_Y : STREAM_X;
		if (mode === "vacancy") {
			h.peer.setFacts(vacantFacts, false);
			expect(await h.session.reconcile()).toBe("idle");
			const cut = h.view();
			expect(cut.closed).toContain(1);
			expect(cut.detached).toContain(1);
			h.peer.pulse(false, 1);
			await Promise.all([h.peer.closed(1), h.peer.closed(2)]);
			expect(h.peer.open()).toEqual([]);
			expect(h.view().statuses).toEqual(cut.statuses);
			return;
		}
		if (mode === "failed") {
			h.peer.rejectCaps();
			await h.session.reconcile();
		} else if (mode === "concurrent" || mode === "cancelled") {
			let current = true;
			const gate = h.peer.holdCaps();
			const stale = h.session.reconcile(() => current);
			await gate.seen;
			current = false;
			if (mode === "concurrent") await h.adopt();
			gate.release();
			await stale;
		} else {
			await h.adopt(next);
			await h.adopt(next);
		}
		const control = mode === "failed" || mode === "cancelled";
		const active = control ? 1 : 3;
		const first = h.view();
		if (!control) h.peer.pulse(false, 1);
		await h.pulse(false, active);
		const cut = h.view();
		expect(cut.statuses).toEqual([...first.statuses, next]);
		expect(cut.current?.id).toBe(next);
		expect(cut.stops).toEqual([]);
		if (control) {
			expect(cut.closed).toEqual([2]);
			expect(cut.detached).toEqual([]);
		} else {
			expect([...cut.closed].sort()).toEqual([1, 2]);
			expect(cut.detached).toEqual(mode === "concurrent" ? [1] : [1, 2]);
		}
		// The client closes synchronously but the peer consumes EOF separately.
		await Promise.all(cut.closed.map((index) => h.peer.closed(index)));
		expect(h.peer.open()).toEqual([active]);
	}, 4000);
}
for (const where of ["connect", "capabilities"] as const) {
	test(`deadline while acquiring ${where} never writes or leaves an acquired socket`, async () => {
		const h = await stage();
		await h.adopt();
		const gate =
			where === "connect" ? h.peer.holdNextHello() : h.peer.holdCaps();
		const flight = h.session.stop("sender_loss");
		await gate.seen;
		h.expire(ENGINE_STOP_REQUEST_DEADLINE_MS);
		const verdict = await flight;
		const before = h.view();
		gate.release();
		await h.peer.closed(2);
		const after = h.view();
		expect(verdict.result).toBe("stop_failed");
		expect(after.stops).toEqual([]);
		expect(after.held).toBe(true);
		expect(after.closed).toContain(2);
		if (where === "capabilities") expect(before.closed).toContain(2);
	}, 4000);
}
test("cancelled provisional negotiation cannot promote the current legacy session to authority", async () => {
	const h = await stage();
	await h.adopt();
	expect(h.backend.authorityPeer()).toBe(false);
	h.peer.changeAuthority(true);
	h.peer.setHelloInstance(INSTANCE_B);
	const gate = h.peer.holdOrdinarySnapshots();
	const seen = h.peer.nextOrdinarySnapshot();
	let owns = true;
	const request = h.session.reconcile(() => owns);
	await seen;
	await h.waitingSnapshot;
	owns = false;
	gate();
	h.expire(ENGINE_STATE_RECONCILE_TIMEOUT);
	await request;
	const after = h.view();
	expect(after.closed).toEqual([2]);
	expect(after.current?.instance).toBe(INSTANCE_A);
	expect(h.backend.authorityPeer()).toBe(false);
}, 4000);
test("current subscription remains useful after cancelled late hello", async () => {
	const h = await stage();
	await h.adopt();
	const gate = h.peer.holdNextHello();
	let owns = true;
	const request = h.session.reconcile(() => owns);
	await gate.seen;
	owns = false;
	gate.release();
	await request;
	await h.pulse(false, 1);
	const after = h.view();
	expect(after.closed).toEqual([2]);
	expect(after.statuses).toEqual([STREAM_X, STREAM_X]);
	expect(after.stops).toEqual([]);
}, 4000);
test("parked sender_loss loses authority on session retirement", async () => {
	const h = await stage();
	await h.adopt();
	await h.pulse(true);
	const pending = h.session.stop("sender_loss");
	await flushEvidence();
	expect(h.timers.size).toBe(2);
	h.peer.setFacts(live(STREAM_Y), false);
	await h.session.retireLostSession();
	const verdict = await pending;
	expect(verdict.result).toBe("stop_failed");
	const cut = h.view();
	expect(cut.stops).toEqual([]);
	expect(cut.held).toBe(true);
}, 4000);
test("parked sender_loss is cancelled by a newer live observation", async () => {
	const h = await stage();
	await h.adopt();
	await h.pulse(true);
	const pending = h.session.stop("sender_loss");
	await flushEvidence();
	expect(h.timers.size).toBe(2);
	await h.adopt(STREAM_Y);
	const verdict = await pending;
	const cut = h.view();
	expect(cut.stops).toEqual([]);
	expect(cut.held).toBe(true);
	expect(verdict.result).toBe("stop_failed");
}, 4000);
test("authority successor is never stopped on release of an obsolete capture ticket", async () => {
	const h = await stage(true);
	await h.adopt();
	await h.pulse(true);
	const pending = h.session.stop("sender_loss");
	await flushEvidence();
	expect(h.timers.size).toBe(2);
	h.peer.setFacts(live(STREAM_Y), false);
	await h.pulse(false);
	const verdict = await pending;
	const cut = h.view();
	expect(cut.stops).toEqual([]);
	expect(cut.held).toBe(true);
	expect(verdict.result).toBe("stop_failed");
}, 4000);
test("operator press after failed negotiation with no manual read", async () => {
	const h = await stage();
	await h.adopt();
	h.peer.rejectCaps();
	h.peer.setFacts(live(STREAM_Y), false);
	const machine = await h.session.stop("sender_loss");
	const first = h.view();
	expect(machine.result).toBe("stop_failed");
	const result = await h.session.stop("operator");
	const after = h.view();
	expect(first.stops).toEqual([]);
	expect(after.stops).toEqual([{}]);
	expect(result.result).toBe("stopped");
}, 4000);
test("same-stream ordinary adoption does not change current Stop ownership on negotiated successor", async () => {
	const h = await stage();
	await h.adopt();
	const gate = h.peer.holdCaps();
	let owns = true;
	const request = h.session.reconcile(() => owns);
	await gate.seen;
	owns = false;
	const result = await h.session.stop("operator");
	gate.release();
	await request;
	const after = h.view();
	expect(after.stops).toEqual([{}]);
	expect(result.result).toBe("stopped");
	expect(after.held).toBe(false);
	expect(after.closed).toContain(2);
}, 4000);

for (const authority of [false, true])
	for (const change of [
		"capture",
		"successor",
		"instance",
		"unknown",
		"same",
	] as const) {
		test(`fresh ${authority ? "targeted" : "ordinary"} Stop checks ${change} before writing`, async () => {
			const h = await stage(authority);
			await h.adopt();
			const gate = h.peer.holdNextHello();
			const work = h.session.stop("sender_loss");
			await gate.seen;
			if (change === "instance") h.peer.setHelloInstance(INSTANCE_B);
			if (change === "capture")
				h.peer.setFacts(
					{ ...live(STREAM_X), capture_transition_active: true },
					false,
				);
			if (change === "unknown")
				h.peer.setFacts(
					{ state: "starting", vacant: false, stream_id: STREAM_X },
					false,
				);
			if (change === "successor") h.peer.setFacts(live(STREAM_Y), false);
			gate.release();
			const answer = await work;
			const expected = authority
				? { attempt_id: STREAM_X, cause: "client" }
				: {};
			expect(h.peer.stops()).toEqual(change === "same" ? [expected] : []);
			expect(answer.result).toBe(change === "same" ? "stopped" : "stop_failed");
			if (change !== "same") expect(h.view().marked).toBe(true);
		}, 4000);
	}

for (const authority of [false, true])
	test(`intermediate successor invalidates pending sender_loss (authority=${authority})`, async () => {
		const h = await stage(authority);
		await h.adopt();
		const gate = h.peer.holdNextHello();
		const work = h.session.stop("sender_loss");
		await gate.seen;
		h.peer.setFacts(live(STREAM_Y), false);
		h.peer.pulse(false, 1);
		if (!h.view().detached.includes(1)) await h.successorSeen;
		h.peer.setFacts(live(STREAM_X), false);
		gate.release();
		const result = await work;
		expect(h.peer.stops()).toEqual([]);
		expect(result.result).toBe("stop_failed");
		expect(h.view().marked).toBe(true);
	}, 4000);
