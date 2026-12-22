import { expect, onTestFinished, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statusEventSchema } from "@ceraui/cerastream";
import { getConfig } from "../modules/config.ts";
import {
	configureSetProfile,
	handleSetProfile,
	resetSetProfile,
} from "../modules/remote-control/set-profile.ts";
import { wireSetProfile } from "../modules/remote-control/set-profile-wiring.ts";
import {
	captureAdapterLeases,
	closeAdapterLeases,
	PublicationLeases,
} from "../modules/streaming/adapter-leases.ts";
import { AudioProbeTimeoutError } from "../modules/streaming/audio.ts";
import { newBoundStream } from "../modules/streaming/authority-stop.ts";
import { createLaunchTransaction } from "../modules/streaming/launch-transaction.ts";
import {
	currentLifecycleHolder,
	resetLifecycleInterlock,
	tryAcquireLifecycle,
	tryAcquireModemMutation,
} from "../modules/streaming/lifecycle-admission.ts";
import { retireLinkTelemetry } from "../modules/streaming/link-telemetry.ts";
import {
	clearOtaStreamingMarker,
	initialOtaStreamLiveness,
	setOtaStreamingMarker,
} from "../modules/streaming/ota-streaming-marker.ts";
import { acceptStartAudio } from "../modules/streaming/start-audio.ts";
import {
	StreamStartCancelled,
	StreamStartFailure,
} from "../modules/streaming/start-failure-taxonomy.ts";
import { bindLaunchProof } from "../modules/streaming/stream-launch-guard.ts";
import {
	assertEngineDispatch,
	beginSenderLaunch,
} from "../modules/streaming/stream-launch-ownership.ts";
import { LaunchProof } from "../modules/streaming/stream-launch-proof.ts";
import * as owner from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import { spawnStreamingLoop } from "../modules/streaming/streamloop/process-runner.ts";
import { launchOnBond } from "../modules/streaming/streamloop/session.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import {
	AUDIO_SOURCE_PROBE_FAILED,
	startStream,
} from "../modules/streaming/streamloop/start-stream.ts";
import { flushEvidence } from "./helpers/stream-engine-evidence.ts";

function harness(overrides: Partial<owner.StreamSessionOrchestratorDeps> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "retire-"));
	const marker = join(dir, "streaming");
	const prior = process.env.CERALIVE_STREAMING_MARKER;
	process.env.CERALIVE_STREAMING_MARKER = marker;
	const boot = crypto.randomUUID();
	const proof = new LaunchProof({
		boot: () => boot,
		namespace: () => "pid:[1]/time:[2]",
		process: () => ({ pid: 71, birth: "456", parent: process.pid }),
	});
	proof.restore(() => true);
	const unbind = bindLaunchProof(proof);
	onTestFinished(() => {
		unbind();
		resetLifecycleInterlock();
		if (prior === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
		else process.env.CERALIVE_STREAMING_MARKER = prior;
		rmSync(dir, { recursive: true, force: true });
	});
	let sequence = 0;
	const alarms = new Map<number, { ms: number; fire: () => void }>();
	const schedule = (fire: () => void, ms: number) => {
		alarms.set(++sequence, { fire, ms });
		return sequence;
	};
	const cancel = (id: number | ReturnType<typeof setTimeout>) => {
		if (typeof id === "number") alarms.delete(id);
	};
	const events: string[] = [];
	const session = owner.createStreamSessionOrchestrator({
		createAttemptId: () => "cut",
		launchProof: () => proof,
		initialLiveness: initialOtaStreamLiveness,
		admitLifecycle: () => tryAcquireLifecycle("streaming"),
		setStreamingStatus: (live) => events.push(`live:${live}`),
		stopRuntime: async () => {
			events.push("global-stop");
		},
		queryRuntime: async () => {
			events.push("read");
			return "idle";
		},
		markStreamingForOta: setOtaStreamingMarker,
		unmarkStreamingForOta: () => {
			events.push("clear");
			return clearOtaStreamingMarker();
		},
		scheduleLaunchDeadline: schedule,
		cancelLaunchDeadline: cancel,
		scheduleTimeout: schedule,
		cancelTimeout: cancel,
		stopDeadlineMs: 12,
		...overrides,
	});
	const exit = Promise.withResolvers<number>();
	const spawn = () => {
		const sender = beginSenderLaunch();
		if (!sender) throw new Error("no sender");
		sender.observe({ pid: 71, exited: exit.promise });
		return sender;
	};
	const fire = (ms: number) => {
		for (const [id, alarm] of [...alarms]) {
			if (alarm.ms === ms && alarms.delete(id)) alarm.fire();
		}
	};
	const held = async () => {
		expect(currentLifecycleHolder()).toBeUndefined();
		expect(existsSync(marker)).toBe(true);
		expect(session.streamLiveness()).toBe("unknown");
		expect(tryAcquireModemMutation("usb:a")).toEqual({
			admitted: false,
			refusal: "streaming_active",
		});
		expect(
			(await session.start({ origin: "ui", launch: async () => {} })).result,
		).toBe("busy");
	};
	return { session, events, exit, spawn, fire, alarms, proof, held };
}

const refused = () =>
	new StreamStartFailure({
		attemptId: "cut",
		phase: "params",
		class: "start_invalid",
		code: "cancelled_launch",
		retriable: false,
	});

function productionRetirement() {
	const { retireRuntime } = streamSessionProductionDeps;
	if (!retireRuntime) throw new Error("missing production retirement");
	return harness({ retireRuntime });
}

test("loss and reconnect cannot turn a rejected adapter close into an empty successful sweep", async () => {
	const h = productionRetirement();
	await h.session.start({
		origin: "ui",
		launch: async () => {
			await captureAdapterLeases(1, []);
		},
	});
	const original = PublicationLeases.prototype.close;
	const refusedClose = new Error("adapter still open");
	const attempts: PublicationLeases[] = [];
	let allow = false;
	using closing = spyOn(
		PublicationLeases.prototype,
		"close",
	).mockImplementation(async function (this: PublicationLeases) {
		attempts.push(this);
		if (!allow) throw refusedClose;
		await original.call(this);
	});
	try {
		await expect(h.session.retireLostSession()).rejects.toBe(refusedClose);
		await expect(h.session.reconcileLostSession(() => true)).rejects.toBe(
			refusedClose,
		);
		await h.held();
		expect(h.events).toEqual(["live:true"]);
		allow = true;
		await h.session.reconcileLostSession(() => true);
		expect(attempts).toHaveLength(3);
		expect(new Set(attempts).size).toBe(1);
		expect(h.events).toEqual(["live:true", "read", "clear", "live:false"]);
		expect(h.session.streamLiveness()).toBe("idle");
	} finally {
		closing.mockRestore();
		await closeAdapterLeases(true);
	}
});

test.each(["publish", "audio"] as const)(
	"%s failure before spawn preserves the launch error and blocks until the same adapter is closed",
	async (phase) => {
		const h = harness();
		const fault = refused();
		const config = getConfig();
		const previousSource = config.asrc;
		config.asrc = "HDMI";
		using publication = spyOn(
			preparation,
			"prepareSrtlaIpAddresses",
		).mockImplementation(async () => {
			await captureAdapterLeases(1, []);
			if (phase === "publish") throw fault;
			return {
				ok: true,
				changed: true,
				generation: 1,
				sidecarPath: "ips.bindmap.json",
			};
		});
		const original = PublicationLeases.prototype.close;
		const attempts: PublicationLeases[] = [];
		let allow = false;
		using closing = spyOn(
			PublicationLeases.prototype,
			"close",
		).mockImplementation(async function (this: PublicationLeases) {
			attempts.push(this);
			if (!allow) throw new Error("adapter still open");
			await original.call(this);
		});
		try {
			const result = await h.session.start({
				origin: "ui",
				launch: async ({ generation, attemptId }) => {
					const response = await launchOnBond(
						"192.0.2.3",
						generation,
						attemptId,
						() =>
							startStream(
								{
									source: "hdmi",
									name: "Test HDMI",
									hardware: "rk3588",
									description: "test",
									supportsAudio: true,
									supportsResolutionOverride: false,
									supportsFramerateOverride: false,
									audio_kind: "selectable",
								},
								"192.0.2.3",
								5000,
								"sid",
								{
									probe: () =>
										Promise.reject(new AudioProbeTimeoutError("HDMI")),
								},
								attemptId,
								undefined,
								acceptStartAudio(),
							),
					);
					if (!response.success)
						throw new StreamStartFailure({
							...fault.failure,
							class: response.failureClass ?? "engine_internal",
							code: response.error,
						});
				},
			});
			expect(result).toMatchObject({
				result: "failed",
				failure:
					phase === "publish"
						? { code: "cancelled_launch" }
						: {
								class: "audio_source_unavailable",
								code: AUDIO_SOURCE_PROBE_FAILED,
							},
			});
			expect(publication).toHaveBeenCalledTimes(1);
			await h.held();
			await h.session.reconcile();
			await h.held();
			expect(h.events).toEqual([]);
			allow = true;
			await h.session.reconcile();
			expect(new Set(attempts).size).toBe(1);
			expect(h.events).toEqual(["read", "clear", "live:false"]);
			expect(
				(await h.session.start({ origin: "ui", launch: async () => {} }))
					.result,
			).toBe("started");
		} finally {
			config.asrc = previousSource;
			closing.mockRestore();
			await closeAdapterLeases(true);
		}
	},
);

test("a failed telemetry disposal can retire only after retry of its detached owner", async () => {
	const h = harness();
	await captureAdapterLeases(1, []);
	using closing = spyOn(
		PublicationLeases.prototype,
		"close",
	).mockRejectedValueOnce(new Error("still open"));
	try {
		const result = await h.session.start({
			origin: "ui",
			launch: async () => {
				const tx = createLaunchTransaction("cut");
				h.spawn();
				tx.register(() => h.exit.resolve(0));
				tx.register(retireLinkTelemetry, "telemetry");
				await tx.rollback();
				throw refused();
			},
		});
		expect(result).toMatchObject({
			result: "failed",
			failure: { code: "cancelled_launch" },
		});
		expect(closing).toHaveBeenCalledTimes(1);
		await h.held();
		await h.session.reconcile();
		expect(closing).toHaveBeenCalledTimes(2);
		expect(h.events).toEqual(["read", "clear", "live:false"]);
	} finally {
		closing.mockRestore();
		await closeAdapterLeases(true);
	}
});

test("a pre-spawn close held through Stop retains the marker until fresh vacancy", async () => {
	const h = harness();
	const pending = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	using publish = spyOn(
		preparation,
		"prepareSrtlaIpAddresses",
	).mockImplementation(async () => {
		await captureAdapterLeases(1, []);
		throw refused();
	});
	using closing = spyOn(
		PublicationLeases.prototype,
		"close",
	).mockImplementationOnce(async () => {
		entered.resolve();
		await pending.promise;
	});
	const start = h.session.start({
		origin: "ui",
		launch: async ({ generation, attemptId }) => {
			await launchOnBond("192.0.2.3", generation, attemptId, async () => {
				throw new Error("unexpected launch");
			});
		},
	});
	try {
		await entered.promise;
		const stop = h.session.stop("operator");
		h.fire(12);
		await flushEvidence();
		expect((await start).result).toBe("cancelled");
		expect(await stop).toEqual({ result: "stopping" });
		await h.held();
		expect(h.events).toEqual([]);
		expect(publish).toHaveBeenCalledTimes(1);
		expect(closing).toHaveBeenCalledTimes(1);
		pending.resolve();
		await flushEvidence();
		expect(h.events).toEqual(["read", "clear", "live:false"]);
	} finally {
		pending.resolve();
		await closeAdapterLeases(true);
	}
});

test("natural sender exit and strict engine loss join the same pending adapter disposal", async () => {
	const h = productionRetirement();
	await h.session.start({
		origin: "ui",
		launch: async () => {
			await captureAdapterLeases(1, []);
		},
	});
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const original = PublicationLeases.prototype.close;
	using closing = spyOn(
		PublicationLeases.prototype,
		"close",
	).mockImplementation(async function (this: PublicationLeases) {
		entered.resolve();
		await release.promise;
		await original.call(this);
	});
	const child = spawnStreamingLoop(
		{ command: "/usr/bin/true", role: "srtla_send" },
		[],
		() => {},
	);
	try {
		expect(await child.proc.exited).toBe(0);
		await entered.promise;
		const loss = h.session.retireLostSession();
		const recovery = h.session.reconcileLostSession(() => true);
		await flushEvidence();
		const before = [...h.events];
		release.resolve();
		await Promise.all([loss, recovery]);
		expect(before).toEqual(["live:true"]);
		expect(closing).toHaveBeenCalledTimes(1);
		expect(h.events).toEqual(["live:true", "read", "clear", "live:false"]);
	} finally {
		release.resolve();
		await child.proc.exited;
		await closeAdapterLeases(true);
	}
});

test.each([false, true])(
	"operator joining passive authority release only reports stopped after unmark, failure=%s",
	async (fail) => {
		const target = newBoundStream(
			crypto.randomUUID(),
			crypto.randomUUID(),
			true,
		);
		const release = Promise.withResolvers<void>();
		let observation = false;
		let unmarks = 0;
		const h = harness({
			streamAuthority: () => true,
			stopTarget: () => target,
			unmarkStreamingForOta: () => {
				unmarks++;
				return !fail && clearOtaStreamingMarker();
			},
			stopRuntime: async (_gen, _confirm, request) => {
				observation = request?.observeOnly === true;
				await release.promise;
				const facts = request?.facts;
				if (!facts) throw new Error("missing admitted Stop");
				facts.vacancy = facts.beforeObservation?.();
				expect(facts.vacancy).toBeDefined();
			},
		});
		await h.session.start({
			origin: "ui",
			launch: async () => {
				h.spawn();
			},
		});
		h.exit.resolve(0);
		await h.exit.promise;
		h.session.noteEngineStatus({
			type: "status",
			seq: 1,
			state: "idle",
			streaming: false,
		});
		expect(observation).toBe(true);
		const join = h.session.stopForCaller("operator");
		release.resolve();
		const result = await join.flight;
		expect(unmarks).toBe(1);
		if (fail) {
			expect(result).toEqual({
				result: "stop_failed",
				reason: "release_unproven",
				confirmation: "unconfirmed",
			});
			await h.held();
		} else {
			expect(result).toEqual({ result: "stopped" });
			expect(h.session.streamLiveness()).toBe("idle");
			expect(h.proof.held).toBe(false);
		}
	},
);

test("a direct authority Stop cannot report stopped on a failed final unmark", async () => {
	const target = newBoundStream(crypto.randomUUID(), crypto.randomUUID(), true);
	const h = harness({
		streamAuthority: () => true,
		stopTarget: () => target,
		unmarkStreamingForOta: () => false,
		stopRuntime: async (_generation, _confirm, request) => {
			const facts = request?.facts;
			if (!facts) throw new Error("no target");
			facts.vacancy = facts.beforeObservation?.();
		},
	});
	await h.session.start({
		origin: "ui",
		launch: async () => {
			h.spawn();
		},
	});
	h.exit.resolve(0);
	await h.exit.promise;
	expect(await h.session.stop("operator")).toEqual({
		result: "stop_failed",
		reason: "release_unproven",
		confirmation: "unconfirmed",
	});
	await h.held();
});

test.each([false, true])(
	"operator joining a dispatched Start cut waits for unmark, failure=%s",
	async (fail) => {
		const target = newBoundStream(
			crypto.randomUUID(),
			crypto.randomUUID(),
			true,
		);
		const launch = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let unmarks = 0;
		const h = harness({
			streamAuthority: () => true,
			stopTarget: () => target,
			unmarkStreamingForOta: () => {
				unmarks++;
				return !fail && clearOtaStreamingMarker();
			},
			stopRuntime: async (_gen, _confirm, request) => {
				await release.promise;
				const facts = request?.facts;
				if (!facts) throw new Error("missing Stop");
				facts.vacancy = facts.beforeObservation?.();
				expect(facts.vacancy).toBeDefined();
			},
		});
		const start = h.session.start({
			origin: "ui",
			launch: async () => {
				h.spawn();
				await launch.promise;
				throw refused();
			},
		});
		const machine = h.session.stop("reconfigure");
		const joined = h.session.stopForCaller("operator");
		h.exit.resolve(0);
		launch.resolve();
		await flushEvidence();
		release.resolve();
		const answer = await joined.flight;
		expect(await machine).toEqual(answer);
		expect(await start).toMatchObject({
			result: "cancelled",
			stopCause: "operator",
		});
		if (fail) {
			expect(answer).toEqual({
				result: "stop_failed",
				reason: "release_unproven",
				confirmation: "unconfirmed",
			});
			await h.held();
		} else {
			expect(answer).toEqual({ result: "stopped" });
			expect(unmarks).toBe(1);
			expect(h.session.streamLiveness()).toBe("idle");
		}
	},
);

test("delayed publication failure never closes a successor sharing the same public generation", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const first = refused();
	using publication = spyOn(
		preparation,
		"prepareSrtlaIpAddresses",
	).mockImplementationOnce(async () => {
		await captureAdapterLeases(1, []);
		entered.resolve();
		await release.promise;
		throw first;
	});
	using closing = spyOn(PublicationLeases.prototype, "close");
	const old = launchOnBond("192.0.2.3", 1, "cut", async () => {
		throw new Error("unexpected launch");
	});
	try {
		await entered.promise;
		await closeAdapterLeases(true);
		await captureAdapterLeases(1, []);
		release.resolve();
		await expect(old).rejects.toBe(first);
		expect(publication).toHaveBeenCalledTimes(1);
		expect(closing).toHaveBeenCalledTimes(1);
		await closeAdapterLeases(true);
		expect(closing).toHaveBeenCalledTimes(2);
	} finally {
		release.resolve();
		await closeAdapterLeases(true);
	}
});

test("rollback starts independent sender retirement in reverse order without waiting for Cancel", async () => {
	const tx = createLaunchTransaction("cut");
	const cancel = Promise.withResolvers<void>();
	const calls: string[] = [];
	tx.register(() => {
		calls.push("sender");
	});
	tx.register(() => {
		calls.push("cancel");
		return cancel.promise;
	});
	const first = tx.rollback();
	try {
		expect(tx.rollback()).toBe(first);
		expect(calls).toEqual(["cancel", "sender"]);
	} finally {
		cancel.resolve();
		await first;
	}
	expect(calls).toEqual(["cancel", "sender"]);
});

for (const expired of [false, true]) {
	test(`Stop ${expired ? "after" : "before"} expiry bounds both callers while exact cleanup remains owed`, async () => {
		const h = harness();
		const cancel = Promise.withResolvers<void>();
		const started = h.session.start({
			origin: "ui",
			launch: async () => {
				const tx = createLaunchTransaction("cut");
				h.spawn();
				tx.register(() => h.exit.resolve(0));
				tx.register(() => cancel.promise);
				await tx.rollback();
				throw refused();
			},
		});
		let outcome: Awaited<typeof started> | undefined;
		void started.then((value) => {
			outcome = value;
		});
		if (expired) h.fire(10_000);
		const before = [...h.alarms.keys()];
		const stop = h.session.stop("reconfigure");
		const first = [...h.alarms.keys()];
		const join = h.session.stop("operator");
		try {
			expect([...h.alarms.keys()]).toEqual(first);
			if (expired) expect(first).toEqual(before);
			h.fire(12);
			await flushEvidence();
			expect(outcome).toEqual({
				result: "cancelled",
				attemptId: "cut",
				stopCause: "operator",
			});
			expect(await stop).toEqual({ result: "stopping" });
			expect(await join).toEqual({ result: "stopping" });
			expect(await h.session.stop("operator")).toEqual({ result: "stopping" });
			h.session.noteEngineStatus({
				type: "status",
				seq: 1,
				state: "idle",
				streaming: false,
			});
			await h.session.reconcile();
			await h.held();
			expect(h.events).toEqual([]);
		} finally {
			cancel.resolve();
			await flushEvidence();
		}
		expect(h.events).toEqual(["read", "clear", "live:false"]);
		expect(h.session.streamLiveness()).toBe("idle");
		expect(h.alarms.size).toBe(0);
		await h.session.stop("operator");
		await h.session.reconcile();
		expect(h.events.filter((event) => event === "clear")).toHaveLength(1);
		expect(
			(await h.session.start({ origin: "ui", launch: async () => {} })).result,
		).toBe("started");
	});
}

test.each(["admitUpdate", "prepare"] as const)(
	"Stop releases an unanswered %s without a late launch",
	async (stage) => {
		const gate = Promise.withResolvers<never>();
		const h = harness(
			stage === "admitUpdate" ? { admitUpdate: () => gate.promise } : {},
		);
		let settled = false;
		const call = h.session
			.start({
				origin: "ui",
				...(stage === "prepare" && { prepare: () => gate.promise }),
				launch: async () => {
					h.events.push("launch");
				},
			})
			.then((result) => {
				settled = true;
				return result;
			});
		await h.session.stop("operator");
		await flushEvidence();
		const before = [settled, currentLifecycleHolder()];
		gate.reject(new Error("late admission"));
		const answer = await Promise.allSettled([call]);
		expect(before).toEqual([true, undefined]);
		expect(answer).toEqual([
			{
				status: "fulfilled",
				value: { result: "cancelled", attemptId: "cut", stopCause: "operator" },
			},
		]);
		expect(h.events).toEqual([]);
	},
);

test("recovery wait answers an operator cut without lowering the barrier", async () => {
	const recovery = Promise.withResolvers<void>();
	const h = harness({ awaitRecovery: () => recovery.promise });
	let answer: string | undefined;
	const start = h.session
		.start({
			origin: "autostart",
			launch: async () => {
				h.events.push("launch");
			},
		})
		.then((result) => {
			answer = result.result;
		});
	await h.session.stop("operator");
	await flushEvidence();
	const before = answer;
	recovery.resolve();
	await start;
	expect(before).toBe("cancelled");
	expect(h.events).not.toContain("launch");
});

test.each(["clear", "stop"])(
	"replay lowers before sender exit: %s keeps physical exclusion",
	async (action) => {
		const replay = Promise.withResolvers<void>();
		const waiting = Promise.withResolvers<void>();
		let raised = false;
		const h = harness({
			recoveryPending: () => raised,
			awaitRecovery: async () => {
				if (!raised) return;
				waiting.resolve();
				await replay.promise;
			},
		});
		const ids: string[] = [];
		const verdicts: string[] = [];
		const starting = h.session.start({
			origin: "restoration",
			launch: async () => {
				if (!ids.length) {
					ids.push(h.spawn().physicalId);
					raised = true;
					assertEngineDispatch();
				}
				const next = beginSenderLaunch();
				if (!next) throw new Error("missing replacement");
				ids.push(next.physicalId);
				next.observe({ pid: 71, exited: new Promise(() => {}) });
			},
		});
		void starting.then((result) => verdicts.push(result.result));
		await Promise.race([starting, waiting.promise]);
		raised = false;
		replay.resolve();
		await flushEvidence();
		try {
			await h.held();
			expect(verdicts).toEqual([]);
			expect(ids).toHaveLength(1);
			if (action === "stop") {
				await h.session.stop("operator");
				expect(await starting).toEqual({
					result: "cancelled",
					attemptId: "cut",
					stopCause: "operator",
				});
			}
		} finally {
			h.exit.resolve(0);
			await starting;
		}
		if (action === "clear") {
			expect(await starting).toEqual({ result: "started", attemptId: "cut" });
			expect(new Set(ids).size).toBe(2);
			expect(h.proof.evidence?.publicId).toBe("cut");
			expect(h.events.slice(-3)).toEqual(["clear", "live:false", "live:true"]);
		} else expect(ids).toHaveLength(1);
		expect(h.events).not.toContain("global-stop");
	},
);

test("the primary-only continuation cannot acquire until its previous sender and observation retire", async () => {
	const h = harness();
	const ids: string[] = [];
	const result = await h.session.start({
		origin: "restoration",
		launch: async (context) => {
			const tx = createLaunchTransaction("cut");
			const first = h.spawn();
			ids.push(first.physicalId);
			tx.register(() => h.exit.resolve(0));
			await tx.rollback();
			if ((await context.releaseBeforeRetry?.()) === false) throw refused();
			const second = beginSenderLaunch();
			if (!second) throw new Error("no replacement");
			ids.push(second.physicalId);
			second.observe({ pid: 71, exited: new Promise(() => {}) });
		},
	});
	expect(result.result).toBe("started");
	expect(new Set(ids).size).toBe(2);
	expect(h.events).toEqual(["read", "clear", "live:true"]);
	expect(h.proof.evidence?.physicalId).toBe(ids[1]);
	expect(h.proof.evidence?.state).toBe("committed");
});

test("a late acquisition keeps protection through its exact close, not just launch completion", async () => {
	const h = harness({
		retryPolicy: {
			maxAttempts: 1,
			totalBudgetMs: 500,
			baseDelayMs: 1,
			maxDelayMs: 1,
		},
	});
	const pending = Promise.withResolvers<string>();
	const close = Promise.withResolvers<void>();
	const start = h.session.start({
		origin: "ui",
		launch: async () => {
			const tx = createLaunchTransaction("cut", {
				timers: {
					schedule: (fire) => {
						fire();
						return 0;
					},
					cancel: () => {},
				},
			});
			try {
				await tx.acquirePhase(
					"connect",
					() => pending.promise,
					(id) => {
						h.events.push(id);
						return close.promise;
					},
				);
			} finally {
				await tx.rollback();
			}
		},
	});
	await flushEvidence();
	h.fire(12);
	await flushEvidence();
	try {
		pending.resolve("old-client");
		await flushEvidence();
		await h.session.reconcile();
		await h.held();
		expect(h.events).toEqual(["old-client"]);
	} finally {
		close.resolve();
		await flushEvidence();
	}
	expect((await start).result).toBe("failed");
	expect(h.events).toEqual(["old-client", "read", "clear", "live:false"]);
});

test("rejected local cleanup is not an exit receipt, even after repeated Idle", async () => {
	const h = harness();
	const warnings: string[] = [];
	await h.session.start({
		origin: "ui",
		launch: async () => {
			const tx = createLaunchTransaction("cut", {
				warn: (message) => warnings.push(message),
			});
			tx.register(async () => {
				throw new Error("resource still open");
			});
			await tx.rollback();
			throw refused();
		},
	});
	expect(warnings).toHaveLength(1);
	h.session.noteEngineStatus({
		type: "status",
		seq: 2,
		state: "idle",
		streaming: false,
	});
	await h.session.reconcile();
	await h.held();
	expect(h.events).toEqual([]);
});

test("an abandoned launch adopts but never automatically stops another live stream", async () => {
	const h = harness({ queryRuntime: async () => "streaming" });
	await h.session.start({
		origin: "ui",
		launch: async () => {
			const tx = createLaunchTransaction("cut");
			h.spawn();
			tx.register(() => h.exit.resolve(0));
			await tx.rollback();
			throw new StreamStartCancelled(refused().failure, "unknown", true);
		},
	});
	await flushEvidence();
	expect(h.session.streamLiveness()).toBe("streaming");
	await h.session.stop("sender_loss");
	expect(h.events).toEqual(["live:true"]);
	expect(h.proof.held).toBe(true);
});

test.each(["same", "other", "replacement", "unknown"] as const)(
	"owned sender loss after target change: %s",
	async (peer) => {
		const first = newBoundStream(
			crypto.randomUUID(),
			crypto.randomUUID(),
			true,
		);
		let target: typeof first | undefined = first;
		const h = harness({
			streamAuthority: () => true,
			stopTarget: () => target,
		});
		await h.session.start({
			origin: "ui",
			launch: async () => {
				h.spawn();
			},
		});
		expect(h.proof.evidence?.stream).toEqual({
			instance: first.instance,
			id: first.id,
		});
		if (peer === "other")
			target = newBoundStream(first.instance, crypto.randomUUID(), true);
		if (peer === "replacement")
			target = newBoundStream(crypto.randomUUID(), first.id, true);
		if (peer === "unknown") target = undefined;
		h.exit.resolve(0);
		await h.session.stop("sender_loss");
		await flushEvidence();
		expect(h.events.filter((event) => event === "global-stop")).toHaveLength(
			peer === "same" ? 1 : 0,
		);
		if (peer !== "same") {
			expect(h.events).not.toContain("clear");
			expect(h.proof.held).toBe(true);
		}
	},
);

test("a Stop cannot outlive its lease budget when an owner registers cleanup after expiry", async () => {
	const h = harness();
	const delayed = Promise.withResolvers<void>();
	const lateClose = Promise.withResolvers<void>();
	const start = h.session.start({
		origin: "ui",
		launch: async () => {
			await delayed.promise;
			const tx = createLaunchTransaction("cut");
			tx.register(() => {
				h.events.push("late-close");
				return lateClose.promise;
			});
		},
	});
	h.fire(10_000);
	const stop = h.session.stop("operator");
	h.fire(12);
	await flushEvidence();
	await h.held();
	expect((await start).result).toBe("cancelled");
	expect(await stop).toEqual({ result: "stopping" });
	delayed.resolve();
	await flushEvidence();
	await h.held();
	expect(h.events).toEqual(["late-close"]);
	lateClose.resolve();
	await flushEvidence();
	expect(h.events).toEqual(["late-close", "read", "clear", "live:false"]);
});

test("a legacy deadline owns only its original transaction when a Stop joins after dispatch", async () => {
	const reply = Promise.withResolvers<void>();
	const launch = Promise.withResolvers<void>();
	const h = harness({
		stopRuntime: async (_generation, _unknown, request) => {
			h.events.push("legacy-stop");
			await request?.facts?.retireLaunch?.();
			await reply.promise;
		},
	});
	const start = h.session.start({
		origin: "ui",
		launch: async ({ registerRollback }) => {
			const tx = createLaunchTransaction("cut");
			h.spawn();
			tx.register(() => {
				h.events.push("sender");
				h.exit.resolve(0);
			});
			registerRollback?.({ kind: "legacy-dispatched" });
			await launch.promise;
		},
	});
	h.fire(10_000);
	const before = [...h.events];
	const stop = h.session.stop("operator");
	h.fire(12);
	await flushEvidence();
	await h.held();
	reply.resolve();
	launch.resolve();
	await stop;
	expect((await start).result).toBe("cancelled");
	await flushEvidence();
	expect(before).toEqual(["legacy-stop", "sender"]);
	expect(h.events).toEqual([
		"legacy-stop",
		"sender",
		"read",
		"clear",
		"live:false",
	]);
});

test("an unresolved launch after a failed Stop never calls Stop on a replacement, even on repeat", async () => {
	const h = harness();
	const release = Promise.withResolvers<void>();
	const start = h.session.start({
		origin: "ui",
		launch: async () => {
			h.spawn();
			await release.promise;
		},
	});
	const stop = h.session.stop("operator");
	h.fire(12);
	await flushEvidence();
	await stop;
	await start;
	release.resolve();
	await flushEvidence();
	await h.session.stop("operator");
	const events = [...h.events];
	h.exit.resolve(0);
	await flushEvidence();
	expect(events).not.toContain("global-stop");
	expect(h.session.streamLiveness()).toBe("idle");
});

test("old scoped Prepare stays held after an operator cut even through fresh Idle", async () => {
	const h = harness();
	const gate = Promise.withResolvers<void>();
	const started = h.session.start({
		origin: "ui",
		launch: async () => {
			const tx = createLaunchTransaction("cut");
			const sender = h.spawn();
			sender.beforeWrite({
				mode: "scoped",
				instance: crypto.randomUUID(),
				stage: "prepare",
				handle: null,
				attempt: null,
			});
			tx.register(() => h.exit.resolve(0));
			await gate.promise;
			await tx.rollback();
			throw refused();
		},
	});
	const stop = h.session.stop("operator");
	gate.resolve();
	await started;
	expect((await stop).result).not.toBe("stopped");
	await h.session.reconcile();
	await h.held();
	expect(h.events).not.toContain("global-stop");
	expect(h.events).not.toContain("clear");
	expect(h.proof.evidence?.reservationReleased).toBe(false);
});

test("an ordinary live Stop never answers stopped while the exact sender is still pending", async () => {
	const h = harness();
	await h.session.start({
		origin: "ui",
		launch: async () => {
			h.spawn();
		},
	});
	const stop = await h.session.stop("operator");
	await flushEvidence();
	await h.held();
	expect(stop.result).not.toBe("stopped");
	h.exit.resolve(0);
	await flushEvidence();
	expect(h.session.streamLiveness()).toBe("idle");
	expect(h.events.filter((event) => event === "clear")).toHaveLength(1);
});

test("an unsolicited legacy end retires the local sender before a fresh read, without Stop", async () => {
	const h = harness({
		retireRuntime: async () => {
			h.events.push("local");
			h.exit.resolve(0);
		},
	});
	await h.session.start({
		origin: "ui",
		launch: async () => {
			h.spawn();
		},
	});
	h.session.noteEngineStatus({
		type: "status",
		seq: 2,
		state: "idle",
		streaming: false,
	});
	await flushEvidence();
	expect(h.events).toEqual([
		"live:true",
		"local",
		"read",
		"clear",
		"live:false",
	]);
	expect(h.session.streamLiveness()).toBe("idle");
});

async function legacyCapture() {
	let now = 0;
	let sequence = 0;
	const deadlines = new Map<number, { due: number; fire: () => void }>();
	const advanceTo = async (end: number) => {
		for (;;) {
			const next = [...deadlines].sort((a, b) => a[1].due - b[1].due)[0];
			if (!next || next[1].due > end) break;
			deadlines.delete(next[0]);
			now = next[1].due;
			next[1].fire();
			await flushEvidence();
		}
		now = end;
		await flushEvidence();
	};
	const cleanup = Promise.withResolvers<void>();
	const read = Promise.withResolvers<"idle" | "streaming">();
	const h = harness({
		now: () => now,
		stopDeadlineMs: 12_000,
		scheduleTimeout: (fire, ms) => {
			deadlines.set(++sequence, { due: now + ms, fire });
			return sequence;
		},
		cancelTimeout: (id) => {
			if (typeof id === "number") deadlines.delete(id);
		},
		retireRuntime: async () => {
			h.events.push("local");
			await h.exit.promise;
			await cleanup.promise;
		},
		queryRuntime: () => {
			h.events.push("read");
			return read.promise;
		},
	});
	expect(
		await h.session.start({
			origin: "ui",
			launch: async () => {
				h.spawn();
			},
		}),
	).toMatchObject({ result: "started" });
	h.session.noteEngineStatus(
		statusEventSchema.parse({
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
					live_inputs: ["hdmi"],
					degraded_inputs: [],
					failover_rate_policy: "retime",
					transition: { kind: "adapt", since_ms: 1 },
				},
			},
		}),
	);
	const eos = (seq: number) =>
		h.session.noteEngineStatus({
			type: "status",
			seq,
			state: "idle",
			streaming: false,
		});
	return { ...h, advanceTo, eos, cleanup, read };
}

test("a first profile after legacy EOS cannot stop a successor during or after retirement", async () => {
	const h = await legacyCapture();
	// Finish capture without a ticket. Only sender retirement is pending at EOS.
	await h.advanceTo(65_000);
	h.eos(2);
	const during = h.session.stopForProfileRestart();
	await h.advanceTo(76_000);
	expect(h.events).toEqual(["live:true", "local"]);
	expect(during).toBe("unconfirmed");
	await h.held();

	h.exit.resolve(0);
	h.cleanup.resolve();
	await flushEvidence();
	expect(h.events).toEqual(["live:true", "local", "read"]);
	h.read.resolve("streaming");
	await flushEvidence();
	expect(h.session.streamLiveness()).toBe("streaming");
	expect(h.session.stopForProfileRestart()).toBe("unconfirmed");
	expect(h.events).toEqual(["live:true", "local", "read", "live:true"]);
	expect(h.proof.held).toBe(true);
	await h.session.stop("operator");
	expect(h.events.filter((event) => event === "global-stop")).toHaveLength(1);
});

test("joined profiles keep the original 77s capture deadline across legacy EOS", async () => {
	const h = await legacyCapture();
	using stop = spyOn(owner, "stopForProfileRestart").mockImplementation(
		h.session.stopForProfileRestart,
	);
	using start = spyOn(owner, "startStreamSession").mockResolvedValue({
		result: "busy",
		attemptId: "unexpected-restart",
	});
	const saved: number[] = [];
	onTestFinished(resetSetProfile);
	wireSetProfile();
	configureSetProfile({
		getCaps: () => ({
			supportedProfiles: undefined,
			supportsFec: false,
			latencyRange: undefined,
		}),
		persist: ({ latencyMs }) => saved.push(latencyMs),
	});
	const change = (commandId: string, latencyMs: number) =>
		handleSetProfile({
			commandId,
			config: {
				presetId: "custom",
				latencyMs,
				fecEnabled: false,
				recoveryMode: "standard",
			},
		});
	const first = "parked";
	const second = "joined";
	const third = "after-expiry";
	await h.advanceTo(5_000);
	const older = change(first, 2000);
	await h.advanceTo(35_000);
	h.eos(2);
	await h.advanceTo(60_000);
	const newest = change(second, 3000);
	const replay = change(second, 3000);
	await h.advanceTo(81_999);
	expect(await Promise.race([older, newest, replay, "pending"])).toBe(
		"pending",
	);
	expect(h.events).toEqual(["live:true", "local"]);
	await h.held();

	await h.advanceTo(82_000);
	const unconfirmed = {
		commandId: second,
		status: "unapplied",
		reason: "profile_restart_unconfirmed",
	} as const;
	expect(await Promise.race([older, "pending"])).toEqual({
		commandId: first,
		status: "unapplied",
		reason: "profile_superseded",
	});
	expect(await Promise.race([newest, "pending"])).toEqual(unconfirmed);
	expect(await Promise.race([replay, "pending"])).toEqual(unconfirmed);
	const later = change(third, 4000);
	h.eos(3);
	await h.advanceTo(105_000);
	expect(await Promise.race([later, "pending"])).toEqual({
		...unconfirmed,
		commandId: third,
	});
	expect(saved).toEqual([2000, 3000, 4000]);
	expect(stop).toHaveBeenCalledTimes(3);
	await h.held();
	h.exit.resolve(0);
	await flushEvidence();
	expect(h.events).toEqual(["live:true", "local"]);
	await h.held();
	h.cleanup.resolve();
	await flushEvidence();
	expect(h.events).toEqual(["live:true", "local", "read"]);
	await h.held();
	h.read.resolve("idle");
	await flushEvidence();
	expect(h.events).toEqual([
		"live:true",
		"local",
		"read",
		"clear",
		"live:false",
	]);
	expect(h.session.streamLiveness()).toBe("idle");
	expect(h.proof.held).toBe(false);
	expect(start).not.toHaveBeenCalled();
});

test.each(["fast vacancy", "cleanup rejected", "late successor"] as const)(
	"legacy capture EOS never grants a parked profile restart / %s",
	async (outcome) => {
		const h = await legacyCapture();
		const restart = h.session.stopForProfileRestart();
		if (!restart || restart === "unconfirmed")
			throw new Error("missing parked profile cut");
		await h.advanceTo(30_000);
		h.eos(2);
		h.exit.resolve(0);
		await flushEvidence();
		expect(h.events).toEqual(["live:true", "local"]);
		if (outcome === "cleanup rejected") {
			h.cleanup.reject(new Error("publication still held"));
			await flushEvidence();
			expect(await Promise.race([restart.stopped, "pending"])).toMatchObject({
				result: "stop_failed",
				reason: "local_cleanup_failed",
			});
			h.eos(3);
			await h.held();
			expect(h.events).toEqual(["live:true", "local"]);
		} else {
			h.cleanup.resolve();
			await flushEvidence();
			expect(h.events).toEqual(["live:true", "local", "read"]);
			if (outcome === "late successor") {
				await h.advanceTo(77_000);
				expect(await Promise.race([restart.stopped, "pending"])).toEqual({
					result: "stop_failed",
					reason: "release_unproven",
					confirmation: "unconfirmed",
				});
				await h.held();
				h.read.resolve("streaming");
				await flushEvidence();
				expect(h.session.streamLiveness()).toBe("streaming");
				expect(h.proof.held).toBe(true);
				expect(h.events).toEqual(["live:true", "local", "read", "live:true"]);
			} else {
				h.read.resolve("idle");
				await flushEvidence();
				expect(await Promise.race([restart.stopped, "pending"])).toEqual({
					result: "stopped",
				});
				expect(h.session.streamLiveness()).toBe("idle");
				expect(h.proof.held).toBe(false);
			}
		}
		expect(restart.current()).toBe(false);
	},
);

test("a failed profile cut cannot claim a later observer's Idle", async () => {
	const h = harness({
		stopRuntime: async () => {
			throw new Error("engine unreachable");
		},
	});
	const gate = Promise.withResolvers<void>();
	const start = h.session.start({
		origin: "ui",
		launch: async ({ registerRollback }) => {
			h.spawn();
			registerRollback?.({ kind: "legacy-dispatched" });
			await gate.promise;
			h.exit.resolve(0);
			throw refused();
		},
	});
	const restart = h.session.stopForProfileRestart();
	if (!restart || restart === "unconfirmed")
		throw new Error("missing profile cut");
	gate.resolve();
	await start;
	expect((await restart.stopped).result).toBe("stop_failed");
	await flushEvidence();
	expect(h.session.streamLiveness()).toBe("idle");
	expect(restart.current()).toBe(false);
});

test("a successful launch handed off after the cut retires its transaction, not another generation", async () => {
	const h = harness();
	const release = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const start = h.session.start({
		origin: "ui",
		launch: async () => {
			const tx = createLaunchTransaction("cut");
			h.spawn();
			tx.register(() => {
				h.events.push("retire");
				h.exit.resolve(0);
			});
			entered.resolve();
			await release.promise;
		},
	});
	await entered.promise;
	const restart = h.session.stopForProfileRestart();
	if (!restart || restart === "unconfirmed")
		throw new Error("cut not admitted");
	release.resolve();
	expect(await restart.stopped).toEqual({ result: "stopped" });
	expect((await start).result).toBe("cancelled");
	expect(restart.current()).toBe(true);
	expect(h.events).toEqual(["retire", "read", "clear", "live:false"]);
});

test("a retry waits for a new vacancy then takes a different physical owner", async () => {
	const vacancy = Promise.withResolvers<"idle">();
	const h = harness({ queryRuntime: () => vacancy.promise });
	const ids: string[] = [];
	const started = h.session.start({
		origin: "ui",
		launch: async () => {
			const tx = createLaunchTransaction("cut");
			const sender = beginSenderLaunch();
			if (!sender) throw new Error("missing physical launch");
			ids.push(sender.physicalId);
			if (ids.length !== 1) {
				sender.observe({ pid: 71, exited: h.exit.promise });
				return;
			}
			sender.notCreated();
			await tx.rollback();
			throw new StreamStartFailure({
				attemptId: "cut",
				phase: "connect",
				class: "engine_unavailable",
				retriable: true,
			});
		},
	});
	await flushEvidence();
	const delays = () => [...h.alarms.values()].map(({ ms }) => ms);
	const pending = delays();
	vacancy.resolve("idle");
	await flushEvidence();
	expect(delays()).toEqual([2000]);
	h.fire(2000);
	expect((await started).result).toBe("started");
	expect(pending).not.toContain(2000);
	expect(new Set(ids).size).toBe(2);
	expect(h.proof.evidence?.state).toBe("committed");
	h.exit.resolve(0);
});

test("Stop during a proved retry backoff spends neither another read nor another launch", async () => {
	const h = harness();
	let launches = 0;
	const start = h.session.start({
		origin: "ui",
		launch: async () => {
			launches++;
			const tx = createLaunchTransaction("cut");
			h.spawn();
			tx.register(() => h.exit.resolve(0));
			await tx.rollback();
			throw new StreamStartFailure({
				attemptId: "cut",
				phase: "connect",
				class: "engine_unavailable",
				retriable: true,
			});
		},
	});
	await flushEvidence();
	expect([...h.alarms.values()].map(({ ms }) => ms)).toEqual([2000]);
	expect(await h.session.stop("operator")).toEqual({ result: "stopped" });
	expect((await start).result).toBe("cancelled");
	h.fire(2000);
	expect(launches).toBe(1);
	expect(h.events.filter((event) => event === "read")).toHaveLength(1);
	expect(h.events.filter((event) => event === "clear")).toHaveLength(1);
	expect(currentLifecycleHolder()).toBeUndefined();
	expect(h.session.streamLiveness()).toBe("idle");
});

test("a live successor observed before retry stays protected and owned by neither Start", async () => {
	const h = harness({ queryRuntime: async () => "streaming" });
	const result = await h.session.start({
		origin: "ui",
		launch: async () => {
			const tx = createLaunchTransaction("cut");
			h.spawn();
			tx.register(() => h.exit.resolve(0));
			await tx.rollback();
			throw new StreamStartFailure({
				attemptId: "cut",
				phase: "connect",
				class: "engine_unavailable",
				retriable: true,
			});
		},
	});
	await flushEvidence();
	expect(result.result).toBe("failed");
	expect(h.session.streamLiveness()).toBe("streaming");
	expect(h.alarms.size).toBe(0);
	await h.session.stop("sender_loss");
	expect(h.events).toEqual(["live:true"]);
});

test("a stale pre-exit Idle cannot clear an abandoned launch or suppress its fresh read", async () => {
	const old = Promise.withResolvers<"idle">();
	const fresh = Promise.withResolvers<"idle">();
	let reads = 0;
	const h = harness({
		queryRuntime: () => (++reads === 1 ? old.promise : fresh.promise),
	});
	const launch = h.session.start({
		origin: "ui",
		launch: async () => {
			h.spawn();
			throw new StreamStartFailure(refused().failure, "unknown", true);
		},
	});
	await launch;
	await flushEvidence();
	await h.held();
	h.exit.resolve(0);
	await flushEvidence();
	old.resolve("idle");
	await flushEvidence();
	await h.held();
	expect(reads).toBe(2);
	fresh.resolve("idle");
	await flushEvidence();
	expect(h.events).toEqual(["clear", "live:false"]);
});
