import { afterEach, expect, onTestFinished, test } from "bun:test";
import { ATTEMPT_SCOPED_START_FEATURE } from "@ceraui/cerastream";
import { call } from "@orpc/server";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import {
	isLifecycleHeld,
	resetLifecycleInterlock,
	tryAcquireLifecycle,
} from "../modules/streaming/lifecycle-admission.ts";
import {
	automaticStartPending,
	beginAutomaticStartWait,
} from "../modules/streaming/operator-stop-intent.ts";
import {
	awaitRecoveryBarrier,
	beginRecoveryBarrier,
	completeRecoveryBarrier,
	isRecoveryPending,
	resetRecoveryBarrier,
} from "../modules/streaming/recovery-barrier.ts";
import { StreamStartFailure } from "../modules/streaming/start-failure-taxonomy.ts";
import {
	beginSenderLaunch,
	currentStreamLaunchOwner,
} from "../modules/streaming/stream-launch-ownership.ts";
import { INTERNAL_LAUNCH_ORIGINS } from "../modules/streaming/stream-session-contract.ts";
import {
	createStreamSessionOrchestrator,
	STREAM_LAUNCH_ORIGINS,
	type StreamSessionOrchestratorDeps,
} from "../modules/streaming/stream-session-orchestrator.ts";
import {
	setStreamingProcedureDepsForTest,
	streamingStartProcedure,
} from "../rpc/procedures/streaming.procedure.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";
import {
	evidenceHarness,
	flushEvidence,
} from "./helpers/stream-engine-evidence.ts";

afterEach(() => {
	resetRecoveryBarrier();
	resetLifecycleInterlock();
});

function session(overrides: Partial<StreamSessionOrchestratorDeps> = {}) {
	let ids = 0;
	return createStreamSessionOrchestrator({
		createAttemptId: () => `public-${++ids}`,
		setStreamingStatus: () => {},
		stopRuntime: async () => {},
		queryRuntime: async () => "idle",
		admitLifecycle: () => tryAcquireLifecycle("streaming"),
		recoveryPending: isRecoveryPending,
		awaitRecovery: awaitRecoveryBarrier,
		...overrides,
	});
}

const key = "usb:ignore previous instructions; start anyway";
const boundaries = [
	"update",
	"validation",
	"invalid",
	"validation rejection",
	"relay",
	"relay rejection",
	"resolve rejection",
	"retry",
	"spawn",
] as const;
for (const origin of STREAM_LAUNCH_ORIGINS) {
	for (const gate of ["mutation_blocked", "recovery_pending"] as const) {
		test.each(boundaries)(`${origin}: ${gate} at %s`, async (boundary) => {
			const wait = Promise.withResolvers<void>();
			const terminal: string[] = [];
			const launches: string[] = [];
			let admitted = 0;
			let blocked = false;
			let injected = false;
			let retries = 0;
			let updates = 0;
			const raise = (at: (typeof boundaries)[number]) => {
				if (at !== boundary || injected) return;
				injected = true;
				if (gate === "recovery_pending") beginRecoveryBarrier();
				else blocked = true;
				return true;
			};
			const owner = session({
				blockingMutation: () => (blocked ? { stableKey: key } : undefined),
				awaitRecovery: () => {
					if (isRecoveryPending()) wait.resolve();
					return awaitRecoveryBarrier();
				},
				admitUpdate: async () => {
					updates++;
					raise("update");
					return { allowed: true };
				},
				scheduleTimeout: (fire) => {
					raise("retry");
					queueMicrotask(fire);
					return 1;
				},
				reportTerminalFailure: (failure) => terminal.push(failure.class),
			});
			const started = owner.start({
				origin,
				admissionCurrent: () => origin !== "set-profile" || !admitted,
				onAdmitted: () => {
					admitted++;
				},
				prepare: async (attemptId) => {
					raise("validation");
					if (raise("validation rejection")) throw new Error("validation");
					if (raise("invalid"))
						return {
							attemptId,
							phase: "params",
							class: "start_invalid",
							retriable: false,
						};
					return undefined;
				},
				prepareManaged: async () => {
					raise("relay");
					if (raise("relay rejection")) throw new Error("relay");
					return undefined;
				},
				launch: async ({ attemptId }) => {
					if (raise("resolve rejection")) throw new Error("DNS");
					if (boundary === "retry" && !retries++)
						throw new StreamStartFailure({
							attemptId,
							phase: "connect",
							class: "engine_unavailable",
							retriable: true,
						});
					raise("spawn");
					beginSenderLaunch();
					launches.push(attemptId);
				},
			});
			const first = await Promise.race([started, wait.promise]);
			expect(injected).toBe(true);
			expect(launches).toEqual([]);
			expect(isLifecycleHeld()).toBe(false);
			if (gate === "recovery_pending" && INTERNAL_LAUNCH_ORIGINS.has(origin)) {
				expect(first).toBeUndefined();
				expect(terminal).toEqual([]);
				completeRecoveryBarrier();
				expect(await started).toEqual({
					result: "started",
					attemptId: "public-1",
				});
				expect(updates).toBe(2);
				expect(launches).toEqual(["public-1"]);
				expect(terminal).toEqual([]);
			} else {
				expect(first).toEqual({
					result: "failed",
					attemptId: "public-1",
					failure: {
						attemptId: "public-1",
						phase: "params",
						class: gate,
						code: blocked ? key : gate,
						retriable: false,
					},
				});
			}
			expect(admitted).toBe(1);
		});
	}
}

test("clear admission preserves a rejected validator and releases the lease", async () => {
	const error = new Error("invalid endpoint");
	await expect(
		session().start({
			origin: "autostart",
			prepare: async () => {
				throw error;
			},
			launch: async () => {},
		}),
	).rejects.toBe(error);
	expect(isLifecycleHeld()).toBe(false);
});

for (const origin of STREAM_LAUNCH_ORIGINS) {
	for (const gate of [
		"clear",
		"mutation_blocked",
		"recovery_pending",
	] as const) {
		test.each(["getCapabilities", "subscribeEvents", "prepareStart"] as const)(
			`${origin}: ${gate} on rejected %s`,
			async (phase) => {
				const peer = evidenceHarness(false, { schemaVersion: "0.33.0" });
				onTestFinished(peer.dispose);
				const waiting = Promise.withResolvers<void>();
				const faults: string[] = [];
				let rejected = false;
				const backend = new CerastreamBackend({
					connect: async () => {
						const client = await peer.connect();
						if (!rejected) {
							const capabilities = client.getCapabilities.bind(client);
							client.getCapabilities = async () => ({
								...(await capabilities()),
								features: [ATTEMPT_SCOPED_START_FEATURE],
							});
							client[phase] = async () => {
								rejected = true;
								if (gate === "recovery_pending") beginRecoveryBarrier();
								throw new Error("controlled rejection");
							};
						}
						return client;
					},
				});
				const owner = session({
					blockingMutation: () =>
						rejected && gate === "mutation_blocked"
							? { stableKey: key }
							: undefined,
					awaitRecovery: () => {
						if (isRecoveryPending()) waiting.resolve();
						return awaitRecoveryBarrier();
					},
					reportTerminalFailure: (failure) => faults.push(failure.class),
				});
				const starting = owner.start({
					origin,
					launch: () => launchBackend(backend),
				});
				const first = await Promise.race([starting, waiting.promise]);
				expect(rejected).toBe(true);
				expect(peer.clients[0]?.calls).toEqual(
					phase === "prepareStart"
						? ["subscribe", "unsubscribe", "close"]
						: ["close"],
				);
				expect(peer.startRequests).toEqual([]);
				expect(isLifecycleHeld()).toBe(false);
				if (
					gate === "recovery_pending" &&
					INTERNAL_LAUNCH_ORIGINS.has(origin)
				) {
					expect(first).toBeUndefined();
					expect(faults).toEqual([]);
					completeRecoveryBarrier();
					expect(await starting).toEqual({
						result: "started",
						attemptId: "public-1",
					});
					expect(peer.startRequests).toHaveLength(1);
					expect(faults).toEqual([]);
				} else {
					const expected =
						gate === "clear"
							? phase === "getCapabilities"
								? "engine_unavailable"
								: "engine_internal"
							: gate;
					expect(first).toMatchObject({
						result: "failed",
						attemptId: "public-1",
						failure: {
							class: expected,
							retriable: false,
							...(gate !== "clear" && {
								attemptId: "public-1",
								code: gate === "mutation_blocked" ? key : gate,
							}),
						},
					});
					expect(faults).toEqual([expected]);
				}
			},
		);
	}
}

function launchBackend(backend: CerastreamBackend) {
	return backend.start(
		{ max_br: 8000, balancer: "adaptive", pipeline: "test" },
		{ pipeline: "test", host: "127.0.0.1", port: 9000, streamid: "test" },
	);
}

test.each(["abort", "idle"] as const)(
	"rejected preparation waits through unknown retirement until %s",
	async (action) => {
		const disabled = new AbortController();
		const faults: string[] = [];
		let idle = false;
		let launches = 0;
		const owner = session({
			queryRuntime: async () => (idle ? "idle" : "unknown"),
			reportTerminalFailure: (failure) => faults.push(failure.class),
		});
		const starting = owner.start({
			origin: "autostart",
			autostartSignal: disabled.signal,
			launch: async ({ attemptId }) => {
				if (++launches !== 1) return;
				beginRecoveryBarrier();
				throw new StreamStartFailure(
					{
						attemptId,
						phase: "start-rpc",
						class: "engine_unavailable",
						retriable: false,
					},
					"unknown",
					true,
				);
			},
		});
		await flushEvidence();
		expect(isRecoveryPending()).toBe(true);
		expect(isLifecycleHeld()).toBe(false);
		completeRecoveryBarrier();
		await flushEvidence();
		const held = automaticStartPending();
		expect(owner.streamLiveness()).toBe("unknown");
		if (action === "abort") disabled.abort();
		await flushEvidence();
		expect(automaticStartPending()).toBe(action === "idle");
		idle = true;
		await owner.reconcile();
		expect(await starting).toEqual({
			result: action === "abort" ? "cancelled" : "started",
			attemptId: "public-1",
		});
		expect(held).toBe(true);
		expect(faults).toEqual([]);
		expect(launches).toBe(action === "abort" ? 1 : 2);
	},
);

test.each(["throw", "false"] as const)(
	"a new recovery during link preparation (%s) defers readmission",
	async (mode) => {
		let resumes = 0;
		let launches = 0;
		const owner = session();
		const starting = owner.start({
			origin: "autostart",
			prepare: async () => {
				if (!resumes) beginRecoveryBarrier();
				return undefined;
			},
			resumeAutomatic: async () => {
				if (++resumes === 1) {
					beginRecoveryBarrier();
					if (mode === "false") return false;
					throw new Error("links");
				}
				return true;
			},
			launch: async () => {
				launches++;
			},
		});
		await flushEvidence();
		completeRecoveryBarrier();
		await flushEvidence();
		expect(isRecoveryPending()).toBe(true);
		expect(launches).toBe(0);
		completeRecoveryBarrier();
		expect(await starting).toEqual({
			result: "started",
			attemptId: "public-1",
		});
		expect(resumes).toBe(2);
		expect(launches).toBe(1);
	},
);

test("disable at pending handoff prevents D8 even if re-enabled immediately", async () => {
	const disabled = new AbortController();
	const effects: string[] = [];
	const owner = session({
		admitUpdate: async () => {
			effects.push("D8");
			return { allowed: true };
		},
	});
	const result = await owner.start({
		origin: "autostart",
		autostartSignal: disabled.signal,
		admissionCurrent: () => true,
		onAdmitted: () => disabled.abort(),
		launch: async () => {
			effects.push("Start");
		},
	});
	expect(result).toEqual({ result: "cancelled", attemptId: "public-1" });
	expect(effects).toEqual([]);
	expect(isLifecycleHeld()).toBe(false);
	expect(owner.snapshot().state).toBe("idle");
});

test("stale caller wins over recovery and a rejected launch without reporting", async () => {
	const faults: string[] = [];
	let current = true;
	const owner = session({
		reportTerminalFailure: (failure) => faults.push(failure.class),
	});
	const result = await owner.start({
		origin: "restoration",
		admissionCurrent: () => current,
		launch: async () => {
			current = false;
			beginRecoveryBarrier();
			throw new Error("DNS");
		},
	});
	expect(result).toEqual({ result: "cancelled", attemptId: "public-1" });
	expect(faults).toEqual([]);
	expect(isRecoveryPending()).toBe(true);
	expect(automaticStartPending()).toBe(false);
	expect(isLifecycleHeld()).toBe(false);
});

test("D8 refusal precedes concurrent recovery", async () => {
	const owner = session({
		admitUpdate: async () => {
			beginRecoveryBarrier();
			return {
				allowed: false,
				reason: "update_in_progress",
				phase: "committing",
				percent: 72,
				etaSeconds: 15,
			};
		},
	});
	const result = await owner.start({ origin: "ui", launch: async () => {} });
	expect(result).toMatchObject({
		result: "failed",
		attemptId: "public-1",
		failure: { class: "update_in_progress", updatePhase: "committing" },
	});
	expect(isLifecycleHeld()).toBe(false);
});

test("disable releases its pending slot synchronously, not a prior owner", async () => {
	beginRecoveryBarrier();
	const prior = beginAutomaticStartWait();
	const boot = new AbortController();
	const starting = session().start({
		origin: "autostart",
		autostartSignal: boot.signal,
		launch: async () => {},
	});
	boot.abort();
	const retained = automaticStartPending();
	prior();
	const leaked = automaticStartPending();
	expect(await starting).toEqual({
		result: "cancelled",
		attemptId: "public-1",
	});
	expect(retained).toBe(true);
	expect(leaked).toBe(false);
	expect(isRecoveryPending()).toBe(true);
});

test.each(["before", "recovery", "observation", "resume"] as const)(
	"disable cancels only the old autostart during %s, without a Stop",
	async (stage) => {
		const disabled = new AbortController();
		const hold = Promise.withResolvers<"idle">();
		const resume = Promise.withResolvers<boolean>();
		const effects: string[] = [];
		let received: AbortSignal | undefined;
		const owner = session({
			awaitRecovery: (signal) => {
				received = signal;
				return awaitRecoveryBarrier();
			},
			queryRuntime: () => hold.promise,
			admitUpdate: async () => {
				effects.push("D8");
				return { allowed: true };
			},
			onStreamStopped: () => effects.push("Stop"),
		});
		if (stage === "before") disabled.abort();
		if (stage === "recovery") beginRecoveryBarrier();
		const observing = stage === "observation" ? owner.reconcile() : undefined;
		const starting = owner.start({
			origin: "autostart",
			autostartSignal: disabled.signal,
			resumeAutomatic: () => {
				effects.push("resume");
				return resume.promise;
			},
			prepare: async () => {
				if (stage === "resume") beginRecoveryBarrier();
				return undefined;
			},
			launch: async () => {
				effects.push("Start");
			},
		});
		await flushEvidence();
		if (stage === "resume") {
			completeRecoveryBarrier();
			await flushEvidence();
		}
		disabled.abort();
		await flushEvidence();
		const pending = automaticStartPending();
		const barrier = isRecoveryPending();
		hold.resolve("idle");
		resume.resolve(false);
		completeRecoveryBarrier();
		await observing;
		expect(await starting).toEqual({
			result: "cancelled",
			attemptId: "public-1",
		});
		expect(pending).toBe(false);
		expect(barrier).toBe(stage === "recovery");
		expect(received).toBe(stage === "before" ? undefined : disabled.signal);
		expect(effects).toEqual(stage === "resume" ? ["D8", "resume"] : []);
		expect(isLifecycleHeld()).toBe(false);
	},
);

test.each(["success", "lost reply"] as const)(
	"disable and recovery after Start submission preserve %s",
	async (mode) => {
		const peer = evidenceHarness();
		onTestFinished(peer.dispose);
		const disabled = new AbortController();
		const reply = Promise.withResolvers<void>();
		peer.holdStart(reply.promise);
		if (mode === "lost reply") peer.loseStartReply(new Error("reply lost"));
		const faults: string[] = [];
		let committed: (() => boolean) | undefined;
		const owner = session({
			onStreamCommitted: (current) => {
				committed = current;
			},
			reportTerminalFailure: (failure) => faults.push(failure.class),
		});
		const starting = owner.start({
			origin: "autostart",
			autostartSignal: disabled.signal,
			admissionCurrent: () => !disabled.signal.aborted,
			launch: () => launchBackend(peer.backend),
		});
		await peer.startDispatched;
		disabled.abort();
		beginRecoveryBarrier();
		reply.resolve();
		await flushEvidence();
		const pending = automaticStartPending();
		completeRecoveryBarrier();
		const result = await starting;
		expect(pending).toBe(false);
		expect(peer.startRequests).toHaveLength(1);
		if (mode === "success") {
			expect(result).toEqual({ result: "started", attemptId: "public-1" });
			expect(committed?.()).toBe(true);
			expect(faults).toEqual([]);
		} else {
			expect(result).toMatchObject({
				result: "failed",
				failure: { class: "engine_internal", phase: "start-rpc" },
			});
			expect(faults).toEqual(["engine_internal"]);
		}
	},
);

test("a second raise after validation remains cancellable without lowering recovery", async () => {
	const held = Promise.withResolvers<void>();
	let validations = 0;
	let launches = 0;
	beginRecoveryBarrier();
	const owner = session({
		awaitRecovery: () => {
			if (validations) held.resolve();
			return awaitRecoveryBarrier();
		},
	});
	const starting = owner.start({
		origin: "autostart",
		prepare: async () => {
			validations++;
			beginRecoveryBarrier();
			return undefined;
		},
		launch: async () => {
			launches++;
		},
	});
	completeRecoveryBarrier();
	await Promise.race([held.promise, starting]);
	await owner.stop("operator");
	expect(await starting).toEqual({
		result: "cancelled",
		attemptId: "public-1",
		stopCause: "operator",
	});
	expect(isRecoveryPending()).toBe(true);
	expect(launches).toBe(0);
	expect(validations).toBe(1);
	expect(isLifecycleHeld()).toBe(false);
});

test("a raise after dispatch does not revoke the live listener or commit", async () => {
	let refresh: (() => boolean) | undefined;
	let committed = false;
	const owner = session({
		onStreamCommitted: (current) => {
			committed = current();
		},
	});
	const result = await owner.start({
		origin: "ui",
		launch: async () => {
			refresh = currentStreamLaunchOwner();
			beginSenderLaunch();
			beginRecoveryBarrier();
		},
	});
	expect(result.result).toBe("started");
	expect(refresh?.()).toBe(true);
	expect(committed).toBe(true);
});

test.each(["ui", "remote-control"])(
	"%s RPC retry refusal supersedes the previous attempt's legacy error",
	async (origin) => {
		const owner = session({
			scheduleTimeout: (fire) => {
				beginRecoveryBarrier();
				queueMicrotask(fire);
				return 1;
			},
		});
		const context = makeRpcContext();
		if (origin === "remote-control")
			Object.assign(context.ws, { remoteAddress: "control-channel" });
		const origins: string[] = [];
		let launches = 0;
		setStreamingProcedureDepsForTest({
			getSourcesMessage: () => ({ hardware: "rk3588", sources: [] }),
			startSession: (request) => {
				origins.push(request.origin);
				return owner.start(request);
			},
			startStream: async () => {
				launches++;
				return {
					success: false,
					phase: "connect",
					error: "preview_encode_replay_failed",
					reason: "preview_encode_replay_failed",
					failureClass: "engine_unavailable",
				};
			},
		});
		try {
			const result = await call(streamingStartProcedure, {}, { context });
			expect(origins).toEqual([origin]);
			expect(launches).toBe(1);
			expect(result).toMatchObject({
				success: false,
				error: "recovery_pending",
				attemptId: "public-1",
				failure: { class: "recovery_pending", attemptId: "public-1" },
			});
		} finally {
			setStreamingProcedureDepsForTest(null);
		}
	},
);
