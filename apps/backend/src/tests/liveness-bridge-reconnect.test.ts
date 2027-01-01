/**
 * A dropped BRIDGE socket is not a stopped STREAM.
 *
 * Found live during Wave H hardware QA (HDMI mid-stream unplug drill): with the
 * cable pulled, health correctly reported `degraded` against a real, frozen
 * frame counter (30415, unchanging) for several seconds — then flipped to
 * `state: "healthy"`, `frames: {advancing: true, count: null}` while a local SRT
 * receiver had already errored out ("Error during demuxing: Input/output error")
 * and the kernel reported `power_present: 0`.
 *
 * The flip was the raw `active_encode` bridge reconnecting. Its `close`/`error`
 * handlers wiped `cachedLiveness`, `collectRealLiveness()` read the resulting
 * `undefined` as the genuine cold-start case, and fell back to `processAlive` —
 * which only says the supervised OS process has not crashed, never that frames
 * are flowing. The wipe also bypassed `FRAMES_FRESHNESS_MS`, the mechanism that
 * exists precisely to age a stale reading into `advancing: false`.
 *
 * These tests pin the corrected boundary: a SESSION boundary (engine-authored
 * stop, or a fresh start) clears the caches; a CONNECTION blip does not.
 */

import {
	afterEach,
	beforeEach,
	describe,
	expect,
	onTestFinished,
	spyOn,
	test,
} from "bun:test";
// The orchestrator and its production wiring import each other: it goes first.
import "../modules/streaming/stream-session-orchestrator.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeEncodeSchema } from "@ceraui/rpc/schemas";
import type { SenderStats } from "@ceraui/srtla-send/control";
import { z } from "zod";
import { getConfig } from "../modules/config.ts";
import { setMockActiveEncodeProvider } from "../modules/streaming/active-encode-status.ts";
import {
	getActiveEncodeLiveness,
	getActivePassthrough,
	ingestLivenessForTest,
	resetActiveEncodeLiveness,
	resetActivePassthrough,
	startActivePassthroughBridge,
	stopActivePassthroughBridge,
} from "../modules/streaming/active-passthrough.ts";
import { AudioProbeTimeoutError } from "../modules/streaming/audio.ts";
import { SRTLA_REGISTRATION_GRACE_MS } from "../modules/streaming/constants.ts";
import {
	broadcastHealthIfChanged,
	clearStreamProcessExit,
	collectLivenessSources,
	deriveStreamHealth,
	FRAMES_FRESHNESS_MS,
	HEALTH_EVENT_TYPE,
	reportStreamProcessExit,
	resetHealthBroadcastState,
	setHealthClockForTest,
} from "../modules/streaming/health.ts";
import { setLifecycleIndicatorDepsForTest } from "../modules/streaming/lifecycle-indicators.ts";
import {
	type LinkTelemetryMessage,
	linkTelemetryStatus,
	setIfaceResolverForTest,
	setMockLinkTelemetryProvider,
	setTelemetryClockForTest,
	startLinkTelemetry,
	stopLinkTelemetry,
} from "../modules/streaming/link-telemetry.ts";
import type { Pipeline } from "../modules/streaming/pipelines.ts";
import { acceptStartAudio } from "../modules/streaming/start-audio.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { retireGenerationResources } from "../modules/streaming/streamloop/session.ts";
import {
	AUDIO_SOURCE_PROBE_FAILED,
	startStream,
} from "../modules/streaming/streamloop/start-stream.ts";
import * as events from "../rpc/events.ts";
import { networkEventsFixture } from "./events-network-fixture.ts";

type SocketHandlers = {
	data: (socket: unknown, chunk: Buffer) => void;
	close: () => void;
	error: () => void;
};

type Bridge = {
	/** Deliver one raw NDJSON frame exactly as the control socket would. */
	deliver: (frame: unknown) => void;
	/** The bridge's own socket closes (transient reconnect blip). */
	drop: () => void;
	/** The bridge's own socket errors (transient reconnect blip). */
	fail: () => void;
};

/**
 * Drive the REAL bridge over an injected socket, so the fix is exercised through
 * the production `onLine`/`close`/`error` handlers rather than a reimplementation.
 */
async function startBridgeWithFakeSocket(): Promise<Bridge> {
	let handlers: SocketHandlers | undefined;
	const socket = { write: () => {}, flush: () => {}, end: () => {} };
	const connect = ((options: { socket: SocketHandlers }) => {
		handlers = options.socket;
		return Promise.resolve(socket);
	}) as unknown as typeof Bun.connect;

	startActivePassthroughBridge({
		socketPath: "/nonexistent/ceralive-test/control.sock",
		connect,
		warn: () => {},
		onEngineReachable: () => {},
	});
	// connectOnce awaits the injected connect; let its microtasks settle.
	await Promise.resolve();
	await Promise.resolve();

	if (handlers === undefined) throw new Error("bridge never connected");
	const live = handlers;
	return {
		deliver: (frame) =>
			live.data(socket, Buffer.from(`${JSON.stringify(frame)}\n`, "utf8")),
		drop: () => live.close(),
		fail: () => live.error(),
	};
}

function statusFrame(activeEncode: unknown, streaming = true) {
	return {
		jsonrpc: "2.0",
		method: "event",
		params: {
			type: "status",
			seq: 1,
			state: streaming ? "streaming" : "idle",
			streaming,
			active_encode: activeEncode,
		},
	};
}

/** One healthy bonded link, so the bond can never be what makes health degraded. */
function healthyBond(): LinkTelemetryMessage {
	return {
		active_links: 1,
		links: [
			{
				conn_id: "0",
				iface: "eth0",
				rtt_ms: 12,
				nak_count: 0,
				weight_percent: 100,
				stale: false,
			},
		],
		lastReadMs: Date.now(),
	};
}

/** The two sender flags that decide whether a link can carry data. */
type LinkFlags = Pick<SenderStats["links"][number], "connected" | "timed_out">;

const senderRequestSchema = z.object({
	jsonrpc: z.literal("2.0"),
	id: z.number(),
	method: z.enum(["get_capabilities", "subscribe", "unsubscribe"]),
});

async function withSenderStats(
	check: (sender: {
		emit: (links: boolean | readonly LinkFlags[]) => Promise<void>;
		setOffset: (offset: number) => void;
	}) => Promise<void>,
) {
	setMockLinkTelemetryProvider(null);
	setIfaceResolverForTest(() => undefined);
	const epoch = Date.now() - 60_000;
	let now = epoch;
	setTelemetryClockForTest(() => now);
	resetHealthBroadcastState();
	const dir = mkdtempSync(join(tmpdir(), "link-health-"));
	const unix = join(dir, "control.sock");
	const subscription = Promise.withResolvers<{
		write(data: string): unknown;
	}>();
	const server = Bun.listen<{ buffer: string }>({
		unix,
		socket: {
			open(socket) {
				socket.data = { buffer: "" };
			},
			data(socket, bytes) {
				socket.data.buffer += bytes.toString();
				const lines = socket.data.buffer.split("\n");
				socket.data.buffer = lines.pop() ?? "";
				for (const line of lines) {
					const request: unknown = JSON.parse(line);
					const { method, id } = senderRequestSchema.parse(request);
					let result: Record<string, unknown>;
					switch (method) {
						case "get_capabilities":
							result = {
								schema_version: 1,
								binary: "srtla_send",
								version: "4.1.0",
								methods: ["subscribe", "unsubscribe"],
								capabilities: {
									bind_map: true,
									stats_file: true,
									dry_run: true,
									control_socket_jsonrpc: true,
									conn_timeout_ms: true,
									modes: ["classic"],
								},
							};
							break;
						case "subscribe":
							result = { subscription_id: "health-test" };
							break;
						case "unsubscribe":
							result = {};
							break;
						default:
							throw new Error(method satisfies never);
					}
					socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
					if (method === "subscribe") subscription.resolve(socket);
				}
			},
		},
	});
	try {
		startLinkTelemetry(join(dir, "stats.json"), ["192.0.2.1", "192.0.2.2"], {
			controlSocket: unix,
		});
		const socket = await subscription.promise;
		const emit = async (links: boolean | readonly LinkFlags[]) => {
			// `true` is a fully active bond; `false` is one timed-out link beside one
			// that is not connected.
			const flags =
				typeof links === "boolean"
					? [0, 1].map((conn_id) => ({
							connected: links || conn_id === 0,
							timed_out: !links && conn_id === 0,
						}))
					: links;
			const data: SenderStats = {
				mode: "classic",
				links: flags.map((flag, conn_id) => ({
					conn_id,
					ip: `192.0.2.${conn_id + 1}`,
					iface: `eth${conn_id}`,
					...flag,
					window: 8,
					in_flight: 0,
					rtt_ms: 40,
					nak_count: 0,
					bitrate_bytes_per_sec: 0,
					base_score: 8,
					quality_multiplier: 1,
				})),
			};
			const delivered = Promise.withResolvers<void>();
			const timeout = setTimeout(
				() =>
					delivered.reject(new Error("Sender stats.update was not ingested")),
				1000,
			);
			// The watcher stamps an observation only after it has ingested it.
			setTelemetryClockForTest(() => {
				delivered.resolve();
				return now;
			});
			try {
				socket.write(
					`${JSON.stringify({ jsonrpc: "2.0", method: "stats.update", params: { subscription_id: "health-test", data } })}\n`,
				);
				await delivered.promise;
			} finally {
				clearTimeout(timeout);
				setTelemetryClockForTest(() => now);
			}
		};
		await check({
			emit,
			setOffset: (offset) => {
				now = epoch + offset;
			},
		});
	} finally {
		stopLinkTelemetry();
		setTelemetryClockForTest(null);
		resetHealthBroadcastState();
		setIfaceResolverForTest(null);
		server.stop(true);
		rmSync(dir, { recursive: true, force: true });
	}
}

test("sender connection flags reach real health through the control subscription", async () => {
	await withSenderStats(async ({ emit, setOffset }) => {
		const health = () => deriveStreamHealth(collectLivenessSources());
		await emit(false);
		expect(health()).toMatchObject({
			state: "degraded",
			bond: { linkCount: 2, activeLinks: 0 },
		});
		expect(health().bond.activity_unknown).toBeUndefined();
		setOffset(5001);
		expect(health().state).toBe("unknown");
		await emit(true);
		expect(health()).toMatchObject({
			state: "healthy",
			bond: { linkCount: 2, activeLinks: 2 },
		});
	});
});

test("sparse healthy reports do not flap health after sender observations expire", async () => {
	await withSenderStats(async ({ emit, setOffset }) => {
		const states = [];
		for (const { sample, delivery } of [
			{ sample: 30000, delivery: 30000 },
			{ sample: 35001 },
			{ sample: 40001, delivery: 35002 },
			{ sample: 45003, delivery: 40002 },
			{ sample: 50003, delivery: 45004 },
			{ sample: 50004, delivery: 50004 },
			{ sample: 51004, delivery: 51004 },
			{ sample: 52004, delivery: 52004 },
		]) {
			if (delivery !== undefined) {
				setOffset(delivery);
				await emit(true);
			}
			setOffset(sample);
			states.push(broadcastHealthIfChanged().state);
		}
		expect(states).toEqual([
			"healthy",
			"unknown",
			"unknown",
			"unknown",
			"unknown",
			"unknown",
			"healthy",
			"healthy",
		]);
	});
});

const PENDING = { connected: false, timed_out: false };
const ACTIVE = { connected: true, timed_out: false };
const LOST = { connected: false, timed_out: true };

/** Record the all-links-down alarm and the timeline events it writes. */
function watchBondAlarm() {
	const timeline = networkEventsFixture();
	const alarms: string[] = [];
	const removed: string[] = [];
	setLifecycleIndicatorDepsForTest({
		notify: (name) => {
			alarms.push(name);
		},
		removeNotification: (name) => {
			removed.push(name);
			return { remove: [{ id: name, revision: removed.length }] };
		},
	});
	onTestFinished(() => setLifecycleIndicatorDepsForTest(null));
	return {
		alarms,
		removed,
		events: timeline.events,
		advance: timeline.advance,
	};
}

describe("a bond registering after Start", () => {
	test.each(["stop", "reconnect"])(
		"an empty roster cannot recover a stale outage before %s",
		async (action) => {
			await withSenderStats(async ({ emit, setOffset }) => {
				const bond = watchBondAlarm();
				setOffset(5000);
				await emit([PENDING, PENDING]);
				broadcastHealthIfChanged();
				setOffset(15_000);
				expect(broadcastHealthIfChanged().state).toBe("unknown");
				setOffset(16_000);
				await emit([]);
				expect(broadcastHealthIfChanged()).toMatchObject({
					state: "degraded",
					bond: { linkCount: 0, activeLinks: 0 },
				});
				expect(bond.alarms).toEqual(["all-links-down"]);
				expect(bond.removed).toEqual([]);
				// Flush the event store's separate 30-second coalescing window.
				// A false recovery must not be hidden behind the loss event.
				bond.advance(31_000);
				const loss = { code: "bond_all_links_down", params: { linkCount: 2 } };
				expect(bond.events()).toEqual([loss]);

				setOffset(36_000);
				if (action === "stop") updateStatus(false);
				else await emit([ACTIVE, LOST]);
				broadcastHealthIfChanged();
				expect(bond.removed).toEqual(["all-links-down"]);
				expect(bond.alarms).toEqual(
					action === "stop"
						? ["all-links-down"]
						: ["all-links-down", "all-links-down-recovered"],
				);
				expect(bond.events()).toEqual(
					action === "stop"
						? [loss]
						: [
								loss,
								{ code: "bond_links_recovered", params: { linkCount: 2 } },
							],
				);
			});
		},
	);

	test.each(["retrying", "silent", "exited"])(
		"keeps a reason after 15 seconds without a connection: sender %s",
		async (sender) => {
			await withSenderStats(async ({ emit, setOffset }) => {
				const bond = watchBondAlarm();
				setOffset(SRTLA_REGISTRATION_GRACE_MS);
				await emit([PENDING, PENDING]);
				broadcastHealthIfChanged();
				expect(bond.alarms).toEqual(["all-links-down"]);

				setOffset(15_000);
				if (sender === "retrying") await emit([PENDING, PENDING]);
				if (sender === "exited") {
					stopLinkTelemetry();
					reportStreamProcessExit();
				}
				const health = broadcastHealthIfChanged();
				if (sender === "exited") {
					expect(health).toMatchObject({
						state: "dead",
						reason: {
							component: "process",
							detail: "Streaming process not running",
						},
					});
				} else {
					expect(health.state).toBe(
						sender === "silent" ? "unknown" : "degraded",
					);
					expect(bond.removed).toEqual([]);
					expect(bond.alarms).toEqual(["all-links-down"]);
					await emit([ACTIVE, ACTIVE]);
					broadcastHealthIfChanged();
					expect(bond.alarms).toEqual([
						"all-links-down",
						"all-links-down-recovered",
					]);
				}
				updateStatus(false);
				broadcastHealthIfChanged();
				expect(bond.removed).toEqual(["all-links-down"]);
			});
		},
	);

	// Rock, 2026-12-14: the sender's first stats after Start were taken before
	// the receiver's REG3, and the alarm fired while 4.5 Mb/s was arriving.
	test("is not reported down while its links are still registering", async () => {
		await withSenderStats(async ({ emit, setOffset }) => {
			const bond = watchBondAlarm();
			await emit([PENDING, PENDING]);
			expect(broadcastHealthIfChanged()).toMatchObject({
				state: "unknown",
				bond: { linkCount: 2, activity_unknown: true },
			});
			setOffset(1000);
			await emit([ACTIVE, ACTIVE]);
			expect(broadcastHealthIfChanged()).toMatchObject({
				state: "healthy",
				bond: { linkCount: 2, activeLinks: 2 },
			});
			expect(bond.alarms).toEqual([]);
			expect(bond.events()).toEqual([]);
		});
	});

	test("stays quiet when bonded links register one report apart", async () => {
		await withSenderStats(async ({ emit, setOffset }) => {
			await emit([PENDING, PENDING]);
			expect(broadcastHealthIfChanged().state).toBe("unknown");

			setOffset(1000);
			await emit([ACTIVE, PENDING]);
			const joining = broadcastHealthIfChanged();
			expect(joining.state).toBe("unknown");
			expect(joining.reason).toBeUndefined();
			expect(joining.bond.activity_unknown).toBe(true);

			setOffset(2000);
			await emit([ACTIVE, ACTIVE]);
			expect(broadcastHealthIfChanged().bond).toEqual({
				linkCount: 2,
				activeLinks: 2,
			});
			expect(broadcastHealthIfChanged().state).toBe("healthy");
		});
	});

	test("warns when one link is still registering at the grace deadline", async () => {
		await withSenderStats(async ({ emit, setOffset }) => {
			setOffset(SRTLA_REGISTRATION_GRACE_MS - 1);
			await emit([ACTIVE, PENDING]);
			expect(broadcastHealthIfChanged().state).toBe("unknown");

			setOffset(SRTLA_REGISTRATION_GRACE_MS);
			expect(linkTelemetryStatus().linkTelemetry?.active_links).toBe(1);
			expect(broadcastHealthIfChanged()).toMatchObject({
				state: "degraded",
				reason: { component: "links", detail: "1 of 2 links down" },
			});
		});
	});

	test("warns immediately when a connected link drops while another is still joining", async () => {
		await withSenderStats(async ({ emit, setOffset }) => {
			await emit([ACTIVE, ACTIVE, PENDING]);
			setOffset(1000);
			await emit([ACTIVE, LOST, PENDING]);
			expect(broadcastHealthIfChanged()).toMatchObject({
				state: "degraded",
				reason: { component: "links" },
				bond: { linkCount: 3, activeLinks: 1 },
			});
		});
	});

	test("is reported down when it never registers within the grace", async () => {
		await withSenderStats(async ({ emit, setOffset }) => {
			const bond = watchBondAlarm();
			setOffset(SRTLA_REGISTRATION_GRACE_MS - 1);
			await emit([PENDING, PENDING]);
			expect(broadcastHealthIfChanged().state).toBe("unknown");
			expect(bond.alarms).toEqual([]);

			setOffset(SRTLA_REGISTRATION_GRACE_MS);
			await emit([PENDING, PENDING]);
			expect(broadcastHealthIfChanged()).toMatchObject({
				state: "degraded",
				bond: { linkCount: 2, activeLinks: 0 },
			});
			// A page opened or reloaded now is shown the outage too.
			expect(linkTelemetryStatus().linkTelemetry?.active_links).toBe(0);
			expect(bond.alarms).toEqual(["all-links-down"]);
			expect(bond.events()).toEqual([
				{ code: "bond_all_links_down", params: { linkCount: 2 } },
			]);
		});
	});

	test("is not confused with a bond that has no links", async () => {
		await withSenderStats(async ({ emit }) => {
			await emit([]);
			expect(broadcastHealthIfChanged()).toMatchObject({
				state: "degraded",
				reason: { detail: "No bonded links configured" },
			});
		});
	});

	test("is reported down at once when its links are lost after connecting", async () => {
		await withSenderStats(async ({ emit, setOffset }) => {
			const bond = watchBondAlarm();
			await emit([ACTIVE, ACTIVE]);
			expect(broadcastHealthIfChanged().state).toBe("healthy");

			setOffset(1000);
			await emit([LOST, LOST]);
			expect(broadcastHealthIfChanged()).toMatchObject({
				state: "degraded",
				bond: { linkCount: 2, activeLinks: 0 },
			});
			expect(bond.alarms).toEqual(["all-links-down"]);
			expect(bond.events()).toEqual([
				{ code: "bond_all_links_down", params: { linkCount: 2 } },
			]);
		});
	});
});

const audioPipeline = {
	source: "hdmi",
	name: "Test HDMI",
	hardware: "rk3588",
	description: "test pipeline",
	supportsAudio: true,
	supportsResolutionOverride: false,
	supportsFramerateOverride: false,
	audio_kind: "selectable",
} as Pipeline;

beforeEach(() => {
	// A sibling test file may have booted the real bridge in this same process;
	// stop it so the injected socket below is the one that connects.
	stopActivePassthroughBridge();
	setMockLinkTelemetryProvider(healthyBond);
	clearStreamProcessExit();
	updateStatus(true);
});

afterEach(() => {
	stopActivePassthroughBridge();
	setMockLinkTelemetryProvider(null);
	setHealthClockForTest(null);
	clearStreamProcessExit();
	resetActiveEncodeLiveness();
	resetActivePassthrough();
	updateStatus(false);
});

describe("camera status updates between heartbeats", () => {
	function sample(now: number, frames: number, framerate: number) {
		setHealthClockForTest(() => now);
		ingestLivenessForTest(
			statusFrame({
				framerate,
				frames_emitted: frames,
				pipeline_playing: true,
			}),
			now,
		);
		return deriveStreamHealth(collectLivenessSources());
	}

	test("a recovery before the next frame is due keeps the stream healthy", () => {
		sample(1_000, 30, 30);
		sample(3_000, 90, 30);
		expect(sample(3_033, 90, 30)).toMatchObject({
			state: "healthy",
			frames: { advancing: true, count: 90 },
		});
		expect(sample(3_034, 90, 30).reason?.component).toBe("frames");
	});

	test("rapid updates cannot postpone a sustained stall or delay recovery", () => {
		sample(1_000, 100, 25);
		const states = [1_020, 1_039, 1_040].map(
			(now) => sample(now, 100, 25).state,
		);
		expect(states).toEqual(["healthy", "healthy", "degraded"]);
		expect(sample(3_000, 100, 25).reason).toEqual({
			component: "frames",
			detail: "No frames advancing",
		});
		expect(sample(3_001, 101, 25).state).toBe("healthy");
	});
});

describe("a transient bridge disconnect never erases the session's liveness", () => {
	test("a mid-stream drop leaves the last real reading to age out into degraded", async () => {
		const bridge = await startBridgeWithFakeSocket();

		bridge.deliver(
			statusFrame({
				codec: "h265",
				frames_emitted: 30_100,
				pipeline_playing: true,
			}),
		);
		bridge.deliver(
			statusFrame({
				codec: "h265",
				frames_emitted: 30_415,
				pipeline_playing: true,
			}),
		);
		// The counter freezes — the cable is out, the encode has stopped moving.
		bridge.deliver(
			statusFrame({
				codec: "h265",
				frames_emitted: 30_415,
				pipeline_playing: true,
			}),
		);
		const lastHeartbeatAt = Date.now();
		expect(collectLivenessSources().framesAdvancing).toBe(false);

		bridge.drop();

		// The bridge lost ITS socket. The session did not end, so the reading stands.
		expect(getActiveEncodeLiveness()?.framesEmitted).toBe(30_415);

		setHealthClockForTest(() => lastHeartbeatAt + FRAMES_FRESHNESS_MS + 1);
		const sources = collectLivenessSources();
		expect(sources.isStreaming).toBe(true);
		expect(sources.processAlive).toBe(true);
		expect(sources.framesAdvancing).toBe(false);
		expect(sources.frameCount).toBe(30_415);

		const health = deriveStreamHealth(sources);
		expect(health.state).toBe("degraded");
		expect(health.frames).toEqual({ advancing: false, count: 30_415 });
		expect(health.reason).toEqual({
			component: "frames",
			detail: "No frames advancing",
		});
	});

	test("a socket error is the same blip as a close", async () => {
		const bridge = await startBridgeWithFakeSocket();

		bridge.deliver(
			statusFrame({
				codec: "h265",
				frames_emitted: 900,
				pipeline_playing: true,
				passthrough: true,
			}),
		);
		bridge.fail();

		expect(getActiveEncodeLiveness()?.framesEmitted).toBe(900);
		expect(getActivePassthrough()).toBe(true);
	});

	test("telemetry still fresh at the moment of the drop keeps its own verdict", async () => {
		const bridge = await startBridgeWithFakeSocket();

		bridge.deliver(
			statusFrame({
				codec: "h265",
				frames_emitted: 10,
				pipeline_playing: true,
			}),
		);
		bridge.deliver(
			statusFrame({
				codec: "h265",
				frames_emitted: 70,
				pipeline_playing: true,
			}),
		);
		const lastHeartbeatAt = Date.now();
		bridge.drop();

		// Inside the freshness window a single dropped heartbeat must not flap the
		// verdict — that is what the window is sized for.
		setHealthClockForTest(() => lastHeartbeatAt + FRAMES_FRESHNESS_MS - 1);
		const sources = collectLivenessSources();
		expect(sources.framesAdvancing).toBe(true);
		expect(sources.frameCount).toBe(70);
		expect(deriveStreamHealth(sources).state).toBe("healthy");
	});
});

describe("a genuine session boundary still clears the caches", () => {
	test("an engine-authored streaming:false clears both caches immediately", async () => {
		const bridge = await startBridgeWithFakeSocket();

		bridge.deliver(
			statusFrame({
				codec: "h265",
				frames_emitted: 500,
				pipeline_playing: true,
				passthrough: true,
			}),
		);
		expect(getActiveEncodeLiveness()).toBeDefined();
		expect(getActivePassthrough()).toBe(true);

		bridge.deliver(statusFrame(undefined, false));

		expect(getActiveEncodeLiveness()).toBeUndefined();
		expect(getActivePassthrough()).toBeUndefined();
	});

	test("a fresh stream start drops the previous session's counter", async () => {
		ingestLivenessForTest(
			statusFrame({
				codec: "h265",
				frames_emitted: 30_415,
				pipeline_playing: true,
			}),
			1000,
		);
		expect(getActiveEncodeLiveness()?.framesEmitted).toBe(30_415);

		const config = getConfig();
		const savedAsrc = config.asrc;
		config.asrc = "HDMI";
		try {
			// The reset runs ahead of the audio probe, so even an aborted start
			// proves the seam without spawning a sender or touching the engine.
			const result = await startStream(
				audioPipeline,
				"192.0.2.10",
				5000,
				"sid",
				{
					probe: () => Promise.reject(new AudioProbeTimeoutError("HDMI")),
				},
				undefined,
				undefined,
				acceptStartAudio(),
			);
			expect(result).toMatchObject({
				success: false,
				error: AUDIO_SOURCE_PROBE_FAILED,
			});
		} finally {
			config.asrc = savedAsrc;
		}

		expect(getActiveEncodeLiveness()).toBeUndefined();
		expect(getActivePassthrough()).toBeUndefined();
	});
});

describe("a new session before its encoder produces", () => {
	// Rock HDMI, 2026-12-14: the first status after Start said the encoder was
	// not producing yet, and health reported "No frames advancing" while the
	// receiver was already getting 3 Mb/s.
	const notProducing = (frames: number) =>
		statusFrame({
			codec: "h265",
			frames_emitted: frames,
			pipeline_playing: false,
		});
	const producing = (frames: number) =>
		statusFrame({
			codec: "h265",
			frames_emitted: frames,
			pipeline_playing: true,
		});

	test("is unknown, not no video, until its first frames", () => {
		ingestLivenessForTest(notProducing(0), 1_000);
		setHealthClockForTest(() => 1_300);
		const warming = deriveStreamHealth(collectLivenessSources());
		expect(warming.state).toBe("unknown");
		expect(warming.frames).toEqual({ advancing: null, count: 0 });
		expect(warming).not.toHaveProperty("reason");

		ingestLivenessForTest(producing(58), 3_000);
		setHealthClockForTest(() => 3_100);
		expect(deriveStreamHealth(collectLivenessSources())).toMatchObject({
			state: "healthy",
			frames: { advancing: true, count: 58 },
		});
	});

	test("a standby the engine names as a network input reports no lost camera", () => {
		const encode = (network_auto_resume?: boolean) =>
			activeEncodeSchema.parse({
				codec: "h265",
				resolution: "1920x1080",
				framerate: 30,
				capture: {
					state: "standby",
					live_inputs: [],
					degraded_inputs: [],
					failover_rate_policy: "retime",
					...(network_auto_resume === undefined ? {} : { network_auto_resume }),
				},
			});
		const reason = () =>
			deriveStreamHealth(collectLivenessSources()).reason?.detail;
		try {
			setMockActiveEncodeProvider(() => encode());
			expect(reason()).toMatch(/camera/i);
			for (const resumes of [true, false]) {
				setMockActiveEncodeProvider(() => encode(resumes));
				expect(reason()).toBe("Network video stopped, stream on standby");
			}
		} finally {
			setMockActiveEncodeProvider(null);
		}
	});

	test("does not warn on the duplicate first buffer, but does warn after frame flow stalls", () => {
		let now = 1_000;
		setHealthClockForTest(() => now);
		ingestLivenessForTest(producing(1), now);

		// Rock HDMI: the live edge and first telemetry sample saw the same buffer.
		now = 1_013;
		ingestLivenessForTest(producing(1), now);
		const warming = broadcastHealthIfChanged();
		expect(warming.state).toBe("unknown");
		expect(warming.frames).toEqual({ advancing: null, count: 1 });
		expect(warming.reason).toBeUndefined();

		now = 3_017;
		ingestLivenessForTest(producing(172), now);
		expect(broadcastHealthIfChanged().state).toBe("healthy");

		now = 5_017;
		ingestLivenessForTest(producing(172), now);
		expect(broadcastHealthIfChanged()).toMatchObject({
			state: "degraded",
			frames: { advancing: false, count: 172 },
			reason: { component: "frames", detail: "No frames advancing" },
		});

		// A lower counter in the same live session cannot re-arm its grace.
		now = 5_518;
		ingestLivenessForTest(producing(1), now);
		expect(broadcastHealthIfChanged().frames).toEqual({
			advancing: false,
			count: 1,
		});
	});

	test("warns at the original deadline if the initial buffer never advances", () => {
		ingestLivenessForTest(producing(1), 1_000);
		ingestLivenessForTest(producing(1), 1_021);
		ingestLivenessForTest(producing(1), 3_023);
		ingestLivenessForTest(producing(1), 5_025);
		setHealthClockForTest(() => 1_000 + FRAMES_FRESHNESS_MS - 1);
		expect(broadcastHealthIfChanged().frames.advancing).toBeNull();

		setHealthClockForTest(() => 1_000 + FRAMES_FRESHNESS_MS);
		expect(broadcastHealthIfChanged()).toMatchObject({
			state: "degraded",
			frames: { advancing: false, count: 1 },
			reason: { component: "frames", detail: "No frames advancing" },
		});
	});

	test("is no video once it fails to produce within the warm-up", () => {
		ingestLivenessForTest(notProducing(0), 1_000);
		ingestLivenessForTest(notProducing(0), 3_000);
		ingestLivenessForTest(notProducing(0), 5_000);
		setHealthClockForTest(() => 1_000 + FRAMES_FRESHNESS_MS - 1);
		expect(deriveStreamHealth(collectLivenessSources()).state).toBe("unknown");

		setHealthClockForTest(() => 1_000 + FRAMES_FRESHNESS_MS);
		expect(deriveStreamHealth(collectLivenessSources())).toMatchObject({
			state: "degraded",
			frames: { advancing: false, count: 0 },
			reason: { component: "frames", detail: "No frames advancing" },
		});
	});

	test("is no video at once when it stalls after its first frames", () => {
		ingestLivenessForTest(producing(30), 1_000);
		ingestLivenessForTest(producing(30), 3_000);
		setHealthClockForTest(() => 3_100);
		expect(deriveStreamHealth(collectLivenessSources())).toMatchObject({
			state: "degraded",
			frames: { advancing: false, count: 30 },
			reason: { component: "frames" },
		});
	});
});

describe("a genuine cold start still falls back to process liveness", () => {
	test("no telemetry ever received reports the process verdict, with no frame count", () => {
		resetActiveEncodeLiveness();

		const sources = collectLivenessSources();
		expect(sources.framesAdvancing).toBe(true);
		expect(sources.frameCount).toBeNull();
		expect(deriveStreamHealth(sources).state).toBe("healthy");
	});

	test("a cold start whose process has exited reports dead, not advancing", () => {
		resetActiveEncodeLiveness();
		reportStreamProcessExit();

		const sources = collectLivenessSources();
		expect(sources.processAlive).toBe(false);
		expect(sources.framesAdvancing).toBe(false);
		expect(deriveStreamHealth(sources).state).toBe("dead");
	});

	const healthSent = (calls: Parameters<typeof events.broadcast>[]) =>
		calls
			.filter(([type]) => type === HEALTH_EVENT_TYPE)
			.map(([, health]) => (health as { state: string }).state);

	test("the page hears dead together with an adopted stream nobody sends", () => {
		reportStreamProcessExit();
		resetHealthBroadcastState();
		const sent = spyOn(events, "broadcast");
		try {
			streamSessionProductionDeps.onStreamAdopted?.();
			expect(healthSent(sent.mock.calls)).toEqual(["dead"]);
		} finally {
			sent.mockRestore();
		}
	});

	test("losing the engine connection reports the retired sender dead at once", async () => {
		resetHealthBroadcastState();
		const sent = spyOn(events, "broadcast");
		try {
			const retired = streamSessionProductionDeps.retireRuntime?.(0);
			expect(healthSent(sent.mock.calls)).toEqual(["dead"]);
			await retired;
		} finally {
			sent.mockRestore();
		}
	});

	test("an operator Stop never reports its own retired sender as a failure", async () => {
		resetHealthBroadcastState();
		const sent = spyOn(events, "broadcast");
		try {
			await retireGenerationResources(0);
			// The heartbeat lands before the engine confirms the Stop.
			broadcastHealthIfChanged();
			streamSessionProductionDeps.setStreamingStatus(false);
			expect(healthSent(sent.mock.calls)).not.toContain("dead");
			expect(healthSent(sent.mock.calls).at(-1)).toBe("idle");
		} finally {
			sent.mockRestore();
		}
	});
});
