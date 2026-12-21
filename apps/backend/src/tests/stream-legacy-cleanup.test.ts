import { expect, onTestFinished, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ATTEMPT_SCOPED_START_FEATURE,
	type CerastreamClient,
	connect,
	RPC_ERROR_NUMERIC,
	STATUS_SNAPSHOT_FEATURE,
	startParamsSchema,
} from "@ceraui/cerastream";
import * as network from "../modules/network/network-interfaces.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { changeEngineRuntimeConfig } from "../modules/streaming/config-change-bridge.ts";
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
import * as processes from "../modules/streaming/streamloop/process-runner.ts";
import {
	followNetworkChanges,
	noteSenderStarted,
	stopFollowingNetworkChanges,
	stopGeneration,
} from "../modules/streaming/streamloop/session.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import {
	attempt,
	busy,
	cancelled,
	scopedStartPeer,
} from "./helpers/scoped-start-peer.ts";

async function launch(
	singleAttempt = false,
	identity?: "known" | "missing" | "scoped",
	signals?: string[],
) {
	const scoped = identity === "scoped";
	const negotiation = {
		instance: identity === "missing" ? undefined : crypto.randomUUID(),
		statusAttempt: scoped ? String(attempt) : undefined,
		offer: {
			features: scoped
				? [STATUS_SNAPSHOT_FEATURE, ATTEMPT_SCOPED_START_FEATURE]
				: [STATUS_SNAPSHOT_FEATURE],
		},
		prepare: "reply" as const,
	};
	const peer = await scopedStartPeer("legacy-race", negotiation);
	let listener = peer;
	const published: string[] = [];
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
	let lost = false;
	const backend: CerastreamBackend = new CerastreamBackend({
		getConfig: () => config,
		onSessionConnectionLost: () => {
			lost = true;
		},
		onEngineUnreachable: () => {},
		onEngineStatus: (event, current) => {
			if (current()) session.noteEngineStatus(event);
		},
		logger: {
			debug() {},
			info() {},
			error() {},
			warn: (_, meta) => warnings.push(meta),
		},
		connect: async (options) => {
			const client = await connect({ ...options, socketPath: listener.path });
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
	const answered = Promise.withResolvers<void>();
	let observed = false;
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
		setLifecycleState: (state) => {
			published.push(state);
		},
		queryRuntime: () => {
			observed = true;
			return backend.reconcileRuntimeState();
		},
		streamAuthority: () => backend.authorityPeer(),
		stopTarget: () => backend.stopTarget(),
		captureProfileOwner: (request) => backend.captureProfileOwner(request),
		changeRuntimeConfig: changeEngineRuntimeConfig,
		senderSession: () => backend.senderSession(),
		stopRuntime: stopGeneration,
		scheduleLaunchDeadline: (fire, ms) => {
			if (ms === 10_000) deadline.resolve(fire);
			return setTimeout(fire, ms);
		},
	});
	const start = session.start({
		origin: "ui",
		launch: async ({ attemptId, generation }) => {
			if (signals) {
				followNetworkChanges("192.0.2.1", generation);
				onTestFinished(() => stopFollowingNetworkChanges(generation));
			}
			const tx = createLaunchTransaction(attemptId);
			const sender = beginSenderLaunch();
			if (!sender) throw new Error("missing physical launch");
			sender.observe({
				pid: 71,
				exited: exit.promise,
				...(signals && { kill: (signal: "SIGHUP") => signals.push(signal) }),
			});
			tx.register(() => {
				exits++;
				exit.resolve(0);
			}, "sender");
			try {
				await backend.start(
					config,
					{
						pipeline: "test",
						host: "127.0.0.1",
						port: 9000,
						streamid: "test",
						...(identity && { onStartWritten: answered.resolve }),
					},
					tx,
				);
				if (signals) noteSenderStarted(generation);
			} finally {
				launchDone.resolve();
			}
		},
	});
	expect(await Promise.race([peer.entered, start])).toBeUndefined();
	const store = new LaunchStore(marker);
	if (scoped) {
		expect(peer.starts()).toEqual([
			{ method: "start", peer: 1, attemptId: attempt },
		]);
		expect(store.read()?.engine).toMatchObject({
			mode: "scoped",
			stage: "start",
			attempt,
		});
	} else {
		expect(peer.starts()).toEqual([{ method: "start", peer: 1 }]);
		expect(store.read()?.engine).toMatchObject({
			mode: "legacy",
			stage: "start",
		});
	}
	const protectedSuccessor = async () => {
		expect(exits).toBe(1);
		expect(listener.physical()).toBe("foreign");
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
			socketPath: listener.path,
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
		published,
		senderDeparted: () => proof.senderDeparted(),
		senderSession: () => backend.senderSession(),
		exitSender: async () => {
			exit.resolve(0);
			await exit.promise;
		},
		loseClient: async () => {
			await clients[0]?.close();
			await backend.listDevicesIfActive();
			expect(lost).toBe(true);
		},
		status: async (seq: number, state: "streaming" | "idle") => {
			const client = clients[0];
			if (!client) throw new Error("missing launch socket");
			const send = await peer.sendLaunchStatus;
			send({
				type: "status",
				seq,
				state,
				streaming: state === "streaming",
				...(scoped && { attempt_id: attempt }),
			});
			// A reply on the same socket drains the preceding status frame.
			await client.getCapabilities();
		},
		observed: () => observed,
		answerAtClose: (answer: () => void) => {
			const client = clients[0];
			if (!client) throw new Error("missing launch socket");
			const close = client.close.bind(client);
			client.close = async () => {
				client.close = close;
				answer();
				await answered.promise;
				await close();
			};
		},
		changeListener: async (instance: string | undefined) => {
			listener = await scopedStartPeer("legacy-race", {
				...negotiation,
				instance,
			});
			return listener;
		},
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

test.each([
	"replaced listener",
	"parked before Start committed",
	"absent client",
	"Idle then Streaming during hello",
	"invalid hello",
] as const)(
	"live legacy profile preserves the sender until manual Stop: %s",
	async (order) => {
		const h = await launch(true);
		const parked = order === "parked before Start committed";
		const encode = {
			codec: "h264",
			resolution: "1920x1080",
			framerate: 30,
		} as const;
		const capture = async (recovering: boolean) => {
			const send = await h.peer.sendLaunchStatus;
			send({
				type: "status",
				seq: recovering ? 1 : 3,
				state: "streaming",
				streaming: true,
				active_encode: recovering
					? {
							...encode,
							capture: {
								state: "normal",
								live_inputs: [],
								degraded_inputs: [],
								transition: { kind: "resume", since_ms: 0 },
								failover_rate_policy: "retime",
							},
						}
					: encode,
			});
		};
		if (parked) {
			await capture(true);
			// Drain the transition without ending it or acknowledging Start.
			await h.status(2, "streaming");
		}
		const early = parked ? h.session.stopForProfileRestart() : undefined;
		if (parked && (!early || early === "unconfirmed"))
			throw new Error("profile did not park during Start");
		(await h.peer.replyStart)();
		expect((await h.start).result).toBe("started");
		expect(h.store.read()?.state).toBe("committed");
		if (!parked) await h.status(1, "streaming");
		const child: processes.StreamingProcess = {
			spawnfile: "srtla_send",
			exitListeners: [],
			get proc(): never {
				throw new Error("unexpected native process access");
			},
		};
		using roster = spyOn(processes, "getStreamingProcesses").mockReturnValue([
			child,
		]);
		using retire = spyOn(processes, "stopProcessAndWait").mockImplementation(
			async () => {
				roster.mockReturnValue([]);
				await h.exitSender();
			},
		);
		const instance = h.negotiation.instance;
		let listener = h.peer;
		if (order === "absent client") await h.loseClient();
		if (parked || order === "absent client" || order === "replaced listener") {
			listener = await h.changeListener(crypto.randomUUID());
			listener.takeOver();
		}
		if (order === "invalid hello")
			h.negotiation.instance = "00000000-0000-1000-8000-000000000001";
		const gate =
			order === "Idle then Streaming during hello"
				? listener.holdLegacyCleanup(false)
				: undefined;
		const profile = early ?? h.session.stopForProfileRestart();
		if (!profile) throw new Error("live profile reported idle");
		if (parked) await capture(false);
		if (gate) {
			const hello = await gate.hello;
			await h.status(2, "idle");
			listener.takeOver();
			await h.status(3, "streaming");
			hello();
		}
		const answer =
			profile === "unconfirmed" ? undefined : await profile.stopped;
		h.negotiation.instance = instance;
		expect({
			stops: listener.stops(),
			rollbacks: h.ownership().exits,
			retirements: retire.mock.calls.length,
			physical: listener.physical(),
		}).toEqual({
			stops: [],
			rollbacks: 0,
			retirements: 0,
			physical: order === "invalid hello" ? "ours" : "foreign",
		});
		if (answer) expect(answer.result).toBe("stop_failed");
		expect(h.peer.stops()).toEqual([]);
		expect(h.published).not.toContain("idle");
		expect(h.ownership()).toMatchObject({ exits: 0, held: true, marked: true });
		expect(h.session.streamLiveness()).not.toBe("idle");
		expect(tryAcquireModemMutation("usb:a").admitted).toBe(false);
		if (profile !== "unconfirmed") expect(profile.current()).toBe(false);

		if (order === "invalid hello") {
			await h.session.reconcileLostSession(() => true);
			expect(h.session.streamLiveness()).toBe("streaming");
			expect(listener.stops()).toEqual([]);
			expect(retire).not.toHaveBeenCalled();
		}
		expect(await h.session.stop("operator")).toEqual({ result: "stopped" });
		expect(listener.stops()).toHaveLength(1);
		expect(retire).toHaveBeenCalledTimes(1);
		expect(listener.physical()).toBe("idle");
		expect(h.session.streamLiveness()).toBe("idle");
		expect(h.store.read()).toBeUndefined();
		if (profile !== "unconfirmed") expect(profile.current()).toBe(false);
	},
);

test.each([
	"no Apply",
	"invalid parameters",
	"changed attempt",
	"changed instance",
] as const)(
	"scoped sender recovery after control disconnect without lifecycle authority / %s",
	async (order) => {
		const h = await launch(true, "scoped");
		(await h.peer.replyStart)();
		expect((await h.start).result).toBe("started");
		await h.status(1, "streaming");
		const instance = h.negotiation.instance;
		expect(h.store.read()).toMatchObject({
			state: "committed",
			engine: { mode: "scoped", stage: "answered", instance, attempt },
		});
		expect(h.senderSession()).toEqual({ instance, id: attempt });
		if (order !== "no Apply") {
			const change = h.session.changeConfig({ resolution: "720p" });
			const refuse = await Promise.race([h.peer.rejectChange, change]);
			if (typeof refuse !== "function") throw new Error("Apply not dispatched");
			refuse();
			expect(await change).toEqual({
				result: "reverted",
				attemptId: "A",
				reason: "change_rejected",
			});
		}
		await h.loseClient();
		await h.exitSender();
		await h.session.retireLostSession();
		expect(h.senderDeparted()).toBe(true);
		const same = order === "no Apply" || order === "invalid parameters";
		if (!same) h.peer.takeOver();
		if (order === "changed attempt")
			h.negotiation.statusAttempt = crypto.randomUUID();
		if (order === "changed instance")
			h.negotiation.instance = crypto.randomUUID();
		await h.session.reconcileLostSession(() => true);
		expect(h.session.streamLiveness()).toBe("streaming");
		expect(h.senderSession()).toEqual({
			instance: h.negotiation.instance,
			id: h.negotiation.statusAttempt,
		});
		expect(h.peer.stops()).toEqual([]);
		const recovery = await h.session.stop("sender_loss");
		expect({
			result: recovery.result,
			stops: h.peer.stops().length,
			physical: h.peer.physical(),
			marked: h.ownership().marked,
		}).toEqual({
			result: same ? "stopped" : "stop_failed",
			stops: same ? 1 : 0,
			physical: same ? "idle" : "foreign",
			marked: !same,
		});
	},
);

test.each([
	"Apply refusal",
	"queued switch loses hello",
	"failed hello",
] as const)(
	"the live sender keeps reloading and only a new switch can restart it after %s",
	async (order) => {
		using listeners = spyOn(network, "onNetworkInterfacesChange");
		using prepare = spyOn(
			preparation,
			"prepareSrtlaIpAddresses",
		).mockResolvedValue({
			ok: true,
			changed: true,
			generation: 1,
			sidecarPath: join(tmpdir(), "unused-map"),
		});
		const signals: string[] = [];
		const h = await launch(true, "known", signals);
		(await h.peer.replyStart)();
		expect((await h.start).result).toBe("started");
		await h.status(1, "streaming");
		const refresh = listeners.mock.calls.at(-1)?.[0];
		if (!refresh) throw new Error("missing network listener");
		const switchProfile = () => {
			const cut = h.session.stopForProfileRestart();
			if (!cut || cut === "unconfirmed") throw new Error("lost live profile");
			return cut;
		};
		const instance = h.negotiation.instance;
		const changing =
			order === "failed hello"
				? undefined
				: h.session.changeConfig({ resolution: "720p" });
		const refuse =
			changing && (await Promise.race([h.peer.rejectChange, changing]));
		if (changing && typeof refuse !== "function")
			throw new Error("Apply not dispatched");
		if (order !== "Apply refusal")
			h.negotiation.instance = "00000000-0000-1000-8000-000000000001";
		const prior = order === "Apply refusal" ? undefined : switchProfile();
		if (typeof refuse === "function") {
			refuse();
			expect(await changing).toEqual({
				result: "reverted",
				attemptId: "A",
				reason: "change_rejected",
			});
		}
		if (prior) {
			expect((await prior.stopped).result).toBe("stop_failed");
			expect(prior.current()).toBe(false);
			prior.retire();
			h.negotiation.instance = instance;
			const before = h.peer.wire.length;
			await h.session.reconcileLostSession(() => true);
			expect(
				h.peer.wire
					.slice(before)
					.some((frame) => frame.method === "subscribe-events"),
			).toBe(true);
			expect(prior.current()).toBe(false);
		}
		expect(h.peer.physical()).toBe("ours");
		expect(h.peer.stops()).toEqual([]);
		expect(h.ownership()).toMatchObject({ exits: 0, held: true, marked: true });
		expect(h.session.streamLiveness()).toBe("streaming");
		await refresh();
		expect(prepare).toHaveBeenCalledTimes(1);
		expect(signals).toEqual(["SIGHUP"]);

		const gate = h.peer.holdLegacyCleanup();
		const cut = switchProfile();
		expect(cut).not.toBe(prior);
		const { stopped } = cut;
		const hello = await Promise.race([gate.hello, stopped]);
		if (typeof hello !== "function") throw new Error("missing Stop hello");
		hello();
		const acknowledge = await Promise.race([gate.stop, stopped]);
		if (typeof acknowledge !== "function") throw new Error("missing Stop");
		await h.exitSender();
		acknowledge(false);
		expect(await stopped).toEqual({ result: "stopped" });
		expect(h.peer.stops()).toHaveLength(1);
		expect(h.session.streamLiveness()).toBe("idle");
		expect(cut.current()).toBe(true);
		if (prior) expect(prior.current()).toBe(false);
		cut.retire();
		expect(cut.current()).toBe(false);
	},
);

test.each([
	"unchanged",
	"replacement before read",
	"replacement after read",
	"Idle then Streaming",
] as const)(
	"after a failed profile hello only the original live sender retains reload and recovery: %s",
	async (order) => {
		using listeners = spyOn(network, "onNetworkInterfacesChange");
		using prepare = spyOn(
			preparation,
			"prepareSrtlaIpAddresses",
		).mockResolvedValue({
			ok: true,
			changed: true,
			generation: 1,
			sidecarPath: join(tmpdir(), "unused-map"),
		});
		const signals: string[] = [];
		const h = await launch(true, "known", signals);
		(await h.peer.replyStart)();
		expect((await h.start).result).toBe("started");
		await h.status(1, "streaming");
		const refresh = listeners.mock.calls.at(-1)?.[0];
		if (!refresh) throw new Error("missing network listener");
		await refresh();
		expect(signals).toEqual(["SIGHUP"]);

		const instance = h.negotiation.instance;
		h.negotiation.instance = "00000000-0000-1000-8000-000000000001";
		const profile = h.session.stopForProfileRestart();
		if (!profile || profile === "unconfirmed")
			throw new Error("expected a live profile cut");
		expect((await profile.stopped).result).toBe("stop_failed");
		expect(profile.current()).toBe(false);
		profile.retire();
		h.negotiation.instance = instance;
		expect(h.peer.stops()).toEqual([]);
		expect(h.store.read()?.state).toBe("committed");
		let listener = h.peer;
		if (order === "Idle then Streaming") {
			await h.status(2, "idle");
			listener.takeOver();
			await h.status(3, "streaming");
		}
		if (order === "replacement after read") {
			await h.session.reconcileLostSession(() => true);
			expect(h.session.streamLiveness()).toBe("streaming");
		}
		if (
			order === "replacement before read" ||
			order === "replacement after read"
		) {
			listener = await h.changeListener(crypto.randomUUID());
			listener.takeOver();
		}
		const beforeRead = listener.wire.length;
		if (order === "replacement after read") await h.session.reconcile();
		else await h.session.reconcileLostSession(() => true);
		expect(h.session.streamLiveness()).toBe("streaming");
		expect(
			listener.wire
				.slice(beforeRead)
				.some((frame) => frame.method === "subscribe-events"),
		).toBe(true);
		expect(h.published).not.toContain("idle");
		expect(h.ownership()).toMatchObject({ exits: 0, held: true, marked: true });
		await refresh();
		if (order !== "unchanged") {
			const later = h.session.stopForProfileRestart();
			if (!later) throw new Error("successor mistaken for Idle");
			if (later !== "unconfirmed") {
				expect((await later.stopped).result).toBe("stop_failed");
				expect(later.current()).toBe(false);
				later.retire();
			}
			expect(listener.stops()).toEqual([]);
			expect(profile.current()).toBe(false);
		}
		await h.exitSender();
		await h.session.reconcileLostSession(() => true);
		const recovery = await h.session.stop("sender_loss");
		const ours = order === "unchanged";
		expect({
			publications: prepare.mock.calls.length,
			signals,
			recovery: recovery.result,
			stops: listener.stops().length,
		}).toEqual({
			publications: ours ? 2 : 1,
			signals: ours ? ["SIGHUP", "SIGHUP"] : ["SIGHUP"],
			recovery: ours ? "stopped" : "stop_failed",
			stops: ours ? 1 : 0,
		});
		if (!ours) {
			expect(h.peer.stops()).toEqual([]);
			expect(listener.physical()).toBe("foreign");
			expect(h.ownership().marked).toBe(true);
			expect(await h.session.stop("operator")).toEqual({ result: "stopped" });
		}
		expect(listener.stops()).toHaveLength(1);
		expect(h.session.streamLiveness()).toBe("idle");
		expect(profile.current()).toBe(false);
	},
);

test.each([
	["known", "known", "pending"],
	["known", "known", "late success"],
	["known", "missing", "late refusal"],
	["missing", "known", "pending"],
	["missing", "missing", "pending"],
	["missing", "missing", "disconnected"],
	["known", "known", "joined"],
] as const)(
	"legacy deadline protects a live replacement: A=%s B=%s Start=%s",
	async (original, replacement, order) => {
		const h = await launch(true, original);
		const other = await h.changeListener(
			replacement === "known" ? crypto.randomUUID() : undefined,
		);
		const gates = other.holdLegacyCleanup(false);
		(await h.deadline.promise)();
		const hello = await gates.hello;
		// Start B on its own socket while its cleanup hello is held.
		await h.replace();
		expect(other.physical()).toBe("foreign");
		if (order === "disconnected") {
			(await h.peer.disconnectLaunch)();
			await h.launchDone;
		}
		if (order === "late success") h.answerAtClose(await h.peer.replyStart);
		if (order === "late refusal") {
			const refuse = await h.peer.rejectStart;
			h.answerAtClose(() => refuse(busy));
		}
		hello();
		const profile =
			order === "joined" ? h.session.stopForProfileRestart() : undefined;
		const press = order === "joined" ? h.session.stop("operator") : undefined;
		const [started, stopped] = await Promise.all([
			h.start,
			press,
			h.launchDone,
		]);
		expect(other.stops()).toEqual([]);
		expect(h.peer.stops().length).toBeLessThanOrEqual(1);
		expect(h.peer.starts()).toEqual([{ method: "start", peer: 1 }]);
		if (order === "late success")
			expect(h.store.read()?.engine?.stage).toBe("answered");
		if (order === "late refusal")
			expect(h.store.read()?.engine?.stage).toBe("refused");
		if (order === "joined") {
			if (!profile || profile === "unconfirmed") throw new Error("missing cut");
			expect((await profile.stopped).result).not.toBe("stopped");
			expect(profile.current()).toBe(false);
			expect(stopped?.result).not.toBe("stopped");
			expect(started.result).toBe("cancelled");
		} else {
			expect(started.result).toBe("failed");
			expect(h.observed()).toBe(true);
		}
		expect(await h.session.reconcile()).toBe("streaming");
		expect(h.published).not.toContain("idle");
		await h.protectedSuccessor();
		expect(other.stops()).toEqual([]);
		expect(await h.session.stop("operator")).toEqual({ result: "stopped" });
		expect(other.stops()).toHaveLength(1);
		expect(other.physical()).toBe("idle");
		expect(h.store.read()).toBeUndefined();
	},
);

test("matching legacy identity permits one fresh deadline Stop without a press", async () => {
	const h = await launch(true);
	const gates = h.peer.holdLegacyCleanup(false);
	(await h.deadline.promise)();
	(await gates.hello)();
	expect((await h.start).result).toBe("failed");
	expect(h.peer.stops()).toEqual([{ method: "stop", peer: 2 }]);
	expect(h.peer.physical()).toBe("idle");
	expect(await h.session.reconcile()).toBe("idle");
	expect(h.store.read()).toBeUndefined();
});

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
