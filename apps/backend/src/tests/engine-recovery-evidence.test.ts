import { expect, onTestFinished, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CerastreamConnectionError,
	connect,
	EVENT_TOPICS,
	type EventParams,
	rpcRequestSchema,
	SCHEMA_VERSION,
	subscribeEventsParamsSchema,
} from "@ceraui/cerastream";
import {
	bufferingFrame,
	evidenceHarness,
} from "./helpers/stream-engine-evidence.ts";

const stream = crypto.randomUUID();
const features = [
	"attempt-scoped-start",
	"lifecycle-authority",
	"status-snapshot",
	"live-program-output",
	"change-receipt",
];
const cut = {
	type: "switch",
	mode: "manual",
	active_input: "B",
	seq: 1,
} as const;
const heartbeat = (active_input: string, seq: number, attempt_id = stream) =>
	({
		type: "status",
		state: "streaming",
		streaming: true,
		attempt_id,
		seq,
		active_input,
		active_encode: {
			active_input,
			codec: "h264",
			resolution: "1920x1080",
			framerate: 30,
			pipeline_playing: true,
			passthrough: false,
		},
	}) as const;

const snapshot = {
	type: "status",
	seq: 1,
	state: "streaming",
	streaming: true,
	vacant: false,
	snapshot: true,
	stream_id: stream,
} as const;

async function adoptWire(...batch: EventParams[]) {
	const dir = await mkdtemp(join(tmpdir(), "cut-"));
	const socketPath = join(dir, "engine.sock");
	const peer = evidenceHarness();
	const fake = await peer.connect();
	const caps = { ...(await fake.getCapabilities()), features };
	const subscribed =
		Promise.withResolvers<(...events: EventParams[]) => void>();
	const server = Bun.listen<string>({
		unix: socketPath,
		socket: {
			open(socket) {
				socket.data = "";
			},
			data(socket, bytes) {
				const lines = (socket.data + bytes.toString()).split("\n");
				socket.data = lines.pop() ?? "";
				const send = (body: object) =>
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", ...body })}\n`);
				for (const line of lines) {
					const { method, id, params } = rpcRequestSchema.parse(
						JSON.parse(line),
					);
					if (method === "hello")
						send({
							id,
							result: {
								...fake.hello,
								schema_version: SCHEMA_VERSION,
								instance_id: crypto.randomUUID(),
							},
						});
					else if (method === "get-capabilities") send({ id, result: caps });
					else if (method === "subscribe-events") {
						const { topics } = subscribeEventsParamsSchema.parse(params);
						send({ id, result: { subscribed: topics ?? EVENT_TOPICS } });
						subscribed.resolve((...events) =>
							socket.write(
								`${events
									.map((params) =>
										JSON.stringify({ jsonrpc: "2.0", method: "event", params }),
									)
									.join("\n")}\n`,
							),
						);
					}
				}
			},
		},
	});
	onTestFinished(async () => {
		peer.dispose();
		server.stop(true);
		await rm(dir, { recursive: true, force: true });
	});
	const client = await connect({ socketPath });
	const h = evidenceHarness(true, { connectPeer: async () => client });
	onTestFinished(async () => {
		h.dispose();
		await client.close();
	});
	const adoption = h.session.reconcile();
	const emit = await subscribed.promise;
	emit(...batch);
	expect(await adoption).toBe("streaming");
	const deliver = async (event: EventParams) => {
		emit(event);
		// The next reply on this socket follows the event even if filtered.
		await client.getCapabilities();
	};
	const instance = client.hello.instance_id;
	if (!instance) throw new Error("Missing engine instance");
	return { backend: h.backend, deliver, instance };
}

test("adoption receives another writer's video Switch through the real client filter", async () => {
	const { backend, deliver } = await adoptWire({
		...heartbeat("A", 1),
		snapshot: true,
		stream_id: stream,
	});
	await deliver(heartbeat("A", 2));
	expect(backend.liveProgram()?.encode?.active_input).toBe("A");
	await deliver(cut);
	expect(backend.liveProgram()?.encode).toBeUndefined();
	expect(backend.getTelemetry()?.active_encode).toBeUndefined();
	await deliver(heartbeat("B", 3, crypto.randomUUID()));
	expect(backend.liveProgram()?.encode).toBeUndefined();
	await deliver(heartbeat("A", 4));
	expect(backend.liveProgram()?.encode).toBeUndefined();
	await deliver(heartbeat("B", 5));
	expect(backend.liveProgram()?.encode?.active_input).toBe("B");
	expect(backend.getTelemetry()?.active_encode).toMatchObject({
		active_input: "B",
	});
});

const cover = {
	...heartbeat("A", 3),
	active_encode: {
		...heartbeat("A", 3).active_encode,
		input_codec: "mjpeg",
		capture: {
			state: "degraded",
			live_inputs: ["A"],
			degraded_inputs: [{ input_id: "B" }],
			failover_rate_policy: "retime",
		},
	},
};

test.each([false, true])(
	"one read binds the snapshot and uses the newer attempt heartbeat (cut=%s)",
	async (switched) => {
		const input = switched ? "B" : "A";
		const { backend, instance, deliver } = await adoptWire(
			snapshot,
			...(switched ? [cut] : []),
			heartbeat(input, 2),
		);
		expect(backend.stopTarget()?.id).toBe(stream);
		const attempt = crypto.randomUUID();
		expect(backend.changeReceiptKey(attempt)).toEqual({
			instance_id: instance,
			stream_id: stream,
			attempt_id: attempt,
		});
		expect(backend.liveProgram()?.encode?.active_input).toBe(input);
		await deliver(heartbeat(input, 3));
		expect(backend.liveProgram()?.encode?.active_input).toBe(input);
	},
);

const foreign = crypto.randomUUID();
const bare = {
	type: "status",
	state: "streaming",
	streaming: true,
	seq: 2,
} as const;
const unbound: [string, EventParams[]][] = [
	["attempt alone", [heartbeat("A", 2)]],
	["foreign attempt", [snapshot, heartbeat("A", 2, foreign)]],
	[
		"conflicting snapshot",
		[{ ...snapshot, attempt_id: foreign }, heartbeat("A", 2)],
	],
	["vacant snapshot", [{ ...snapshot, vacant: true }, heartbeat("A", 2)]],
	["stale heartbeat", [snapshot, heartbeat("A", 1)]],
	["empty status", [snapshot, bare]],
	["intervening empty status", [snapshot, bare, heartbeat("A", 3)]],
	[
		"intervening foreign attempt",
		[snapshot, heartbeat("A", 2, foreign), heartbeat("A", 3)],
	],
	[
		"intervening idle",
		[
			snapshot,
			{ ...bare, state: "idle", streaming: false, vacant: true },
			heartbeat("A", 3),
		],
	],
	[
		"conflicting final identifiers",
		[snapshot, { ...heartbeat("A", 2, foreign), stream_id: stream }],
	],
];
test.each(unbound)("no adoption binding from %s", async (_, batch) => {
	const { backend, deliver } = await adoptWire(...batch);
	expect(backend.stopTarget()).toBeUndefined();
	expect(backend.changeReceiptKey(crypto.randomUUID())).toBeUndefined();
	expect(backend.liveProgram()?.encode).toBeUndefined();
	await deliver(heartbeat("A", 4));
	expect(backend.liveProgram()?.encode).toBeUndefined();
});

test("a producing cover supersedes a lost target before its first heartbeat", async () => {
	const { backend, deliver } = await adoptWire(snapshot);
	await deliver(heartbeat("A", 2));
	await deliver(cut);
	for (const frame of [
		{ ...cover, seq: 2 },
		{ ...cover, seq: 3, attempt_id: crypto.randomUUID() },
		{ ...cover, seq: 4, active_input: "B" },
		{ ...cover, seq: 5, snapshot: true },
		{ ...cover, seq: 6, capture_transition_active: true },
		{
			...cover,
			seq: 7,
			active_encode: { ...cover.active_encode, passthrough: true },
		},
		{
			...cover,
			seq: 8,
			active_encode: { ...cover.active_encode, pipeline_playing: false },
		},
	]) {
		await deliver(frame);
		expect(backend.liveProgram()?.encode).toBeUndefined();
		expect(backend.getTelemetry()?.active_encode).toBeUndefined();
	}
	let seq = 8;
	for (const patch of [
		{ state: "standby" },
		{ live_inputs: [] },
		{ live_inputs: ["A", "B"] },
		{ degraded_inputs: [{ input_id: "C" }] },
		{ degraded_inputs: [{ input_id: "A" }, { input_id: "B" }] },
		{ transition: { kind: "adapt", since_ms: 1 } },
	]) {
		await deliver({
			...cover,
			seq: ++seq,
			active_encode: {
				...cover.active_encode,
				capture: { ...cover.active_encode.capture, ...patch },
			},
		});
		expect(backend.liveProgram()?.encode).toBeUndefined();
		expect(backend.getTelemetry()?.active_encode).toBeUndefined();
	}
	await deliver({ ...cover, seq: ++seq });
	expect(backend.liveProgram()?.encode).toEqual(cover.active_encode);
	expect(backend.getTelemetry()?.active_encode).toMatchObject({
		active_input: "A",
	});
});

test("a successful local reply cannot pin an already lost camera", async () => {
	const { backend, emit, reply } = await programSession(false);
	const pending = backend.switchInput({ input_id: "B", mode: "manual" });
	emit(cover);
	expect(backend.liveProgram()?.encode).toBeUndefined();
	reply.resolve(cut);
	await pending;
	expect(backend.liveProgram()?.encode).toBeUndefined();
	emit({ ...cover, seq: 4 });
	expect(backend.liveProgram()?.encode).toEqual(cover.active_encode);
});

async function programSession(adopt: boolean, cutDuringAdoption = false) {
	const peer = evidenceHarness(adopt, {
		instanceId: crypto.randomUUID(),
		schemaVersion: SCHEMA_VERSION,
	});
	const reply = Promise.withResolvers<typeof cut>();
	const h = evidenceHarness(adopt, {
		connectPeer: async () => {
			const client = await peer.connect();
			return {
				...client,
				getCapabilities: async () => ({
					...(await client.getCapabilities()),
					features,
				}),
				prepareStart: async (beforeWrite) => {
					beforeWrite?.(undefined);
					return { attempt_id: stream, expires_in_ms: 30000 };
				},
				switchInput: () => reply.promise,
			};
		},
	});
	onTestFinished(() => {
		reply.resolve(cut);
		h.dispose();
		peer.dispose();
	});
	const ready = adopt ? h.session.reconcile() : h.start();
	await peer.firstSubscription;
	const client = peer.clients[0];
	if (!client) throw new Error("Expected a subscribed engine");
	if (adopt) {
		client.emit({
			...heartbeat("A", 1),
			stream_id: stream,
			snapshot: !cutDuringAdoption,
		});
		if (cutDuringAdoption) client.emit(cut);
	}
	if (adopt) expect(await ready).toBe("streaming");
	else expect(await ready).toMatchObject({ result: "started" });
	if (!cutDuringAdoption) {
		client.emit(heartbeat("A", 2));
		expect(h.backend.liveProgram()?.encode?.active_input).toBe("A");
	}
	return { backend: h.backend, emit: client.emit, reply };
}

test("fresh Start hears external video cuts but audio switches keep video evidence", async () => {
	const { backend, emit } = await programSession(false);
	emit({ ...cut, media_class: "audio", active_input: "mic" });
	expect(backend.liveProgram()?.encode?.active_input).toBe("A");
	emit(cut);
	expect(backend.liveProgram()?.encode).toBeUndefined();
	expect(backend.getTelemetry()?.active_encode).toBeUndefined();
	emit(heartbeat("B", 3));
	expect(backend.liveProgram()?.encode?.active_input).toBe("B");
});

test.each([true, false])(
	"a pre-reply heartbeat cannot authorize a local cut (adopted=%s)",
	async (adopt) => {
		const { backend, emit, reply } = await programSession(adopt);
		const pending = backend.switchInput({ input_id: "B", mode: "manual" });
		const atDispatch = backend.liveProgram()?.encode;
		emit(heartbeat("A", 3));
		const during = backend.liveProgram()?.encode;
		reply.resolve(cut);
		await pending;
		expect([atDispatch, during, backend.liveProgram()?.encode]).toEqual([
			undefined,
			undefined,
			undefined,
		]);
		expect(backend.getTelemetry()?.active_encode).toBeUndefined();
		emit(heartbeat("B", 4));
		expect(backend.liveProgram()?.encode?.active_input).toBe("B");
	},
);

test("a later external cut wins over a pending local reply", async () => {
	const { backend, emit, reply } = await programSession(true);
	const pending = backend.switchInput({ input_id: "B", mode: "manual" });
	emit(cut);
	emit({ ...cut, active_input: "C", seq: 2 });
	emit(heartbeat("B", 3));
	reply.resolve(cut);
	await pending;
	expect(backend.liveProgram()?.encode).toBeUndefined();
	emit(heartbeat("C", 4));
	expect(backend.liveProgram()?.encode?.active_input).toBe("C");
});

test("Switch following the adoption status in the same read revokes it", async () => {
	const { backend, emit } = await programSession(true, true);
	expect(backend.liveProgram()?.encode).toBeUndefined();
	emit(heartbeat("B", 2));
	expect(backend.liveProgram()?.encode?.active_input).toBe("B");
});

test("buffering frames keep the program and audio mode of the last full status", async () => {
	const { backend, deliver } = await adoptWire({
		...heartbeat("A", 84),
		snapshot: true,
		stream_id: stream,
	});
	await deliver({ ...heartbeat("A", 85), audio_launch: "single" });
	const proof = () => ({
		encode: backend.liveProgram()?.encode,
		audioOff: backend.getAudioOffActive(),
	});
	const proven = proof();
	expect(proven).toMatchObject({
		encode: { active_input: "A" },
		audioOff: false,
	});
	for (const frame of [
		bufferingFrame(stream, 86, true),
		bufferingFrame(stream, 87, false),
	]) {
		await deliver(frame);
		expect(proof()).toEqual(proven);
	}
});

test("repeated buffering frames never renew the five second limit", async () => {
	const { backend, emit } = await programSession(false);
	let now = Math.ceil(performance.now());
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	onTestFinished(() => {
		clock.mockRestore();
	});
	emit(heartbeat("A", 3));
	for (let second = 1; second <= 5; second++) {
		now += 1000;
		emit(bufferingFrame(stream, 3 + second, true));
		expect(backend.liveProgram()?.encode?.active_input).toBe("A");
	}
	now += 1;
	emit(bufferingFrame(stream, 9, true));
	expect(backend.liveProgram()?.encode).toBeUndefined();
	emit(heartbeat("A", 10));
	expect(backend.liveProgram()?.encode?.active_input).toBe("A");
});

const edge = bufferingFrame(stream, 3, true);
const endings: [string, EventParams][] = [
	["a Switch", cut],
	[
		"a finished change",
		{ type: "config-change", seq: 1, attempt_id: "other", phase: "applied" },
	],
	[
		"a Stop",
		{
			type: "status",
			seq: 3,
			state: "stopping",
			streaming: false,
			stream_id: stream,
			vacant: false,
		},
	],
	["another stream", { ...edge, attempt_id: foreign }],
	["an unnamed stream", { ...bare, seq: 3 }],
	["conflicting identifiers", { ...edge, stream_id: foreign }],
	["another camera", { ...edge, active_input: "B" }],
	["a snapshot", { ...edge, snapshot: true }],
	["a capture transition", { ...edge, capture_transition_active: true }],
	["a repeated sequence", { ...edge, seq: 2 }],
	[
		"a stopped pipeline",
		{
			...heartbeat("A", 3),
			active_encode: {
				...heartbeat("A", 3).active_encode,
				pipeline_playing: false,
			},
		},
	],
];
test.each(endings)(
	"%s ends the program and buffering cannot bring it back",
	async (_, ending) => {
		const { backend, emit } = await programSession(true);
		emit(ending);
		expect(backend.liveProgram()?.encode).toBeUndefined();
		emit(bufferingFrame(stream, 4, false));
		expect(backend.liveProgram()?.encode).toBeUndefined();
	},
);

const applied = {
	type: "config-change",
	seq: 1,
	attempt_id: "another writer",
	phase: "applied",
} as const;
const sameRead: [string, EventParams[], string | undefined, string][] = [
	[
		"a change after a full status",
		[heartbeat("A", 2), applied],
		undefined,
		"A",
	],
	["a change before a full status", [applied, heartbeat("A", 2)], "A", "A"],
	["a Switch after a full status", [heartbeat("A", 2), cut], undefined, "B"],
	[
		"a change after a confirmed Switch",
		[heartbeat("A", 2), cut, heartbeat("B", 3), applied],
		undefined,
		"B",
	],
	[
		"a change and then buffering",
		[heartbeat("A", 2), applied, edge],
		undefined,
		"A",
	],
	[
		"a stopped pipeline and then buffering",
		[
			heartbeat("A", 2),
			{
				...heartbeat("A", 3),
				active_encode: {
					...heartbeat("A", 3).active_encode,
					pipeline_playing: false,
				},
			},
			{ ...edge, seq: 4 },
		],
		undefined,
		"A",
	],
	[
		"a capture transition and then buffering",
		[
			heartbeat("A", 2),
			{ ...edge, capture_transition_active: true },
			{ ...edge, seq: 4 },
		],
		undefined,
		"A",
	],
	["buffering after a full status", [heartbeat("A", 2), edge], "A", "A"],
];
test.each(sameRead)(
	"taking over a stream applies %s in the order received",
	async (_, events, proven, next) => {
		const { backend, deliver } = await adoptWire(snapshot, ...events);
		const program = () => {
			const live = backend.liveProgram();
			return {
				camera: live?.encode?.active_input,
				editable: live?.sessionId !== undefined,
			};
		};
		const expected = { camera: proven, editable: proven !== undefined };
		expect(program()).toEqual(expected);
		await deliver({ ...edge, seq: 8 });
		expect(program()).toEqual(expected);
		await deliver(heartbeat(next, 9));
		expect(program()).toEqual({ camera: next, editable: true });
	},
);

test("a stream that replaced another in the take-over read owes it nothing", async () => {
	const next = crypto.randomUUID();
	const { backend, deliver } = await adoptWire(
		snapshot,
		heartbeat("A", 2),
		cut,
		{ ...heartbeat("A", 3, next), stream_id: next, vacant: false },
	);
	expect(backend.stopTarget()?.id).toBe(next);
	expect(backend.liveProgram()?.encode?.active_input).toBe("A");
	await deliver(bufferingFrame(next, 4, true));
	expect(backend.liveProgram()?.encode?.active_input).toBe("A");
});

test("a connection lost in the take-over read keeps no profile owner", async () => {
	const h = evidenceHarness(true);
	onTestFinished(h.dispose);
	const adoption = h.session.reconcile();
	await h.firstSubscription;
	const engine = h.clients[0];
	if (!engine) throw new Error("Expected a subscribed engine");
	engine.emit(heartbeat("A", 1));
	engine.disconnect(new CerastreamConnectionError("lost", undefined, "lost"));
	await adoption;
	expect(h.backend.captureProfileOwner(false)()).toBe(false);
});

test("an unnamed stream cannot pass its audio mode to a later unnamed frame", async () => {
	const h = evidenceHarness(true);
	onTestFinished(h.dispose);
	const adoption = h.session.reconcile();
	await h.firstSubscription;
	const engine = h.clients[0];
	if (!engine) throw new Error("Expected a subscribed engine");
	engine.emit({ ...bare, audio_launch: "single" });
	expect(await adoption).toBe("streaming");
	expect(h.backend.getAudioOffActive()).toBe(false);
	engine.emit({ ...bare, seq: 3 });
	expect(h.backend.getAudioOffActive()).toBeUndefined();
});

test("a new subscription cannot borrow the program an old one proved", async () => {
	const { backend } = await programSession(true);
	let subscribed = true;
	backend.handleEvent(heartbeat("A", 3), () => subscribed);
	expect(backend.liveProgram()?.encode?.active_input).toBe("A");
	subscribed = false;
	backend.handleEvent(bufferingFrame(stream, 4, true));
	expect(backend.liveProgram()?.encode).toBeUndefined();
});

test.each(["starting", "streaming"] as const)(
	"a reconnect does not admit Start after Idle followed by %s",
	async (state) => {
		const h = evidenceHarness(true);
		try {
			const observation = h.session.reconcile();
			await h.firstSubscription;
			const probe = h.clients[0];
			if (probe === undefined) throw new Error("Expected a status subscriber");

			probe.emit({ type: "status", seq: 1, state: "idle", streaming: false });
			probe.emit({
				type: "status",
				seq: 2,
				state,
				streaming: state === "streaming",
				...(state === "streaming" ? { active_input: "fresh-camera" } : {}),
			});

			expect(await observation).toBe(
				state === "starting" ? "reconciling" : "streaming",
			);
			expect(h.session.streamLiveness()).toBe(
				state === "starting" ? "unknown" : "streaming",
			);
			if (state === "streaming") {
				expect(h.backend.getTelemetry()?.active_input).toBe("fresh-camera");
				expect(await h.start()).toMatchObject({ result: "busy" });
			}
			expect(h.view().marked).toBe(true);
			expect(probe.calls).not.toContain("stop");
		} finally {
			h.dispose();
		}
	},
);

test("operator Stop supersedes an already subscribed recovery observer", async () => {
	const h = evidenceHarness(true);
	const release = Promise.withResolvers<void>();
	try {
		h.holdSubscribe(release.promise);
		const observation = h.session.reconcile();
		await h.firstSubscription;
		const probe = h.clients[0];
		if (probe === undefined) throw new Error("Expected a status subscriber");

		expect(await h.session.stop("operator")).toEqual({ result: "stopped" });
		probe.emit({ type: "status", seq: 1, state: "streaming", streaming: true });
		release.resolve();
		await observation;

		expect(h.session.streamLiveness()).toBe("idle");
		expect(probe.calls).toContain("close");
		expect(
			h.clients.flatMap(({ calls }) => calls).filter((call) => call === "stop"),
		).toHaveLength(1);
	} finally {
		release.resolve();
		h.dispose();
	}
});
