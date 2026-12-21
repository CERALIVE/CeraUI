import { expect, spyOn, test } from "bun:test";
import { statusEventSchema } from "@ceraui/cerastream";
import {
	captureAdapterLeases,
	closeAdapterLeases,
	PublicationLeases,
} from "../modules/streaming/adapter-leases.ts";
import {
	newBoundStream,
	StopPeerReplaced,
} from "../modules/streaming/authority-stop.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import { retireGenerationResources } from "../modules/streaming/streamloop/session.ts";
import { INSTANCE_A, STREAM_X } from "./helpers/authority-engine-peer.ts";
import { flushEvidence } from "./helpers/stream-engine-evidence.ts";

const eos = {
	type: "status",
	seq: 2,
	state: "idle",
	streaming: false,
} as const;

test("generation retirement awaits adapter disposal and propagates a refused close", async () => {
	const close = Promise.withResolvers<void>();
	await captureAdapterLeases(1, []);
	using closing = spyOn(PublicationLeases.prototype, "close").mockReturnValue(
		close.promise,
	);
	let done = false;
	const retirement = retireGenerationResources(1).then(
		() => {
			done = true;
			return "cleared";
		},
		(error: unknown) => error,
	);
	await flushEvidence();
	const premature = done;
	const fault = new Error("adapter still held");
	close.reject(fault);
	expect(await retirement).toBe(fault);
	expect(premature).toBe(false);
	expect(closing).toHaveBeenCalledTimes(1);
	closing.mockRestore();
	await closeAdapterLeases(true);
});

test("a failed loss sweep blocks ordinary Idle until the original generation is cleaned", async () => {
	const calls: number[] = [];
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "lost",
		setStreamingStatus: () => {},
		stopRuntime: async () => {},
		retireRuntime: async (generation) => {
			calls.push(generation);
			if (calls.length === 1) throw new Error("sender held");
		},
		queryRuntime: async () => "idle",
	});
	await session.start({ origin: "ui", launch: async () => {} });
	await expect(session.retireLostSession()).rejects.toThrow("sender held");
	session.noteEngineStatus(eos);
	expect(session.streamLiveness()).toBe("unknown");
	await session.reconcileLostSession(() => true);
	expect(calls).toEqual([1, 1]);
	expect(session.streamLiveness()).toBe("idle");
});

test("operator disarms immediately but cannot promote failed machine cleanup with EOS", async () => {
	const calls: string[] = [];
	const stop = Promise.withResolvers<void>();
	const old = Promise.withResolvers<"idle">();
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "machine",
		setStreamingStatus: () => {},
		stopRuntime: () => {
			calls.push("cleanup");
			return stop.promise;
		},
		queryRuntime: () => old.promise,
		onStreamStopped: (cause) => calls.push(cause),
		unmarkStreamingForOta: () => calls.push("unmark"),
	});
	await session.start({ origin: "ui", launch: async () => {} });
	const read = session.reconcile();
	const lost = session.stop("engine_loss");
	const press = session.stop("operator");
	expect(calls).toEqual(["engine_loss", "cleanup", "operator"]);
	expect(press).toBe(lost);
	stop.reject(new Error("engine_stop_unknown"));
	expect(await press).toEqual({
		result: "stop_failed",
		reason: "engine_stop_unknown",
	});
	old.resolve("idle");
	await read;
	session.noteEngineStatus(eos);
	expect(session.streamLiveness()).toBe("unknown");
	expect(calls).toEqual(["engine_loss", "cleanup", "operator"]);
});

test("parked Stop retains its admitted peer through replacement and ordinary EOS", async () => {
	const admitted = newBoundStream(INSTANCE_A, STREAM_X, true);
	let authority = true;
	const calls: unknown[] = [];
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "parked",
		setStreamingStatus: () => {},
		streamAuthority: () => authority,
		stopTarget: () => (authority ? admitted : undefined),
		stopRuntime: async (_generation, _unknown, request) => {
			calls.push(request?.facts?.target);
			throw new StopPeerReplaced();
		},
		queryRuntime: async () => "unknown",
		unmarkStreamingForOta: () => calls.push("unmark"),
	});
	await session.start({ origin: "ui", launch: async () => {} });
	session.noteEngineStatus(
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
	const parked = session.stop("reconfigure");
	expect(calls).toEqual([]);
	authority = false;
	session.noteEngineStatus(eos);
	expect((await parked).result).toBe("stop_failed");
	expect(calls).toEqual([admitted]);
	expect(session.streamLiveness()).toBe("unknown");
});
