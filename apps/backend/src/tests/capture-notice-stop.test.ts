import { afterEach, beforeEach, expect, test } from "bun:test";
import { captureStatusSchema } from "@ceraui/cerastream";
import { captureSourceSchema } from "@ceraui/rpc/schemas";
import { getConfig } from "../modules/config.ts";
import {
	noteCaptureStatus,
	setCaptureResilienceDepsForTest,
} from "../modules/streaming/capture-resilience.ts";
import {
	StreamStartFailure,
	typedStartFailure,
} from "../modules/streaming/start-failure-taxonomy.ts";
import type { StreamSessionOrchestratorDeps } from "../modules/streaming/stream-session-orchestrator.ts";
import { eventRecording } from "./helpers/stream-event-recording.ts";

const sources = ["camera-a", "camera-b"].map((id) =>
	captureSourceSchema.parse({
		id,
		displayName: id,
		origin: "capture",
		kind: "hdmi",
		devicePath: id,
		pipelineId: "hdmi",
		modes: [],
		supportsAudio: false,
		supportsResolutionOverride: true,
		supportsFramerateOverride: true,
		audioKind: "none",
		available: true,
	}),
);
const selectedCameraLost = captureStatusSchema.parse({
	state: "degraded",
	live_inputs: ["camera-b"],
	degraded_inputs: [{ input_id: "camera-a" }],
	failover_rate_policy: "retime",
});
const everyCameraLost = captureStatusSchema.parse({
	state: "standby",
	live_inputs: [],
	degraded_inputs: [],
	failover_rate_policy: "retime",
});

const shown = new Set<string>();
const timers = new Set<number>();
let stream: ReturnType<typeof eventRecording> | undefined;
let saved: Pick<
	ReturnType<typeof getConfig>,
	"source" | "selected_video_input"
>;

function session(overrides?: Partial<StreamSessionOrchestratorDeps>) {
	stream = eventRecording(undefined, overrides);
	return stream;
}

/** The clear follows a dynamic import, so let the queued microtasks finish. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(() => {
	const config = getConfig();
	saved = {
		source: config.source,
		selected_video_input: config.selected_video_input,
	};
	config.source = "camera-a";
	config.selected_video_input = undefined;
	shown.clear();
	timers.clear();
	setCaptureResilienceDepsForTest({
		sources: () => sources,
		networkInput: () => false,
		notify: (name) => {
			shown.add(name);
		},
		removeNotification: (name) => {
			shown.delete(name);
		},
		emitEvent: () => undefined,
		now: () => 10_000,
		setTimer: () => {
			timers.add(1);
			return 1;
		},
		clearTimer: () => {
			timers.clear();
		},
	});
});

afterEach(() => {
	stream?.dispose();
	stream = undefined;
	setCaptureResilienceDepsForTest(null);
	Object.assign(getConfig(), saved);
});

test("Stop takes down the notice of a lost camera", async () => {
	const h = session();
	await h.start();
	noteCaptureStatus(selectedCameraLost, true);
	expect([...shown]).toEqual(["capture-input-lost:camera-a"]);
	expect(await h.session.stop("operator")).toEqual({ result: "stopped" });
	await settled();
	expect([...shown]).toEqual([]);
});

test("a frame that arrives while stopping cannot leave a notice behind", async () => {
	const h = session({
		stopRuntime: async () => noteCaptureStatus(selectedCameraLost, true),
	});
	await h.start();
	expect(await h.session.stop("operator")).toEqual({ result: "stopped" });
	await settled();
	expect([...shown]).toEqual([]);
});

test("Stop on standby takes down the notice and cancels its 10-minute reminder", async () => {
	const h = session();
	await h.start();
	noteCaptureStatus(everyCameraLost, true);
	expect([...shown]).toEqual(["capture-standby"]);
	expect(timers.size).toBe(1);
	expect(await h.session.stop("operator")).toEqual({ result: "stopped" });
	await settled();
	expect([...shown]).toEqual([]);
	expect(timers.size).toBe(0);
});

test("a Start that fails after a camera was reported lost leaves no notice", async () => {
	const h = session();
	const result = await h.start(async () => {
		noteCaptureStatus(selectedCameraLost, true);
		throw new StreamStartFailure(
			typedStartFailure("containment-attempt", "start-rpc", "start_invalid"),
		);
	});
	expect(result.result).toBe("failed");
	expect(await h.session.reconcile()).toBe("idle");
	await settled();
	expect([...shown]).toEqual([]);
});

test("Stop while a failed Start waits to retry leaves no notice", async () => {
	const waiting = Promise.withResolvers<void>();
	const h = session({ reportRetry: () => waiting.resolve() });
	const start = h.start(async () => {
		noteCaptureStatus(selectedCameraLost, true);
		throw new StreamStartFailure(
			typedStartFailure("containment-attempt", "connect", "engine_unavailable"),
		);
	});
	await waiting.promise;
	expect([...shown]).toEqual(["capture-input-lost:camera-a"]);
	expect(await h.session.stop("operator")).toEqual({ result: "stopped" });
	expect((await start).result).toBe("cancelled");
	await settled();
	expect([...shown]).toEqual([]);
});

test("a Stop the engine does not confirm keeps the notice", async () => {
	const h = session({
		stopRuntime: async () => {
			throw new Error("engine_stop_unknown");
		},
	});
	await h.start();
	noteCaptureStatus(selectedCameraLost, true);
	expect((await h.session.stop("operator")).result).toBe("stop_failed");
	await settled();
	expect([...shown]).toEqual(["capture-input-lost:camera-a"]);
});
