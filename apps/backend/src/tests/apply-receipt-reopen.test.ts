import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CAPTURE_SELECTION_CLEAR_FEATURE,
	CHANGE_RECEIPT_CAPACITY,
	type ChangeReceipt,
	connect,
	type RpcErrorCode,
} from "@ceraui/cerastream";
import {
	authorityEnginePeer,
	INSTANCE_A,
	INSTANCE_B,
	releasedEnd,
	STREAM_X,
	STREAM_Y,
	vacantFacts,
} from "./helpers/authority-engine-peer.ts";

// Budget for cold Bun imports as well as the receipt and restart assertions.
setDefaultTimeout(15_000);

async function fixture(
	receipts = true,
	camera: {
		captureTargets?: readonly string[];
		features?: readonly string[];
		onSwitch?: (reply: () => void) => void;
	} = {},
) {
	const engine = await authorityEnginePeer({ receipts, ...camera });
	const cwd = await mkdtemp(join(tmpdir(), "apply-reopen-"));
	await writeFile(
		join(cwd, "setup.json"),
		JSON.stringify({ hw: "n100", cerastream_socket: engine.path }),
	);
	await writeFile(
		join(cwd, "config.json"),
		JSON.stringify({ resolution: "1080p", framerate: 30, pipeline: "test" }),
	);
	onTestFinished(() => rm(cwd, { recursive: true, force: true }));
	const readState = async (name: string) =>
		JSON.parse(await readFile(join(cwd, name), "utf8"));
	const open = (mode: string, after = "", onNext?: (data: unknown) => void) => {
		const answer = Promise.withResolvers<unknown>();
		let answered = false;
		const child = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, "fixtures", "apply-receipt-child.ts"),
				mode,
				after,
			],
			{
				cwd,
				env: {
					...process.env,
					CERALIVE_EVENTS_DIR: join(cwd, "events"),
					CERALIVE_STREAMING_MARKER: join(cwd, "streaming"),
				},
				stdin: "ignore",
				stdout: "ignore",
				stderr: "inherit",
				ipc(data) {
					if (answered) onNext?.(data);
					else {
						answered = true;
						answer.resolve(data);
					}
				},
			},
		);
		const message =
			mode === "pre-send" || mode === "handoff"
				? child.exited
				: Promise.race([
						answer.promise,
						child.exited.then((code) => {
							throw new Error(`receipt child exited before answering: ${code}`);
						}),
					]);
		onTestFinished(async () => {
			if (child.exitCode === null) child.kill("SIGKILL");
			await child.exited;
		});
		return { child, message };
	};
	const cut = async (
		cause: "profile" | "operator",
		terminal: ChangeReceipt | undefined,
	) => {
		let requested: Record<string, unknown> | undefined;
		engine.handleChange((params) => {
			requested = params;
			// Install before Stop, but deliver neither the reply nor the bus terminal.
			if (
				terminal?.status === "pending" ||
				(terminal?.status === "settled" && terminal.phase === "applied")
			)
				engine.keepVerdict(params, terminal);
		});
		engine.handleStop((_params, reply) => {
			if (
				terminal?.status === "settled" &&
				terminal.phase === "rollback_failed"
			)
				engine.keepVerdict(requested, terminal);
			reply("retiring");
			engine.setFacts({
				state: "stopping",
				stream_id: STREAM_X,
				vacant: false,
			});
			engine.setFacts({
				...vacantFacts,
				last_end: {
					...releasedEnd(STREAM_X),
					cause: cause === "profile" ? "reconfigure" : "operator",
				},
			});
		});
		const change = engine.nextChange();
		const first = open(cause);
		await Promise.race([change, first.message]);
		first.child.send("stop");
		expect(await first.message).toEqual({
			result: { result: "stopped" },
			state: "idle",
		});
		expect((await readState("config.json")).resolution).toBe("1080p");
		first.child.kill("SIGKILL");
		expect(await first.child.exited).toBe(137);
		engine.useNextStream(STREAM_Y);
	};
	const releaseOnStop = (onReleased?: () => void) =>
		engine.handleStop((_params, reply) => {
			reply("retiring");
			engine.setFacts({
				...vacantFacts,
				last_end: { ...releasedEnd(STREAM_X), cause: "operator" },
			});
			engine.useNextStream(STREAM_Y);
			onReleased?.();
		});
	const seedConfig = (config: object) =>
		writeFile(join(cwd, "config.json"), JSON.stringify(config));
	return { engine, open, cut, readState, releaseOnStop, seedConfig };
}

test.each(["restore", "operator Stop"] as const)(
	"engine outage with an unresolved Live Apply: %s before receipt retirement",
	async (intent) => {
		const app = await fixture();
		app.engine.handleChange(() => {});
		const dispatched = app.engine.nextChange();
		const stopping = Promise.withResolvers<unknown>();
		const { child, message } = app.open("engine-outage", "", stopping.resolve);
		await Promise.race([dispatched, message]);
		expect(app.engine.changes().map(({ params }) => params?.receipt)).toEqual([
			true,
		]);
		const restart = await app.engine.disconnect();
		expect(await message).toMatchObject({
			apply: { configChange: { result: "rollback_failed" } },
			down: "unknown",
			unresolved: true,
		});
		expect(app.engine.starts()).toHaveLength(1);
		if (intent === "operator Stop") {
			child.send("stop");
			expect(await stopping.promise).toEqual({ stopped: true });
		}
		app.engine.useNextStream(STREAM_Y);
		await restart(INSTANCE_B);
		child.send("restart");
		expect(await child.exited).toBe(0);
		expect(await app.readState("outage.json")).toMatchObject({
			verdict: "retired_unconfirmed",
			restore: { result: intent === "restore" ? "recovered" : "blocked" },
		});
		expect(app.engine.starts().map(({ params }) => params?.resolution)).toEqual(
			intent === "restore" ? ["1920x1080", "1920x1080"] : ["1920x1080"],
		);
		expect(app.engine.changes()).toHaveLength(1);
		await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
			code: "ENOENT",
		});
	},
);

test.each(["profile", "operator"] as const)(
	"recovers a withheld installed Apply after %s Stop and CeraUI SIGKILL",
	async (cause) => {
		const app = await fixture();
		await app.cut(cause, { status: "settled", phase: "applied" });
		const armed = cause === "profile";
		const acknowledged = app.engine.nextReceiptAck();
		const reopened = await app.open("reopen", armed ? "" : "manual").message;
		expect(reopened).toMatchObject({
			verdict: "persisted_candidate",
			restore: { result: armed ? "recovered" : "blocked" },
			state: armed ? "streaming" : "idle",
			...(armed ? {} : { manual: { result: "started" } }),
		});
		expect(app.engine.starts().map(({ params }) => params?.resolution)).toEqual(
			["1920x1080", "1280x720"],
		);
		expect((await app.readState("config.json")).resolution).toBe("720p");
		await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
			code: "ENOENT",
		});
		await acknowledged;
		expect(app.engine.changes()).toHaveLength(1);
		const key = {
			instance_id: INSTANCE_A,
			stream_id: STREAM_X,
			attempt_id: app.engine.changes()[0]?.params?.attempt_id,
		};
		expect(
			app.engine
				.receiptRequests()
				.map(({ method, params }) => [method, params]),
		).toEqual([
			["get-change-receipt", key],
			["ack-change-receipt", key],
		]);
	},
);

test("Stop before install retires the stage and restores the previous value", async () => {
	const app = await fixture();
	await app.cut("profile", {
		status: "settled",
		phase: "rollback_failed",
		reason: "stopped",
	});
	const acknowledged = app.engine.nextReceiptAck();
	expect(await app.open("reopen").message).toMatchObject({
		verdict: "retained_previous",
		restore: { result: "recovered" },
	});
	expect(app.engine.starts().map(({ params }) => params?.resolution)).toEqual([
		"1920x1080",
		"1920x1080",
	]);
	await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
		code: "ENOENT",
	});
	await acknowledged;
	expect(app.engine.receiptRequests().map(({ method }) => method)).toEqual([
		"get-change-receipt",
		"ack-change-receipt",
	]);
});

test.each(["pending", "disconnected"] as const)(
	"a %s receipt lookup keeps the stage and refuses Start and an affected save",
	async (lookup) => {
		const app = await fixture();
		await app.cut(
			"profile",
			lookup === "pending"
				? { status: "pending" }
				: { status: "settled", phase: "applied" },
		);
		if (lookup === "disconnected") app.engine.dropReceiptLookups();
		const marker = await app.readState("config.inflight.json");
		expect(await app.open("reopen", "try-save").message).toMatchObject({
			verdict: "unconfirmed",
			restore: { result: "blocked" },
			restorationWaited: false,
			state: "idle",
			manual: { result: "busy", reason: "change_settling" },
			saveResult: { success: false },
			layoutResult: { success: false, configChange: { result: "busy" } },
			notifications: expect.arrayContaining([
				expect.objectContaining({ key: "live.encoder.applyPhase.unconfirmed" }),
			]),
		});
		expect(await app.readState("config.inflight.json")).toEqual(marker);
		expect((await app.readState("config.json")).resolution).toBe("1080p");
		expect(app.engine.starts()).toHaveLength(1);
		expect(
			app.engine
				.receiptRequests()
				.some(({ method }) => method === "get-change-receipt"),
		).toBe(true);
		expect(
			app.engine
				.receiptRequests()
				.filter(({ method }) => method === "ack-change-receipt"),
		).toEqual([]);
	},
);

test("a receipt engine without a prepared key refuses before staging or dispatch", async () => {
	const app = await fixture();
	app.engine.handleChange((_params, reply) => reply("applied"));
	expect(await app.open("missing-key").message).toMatchObject({
		saved: { success: false, configChange: { result: "busy" } },
	});
	expect(app.engine.changes()).toEqual([]);
	await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
		code: "ENOENT",
	});
});

test.each(["reply", "lost reply", "restart"] as const)(
	"unconfirmed 1080p on air keeps saved and armed 720p after %s",
	async (route) => {
		const app = await fixture();
		await app.seedConfig({
			resolution: "720p",
			framerate: 30,
			pipeline: "test",
		});
		const terminal = {
			phase: "rollback_failed",
			reason: "picture_unconfirmed_live",
		} as const;
		app.engine.handleChange((params, reply, drop) => {
			app.engine.keepVerdict(params, { status: "settled", ...terminal });
			if (route === "reply") reply(terminal.phase, terminal.reason);
			if (route === "lost reply") drop();
		});
		const dispatched = app.engine.nextChange();
		const acknowledged = app.engine.nextReceiptAck();
		const first = app.open("picture");
		await Promise.race([dispatched, first.message]);
		expect(app.engine.changes().map(({ params }) => params)).toEqual([
			{
				resolution: "1920x1080",
				receipt: true,
				stream_id: STREAM_X,
				attempt_id: expect.any(String),
			},
		]);
		const key = {
			instance_id: INSTANCE_A,
			stream_id: STREAM_X,
			attempt_id: app.engine.changes()[0]?.params?.attempt_id,
		};
		if (route === "restart") {
			first.child.kill("SIGKILL");
			expect(await first.child.exited).toBe(137);
			expect(await app.open("reopen-live").message).toMatchObject({
				verdict: "retained_previous",
				state: "streaming",
			});
		} else {
			expect(await first.message).toMatchObject({
				state: "streaming",
				saved: {
					success: false,
					configChange: {
						result: terminal.phase,
						reason: terminal.reason,
						attemptId: key.attempt_id,
					},
				},
			});
		}
		await acknowledged;
		expect(
			app.engine
				.receiptRequests()
				.map(({ method, params }) => [method, params]),
		).toEqual([
			...(route === "reply" ? [] : [["get-change-receipt", key]]),
			["ack-change-receipt", key],
		]);
		expect((await app.readState("config.json")).resolution).toBe("720p");
		expect((await app.readState("stream.armed.json")).config).toMatchObject({
			resolution: "720p",
			locked_size: "1280x720",
		});
		await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
			code: "ENOENT",
		});
		expect(app.engine.changes()).toHaveLength(1);
		expect(app.engine.stops()).toEqual([]);
	},
);

test("lost Apply reply and failed first probe recover the same live stream before the next edit", async () => {
	const app = await fixture();
	await app.seedConfig({ resolution: "720p", framerate: 30, pipeline: "test" });
	const reason = "picture_unconfirmed_live";
	const changed = app.engine.nextChange();
	const acknowledged = app.engine.nextReceiptAck();
	let dropReply: () => void = () => {};
	app.engine.handleChange((params, _reply, drop) => {
		app.engine.keepVerdict(params, {
			status: "settled",
			phase: "rollback_failed",
			reason,
		});
		dropReply = drop;
	});
	const first = app.open("picture", "failed-probe");
	await changed;
	const probe = app.engine.holdNextHello();
	dropReply();
	await probe.seen;
	const freshSnapshot = app.engine.nextAuthoritySubscribe();
	app.engine.handleChange((_params, reply) => reply("applied"));
	probe.drop();
	const result = await first.message;
	await acknowledged;
	const attempt = app.engine.changes()[0]?.params?.attempt_id;
	expect(app.engine.receiptRequests()[0]).toMatchObject({
		method: "get-change-receipt",
		params: {
			instance_id: INSTANCE_A,
			stream_id: STREAM_X,
			attempt_id: attempt,
		},
	});
	expect(result).toMatchObject({
		saved: {
			success: false,
			configChange: { result: "rollback_failed", reason, attemptId: attempt },
		},
		afterReceipt: "reconciling",
		passiveReleases: 0,
		observations: ["unknown", "streaming"],
		recovered: "streaming",
		next: { success: true, configChange: { result: "applied" } },
	});
	await freshSnapshot;
	expect(app.engine.changes().map(({ params }) => params)).toEqual([
		{
			resolution: "1920x1080",
			receipt: true,
			stream_id: STREAM_X,
			attempt_id: attempt,
		},
		{
			framerate: 25,
			receipt: true,
			stream_id: STREAM_X,
			attempt_id: expect.any(String),
		},
	]);
	expect(await app.readState("config.json")).toMatchObject({
		resolution: "720p",
		framerate: 25,
	});
	expect((await app.readState("stream.armed.json")).config).toMatchObject({
		resolution: "720p",
		locked_size: "1280x720",
	});
	expect(app.engine.stops()).toEqual([]);
});

/** Drop only the dedicated Apply connection. The original stream socket stays open. */
async function lostOutcome(
	receipt: ChangeReceipt | undefined,
	prepare?: (engine: Awaited<ReturnType<typeof fixture>>["engine"]) => void,
	waitFor?: "release" | "interrupt",
) {
	const app = await fixture();
	app.engine.handleChange((params, _reply, drop) => {
		if (receipt) app.engine.keepVerdict(params, receipt);
		prepare?.(app.engine);
		if (waitFor === "interrupt") {
			// Both readers see Y take ownership on X's still-open status socket.
			app.engine.setFacts({
				state: "starting",
				stream_id: STREAM_Y,
				vacant: false,
			});
			app.engine.setFacts(producingY, false);
			app.engine.handleStop((_params, reply) => reply("not_target"));
			const release = app.engine.holdOrdinarySnapshots();
			void app.engine.nextOrdinarySnapshot().then(async () => {
				app.engine.setFacts(quarantineY, false);
				const readingStop = app.engine.nextAuthoritySubscribe();
				child.send("stop");
				await readingStop;
				release();
			});
		}
		drop();
	});
	let next = Promise.withResolvers<unknown>();
	const { child, message } = app.open("lost-outcome", waitFor, (reply) =>
		next.resolve(reply),
	);
	const result = await message;
	expect(app.engine.changes()).toHaveLength(1);
	expect(app.engine.stops()).toEqual([]);
	const send = (
		command: "reconcile" | "edit" | "refresh" | "stop" | "start",
	) => {
		next = Promise.withResolvers<unknown>();
		child.send(command);
		return next.promise;
	};
	return {
		...app,
		result,
		send,
		reconcile: (command: "reconcile" | "edit" = "reconcile") => send(command),
	};
}

test.each([
	{ phase: "applied", locked_size: "1280x720" },
	{ phase: "reverted", reason: "no-picture-to-match" },
	{ phase: "rollback_failed", reason: "picture_unconfirmed_live" },
] as const)("lost answer: producing X with $phase", async (terminal) => {
	const app = await lostOutcome({ status: "settled", ...terminal });
	const installed = terminal.phase === "applied";
	expect(app.result).toMatchObject({
		saved: {
			success: terminal.phase !== "rollback_failed",
			configChange: {
				result: terminal.phase,
				...(installed
					? { confirmation: "saved" }
					: { reason: terminal.reason }),
			},
		},
		state: "streaming",
		isStreaming: true,
		launch: STREAM_X,
		armed: STREAM_X,
		publishedIdle: false,
		protected: true,
		restartRequired: false,
		passiveReleases: 0,
		sweeps: 0,
	});
	expect((await app.readState("config.json")).resolution).toBe(
		installed ? "720p" : "1080p",
	);
	if (installed)
		expect((await app.readState("stream.armed.json")).config.locked_size).toBe(
			"1280x720",
		);
});

const unconfirmedPicture = {
	status: "settled",
	phase: "rollback_failed",
	reason: "picture_unconfirmed_live",
} as const;
const producingY = {
	state: "streaming",
	stream_id: STREAM_Y,
	vacant: false,
	settled: true,
} as const;

test.each([
	["same engine", INSTANCE_A, releasedEnd(STREAM_X)],
	["same engine without end history", INSTANCE_A, undefined],
	["replacement engine", INSTANCE_B, undefined],
] as const)(
	"lost answer: adopts a lasting successor on the %s",
	async (_, instance, last_end) => {
		const app = await lostOutcome(unconfirmedPicture, (engine) => {
			engine.setHelloInstance(instance);
			engine.setFacts({ ...producingY, ...(last_end && { last_end }) }, false);
		});
		expect(app.result).toMatchObject({
			saved: {
				success: false,
				configChange: {
					result: "rollback_failed",
					reason:
						instance === INSTANCE_A
							? "picture_unconfirmed_live"
							: "engine_connection_lost",
				},
			},
			publishedIdle: false,
		});
		app.engine.handleChange((_params, reply) => reply("applied"));
		expect(await app.reconcile("edit")).toMatchObject({
			state: "streaming",
			isStreaming: true,
			publishedIdle: false,
			restartRequired: false,
			protected: true,
			sender: { instance, id: STREAM_Y },
			next: { success: true, configChange: { result: "applied" } },
		});
		expect(app.engine.changes().map(({ params }) => params)).toEqual([
			{
				resolution: "1280x720",
				stream_id: STREAM_X,
				receipt: true,
				attempt_id: expect.any(String),
			},
			{
				framerate: 25,
				stream_id: STREAM_Y,
				receipt: true,
				attempt_id: expect.any(String),
			},
		]);
		expect(await app.readState("config.json")).toMatchObject({
			resolution: "1080p",
			framerate: 25,
		});
		expect(app.engine.stops()).toEqual([]);
		expect(app.engine.starts()).toHaveLength(1);
	},
);

test("lost answer: the new subscription can confirm Y without repeating its authority encode", async () => {
	let sentLifecycle = false;
	const app = await lostOutcome(unconfirmedPicture, (engine) => {
		engine.setFacts(producingY, false);
		const release = engine.holdOrdinarySnapshots();
		void engine.nextOrdinarySnapshot().then(() => {
			engine.setFacts({ ...producingY, settled: false }, false);
			release();
			sentLifecycle = true;
		});
	});
	expect(sentLifecycle).toBe(true);
	expect(app.result).toMatchObject({
		state: "streaming",
		publishedIdle: false,
		sender: { instance: INSTANCE_A, id: STREAM_Y },
	});
});

test("lost answer: a successor that stops producing before adoption must recover before a live edit", async () => {
	const successor = { ...producingY, last_end: releasedEnd(STREAM_X) };
	const app = await lostOutcome(
		{ status: "settled", phase: "reverted" },
		(engine) => {
			engine.setFacts(successor, false);
			const release = engine.holdOrdinarySnapshots();
			void engine.nextOrdinarySnapshot().then(() => {
				engine.setFacts({ ...successor, playing: false }, false);
				release();
			});
		},
	);
	expect(app.result).toMatchObject({
		state: "reconciling",
		publishedIdle: false,
		protected: true,
		passiveReleases: 0,
	});
	app.engine.setFacts(successor, false);
	app.engine.handleChange((_params, reply) => reply("applied"));
	expect(await app.reconcile("edit")).toMatchObject({
		state: "streaming",
		publishedIdle: false,
		sender: { instance: INSTANCE_A, id: STREAM_Y },
		next: { success: true, configChange: { result: "applied" } },
	});
	expect(app.engine.changes().map(({ params }) => params?.stream_id)).toEqual([
		STREAM_X,
		STREAM_Y,
	]);
	expect(app.engine.stops()).toEqual([]);
});

test("lost answer: an adopted stream cannot inherit the old launch or edit its restoration settings", async () => {
	const app = await lostOutcome(unconfirmedPicture, (engine) =>
		engine.setFacts(producingY, false),
	);
	app.engine.handleChange((_params, reply) => reply("applied"));
	expect(await app.reconcile("edit")).toMatchObject({
		state: "streaming",
		sender: { instance: INSTANCE_A, id: STREAM_Y },
		launch: undefined,
		armed: undefined,
		next: { success: true, configChange: { result: "applied" } },
	});
	expect((await app.readState("config.json")).framerate).toBe(25);
	await expect(app.readState("stream.armed.json")).rejects.toMatchObject({
		code: "ENOENT",
	});
});

test.each(["stopped", "teardown_timeout", "internal_error", undefined])(
	"lost answer: vacancy after rollback_failed / %s retires the sender once",
	async (reason) => {
		const app = await lostOutcome(
			{ status: "settled", phase: "rollback_failed", reason },
			(engine) =>
				engine.setFacts(
					{
						...vacantFacts,
						last_end: {
							...releasedEnd(STREAM_X),
							cause: reason === "stopped" ? "operator" : "engine",
						},
					},
					false,
				),
			"release",
		);
		expect(app.result).toMatchObject({
			saved: {
				success: false,
				configChange: {
					result: "rollback_failed",
					...(reason && { reason }),
				},
			},
			state: "idle",
			isStreaming: false,
			protected: false,
			restartRequired: false,
			sweeps: 1,
		});
		expect((await app.readState("config.json")).resolution).toBe("1080p");
	},
);

const quarantine = {
	state: "stopping",
	vacant: false,
	stream_id: STREAM_X,
	last_end: {
		...releasedEnd(STREAM_X),
		cause: "engine",
		outcome: "quarantined",
	},
} as const;

const quarantineY = {
	...quarantine,
	stream_id: STREAM_Y,
	last_end: { ...quarantine.last_end, stream_id: STREAM_Y },
} as const;
const lateReleaseY = { ...vacantFacts, last_end: quarantineY.last_end };
const heldY = {
	state: "reconciling",
	restartRequired: true,
	protected: true,
	publishedIdle: false,
	sweeps: 0,
};
const refusedStop = {
	result: "stop_failed",
	reason: "quarantined",
	confirmation: "restart_required",
};

async function successorQuarantine(
	when: "before" | "during" | "after",
	instance = INSTANCE_A,
) {
	let delivered = false;
	const app = await lostOutcome(unconfirmedPicture, (engine) => {
		engine.setHelloInstance(instance);
		engine.setFacts(when === "before" ? quarantineY : producingY, false);
		if (when !== "during") return;
		// The new ordinary subscription now sees stopping instead of playing.
		const release = engine.holdOrdinarySnapshots();
		void engine.nextOrdinarySnapshot().then(() => {
			engine.setFacts(quarantineY, false);
			release();
			delivered = true;
		});
	});
	if (when === "during") expect(delivered).toBe(true);
	if (when !== "after") return { app, observed: app.result };
	expect(app.result).toMatchObject({
		state: "streaming",
		sender: { instance, id: STREAM_Y },
	});
	app.engine.setFacts(quarantineY, false);
	return { app, observed: await app.send("refresh") };
}

const reopened = {
	state: "idle",
	isStreaming: false,
	restartRequired: false,
	protected: false,
	sweeps: 1,
};

test("lost answer: Stop overtakes Y's ordinary subscription and sees quarantine first", async () => {
	const app = await lostOutcome(unconfirmedPicture, undefined, "interrupt");
	app.engine.setFacts(lateReleaseY, false);
	const released = await app.reconcile();
	const restarted = await app.send("start");
	expect(app.engine.stops()).toEqual([]);
	expect({ held: app.result, released, restarted }).toMatchObject({
		held: {
			restartRequired: true,
			protected: true,
			publishedIdle: false,
			stop: refusedStop,
		},
		released: reopened,
		restarted: { manual: { result: "started" } },
	});
}, 45_000);

for (const when of ["before", "during", "after"] as const) {
	// Let a regression reach the engine release deadline and test late handback.
	test(`lost answer: Y quarantined ${when} adoption, Stop before vacancy cannot lock Start`, async () => {
		const { app, observed } = await successorQuarantine(when);
		const stopped = await app.send("stop");
		const held = await app.reconcile();
		const blocked = await app.send("start");
		app.engine.setFacts(lateReleaseY, false);
		const released = await app.reconcile();
		const checked = await app.reconcile();
		const restarted = await app.send("start");
		expect(app.engine.stops()).toEqual([]);
		expect({ stopped, released, checked, restarted }).toMatchObject({
			stopped: { ...heldY, stop: refusedStop },
			released: reopened,
			checked: reopened,
			restarted: { manual: { result: "started" } },
		});
		expect(observed).toMatchObject({ ...heldY, passiveReleases: 0 });
		expect(held).toMatchObject(heldY);
		expect(blocked).toMatchObject({ ...heldY, manual: { result: "busy" } });
		expect(app.engine.starts()).toHaveLength(2);
		expect(app.engine.changes()).toHaveLength(1);
	}, 45_000);

	test(`lost answer: Y quarantined ${when} adoption, Stop after vacancy cannot act on the old ticket`, async () => {
		const { app, observed } = await successorQuarantine(when);
		expect(observed).toMatchObject(heldY);
		app.engine.setFacts(lateReleaseY, false);
		// A press can arrive after the engine frees Y but before our next read.
		expect(await app.send("stop")).toMatchObject({
			...heldY,
			stop: refusedStop,
		});
		expect(await app.reconcile()).toMatchObject(reopened);
		expect(await app.send("stop")).toMatchObject({
			...reopened,
			stop: { result: "stopped" },
		});
		expect(await app.send("start")).toMatchObject({
			manual: { result: "started" },
		});
		expect(app.engine.stops()).toEqual([]);
		expect(app.engine.starts()).toHaveLength(2);
		expect(app.engine.changes()).toHaveLength(1);
	});
}

test.each([
	["same engine", INSTANCE_A],
	["replacement engine", INSTANCE_B],
] as const)(
	"lost answer: Y quarantine on the %s cannot be cleared by X's return or end",
	async (_, instance) => {
		const { app, observed } = await successorQuarantine("before", instance);
		expect(observed).toMatchObject(heldY);
		app.engine.setFacts({ ...producingY, stream_id: STREAM_X }, false);
		expect(await app.reconcile()).toMatchObject(heldY);
		app.engine.setFacts(
			{ ...vacantFacts, last_end: releasedEnd(STREAM_X) },
			false,
		);
		expect(await app.reconcile()).toMatchObject(heldY);
		expect(await app.send("start")).toMatchObject({
			manual: { result: "busy" },
		});
		app.engine.setFacts(lateReleaseY, false);
		expect(await app.reconcile()).toMatchObject(reopened);
		expect(app.engine.stops()).toEqual([]);
		expect(app.engine.starts()).toHaveLength(1);
	},
);

test("lost answer: exact quarantine requires restart until the verified late release", async () => {
	const app = await lostOutcome(
		{ status: "settled", phase: "rollback_failed", reason: "internal_error" },
		(engine) => engine.setFacts(quarantine, false),
	);
	expect(app.result).toMatchObject({
		saved: {
			success: false,
			configChange: { result: "rollback_failed", reason: "internal_error" },
		},
		state: "reconciling",
		restartRequired: true,
		passiveReleases: 0,
		sweeps: 0,
	});
	app.engine.setFacts({ ...vacantFacts, last_end: quarantine.last_end }, false);
	expect(await app.reconcile()).toMatchObject({
		state: "idle",
		restartRequired: false,
		sweeps: 1,
	});
	expect(app.engine.stops()).toEqual([]);
	expect((await app.readState("config.json")).resolution).toBe("1080p");
});

test.each([
	[
		"wrong end",
		{
			...quarantine,
			last_end: { ...quarantine.last_end, stream_id: STREAM_Y },
		},
	],
	["successor with X's historical end", { ...quarantine, stream_id: STREAM_Y }],
	["stopping", { state: "stopping", vacant: false, stream_id: STREAM_X }],
	["released but occupied", { ...quarantine, last_end: releasedEnd(STREAM_X) }],
	["idle but occupied", { ...vacantFacts, vacant: false }],
	["starting", { state: "starting", stream_id: STREAM_X, vacant: false }],
	["bare live", { state: "streaming", stream_id: STREAM_X, vacant: false }],
	[
		"not playing",
		{
			state: "streaming",
			stream_id: STREAM_X,
			vacant: false,
			settled: true,
			playing: false,
		},
	],
	[
		"transition",
		{
			state: "streaming",
			stream_id: STREAM_X,
			vacant: false,
			settled: true,
			capture_transition_active: true,
		},
	],
] as const)(
	"lost answer: %s proves neither live production nor quarantine",
	async (_label, facts) => {
		const app = await lostOutcome(
			{
				status: "settled",
				phase: "rollback_failed",
				reason: "picture_unconfirmed_live",
			},
			(engine) => engine.setFacts(facts, false),
		);
		expect(app.result).toMatchObject({
			state: "reconciling",
			restartRequired: false,
			passiveReleases: 0,
			sweeps: 0,
		});
		app.engine.setFacts(
			{ state: "streaming", stream_id: STREAM_X, vacant: false, settled: true },
			false,
		);
		expect(await app.reconcile()).toMatchObject({
			state: "streaming",
			restartRequired: false,
		});
	},
);

test.each([
	"pending",
	"not_found",
	"lookup failure",
	"instance_mismatch",
] as const)(
	"lost answer: %s is not an install or a stream end",
	async (status) => {
		const app = await lostOutcome(
			status === "lookup failure" ? undefined : { status },
			(engine) => {
				if (status === "lookup failure") engine.dropReceiptLookups();
			},
		);
		const retired = status === "instance_mismatch";
		expect(app.result).toMatchObject({
			saved: {
				success: false,
				configChange: {
					result: "rollback_failed",
					reason: "engine_connection_lost",
				},
			},
			state: "streaming",
			restartRequired: false,
			passiveReleases: 0,
			notifications: expect.arrayContaining([
				expect.objectContaining({
					key: retired
						? "live.encoder.applyPhase.unconfirmedRetry"
						: "live.encoder.applyPhase.unconfirmed",
				}),
			]),
		});
		if (retired)
			await expect(app.readState("config.inflight.json")).rejects.toMatchObject(
				{ code: "ENOENT" },
			);
		else
			expect(
				(await app.readState("config.inflight.json")).receipt.key.stream_id,
			).toBe(STREAM_X);
		expect((await app.readState("config.json")).resolution).toBe("1080p");
	},
);

test("lost answer: a missing receipt is retired only after vacancy and a second miss", async () => {
	const app = await lostOutcome(
		undefined,
		(engine) => engine.setFacts(vacantFacts, false),
		"release",
	);
	expect(app.result).toMatchObject({
		state: "idle",
		restartRequired: false,
		notifications: expect.arrayContaining([retiredNotice]),
	});
	expect(app.engine.receiptRequests().map(({ method }) => method)).toEqual([
		"get-change-receipt",
		"get-change-receipt",
	]);
	expect((await app.readState("config.json")).resolution).toBe("1080p");
});

test("lost answer: failed probe followed by quarantine sets the restart warning on retry", async () => {
	const app = await lostOutcome(
		{ status: "settled", phase: "rollback_failed" },
		(engine) => {
			engine.rejectCaps();
			engine.setFacts(quarantine, false);
		},
	);
	expect(app.result).toMatchObject({
		state: "reconciling",
		passiveReleases: 0,
		restartRequired: false,
	});
	expect(await app.reconcile()).toMatchObject({
		state: "reconciling",
		restartRequired: true,
		passiveReleases: 0,
	});
});

test.each(["authority", "instance"] as const)(
	"lost answer: absent %s is not a replacement or release",
	async (missing) => {
		const app = await lostOutcome(
			{ status: "settled", phase: "reverted" },
			(engine) => {
				if (missing === "authority") engine.changeAuthority(false);
				else engine.setHelloInstance(undefined);
			},
		);
		expect(app.result).toMatchObject({
			state: "reconciling",
			restartRequired: false,
			passiveReleases: 0,
		});
		app.engine.changeAuthority(true);
		app.engine.setHelloInstance(INSTANCE_A);
		expect(await app.reconcile()).toMatchObject({
			state: "streaming",
			sweeps: 0,
		});
	},
);

test("lost answer: a new engine cannot quarantine X and verified vacancy reopens admission", async () => {
	const app = await lostOutcome(
		undefined,
		(engine) => {
			engine.setHelloInstance(INSTANCE_B);
			engine.setFacts(quarantine, false);
		},
		"release",
	);
	expect(app.result).toMatchObject({
		state: "reconciling",
		restartRequired: false,
		notifications: expect.arrayContaining([retiredNotice]),
	});
	app.engine.setFacts(vacantFacts, false);
	expect(await app.reconcile()).toMatchObject({
		state: "idle",
		restartRequired: false,
		sweeps: 1,
	});
	expect(app.engine.stops()).toEqual([]);
	expect((await app.readState("config.json")).resolution).toBe("1080p");
});

test("an old authority engine applies normally without a receipt request or opt-in", async () => {
	const app = await fixture(false);
	app.engine.handleChange((_params, reply) => reply("applied"));
	expect(await app.open("legacy").message).toMatchObject({
		saved: { success: true, configChange: { result: "applied" } },
	});
	expect((await app.readState("config.json")).resolution).toBe("720p");
	expect(app.engine.changes().map(({ params }) => params)).toEqual([
		{
			resolution: "1280x720",
			stream_id: STREAM_X,
			attempt_id: expect.any(String),
		},
	]);
	expect(app.engine.receiptRequests()).toEqual([]);
});

test("loss of the live Apply socket looks up the committed result without resending Apply", async () => {
	const app = await fixture();
	app.engine.handleChange((params, _reply, drop) => {
		app.engine.keepVerdict(params, { status: "settled", phase: "applied" });
		drop();
	});
	const acknowledged = app.engine.nextReceiptAck();
	expect(await app.open("legacy").message).toMatchObject({
		saved: { success: true, configChange: { result: "applied" } },
	});
	await acknowledged;
	expect((await app.readState("config.json")).resolution).toBe("720p");
	expect(app.engine.changes()).toHaveLength(1);
});

test.each([
	"cerastream.state.already_streaming",
	"cerastream.state.not_streaming",
	"cerastream.params.invalid",
	"cerastream.device.not_found",
	"cerastream.state.start_cancelled",
] satisfies RpcErrorCode[])("retires the refused stage on %s", async (code) => {
	const app = await fixture();
	app.engine.handleChange((_params, _reply, _drop, refuse) => refuse(code));
	app.releaseOnStop();
	expect(await app.open("refused").message).toMatchObject({
		saved: { success: false, configChange: { result: "rejected" } },
		manual: { result: "started" },
	});
	expect((await app.readState("config.json")).resolution).toBe("1080p");
	await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
		code: "ENOENT",
	});
	expect(
		app.engine
			.receiptRequests()
			.filter(({ method }) => method === "get-change-receipt"),
	).toEqual([]);
});

test("a legacy unlink failure does not leave the next Start busy", async () => {
	const app = await fixture(false);
	app.engine.handleChange((_params, reply) => reply("applied"));
	app.releaseOnStop();
	expect(await app.open("unlink-legacy").message).toMatchObject({
		manual: { result: "started" },
	});
	expect((await app.readState("config.json")).resolution).toBe("720p");
	expect(app.engine.starts().map(({ params }) => params?.resolution)).toEqual([
		"1920x1080",
		"1280x720",
	]);
});

test("a receipt is not acknowledged if the stage cannot be removed", async () => {
	const app = await fixture();
	app.engine.handleChange((params, reply) => {
		app.engine.keepVerdict(params, { status: "settled", phase: "applied" });
		reply("applied");
	});
	expect(await app.open("unlink-receipt").message).toMatchObject({
		saved: { success: false, configChange: { result: "rollback_failed" } },
	});
	expect(
		(await app.readState("config.inflight.json")).receipt.key.stream_id,
	).toBe(STREAM_X);
	expect(app.engine.receiptCount()).toBe(1);
	expect(app.engine.receiptRequests()).toEqual([]);
});

test("an installed receipt recovered after operator Stop confirms only the save", async () => {
	const app = await fixture();
	let dropApply: (() => void) | undefined;
	app.engine.handleChange((params, _reply, drop) => {
		app.engine.keepVerdict(params, { status: "settled", phase: "applied" });
		dropApply = drop;
	});
	app.releaseOnStop(() => dropApply?.());
	const change = app.engine.nextChange();
	const live = app.open("operator-result");
	await Promise.race([change, live.message]);
	live.child.send("stop");
	expect(await live.message).toMatchObject({
		result: { result: "stopped" },
		saved: {
			success: true,
			configChange: { result: "applied", confirmation: "saved" },
		},
	});
});

const retiredNotice = expect.objectContaining({
	key: "live.encoder.applyPhase.unconfirmedRetry",
});

test.each(["authority successor", "legacy rollback"] as const)(
	"permanently unknowable receipt never fences explicit Start after persistent unlink failure / %s",
	async (peer) => {
		const app = await fixture();
		await app.cut("operator", { status: "pending" });
		if (peer === "legacy rollback") app.engine.restart(undefined, false);
		else app.engine.restart(INSTANCE_B);
		app.engine.setFacts(vacantFacts);
		const result = await app.open("reopen", "unlink-unrecoverable").message;
		expect(result).toMatchObject({
			verdict: "retired_unconfirmed",
			state: "idle",
			manual: { result: "started" },
			notifications: expect.arrayContaining([retiredNotice]),
		});
		expect((await app.readState("config.json")).resolution).toBe("1080p");
		expect(
			(await app.readState("config.inflight.json")).receipt.key.stream_id,
		).toBe(STREAM_X);
		expect(app.engine.starts()).toHaveLength(2);
		expect(app.engine.changes()).toHaveLength(1);
		expect(app.engine.receiptRequests()).toEqual([]);
	},
);

test("an instance-less peer cannot recover the old receipt and does not fence manual Start", async () => {
	const app = await fixture();
	await app.cut("operator", { status: "pending" });
	app.engine.restart(undefined, false);
	app.engine.setFacts(vacantFacts);
	const beforeManual = await app.open("reopen").message;
	expect(beforeManual).toMatchObject({
		verdict: "retired_unconfirmed",
		state: "idle",
		notifications: expect.arrayContaining([retiredNotice]),
	});
	expect(app.engine.starts()).toHaveLength(1);
	expect(app.engine.changes()).toHaveLength(1);
	expect(app.engine.receiptRequests()).toEqual([]);
	expect((await app.readState("config.json")).resolution).toBe("1080p");
	await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
		code: "ENOENT",
	});
	expect(await app.open("manual-first").message).toMatchObject({
		manual: { result: "started" },
	});
});

test.each(["try-save", "unrelated-save"] as const)(
	"idle receipt advice follows whether the save addresses the affected setting: %s",
	async (mode) => {
		const app = await fixture();
		await app.cut("operator", { status: "pending" });
		app.engine.restart(INSTANCE_B);
		app.engine.setFacts(vacantFacts);
		const result = await app.open("reopen", mode).message;
		expect(result).toMatchObject({
			verdict: "retired_unconfirmed",
			retryAdviceBefore: expect.arrayContaining([retiredNotice]),
			saveResult: { success: true },
		});
		const advice = { notifications: expect.arrayContaining([retiredNotice]) };
		if (mode === "try-save") expect(result).not.toMatchObject(advice);
		else expect(result).toMatchObject(advice);
	},
);

test("a confirmed save removes the obsolete retry advice after a restart", async () => {
	const app = await fixture();
	await app.cut("operator", { status: "settled", phase: "applied" });
	app.engine.restart(INSTANCE_B);
	app.engine.handleChange((_params, reply) => reply("applied"));
	const result = await app.open("reopen", "apply-again").message;
	expect(result).toMatchObject({
		verdict: "retired_unconfirmed",
		manual: { result: "started" },
		retryAdviceBefore: expect.arrayContaining([retiredNotice]),
		appliedAgain: {
			success: true,
			configChange: { result: "applied", confirmation: "saved" },
		},
	});
	expect(result).not.toMatchObject({
		notifications: expect.arrayContaining([retiredNotice]),
	});
	expect((await app.readState("config.json")).resolution).toBe("720p");
});

test.each(["profile", "operator"] as const)(
	"replacement engine retires the receipt and honors %s Stop",
	async (cause) => {
		const app = await fixture();
		await app.cut(cause, { status: "settled", phase: "applied" });
		app.engine.restart(INSTANCE_B);
		const operator = cause === "operator";
		expect(
			await app.open("reopen", operator ? "manual" : "").message,
		).toMatchObject({
			restore: { result: operator ? "blocked" : "recovered" },
			state: operator ? "idle" : "streaming",
			...(operator ? { manual: { result: "started" } } : {}),
			notifications: expect.arrayContaining([retiredNotice]),
		});
		expect(app.engine.starts().map(({ params }) => params?.resolution)).toEqual(
			["1920x1080", "1920x1080"],
		);
		expect((await app.readState("config.json")).resolution).toBe("1080p");
		await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
			code: "ENOENT",
		});
		expect(app.engine.receiptRequests()).toEqual([]);
	},
);

test("a crash opening the Apply socket cannot overwrite a different next-Start resolution", async () => {
	const app = await fixture();
	const first = app.open("socket-open");
	expect(await first.message).toMatchObject({ nextStart: { success: true } });
	expect((await app.readState("config.json")).resolution).toBe("2160p");

	const hello = app.engine.holdNextHello();
	first.child.send("apply");
	await hello.seen;
	expect(await app.readState("config.inflight.json")).toMatchObject({
		candidate: { resolution: "1080p" },
		previous: { resolution: "2160p" },
	});
	first.child.kill("SIGKILL");
	expect(await first.child.exited).toBe(137);
	await hello.closed;

	const recovered = await app.open("reopen-live").message;
	expect((await app.readState("config.json")).resolution).toBe("2160p");
	expect(recovered).toMatchObject({
		verdict: "retired_unconfirmed",
		state: "streaming",
		notifications: expect.arrayContaining([retiredNotice]),
	});
	await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
		code: "ENOENT",
	});
	expect(app.engine.changes()).toEqual([]);
	expect(app.engine.receiptRequests()).toEqual([]);
});

test("the first Go Live retires an Apply interrupted after preparing its key but before dispatch", async () => {
	const app = await fixture();
	expect(await app.open("pre-send").message).toBe(137);
	expect(
		(await app.readState("config.inflight.json")).receipt.key.stream_id,
	).toBe(STREAM_X);
	expect(app.engine.changes()).toEqual([]);
	app.engine.setFacts(vacantFacts);
	app.engine.useNextStream(STREAM_Y);
	expect(await app.open("manual-first").message).toMatchObject({
		manual: { result: "started" },
		notifications: expect.arrayContaining([retiredNotice]),
	});
	expect(app.engine.starts().map(({ params }) => params?.resolution)).toEqual([
		"1920x1080",
		"1920x1080",
	]);
	await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
		code: "ENOENT",
	});
	expect(app.engine.receiptRequests()).toEqual([]);
});

test("a missing receipt after handoff stays fenced while the old stream can still admit it", async () => {
	const app = await fixture();
	expect(await app.open("handoff").message).toBe(137);
	const marker = await app.readState("config.inflight.json");
	expect(app.engine.changes()).toEqual([]);
	expect(await app.open("reopen", "try-save").message).toMatchObject({
		verdict: "unconfirmed",
		saveResult: { success: false },
		notifications: expect.arrayContaining([
			expect.objectContaining({ key: "live.encoder.applyPhase.unconfirmed" }),
		]),
	});
	expect(await app.readState("config.inflight.json")).toEqual(marker);
	app.engine.setFacts(vacantFacts);
	app.engine.useNextStream(STREAM_Y);
	expect(await app.open("manual-first").message).toMatchObject({
		manual: { result: "started" },
		notifications: expect.arrayContaining([retiredNotice]),
	});
	await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
		code: "ENOENT",
	});
});

test("a missing receipt is not proved absent by same-instance quarantine", async () => {
	const app = await fixture();
	expect(await app.open("handoff").message).toBe(137);
	const marker = await app.readState("config.inflight.json");
	app.engine.setFacts({
		state: "stopping",
		stream_id: STREAM_X,
		vacant: false,
		last_end: { ...releasedEnd(STREAM_X), outcome: "quarantined" },
	});
	expect(await app.open("reopen-live").message).toMatchObject({
		verdict: "unconfirmed",
		notifications: expect.arrayContaining([
			expect.objectContaining({ key: "live.encoder.applyPhase.unconfirmed" }),
		]),
	});
	expect(await app.readState("config.inflight.json")).toEqual(marker);
	expect((await app.readState("config.json")).resolution).toBe("1080p");
	expect(app.engine.starts()).toHaveLength(1);
	expect(app.engine.stops()).toHaveLength(0);

	app.engine.restart(INSTANCE_B);
	app.engine.setFacts(vacantFacts);
	app.engine.useNextStream(STREAM_Y);
	expect(await app.open("manual-first").message).toMatchObject({
		manual: { result: "started" },
		notifications: expect.arrayContaining([retiredNotice]),
	});
	await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
		code: "ENOENT",
	});
	expect((await app.readState("config.json")).resolution).toBe("1080p");
});

/** An installed Apply of camera video1 at 720p whose verdict waits while Live switches to video2. */
async function switchDuringCameraApply(
	app: Awaited<ReturnType<typeof fixture>>,
	after: "live" | "kill" | "hold" | "distinct" | "ordered",
) {
	let release = () => {};
	app.engine.handleChange((params, reply) => {
		app.engine.keepVerdict(params, { status: "settled", phase: "applied" });
		release = () => reply("applied");
	});
	const change = app.engine.nextChange();
	const child = app.open("camera", after);
	await Promise.race([change, child.message]);
	child.child.send("switch");
	return { child, release: () => release() };
}

const newerSwitch = { source: "video2", selected_video_input: "video2" };
/** An engine that can clear the capture mode a camera change drops and switch to video2. */
const cameraEngine = {
	captureTargets: ["video2"],
	features: [CAPTURE_SELECTION_CLEAR_FEATURE],
};

test("a layout-only save leaves the separately saved camera route and format alone", async () => {
	const app = await fixture(true, cameraEngine);
	const preference = {
		...newerSwitch,
		source_stable_id: "usb:second-camera",
		pipeline: "usb_mjpeg",
		input_mode: "mjpeg",
	};
	await app.seedConfig(preference);
	expect(await app.open("composition-only").message).toMatchObject({
		success: true,
	});
	expect(await app.readState("config.json")).toMatchObject(preference);
});

test("a held Switch refuses a remote camera Apply and a composition save without queuing either", async () => {
	const held = Promise.withResolvers<() => void>();
	const app = await fixture(true, { ...cameraEngine, onSwitch: held.resolve });
	app.engine.handleChange((params, reply) => {
		app.engine.keepVerdict(params, { status: "settled", phase: "applied" });
		reply("applied");
	});
	const run = app.open("switch-first");
	const release = await Promise.race([
		held.promise,
		run.message.then(() => {
			throw new Error("Switch arrived too late");
		}),
	]);
	run.child.send("attempt saves");
	expect(await run.message).toMatchObject({
		remote: { success: false, configChange: { result: "busy" } },
		layout: { success: false, configChange: { result: "busy" } },
	});
	release();
	expect(await run.child.exited).toBe(0);
	expect(app.engine.changes()).toHaveLength(0);
	expect(await app.readState("config.json")).toMatchObject({
		...newerSwitch,
		source_stable_id: "usb:second-camera",
		resolution: "1080p",
	});
});

test.each([true, false])(
	"refuses a live camera switch before Apply settles (receipt support: %s)",
	async (receipts) => {
		const app = await fixture(receipts, cameraEngine);
		const { child, release } = await switchDuringCameraApply(app, "live");
		expect(await child.message).toEqual({
			switched: { success: false, error: "SWITCH_FAILED" },
		});
		release();
		expect(await child.child.exited).toBe(0);
		expect(await app.readState("config.json")).toMatchObject({
			source: "video1",
			source_stable_id: "usb:2ca3:0023:OSMO",
		});
	},
);

test("a Switch after a pipeline-changing Apply saves the next-start route without downgrading recovery", async () => {
	const app = await fixture(true, cameraEngine);
	const { child, release } = await switchDuringCameraApply(app, "distinct");
	await child.message;
	release();
	expect(await child.child.exited).toBe(0);
	expect(await app.readState("switch.json")).toMatchObject({
		success: true,
		active_input: "video2",
	});
	expect(await app.readState("config.json")).toMatchObject({
		...newerSwitch,
		source_stable_id: "usb:second-camera",
		pipeline: "libuvch264",
	});
	expect((await app.readState("stream.armed.json")).config).toMatchObject({
		...newerSwitch,
		source_stable_id: "usb:second-camera",
		pipeline: "usb_mjpeg",
	});
	app.engine.setFacts(vacantFacts);
	app.engine.useNextStream(STREAM_Y);
	expect(await app.open("reopen").message).toMatchObject({
		restore: { result: "recovered" },
	});
	expect(app.engine.starts().at(-1)?.params).toMatchObject({
		pipeline: "usb_mjpeg",
		input_id: "video2",
		input_mode: "mjpeg",
	});
});

test("a Live camera switch after a late Apply verdict preserves the other applied fields", async () => {
	const app = await fixture(true, cameraEngine);
	const { child, release } = await switchDuringCameraApply(app, "ordered");
	release();
	expect(await child.message).toMatchObject({
		switched: { success: true, active_input: "video2" },
	});
	expect(await child.child.exited).toBe(0);
	expect(await app.readState("apply.json")).toMatchObject({
		success: true,
		configChange: { result: "applied", confirmation: "saved" },
	});
	expect(await app.readState("config.json")).toMatchObject({
		...newerSwitch,
		resolution: "720p",
	});
	expect((await app.readState("stream.armed.json")).config).toMatchObject({
		...newerSwitch,
		resolution: "720p",
	});
	await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
		code: "ENOENT",
	});
});

test("an unsettled Apply fences a Switch before restart; reopen restores the installed camera", async () => {
	const app = await fixture(true, cameraEngine);
	app.engine.handleStop((_params, reply) => {
		reply("retiring");
		app.engine.setFacts({
			...vacantFacts,
			last_end: { ...releasedEnd(STREAM_X), cause: "reconfigure" },
		});
	});
	const { child } = await switchDuringCameraApply(app, "kill");
	expect(await child.message).toMatchObject({
		switched: { success: false, error: "SWITCH_FAILED" },
		result: { result: "stopped" },
	});
	child.child.kill("SIGKILL");
	expect(await child.child.exited).toBe(137);
	app.engine.useNextStream(STREAM_Y);
	const acknowledged = app.engine.nextReceiptAck();
	expect(await app.open("reopen").message).toMatchObject({
		verdict: "persisted_candidate",
		restore: { result: "recovered" },
		state: "streaming",
	});
	await acknowledged;
	expect(
		app.engine
			.starts()
			.map(({ params }) => [params?.input_id, params?.resolution]),
	).toEqual([
		[undefined, "1920x1080"],
		["video1", "1280x720"],
	]);
	expect(await app.readState("config.json")).toMatchObject({
		source: "video1",
		selected_video_input: "video1",
		resolution: "720p",
	});
	expect((await app.readState("stream.armed.json")).config).toMatchObject({
		source: "video1",
		selected_video_input: "video1",
		resolution: "720p",
	});
	await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
		code: "ENOENT",
	});
});

test("a reopened receipt fences a Live camera switch until the installed camera is saved", async () => {
	const app = await fixture(true, cameraEngine);
	const { child } = await switchDuringCameraApply(app, "hold");
	expect(await child.message).toEqual({ held: true });
	child.child.kill("SIGKILL");
	expect(await child.child.exited).toBe(137);
	const acknowledged = app.engine.nextReceiptAck();
	const reopened = app.open("camera-reopen");
	expect(await reopened.message).toMatchObject({
		fenced: { success: false, error: "SWITCH_FAILED" },
		switched: { success: true, active_input: "video2" },
		verdict: "persisted_candidate",
	});
	await acknowledged;
	expect(await app.readState("config.json")).toMatchObject({
		...newerSwitch,
		resolution: "720p",
	});
	expect((await app.readState("stream.armed.json")).config).toMatchObject({
		...newerSwitch,
		resolution: "720p",
	});
	await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
		code: "ENOENT",
	});
});

test("the dedicated receipt-capacity refusal leaves the live session and its restore config unchanged", async () => {
	const app = await fixture();
	app.engine.handleChange((_params, _reply, _drop, refuse) =>
		refuse("cerastream.state.change_receipt_capacity"),
	);
	expect(await app.open("capacity").message).toMatchObject({
		saved: {
			success: false,
			configChange: { result: "rejected", reason: CHANGE_RECEIPT_CAPACITY },
		},
		state: "streaming",
	});
	expect((await app.readState("config.json")).resolution).toBe("1080p");
	expect((await app.readState("stream.armed.json")).config.resolution).toBe(
		"1080p",
	);
	await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
		code: "ENOENT",
	});
	expect(app.engine.starts()).toHaveLength(1);
	expect(app.engine.changes().map(({ params }) => params?.receipt)).toEqual([
		true,
	]);
	expect(app.engine.receiptRequests()).toEqual([]);
});

test("a full table refuses CeraUI without claiming rollback; a durable Apply frees its own slot", async () => {
	const app = await fixture();
	app.engine.handleChange((params, reply) => {
		app.engine.keepVerdict(params, { status: "settled", phase: "applied" });
		reply("applied");
	});
	const engine = await connect({
		socketPath: app.engine.path,
		autoReconnect: false,
	});
	onTestFinished(() => engine.close());
	for (let slot = 0; slot < 32; slot++) {
		await engine.changeConfig({
			stream_id: STREAM_X,
			attempt_id: `occupied-${slot}`,
			receipt: true,
			framerate: 30,
		});
	}
	expect(app.engine.receiptCount()).toBe(32);
	expect((await engine.changeConfig({ framerate: 30 })).phase).toBe("applied");
	const refused = app.open("capacity");
	expect(await refused.message).toMatchObject({
		saved: {
			success: false,
			configChange: { result: "rejected", reason: CHANGE_RECEIPT_CAPACITY },
		},
	});
	expect((await app.readState("config.json")).resolution).toBe("1080p");
	await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
		code: "ENOENT",
	});
	expect(
		app.engine
			.changes()
			.slice(33)
			.map(({ params }) => params?.receipt),
	).toEqual([true]);
	expect(app.engine.receiptRequests()).toEqual([]);
	expect(app.engine.receiptCount()).toBe(32);
	refused.child.kill("SIGKILL");
	await refused.child.exited;
	expect(
		await engine.ackChangeReceipt?.({
			instance_id: INSTANCE_A,
			stream_id: STREAM_X,
			attempt_id: "occupied-0",
		}),
	).toEqual({ retired: true });
	const acknowledged = app.engine.nextReceiptAck();
	const retried = app.open("capacity");
	expect(await retried.message).toMatchObject({
		saved: { success: true, configChange: { result: "applied" } },
	});
	expect((await app.readState("config.json")).resolution).toBe("720p");
	await expect(app.readState("config.inflight.json")).rejects.toMatchObject({
		code: "ENOENT",
	});
	await acknowledged;
	await engine.changeConfig({
		stream_id: STREAM_X,
		attempt_id: "refilled",
		receipt: true,
		framerate: 30,
	});
	expect(app.engine.receiptCount()).toBe(32);
});
