import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CerastreamClient, connect } from "@ceraui/cerastream";
import {
	overrideMutationRollbackForTest,
	setMutationCaptureDeps,
} from "../modules/modems/mutation-rollback.ts";
import type { StopFacts } from "../modules/streaming/authority-stop.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import * as configJudgement from "../modules/streaming/config-change-reconcile-wiring.ts";
import {
	heldModemMutations,
	tryAcquireModemMutation,
} from "../modules/streaming/lifecycle-admission.ts";
import { noteOperatorStopIntent } from "../modules/streaming/operator-stop-intent.ts";
import { otaStreamingMarkerPath } from "../modules/streaming/ota-streaming-marker.ts";
import {
	awaitRecoveryBarrier,
	isRecoveryPending,
	resetRecoveryBarrier,
} from "../modules/streaming/recovery-barrier.ts";
import { ENGINE_TRANSITION_STOP_DEADLINE_MS } from "../modules/streaming/start-lifecycle-timing.ts";
import { bindLaunchProof } from "../modules/streaming/stream-launch-guard.ts";
import { LaunchProof } from "../modules/streaming/stream-launch-proof.ts";
import {
	getLiveStreamProfile,
	getStreamLifecycleState,
	getStreamStopAuthority,
	preserveStreamLifecycleForTest,
	streamStopRestartStatus,
} from "../modules/streaming/stream-lifecycle-status.ts";
import { bindStreamLiveness } from "../modules/streaming/stream-liveness.ts";
import * as restoration from "../modules/streaming/stream-restoration.ts";
import * as owner from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import * as registry from "../modules/streaming/streaming-engine.ts";
import { isStreamConfirmedIdle } from "../modules/system/stream-liveness-source.ts";
import {
	authorityEnginePeer,
	INSTANCE_A,
	releasedEnd,
	STREAM_X,
	STREAM_Y,
	vacantFacts,
} from "./helpers/authority-engine-peer.ts";
import { JournalRetryClock } from "./helpers/journal-reconciliation-harness.ts";
import {
	replayHardware,
	seedInterruptedMutation,
	useReplayHarness,
} from "./helpers/journal-replay-harness.ts";
import { initMutationRecovery } from "./helpers/stream-replay-fixtures.ts";

const { runStreamRestoration, settleStreamRestoration } = restoration;
useReplayHarness();
const projection = () => ({
	state: getStreamLifecycleState(),
	authority: getStreamStopAuthority(),
	profile: getLiveStreamProfile(),
	...streamStopRestartStatus(),
});
let before: ReturnType<typeof projection>;
beforeEach(() => {
	before = projection();
});
afterEach(() => {
	expect(projection()).toEqual(before);
});

for (const mode of [
	"wire-once",
	"wire-once-scoped",
	"wire-until",
	"wire-until-scoped",
	"wire-early",
	"wire-early-scoped",
	"wire-initial",
	"wire-initial-scoped",
	"wire-decision",
	"wire-decision-scoped",
	"wire-cancel",
	"wire-cancel-scoped",
	"wire-aba",
	"wire-aba-scoped",
	"wire-operator",
	"wire-operator-scoped",
	"wire-persistent",
	"wire-persistent-scoped",
	"wire-present",
	"wire-present-scoped",
	"authority",
	"scoped",
	"legacy",
	"survivor",
	"upgrade",
	"continuous",
	"scoped-repeat",
	"pending-read",
	"parked-owner",
	"parked-successor",
	"parked-denied",
	"parked-rebind",
	"parked-rebind-scoped",
	"parked-rebind-settled",
	"parked-denied-authority",
	"parked-denied-successor",
	"parked-denied-cancel",
	"packed-aba",
	"packed-aba-scoped",
	"packed-same",
	"packed-same-scoped",
	"returned",
	"switched",
] as const) {
	const wire = mode.startsWith("wire-");
	const scenario = mode.split("-")[1];
	const initial = wire && scenario === "initial";
	const decision = wire && scenario === "decision";
	const packed = mode.startsWith("packed-");
	const aba = mode.startsWith("packed-aba");
	const heal = mode.startsWith("parked-rebind");
	const denied = mode.startsWith("parked-denied");
	const protects =
		(wire &&
			["cancel", "aba", "operator", "persistent", "present"].includes(
				scenario ?? "",
			)) ||
		aba ||
		denied ||
		mode === "returned" ||
		mode === "switched" ||
		mode === "parked-successor";
	test(`late ${mode} adoption ${protects ? "preserves the replay hold" : "releases physical replay before one restart"}`, async () => {
		using _lifecycle = preserveStreamLifecycleForTest();
		const previousMarker = process.env.CERALIVE_STREAMING_MARKER;
		const dir = mkdtempSync(join(tmpdir(), "replay-"));
		using _marker = {
			[Symbol.dispose]() {
				if (previousMarker === undefined)
					delete process.env.CERALIVE_STREAMING_MARKER;
				else process.env.CERALIVE_STREAMING_MARKER = previousMarker;
				rmSync(dir, { recursive: true, force: true });
			},
		};
		process.env.CERALIVE_STREAMING_MARKER = join(dir, "streaming");
		const legacy = mode === "legacy";
		const continuous =
			(packed && !aba) ||
			mode === "continuous" ||
			mode === "scoped-repeat" ||
			mode === "pending-read";
		const reobserve =
			aba || continuous || mode === "returned" || mode === "switched";
		const park = mode.startsWith("parked-");
		const authority =
			(heal || mode === "parked-denied-authority" || !park) &&
			!mode.endsWith("-scoped") &&
			!legacy &&
			mode !== "scoped" &&
			mode !== "scoped-repeat";
		const repeat =
			mode === "survivor" || mode === "upgrade" || continuous || heal || denied;
		const peer = await authorityEnginePeer({
			authority,
			instance: legacy ? undefined : INSTANCE_A,
		});
		const boot = crypto.randomUUID();
		const io = {
			boot: () => boot,
			namespace: () => "pid:[1]/time:[2]",
			process: () => undefined,
		};
		if (mode !== "upgrade") {
			const prior = new LaunchProof({
				...io,
				process: () => ({ pid: 42, parent: process.pid, birth: "33" }),
			});
			prior.restore(() => true);
			expect(prior.mark()).toBe(true);
			const launch = prior.begin("previous");
			launch.observe({ pid: 42, exited: new Promise<number>(() => {}) });
			if (legacy) launch.beforeWrite({ mode, instance: null, stage: "start" });
			else {
				const base = {
					mode: "scoped" as const,
					instance: INSTANCE_A,
					handle: null,
				};
				launch.beforeWrite({ ...base, stage: "prepare", attempt: null });
				launch.beforeWrite({ ...base, stage: "prepared", attempt: STREAM_X });
				launch.beforeWrite({ ...base, stage: "start", attempt: STREAM_X });
			}
			launch.startReply("answered");
			expect(
				prior.settle(
					launch.physicalId,
					"committed",
					authority ? { instance: INSTANCE_A, id: STREAM_X } : undefined,
				),
			).toBe(true);
		}
		let previous = mode === "survivor" || mode === "upgrade";
		let inspectable = true;
		let inspections = 0;
		let denials = 0;
		const proof = new LaunchProof({
			...io,
			process: () => {
				inspections++;
				if (!inspectable) {
					denials++;
					if (wire && scenario !== "until" && scenario !== "persistent")
						inspectable = true;
					throw new Error("injected inspection denial");
				}
				return previous ? { pid: 42, parent: 1, birth: "33" } : undefined;
			},
		});
		using _proof = { [Symbol.dispose]: bindLaunchProof(proof) };
		proof.restore(() => !previous);
		const clients: CerastreamClient[] = [];
		let available = false;
		const backend = new CerastreamBackend({
			connect: async () => {
				if (!available) throw new Error("engine not ready");
				const client = await connect({
					socketPath: peer.path,
					requestTimeoutMs: 1500,
				});
				clients.push(client);
				return client;
			},

			onEngineUnreachable: () => {},
			onSessionConnectionLost: () => {},
		});
		using _backend = spyOn(registry, "getStreamingBackend").mockReturnValue(
			backend,
		);
		const effects: string[] = [];
		const idle = Promise.withResolvers<void>();
		const reread = Promise.withResolvers<void>();
		const outgoing = Promise.withResolvers<void>();
		const tickets: StopFacts[] = [];
		const parked = Promise.withResolvers<void>();
		const transitioning = Promise.withResolvers<void>();
		const session = owner.createStreamSessionOrchestrator({
			...streamSessionProductionDeps,
			stopRuntime: (...args) => {
				if (args[2]?.facts) tickets.push(args[2].facts);
				return streamSessionProductionDeps.stopRuntime(...args);
			},
			scheduleTimeout: (fn, ms) => {
				if (ms === ENGINE_TRANSITION_STOP_DEADLINE_MS) parked.resolve();
				return setTimeout(fn, ms);
			},
			setStreamingStatus: (live) => {
				effects.push(live ? "live" : "idle");
				if (!live) idle.resolve();
				if (live && effects.length === 2) reread.resolve();
			},
			onStopConfirmed: () => {},
		});
		using _status = spyOn(
			owner,
			"noteStreamSessionEngineStatus",
		).mockImplementation((event) => {
			session.noteEngineStatus(event);
			if (event.active_encode?.capture?.transition) transitioning.resolve();
		});
		using _live = {
			[Symbol.dispose]: bindStreamLiveness(session.streamLiveness),
		};
		using _snapshot = spyOn(
			owner,
			"getStreamSessionSnapshot",
		).mockImplementation(session.snapshot);
		using _read = spyOn(owner, "reconcileStreamSession").mockImplementation(
			session.reconcile,
		);
		using _stop = spyOn(owner, "stopStreamSession").mockImplementation(
			session.stop,
		);
		using _fence = spyOn(owner, "captureLiveWriteFence").mockImplementation(
			session.captureLiveWriteFence,
		);
		using _usb = overrideMutationRollbackForTest("usb-mode", {
			rollback: async (key) => {
				effects.push(key);
				return "restored";
			},
		});
		const clock = new JournalRetryClock();
		const entered = Promise.withResolvers<void>();
		try {
			expect(await session.reconcile()).toBe("reconciling");
			const beginJournal = async () => {
				await seedInterruptedMutation();
				setMutationCaptureDeps({
					enumerate: async () => [replayHardware("usb:b", "0802")],
				});

				expect(
					(await initMutationRecovery({ sleep: clock.sleep })).unreadable,
				).toBe(1);
				expect(heldModemMutations()).toEqual([]);
				expect(tryAcquireModemMutation("usb:a").admitted).toBe(false);
			};
			if (!decision) await beginJournal();
			const enteredJudgement = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			using judged = spyOn(
				configJudgement,
				"runInflightConfigChangeReconciliation",
			).mockImplementation(async () => {
				enteredJudgement.resolve();
				if (wire || reobserve || park) await resume.promise;
				return "no_marker";
			});
			const injected: Partial<restoration.StreamRestorationDeps> = {
				...(wire &&
					scenario === "early" && {
						endSession: async () => {
							const answer = await owner.stopStreamSession("sender_loss");
							await outgoing.promise;
							return answer;
						},
					}),
				marker: {
					markerPath: "memory",
					readBootId: () => boot,
					readMarker: () =>
						JSON.stringify({ bootId: boot, armedAt: 1, config: {} }),
					writeMarker: () => effects.push("stamp"),
					removeMarker: () => effects.push("remove"),
				},
				awaitRecovery: () => {
					entered.resolve();
					return awaitRecoveryBarrier();
				},
				linksReady: async () => true,
				launch: async () => {
					effects.push("launch");
					return { ok: true };
				},
				publish: (outcome) => effects.push(outcome.result),
			};
			// The periodic owner starts a separate run after a withheld end. Both
			// runs must use the private marker and the same effect recorder.
			const judge = restoration.judgeAdoptedStream;
			using _adoption = spyOn(
				restoration,
				"judgeAdoptedStream",
			).mockImplementation(() => judge(injected));
			const waiting =
				initial || decision ? undefined : runStreamRestoration(injected);
			if (waiting) await entered.promise;
			available = true;
			peer.setFacts({
				state: "streaming",
				vacant: false,
				...(legacy ? {} : { stream_id: STREAM_X }),
			});
			peer.handleStop((_params, reply) => {
				peer.setFacts(
					{ ...vacantFacts, last_end: releasedEnd(STREAM_X) },
					false,
				);
				reply("released");
			});
			if (!decision) await session.reconcileLostSession(() => true);
			const run = waiting ?? runStreamRestoration(injected);
			let completion: Promise<unknown> = run;
			if (wire) {
				await enteredJudgement.promise;
				if (decision) await beginJournal();
				const caps = peer.holdCaps();
				resume.resolve();
				await caps.seen;
				expect(tickets[0]?.senderLoss?.submitted).toBe(false);
				expect(peer.stops()).toEqual([]);
				expect(denials).toBe(0);
				if (scenario === "present") previous = true;
				else inspectable = false;
				caps.release();
				const refused = await _stop.mock.results[0]?.value;
				expect(refused).toMatchObject({
					result: "stop_failed",
					reason: "release_unproven",
				});
				expect(denials).toBe(scenario === "present" ? 0 : 1);
				if (scenario === "until") inspectable = true;
				previous = false;
				await reread.promise;
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(tickets[0]?.senderLoss?.submitted).toBe(false);
				expect(tickets[0]?.legacy).toBeUndefined();
				expect(peer.stops()).toEqual([]);
				expect(effects).toEqual(["live", "live"]);
				expect(existsSync(otaStreamingMarkerPath())).toBe(true);
				if (scenario !== "early")
					expect(await run).toEqual({ result: "adopted" });
				if (scenario === "cancel") noteOperatorStopIntent();
				if (scenario === "aba") peer.pairNextSnapshot(STREAM_Y);
				if (scenario === "operator") {
					expect((await session.stop("operator")).result).toBe("stopped");
					clock.advance();
					await awaitRecoveryBarrier();
					expect(peer.stops()).toEqual([
						authority ? { attempt_id: STREAM_X, cause: "operator" } : {},
					]);
					expect(effects).toEqual(["live", "live", "idle", "usb:b"]);
					return;
				}
				const count = inspections;
				await session.reconcileLostSession(() => true);
				await new Promise<void>((resolve) => setImmediate(resolve));
				if (scenario === "early") {
					expect(peer.stops()).toEqual([]);
					outgoing.resolve();
					expect(await run).toEqual({ result: "adopted" });
					await new Promise<void>((resolve) => setImmediate(resolve));
				}
				if (protects) {
					await session.reconcileLostSession(() => true);
					clock.advance();
					await clock.at(2);
					expect(_stop.mock.calls).toEqual([["sender_loss"]]);
					expect(peer.stops()).toEqual([]);
					expect(effects.every((item) => item === "live")).toBe(true);
					expect(isRecoveryPending()).toBe(true);
					expect(existsSync(otaStreamingMarkerPath())).toBe(true);
					if (scenario === "persistent")
						expect(inspections).toBeGreaterThan(count);
					return;
				}
				expect(judged).toHaveBeenCalledTimes(2);
				expect(_stop.mock.calls).toEqual([["sender_loss"], ["sender_loss"]]);
				const retry = settleStreamRestoration();
				await Promise.race([idle.promise, retry]);
				expect(peer.stops()).toEqual([
					authority ? { attempt_id: STREAM_X, cause: "client" } : {},
				]);
				expect(tickets.map((t) => t.senderLoss?.submitted)).toEqual([
					false,
					true,
				]);
				expect(isStreamConfirmedIdle()).toBe(true);
				expect(existsSync(otaStreamingMarkerPath())).toBe(false);
				clock.advance();
				await Promise.race([retry, clock.at(2)]);
				expect(effects).toEqual([
					"live",
					"live",
					"live",
					"idle",
					"usb:b",
					"idle",
					"launch",
					"stamp",
					"recovered",
				]);
				expect(await retry).toMatchObject({ result: "recovered" });
				await session.reconcileLostSession(() => true);
				expect(peer.stops()).toHaveLength(1);
				return;
			}
			if (park) {
				await enteredJudgement.promise;
				peer.pulse(true);
				await transitioning.promise;
				resume.resolve();
				await parked.promise;
				expect(peer.stops()).toEqual([]);
				if (heal) {
					const old = backend.stopTarget();
					peer.setFacts(
						{
							state: "streaming",
							stream_id: STREAM_X,
							vacant: false,
							settled: true,
							capture_transition_active: mode !== "parked-rebind-settled",
						},
						false,
					);
					await owner.reconcileStreamSession(() => true);
					await configJudgement.runInflightConfigChangeReconciliation();
					expect(runStreamRestoration(injected)).toBe(run);
					if (authority) expect(backend.stopTarget()).not.toBe(old);
					if (mode !== "parked-rebind-settled")
						expect(peer.stops()).toEqual([]);
				}
				if (denied) inspectable = false;
				peer.setFacts(
					{
						state: "streaming",
						stream_id: mode === "parked-successor" ? STREAM_Y : STREAM_X,
						vacant: false,
					},
					false,
				);
				if (mode !== "parked-rebind-settled") peer.pulse();
				if (mode !== "parked-owner" && !heal) {
					// A broken release waits on its own replay barrier. Fail on the
					// unexpected Idle instead of waiting for the runner's deadline.
					const result = await Promise.race([run, idle.promise]);
					expect(peer.stops()).toEqual([]);
					expect(effects).toEqual(["live"]);
					expect(result).toEqual({ result: "adopted" });
					expect(existsSync(otaStreamingMarkerPath())).toBe(true);
					expect(isRecoveryPending()).toBe(true);
					if (!denied) return;
					const withheld = inspections;
					await session.reconcileLostSession(() => true);
					expect(inspections).toBeGreaterThan(withheld);
					expect(_stop.mock.calls).toEqual([["sender_loss"]]);
					expect(peer.stops()).toEqual([]);
					clock.advance();
					await clock.at(2);
					expect(effects).toEqual(["live"]);
					inspectable = true;
					if (mode === "parked-denied-cancel") {
						noteOperatorStopIntent();
						await session.reconcileLostSession(() => true);
						expect(peer.stops()).toEqual([]);
						expect(effects).toEqual(["live"]);
						expect(isRecoveryPending()).toBe(true);
						return;
					}
					if (mode === "parked-denied-successor")
						peer.setFacts(
							{ state: "streaming", stream_id: STREAM_Y, vacant: false },
							false,
						);
					await session.reconcileLostSession(() => true);
					await new Promise<void>((resolve) => setImmediate(resolve));
					if (mode === "parked-denied-successor") {
						expect(_stop.mock.calls).toEqual([["sender_loss"]]);
						await session.reconcileLostSession(() => true);
						expect(peer.stops()).toEqual([]);
						expect(effects).toEqual(["live", "live"]);
						expect(existsSync(otaStreamingMarkerPath())).toBe(true);
						expect(isRecoveryPending()).toBe(true);
						return;
					}
					completion = settleStreamRestoration();
				}
			}
			if (reobserve) {
				await enteredJudgement.promise;
				try {
					if (packed) peer.pairNextSnapshot(aba ? STREAM_Y : STREAM_X);
					else if (!continuous) {
						peer.setFacts(
							{ state: "streaming", stream_id: STREAM_Y, vacant: false },
							false,
						);
						await session.reconcile();
					}
					if (mode !== "switched") {
						peer.setFacts(
							{ state: "streaming", stream_id: STREAM_X, vacant: false },
							false,
						);
						if (mode === "pending-read") {
							const releaseRead = peer.holdOrdinarySnapshots();
							const seen = peer.nextOrdinarySnapshot();
							const read = session.reconcile();
							await seen;
							resume.resolve();
							await new Promise<void>((resolve) => setImmediate(resolve));
							releaseRead();
							await read;
						} else await session.reconcile();
					}
					expect(effects.every((event) => event === "live")).toBe(true);
				} finally {
					resume.resolve();
				}
				if (!continuous) {
					await Promise.race([run, idle.promise]);
					expect(peer.stops()).toEqual([]);
					expect(_stop.mock.calls).toEqual([]);
					expect(await run).toEqual({ result: "adopted" });
					expect(existsSync(otaStreamingMarkerPath())).toBe(true);
					expect(isRecoveryPending()).toBe(true);
					expect(effects).toEqual(
						mode === "returned" ? ["live", "live", "live"] : ["live", "live"],
					);
					return;
				}
			}
			if (previous) {
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(_stop.mock.calls).toEqual([]);
				expect(effects).toEqual(["live"]);
				expect(isStreamConfirmedIdle()).toBe(false);
				previous = false;
				const submitted = peer.nextStop();
				await session.reconcileLostSession(() => true);
				await Promise.race([submitted, run]);
				expect(_stop.mock.calls).toEqual([["sender_loss"]]);
				await Promise.race([idle.promise, run]);
			} else await Promise.race([idle.promise, completion]);
			expect(effects).toEqual(
				repeat ? ["live", "live", "idle"] : ["live", "idle"],
			);
			expect(_stop.mock.calls).toEqual(
				denied ? [["sender_loss"], ["sender_loss"]] : [["sender_loss"]],
			);
			expect(peer.stops()).toEqual([
				authority ? { attempt_id: STREAM_X, cause: "client" } : {},
			]);
			expect(isRecoveryPending()).toBe(true);
			expect(isStreamConfirmedIdle()).toBe(true);
			expect(existsSync(otaStreamingMarkerPath())).toBe(false);
			clock.advance();
			await Promise.race([completion, clock.at(denied ? 3 : 2)]);
			expect(effects).toContain("usb:b");
			expect(effects).toEqual([
				"live",
				...(repeat ? ["live"] : []),
				"idle",
				"usb:b",
				"idle",
				"launch",
				"stamp",
				"recovered",
			]);
			if (denied)
				expect(await completion).toMatchObject({ result: "recovered" });
			else expect((await run).result).toBe("recovered");
			if (continuous || denied || heal) expect(judged).toHaveBeenCalledTimes(2);
			await session.reconcileLostSession(() => true);
			expect(peer.stops()).toHaveLength(1);
			expect(isRecoveryPending()).toBe(false);
		} finally {
			outgoing.resolve();
			noteOperatorStopIntent();
			resetRecoveryBarrier();
			await Promise.all(clients.map((client) => client.close()));
			await settleStreamRestoration();
		}
	}, 5000);
}
