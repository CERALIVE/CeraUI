/*
 * Match the feed: the engine measures the picture at Start and locks the size
 * for the whole stream. These cases drive the production Start, autostart,
 * restoration, profile switch and live Apply against an engine on a real
 * socket, so what each of them sends is read from the wire.
 */

import {
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	spyOn,
	test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	COMPOSITION_FEATURE,
	connect,
	type GetCapabilitiesResult,
	NO_PICTURE_TO_MATCH,
	PICTURE_SHAPE_FEATURE,
	SCHEMA_VERSION,
	SOURCE_ORIENTATION_UNAVAILABLE,
	SRT_INPUT_UNAVAILABLE,
} from "@ceraui/cerastream";
import type {
	PictureShape,
	StreamingSetConfigInput,
} from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import type { RuntimeConfig } from "../helpers/config-schemas.ts";
import {
	getConfig,
	getConfigFilePath,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import {
	handleSetProfile,
	resetSetProfile,
} from "../modules/remote-control/set-profile.ts";
import { wireSetProfile } from "../modules/remote-control/set-profile-wiring.ts";
import { setup } from "../modules/setup.ts";
import {
	ARMED_STREAM_MARKER_FILE,
	defaultArmedStreamMarkerDeps,
	pinLaunchedAudio,
	readArmedStreamMarker,
} from "../modules/streaming/armed-stream-marker.ts";
import { clearCapabilitiesCache } from "../modules/streaming/capabilities.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { runInflightConfigChangeReconciliation } from "../modules/streaming/config-change-reconcile-wiring.ts";
import * as runtime from "../modules/streaming/engine-runtime-state.ts";
import { initPipelines } from "../modules/streaming/pipelines.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import { RECONFIGURE_DEADLINE_MS } from "../modules/streaming/start-lifecycle-timing.ts";
import {
	armStreamRestoration,
	runStreamRestoration,
} from "../modules/streaming/stream-restoration.ts";
import {
	getStreamSessionSnapshot,
	noteStreamSessionConfigChangePhase,
	noteStreamSessionEngineStatus,
	reconcileStreamSession,
	retireLostStreamSession,
} from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import * as registry from "../modules/streaming/streaming-engine.ts";
import { autoStartStream } from "../modules/streaming/streamloop/autostart.ts";
import type { StreamingProcess } from "../modules/streaming/streamloop/process-runner.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import { setStartStreamDepsForTest } from "../modules/streaming/streamloop/start-stream.ts";
import * as notifications from "../modules/ui/notifications.ts";
import {
	setConfigProcedure,
	streamingStartProcedure,
	streamingStopProcedure,
} from "../rpc/procedures/streaming.procedure.ts";
import {
	authorityEnginePeer,
	releasedEnd,
	STREAM_X,
	STREAM_Y,
	vacantFacts,
} from "./helpers/authority-engine-peer.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";

const SIZES: Record<PictureShape, string> = {
	widescreen: "1920x1080",
	vertical: "1080x1920",
	"match-feed": "1440x1080",
};
const NOTICE = "picture-shape-unsupported";
const NOT_MATCHED = "notifications.pictureShapeNotMatched";

const CAPS: GetCapabilitiesResult = {
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "2160p",
	},
	encoder: {
		codecs: ["h264", "h265"],
		bitrate_range: { min: 500, max: 50000, unit: "kbps" },
	},
	sources: [
		{
			id: "test",
			supports_audio: true,
			supports_resolution_override: true,
			supports_framerate_override: true,
			default_resolution: "1080p",
			default_framerate: 30,
		},
	],
	features: [PICTURE_SHAPE_FEATURE, COMPOSITION_FEATURE],
};

type Peer = Awaited<ReturnType<typeof authorityEnginePeer>>;
type StartParams = Record<string, unknown>;

let directory: string;
let previousDirectory: string;
let previousPath: string;
let previousConfig: RuntimeConfig;
let previousIps: string | undefined;
let previousSocket: string | undefined;
const env = { ...process.env };
let peer: Peer;
let backend: CerastreamBackend;
let starts: StartParams[];
/** Whether the camera has delivered a picture the engine can measure. */
let picture: boolean;
let raised: Map<string, string | undefined>;
/** Told once the session has heard an engine event about a live change. */
let phaseNoted: ((phase: string) => void) | undefined;

const lockFor = (params: StartParams) =>
	(params.locked_size as string | undefined) ??
	SIZES[params.picture_shape as PictureShape];

beforeEach(async () => {
	delete process.env.MOCK_MODE;
	process.env.NODE_ENV = "test";
	directory = await mkdtemp(join(tmpdir(), "match-feed-"));
	previousDirectory = process.cwd();
	process.chdir(directory);
	process.env.CERALIVE_STREAMING_MARKER = join(directory, "streaming");
	previousPath = getConfigFilePath();
	previousConfig = structuredClone(getConfig());
	previousIps = setup.ips_file;
	previousSocket = setup.cerastream_socket;
	setup.ips_file = join(directory, "ips");
	await Bun.write(setup.ips_file, "192.0.2.2\n");
	setConfigFilePath(join(directory, "config.json"));
	for (const key of Object.keys(getConfig()))
		Reflect.deleteProperty(getConfig(), key);
	Object.assign(getConfig(), {
		pipeline: "test",
		asrc: "No audio",
		delay: 0,
		max_br: 8000,
		srt_latency: 2000,
		bitrate_overlay: false,
		relay_protocol: "srtla",
		srtla_addr: "127.0.0.1",
		srtla_port: 5000,
		srt_streamid: "match-feed",
		resolution: "1080p",
	});
	saveConfig();
	updateStatus(false);
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => ({
			caps: CAPS,
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});

	starts = [];
	phaseNoted = undefined;
	picture = true;
	peer = await authorityEnginePeer({
		receipts: true,
		features: [PICTURE_SHAPE_FEATURE, COMPOSITION_FEATURE],
	});
	setup.cerastream_socket = peer.path;
	peer.handleStart((params, answer, refuse) => {
		starts.push(params);
		if (
			params.picture_shape === "match-feed" &&
			params.locked_size === undefined &&
			!picture
		)
			return refuse(NO_PICTURE_TO_MATCH);
		answer({ locked_size: lockFor(params) });
	});
	peer.handleStop((params, reply) => {
		peer.setFacts({
			...vacantFacts,
			last_end: releasedEnd(String(params?.attempt_id)),
		});
		peer.useNextStream(STREAM_Y);
		reply("released");
	});

	raised = new Map();
	backend = new CerastreamBackend({
		connect: (options) => connect({ ...options, socketPath: peer.path }),
		connectOptions: { autoReconnect: false },
		getConfig,
		saveConfig,
		configPath: join(directory, "engine.json"),
		getActiveInput: () => undefined,
		isEmbeddedAudioActive: () => false,
		onEngineStatus: noteStreamSessionEngineStatus,
		onConfigChangePhase: (event) => {
			noteStreamSessionConfigChangePhase(event);
			phaseNoted?.(event.phase);
		},
		bridge: {
			notify: (...args: unknown[]) =>
				raised.set(String(args[0]), args[7] as string | undefined),
			notificationExists: (name: string) => raised.has(name),
			removeNotification: (name: string) => raised.delete(name),
			broadcastStatus: () => {},
			broadcastBuffering: () => {},
		} as never,
		logger: { debug() {}, info() {}, warn() {}, error() {} },
	});
	spyOn(registry, "getStreamingBackend").mockImplementation(() => backend);
	spyOn(runtime, "queryEngineRuntimeStreaming").mockImplementation(() =>
		backend.reconcileRuntimeState(),
	);
	setStartStreamDepsForTest({
		getStreamingBackend: () => backend,
		spawnStreamingLoop: () =>
			({
				proc: { exited: Promise.resolve(0) },
				spawnfile: "srtla_send",
				exitListeners: [],
			}) as unknown as StreamingProcess,
		startLinkTelemetry: () => {},
		stopLinkTelemetry: () => {},
		stopProcessAndWait: async () => {},
	});
	spyOn(streamSessionProductionDeps, "admitUpdate").mockImplementation(
		async () => ({ allowed: true }),
	);
	spyOn(streamSessionProductionDeps, "queryRuntime").mockImplementation(() =>
		backend.reconcileRuntimeState(),
	);
	spyOn(streamSessionProductionDeps, "onStreamCommitted").mockImplementation(
		() => {},
	);
	spyOn(streamSessionProductionDeps, "onStreamArmed").mockImplementation(() => {
		armStreamRestoration();
	});
	spyOn(srtla, "resolveSrtla").mockImplementation(async (addr) => addr);
	spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.2"]);
	spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementation(
		async () => ({
			ok: true as const,
			generation: 1,
			changed: true,
			sidecarPath: join(directory, "ips.bindmap.json"),
		}),
	);
	const notify = notifications.notificationBroadcast;
	spyOn(notifications, "notificationBroadcast").mockImplementation(
		(...args: Parameters<typeof notify>) => {
			raised.set(args[0], args[7]);
		},
	);
	// The marker itself is the real file, in this test's own directory.
	spyOn(defaultArmedStreamMarkerDeps, "readBootId").mockReturnValue("boot");
});

afterEach(async () => {
	await stop();
	peer.setFacts(vacantFacts);
	expect(await reconcileStreamSession()).toBe("idle");
	await backend.settle();
	jest.restoreAllMocks();
	resetSetProfile();
	setStartStreamDepsForTest(null);
	pinLaunchedAudio(undefined);
	clearCapabilitiesCache();
	for (const key of Object.keys(getConfig()))
		Reflect.deleteProperty(getConfig(), key);
	Object.assign(getConfig(), previousConfig);
	setConfigFilePath(previousPath);
	setup.ips_file = previousIps;
	setup.cerastream_socket = previousSocket;
	process.chdir(previousDirectory);
	for (const key of ["NODE_ENV", "MOCK_MODE", "CERALIVE_STREAMING_MARKER"]) {
		if (env[key] === undefined) delete process.env[key];
		else process.env[key] = env[key];
	}
	await rm(directory, { recursive: true, force: true });
});

const context = () => ({ context: makeRpcContext() });
const start = (input = {}) => call(streamingStartProcedure, input, context());
const stop = () => call(streamingStopProcedure, undefined, context());
const save = (input: StreamingSetConfigInput) =>
	call(setConfigProcedure, input, context());
const saved = (config: Partial<RuntimeConfig>) => {
	Object.assign(getConfig(), config);
	saveConfig();
};
const onAir = async (config: Partial<RuntimeConfig>) => {
	saved(config);
	expect(await start()).toMatchObject({ success: true });
};
const shaped = (params: StartParams | undefined) => ({
	picture_shape: params?.picture_shape,
	locked_size: params?.locked_size,
});
const markerShape = () => shaped(readArmedStreamMarker()?.config);

/** The engine dies with the stream; CeraUI brings it back from its marker. */
async function restart() {
	peer.restart(crypto.randomUUID());
	peer.setFacts(vacantFacts, false);
	peer.useNextStream(STREAM_Y);
	await retireLostStreamSession();
	const outcome = await runStreamRestoration({ publish: () => {} });
	return { outcome: outcome.result, sent: shaped(starts.at(-1)) };
}
async function switchProfile() {
	wireSetProfile();
	return handleSetProfile({
		commandId: crypto.randomUUID(),
		config: {
			presetId: "balanced",
			latencyMs: 2500,
			fecEnabled: false,
			recoveryMode: "standard",
		},
	});
}

describe("the size survives restarts", () => {
	test.each(Object.keys(SIZES) as PictureShape[])(
		"an operator's %s Start names no size, and a restoration sends the one the engine locked",
		async (shape) => {
			await onAir({ picture_shape: shape });
			expect(shaped(starts[0])).toEqual({
				picture_shape: shape,
				locked_size: undefined,
			});
			expect(markerShape()).toEqual({
				picture_shape: shape,
				locked_size: SIZES[shape],
			});

			expect(await restart()).toEqual({
				outcome: "recovered",
				sent: { picture_shape: shape, locked_size: SIZES[shape] },
			});
			expect(starts).toHaveLength(2);
		},
	);

	test("a second engine failure still sends the size, and the next operator's Start does not", async () => {
		await onAir({ picture_shape: "match-feed" });
		await restart();
		expect((await restart()).sent.locked_size).toBe("1440x1080");
		await stop();
		expect(await start()).toMatchObject({ success: true });
		expect(shaped(starts.at(-1))).toEqual({
			picture_shape: "match-feed",
			locked_size: undefined,
		});
	});

	test("a match the feed restoration needs no picture", async () => {
		await onAir({ picture_shape: "match-feed" });
		picture = false;
		expect((await restart()).outcome).toBe("recovered");
	});

	test("two cameras run widescreen, and a restoration keeps that size and the saved choice", async () => {
		await onAir({
			picture_shape: "match-feed",
			composition: { layout: "pip-top-right", secondary_input_id: "second" },
		});
		expect(shaped(starts[0])).toEqual({
			picture_shape: "widescreen",
			locked_size: undefined,
		});
		expect(raised.get(NOTICE)).toBe("notifications.pictureShapeNeedsOneCamera");
		expect((await restart()).sent).toEqual({
			picture_shape: "widescreen",
			locked_size: "1920x1080",
		});
		expect(raised.get(NOTICE)).toBe("notifications.pictureShapeNeedsOneCamera");
		expect(getConfig().picture_shape).toBe("match-feed");
	});
});

describe("a marker written before the size was kept", () => {
	async function forgetSize() {
		const marker = await Bun.file(ARMED_STREAM_MARKER_FILE).json();
		const config = marker.config as Record<string, unknown>;
		for (const key of [
			"locked_size",
			"saved_picture_shape",
			"saved_resolution",
		])
			delete config[key];
		await Bun.write(ARMED_STREAM_MARKER_FILE, JSON.stringify(marker));
	}

	test.each(["widescreen", "vertical"] as const)(
		"restores %s by computing it",
		async (shape) => {
			await onAir({ picture_shape: shape });
			await forgetSize();
			expect((await restart()).sent).toEqual({
				picture_shape: shape,
				locked_size: undefined,
			});
			expect(raised.has(NOTICE)).toBe(false);
		},
	);

	test("restores match the feed as widescreen, says so and keeps the choice", async () => {
		await onAir({ picture_shape: "match-feed" });
		await forgetSize();
		expect(await restart()).toEqual({
			outcome: "recovered",
			sent: { picture_shape: "widescreen", locked_size: undefined },
		});
		expect(raised.get(NOTICE)).toBe(NOT_MATCHED);
		expect(getConfig().picture_shape).toBe("match-feed");
	});
});

describe("a profile restart", () => {
	test.each(Object.keys(SIZES) as PictureShape[])(
		"sends the running %s shape and size",
		async (shape) => {
			await onAir({ picture_shape: shape });
			expect(await switchProfile()).toMatchObject({ status: "applied" });
			expect(starts).toHaveLength(2);
			expect(shaped(starts[1])).toEqual({
				picture_shape: shape,
				locked_size: SIZES[shape],
			});
		},
	);

	test.each([
		["another resolution", { resolution: "720p" }, "match-feed"],
		["another shape", { picture_shape: "vertical" }, "vertical"],
	] as const)(
		"with %s saved for later sends the saved shape and no size",
		async (_name, later, shape) => {
			await onAir({ picture_shape: "match-feed" });
			expect(await save(later)).toMatchObject({ success: true });
			await switchProfile();
			expect(shaped(starts[1])).toEqual({
				picture_shape: shape,
				locked_size: undefined,
			});
		},
	);

	test("with a resolution saved for later still notices it after a live change of the shape", async () => {
		await onAir({ picture_shape: "widescreen" });
		await save({ resolution: "720p" });
		peer.handleChange((_params, reply) =>
			reply("applied", undefined, undefined, SIZES.vertical),
		);
		await save({ picture_shape: "vertical", apply_now: true });
		await switchProfile();
		expect(shaped(starts[1])).toEqual({
			picture_shape: "vertical",
			locked_size: undefined,
		});
	});

	test("with the second camera removed for later runs the saved shape again", async () => {
		await onAir({
			picture_shape: "vertical",
			composition: { layout: "pip-top-right", secondary_input_id: "second" },
		});
		saved({ composition: undefined });
		await switchProfile();
		expect(shaped(starts[1])).toEqual({
			picture_shape: "vertical",
			locked_size: undefined,
		});
		expect(raised.has(NOTICE)).toBe(false);
	});

	test("that cuts a Start still on its way sends no size of the stream before it", async () => {
		await onAir({ picture_shape: "vertical" });
		peer.handleStart((_params, _answer, refuse) => refuse("busy"));
		expect((await restart()).outcome).toBe("failed");
		expect(await reconcileStreamSession()).toBe("idle");
		peer.handleStart((params, answer) => {
			starts.push(params);
			answer({ locked_size: lockFor(params) });
		});
		const reached = Promise.withResolvers<void>();
		const go = Promise.withResolvers<void>();
		const prepared = {
			ok: true as const,
			generation: 2,
			changed: false,
			sidecarPath: join(directory, "ips.bindmap.json"),
		};
		spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementation(
			async () => {
				reached.resolve();
				await go.promise;
				return prepared;
			},
		);
		const starting = start();
		await reached.promise;
		const switching = switchProfile();
		go.resolve();
		await Promise.all([starting, switching]);
		expect(starts.length).toBeGreaterThan(1);
		expect(shaped(starts.at(-1))).toEqual({
			picture_shape: "vertical",
			locked_size: undefined,
		});
	});

	test("after a restoration still notices what was saved for later before it", async () => {
		await onAir({ picture_shape: "widescreen" });
		expect(await save({ resolution: "720p" })).toMatchObject({ success: true });
		expect((await restart()).sent.locked_size).toBe("1920x1080");
		await switchProfile();
		expect(shaped(starts.at(-1))).toEqual({
			picture_shape: "widescreen",
			locked_size: undefined,
		});
		expect(starts.at(-1)?.resolution).toBe("1280x720");
	});

	test("after CeraUI itself restarted reads the shape and size from the marker", async () => {
		await onAir({ picture_shape: "match-feed" });
		pinLaunchedAudio(undefined);
		await switchProfile();
		expect(shaped(starts[1])).toEqual({
			picture_shape: "match-feed",
			locked_size: "1440x1080",
		});
	});
});

describe("no picture to match", () => {
	test("an operator's Start fails with its own reason, is not retried and keeps the choice", async () => {
		picture = false;
		saved({ picture_shape: "match-feed" });

		expect(await start()).toMatchObject({
			success: false,
			failure: { class: "no_picture_to_match", retriable: false },
		});

		expect(starts).toHaveLength(1);
		expect(readArmedStreamMarker()).toBeUndefined();
		expect(getConfig().picture_shape).toBe("match-feed");
		expect(raised.get("stream_start_failed")).toBe(
			"notifications.streamStartNoPictureToMatchFailed",
		);
	});

	test("autostart starts once more as widescreen, says so and keeps the choice", async () => {
		picture = false;
		saved({ picture_shape: "match-feed" });

		await autoStartStream();

		expect(starts.map(shaped)).toEqual([
			{ picture_shape: "match-feed", locked_size: undefined },
			{ picture_shape: "widescreen", locked_size: undefined },
		]);
		expect(raised.get(NOTICE)).toBe(NOT_MATCHED);
		expect(raised.has("stream_start_failed")).toBe(false);
		expect(getConfig().picture_shape).toBe("match-feed");
		expect(markerShape()).toEqual({
			picture_shape: "widescreen",
			locked_size: "1920x1080",
		});

		picture = true;
		await switchProfile();
		expect(shaped(starts[2])).toEqual({
			picture_shape: "widescreen",
			locked_size: "1920x1080",
		});
		expect(raised.get(NOTICE)).toBe(NOT_MATCHED);
	});

	test("autostart with a picture matches it and falls back to nothing", async () => {
		saved({ picture_shape: "match-feed" });
		await autoStartStream();
		expect(starts.map(shaped)).toEqual([
			{ picture_shape: "match-feed", locked_size: undefined },
		]);
		expect(raised.has(NOTICE)).toBe(false);
	});

	test("autostart falls back exactly once", async () => {
		saved({ picture_shape: "match-feed" });
		peer.handleStart((params, _answer, refuse) => {
			starts.push(params);
			refuse(NO_PICTURE_TO_MATCH);
		});
		await autoStartStream();
		expect(starts).toHaveLength(2);
		expect(raised.has(NOTICE)).toBe(false);
		expect(raised.get("stream_start_failed")).toBe(
			"notifications.streamStartNoPictureToMatchFailed",
		);
	});

	test("autostart does not fall back once Stop was pressed", async () => {
		saved({ picture_shape: "match-feed" });
		const asked = Promise.withResolvers<() => void>();
		peer.handleStart((params, _answer, refuse) => {
			starts.push(params);
			asked.resolve(() => refuse(NO_PICTURE_TO_MATCH));
		});
		const starting = autoStartStream();
		const answer = await asked.promise;
		const stopping = stop();
		answer();
		await Promise.all([starting, stopping]);
		expect(starts).toHaveLength(1);
		expect(raised.has(NOTICE)).toBe(false);
		expect(getConfig().picture_shape).toBe("match-feed");
	});
});

describe("a live Apply", () => {
	const apply = (input: StreamingSetConfigInput) =>
		save({ ...input, apply_now: true });

	test("that applied replaces the shape and size a restoration sends", async () => {
		await onAir({ picture_shape: "widescreen" });
		peer.handleChange((_params, reply) =>
			reply("applied", undefined, undefined, SIZES["match-feed"]),
		);
		expect(await apply({ picture_shape: "match-feed" })).toMatchObject({
			configChange: { result: "applied" },
		});
		expect(peer.changes()[0]?.params).not.toHaveProperty("locked_size");
		expect((await restart()).sent).toEqual({
			picture_shape: "match-feed",
			locked_size: "1440x1080",
		});
	});

	test("a new resolution replaces the size of the shape that runs", async () => {
		await onAir({ picture_shape: "vertical" });
		peer.handleChange((_params, reply) =>
			reply("applied", undefined, undefined, "720x1280"),
		);
		await apply({ resolution: "720p" });
		expect(markerShape()).toEqual({
			picture_shape: "vertical",
			locked_size: "720x1280",
		});
		await switchProfile();
		expect(shaped(starts[1])).toEqual({
			picture_shape: "vertical",
			locked_size: "720x1280",
		});
	});

	test("the engine's event may settle it before the reply that names the size", async () => {
		await onAir({ picture_shape: "widescreen" });
		peer.handleChange((params, reply) => {
			peer.changeEvent(String(params?.attempt_id), "applied");
			reply("applied", undefined, undefined, SIZES["match-feed"]);
		});
		await apply({ picture_shape: "match-feed" });
		expect(markerShape()).toEqual({
			picture_shape: "match-feed",
			locked_size: "1440x1080",
		});
	});

	test("that reverted for want of a picture keeps the running shape and size", async () => {
		await onAir({ picture_shape: "vertical" });
		peer.handleChange((_params, reply) =>
			reply("reverted", NO_PICTURE_TO_MATCH, undefined, SIZES.vertical),
		);
		expect(await apply({ picture_shape: "match-feed" })).toMatchObject({
			configChange: { result: "reverted", reason: NO_PICTURE_TO_MATCH },
		});
		expect(getConfig().picture_shape).toBe("vertical");
		expect(markerShape()).toEqual({
			picture_shape: "vertical",
			locked_size: "1080x1920",
		});
	});

	// The engine reads the picture before it begins a change, so these are errors,
	// not verdicts: nothing was torn down and the stream runs as before.
	test.each([
		[NO_PICTURE_TO_MATCH, { picture_shape: "match-feed" }],
		[SRT_INPUT_UNAVAILABLE, { picture_shape: "match-feed" }],
		[SRT_INPUT_UNAVAILABLE, { resolution: "720p" }],
		[SOURCE_ORIENTATION_UNAVAILABLE, { resolution: "720p" }],
		["a-reason-of-a-newer-engine", { resolution: "720p" }],
	] as const)(
		"the engine refused with %s before it began says why (%o)",
		async (reason, change) => {
			await onAir({ picture_shape: "vertical" });
			peer.handleChange((_params, _reply, _drop, refuse) =>
				refuse("cerastream.params.invalid", [], reason),
			);
			expect(await apply(change)).toMatchObject({
				configChange: { result: "reverted", reason },
			});
			expect(getStreamSessionSnapshot().state).toBe("streaming");
			expect(getConfig()).toMatchObject({
				picture_shape: "vertical",
				resolution: "1080p",
			});
			expect(markerShape()).toEqual({
				picture_shape: "vertical",
				locked_size: "1080x1920",
			});
		},
	);

	/** The engine applies the change and says so, then the connection drops before its reply. */
	function loseReply(size: string, ready: Promise<void> = Promise.resolve()) {
		const settled = Promise.withResolvers<void>();
		phaseNoted = (phase) => phase === "applied" && settled.resolve();
		peer.handleChange(async (params, _reply, drop) => {
			await ready;
			peer.keepVerdict(params, {
				status: "settled",
				phase: "applied",
				locked_size: size,
			});
			peer.changeEvent(String(params?.attempt_id), "applied");
			await settled.promise;
			drop();
		});
	}
	const MOVES_THE_SIZE = [
		[
			"another shape",
			{ picture_shape: "match-feed" },
			"match-feed",
			"1440x1080",
		],
		["another resolution", { resolution: "720p" }, "vertical", "720x1280"],
	] as const;

	test.each(MOVES_THE_SIZE)(
		"to %s keeps its size when the connection drops between the event and the reply",
		async (_name, change, shape, size) => {
			await onAir({ picture_shape: "vertical" });
			loseReply(size);
			expect(await apply(change)).toMatchObject({
				configChange: { result: "applied" },
			});
			expect((await restart()).sent).toEqual({
				picture_shape: shape,
				locked_size: size,
			});
			expect(raised.get(NOTICE)).toBeUndefined();
		},
	);

	describe("whose reply was lost and whose receipt could not be read", () => {
		const acks = () =>
			peer
				.receiptRequests()
				.filter(({ method }) => method === "ack-change-receipt");
		const unconfirmed = () =>
			[...raised.keys()].filter((name) => name.startsWith("apply_receipt"));
		async function leaveSizeUnread(
			change: StreamingSetConfigInput,
			size: string,
		) {
			await onAir({ picture_shape: "vertical" });
			loseReply(size);
			peer.dropReceiptLookups();
			const answer = await apply(change);
			// It is on air and saved, but nothing claims the size was read.
			expect(answer).toMatchObject({
				success: true,
				applied: change,
				configChange: { result: "applied" },
			});
			expect(answer.configChange).not.toHaveProperty("confirmation");
			expect(getConfig()).toMatchObject(change);
			expect(unconfirmed()).toEqual([]);
			expect(acks()).toEqual([]);
			expect(peer.receiptCount()).toBe(1);
		}

		test.each(MOVES_THE_SIZE)(
			"to %s restores in the exact size once the receipt is read",
			async (_name, change, shape, size) => {
				await leaveSizeUnread(change, size);
				peer.dropReceiptLookups(false);
				const acked = peer.nextReceiptAck();
				await runInflightConfigChangeReconciliation();
				await acked;
				expect(markerShape()).toEqual({
					picture_shape: shape,
					locked_size: size,
				});
				expect(await restart()).toEqual({
					outcome: "recovered",
					sent: { picture_shape: shape, locked_size: size },
				});
			},
		);

		test.each(MOVES_THE_SIZE)(
			"to %s restarts for a profile in the exact size, read on the way",
			async (_name, change, shape, size) => {
				await leaveSizeUnread(change, size);
				peer.dropReceiptLookups(false);
				const acked = peer.nextReceiptAck();
				await switchProfile();
				await acked;
				expect(starts).toHaveLength(2);
				expect(shaped(starts[1])).toEqual({
					picture_shape: shape,
					locked_size: size,
				});
			},
		);

		test("does not hold back the operator's next Start while it stays out of reach, nor resize that stream", async () => {
			await leaveSizeUnread({ picture_shape: "match-feed" }, "1280x960");
			await stop();
			expect(await start()).toMatchObject({ success: true });
			expect(starts).toHaveLength(2);
			expect(shaped(starts[1])).toEqual({
				picture_shape: "match-feed",
				locked_size: undefined,
			});
			peer.dropReceiptLookups(false);
			const acked = peer.nextReceiptAck();
			await runInflightConfigChangeReconciliation();
			await acked;
			expect(markerShape()).toEqual({
				picture_shape: "match-feed",
				locked_size: "1440x1080",
			});
		});

		const REFUSED = { status: "unapplied", reason: "profile_restart_failed" };
		/** The profile is saved, and the stream was neither stopped nor started. */
		function expectLeftRunning() {
			expect(peer.stops()).toEqual([]);
			expect(starts).toHaveLength(1);
			expect(getStreamSessionSnapshot().state).toBe("streaming");
			expect(getConfig().srt_latency).toBe(2500);
			expect(acks()).toEqual([]);
		}

		test("refuses a profile restart and keeps the stream running while it stays out of reach", async () => {
			await leaveSizeUnread({ picture_shape: "match-feed" }, "1440x1080");
			expect(await switchProfile()).toMatchObject(REFUSED);
			expectLeftRunning();

			peer.dropReceiptLookups(false);
			expect(await switchProfile()).toMatchObject({ status: "applied" });
			expect(shaped(starts[1])).toEqual({
				picture_shape: "match-feed",
				locked_size: "1440x1080",
			});
		});

		describe("when the profile was switched before the change settled", () => {
			async function switchDuringChange() {
				await onAir({ picture_shape: "vertical" });
				const engine = Promise.withResolvers<void>();
				loseReply("1440x1080", engine.promise);
				peer.dropReceiptLookups();
				const sent = peer.nextChange();
				const changing = apply({ picture_shape: "match-feed" });
				await sent;
				return { changing, switching: switchProfile(), settle: engine.resolve };
			}

			test("refuses the restart once the size is known to be unread", async () => {
				const { changing, switching, settle } = await switchDuringChange();
				settle();
				await changing;
				expect(await switching).toMatchObject(REFUSED);
				expectLeftRunning();
			});

			test("an operator's Stop meanwhile keeps the stream stopped", async () => {
				const { changing, switching, settle } = await switchDuringChange();
				await stop();
				// A stopped session hears no event, so the engine does not wait for it.
				phaseNoted?.("applied");
				settle();
				await changing;
				expect(await switching).toMatchObject({
					status: "unapplied",
					reason: "profile_saved_for_next_start",
				});
				expect(starts).toHaveLength(1);
				expect(getStreamSessionSnapshot().state).toBe("idle");
			});
		});

		test("and is gone with the engine restores as widescreen, and never calls the change unconfirmed", async () => {
			await leaveSizeUnread({ picture_shape: "match-feed" }, "1440x1080");
			expect(await restart()).toEqual({
				outcome: "recovered",
				sent: { picture_shape: "widescreen", locked_size: undefined },
			});
			expect(raised.get(NOTICE)).toBe(NOT_MATCHED);
			expect(unconfirmed()).toEqual([]);
			expect(getConfig().picture_shape).toBe("match-feed");
		});
	});

	test("that could not be written to the marker leaves the old size, never half of the new", async () => {
		await onAir({ picture_shape: "widescreen" });
		peer.handleChange((params, reply) => {
			peer.keepVerdict(params, {
				status: "settled",
				phase: "applied",
				locked_size: SIZES["match-feed"],
			});
			reply("applied", undefined, undefined, SIZES["match-feed"]);
		});
		const write = spyOn(
			defaultArmedStreamMarkerDeps,
			"writeMarker",
		).mockImplementation(() => {
			throw new Error("disk full");
		});
		await apply({ picture_shape: "match-feed" });
		expect(markerShape()).toEqual({
			picture_shape: "widescreen",
			locked_size: "1920x1080",
		});
		write.mockRestore();
		expect((await restart()).sent).toEqual({
			picture_shape: "widescreen",
			locked_size: "1920x1080",
		});
	});

	test("whose reply was lost takes the size from the engine's own record of it", async () => {
		await onAir({ picture_shape: "widescreen" });
		peer.handleChange((params, _reply, drop) => {
			peer.keepVerdict(params, {
				status: "settled",
				phase: "applied",
				locked_size: SIZES["match-feed"],
			});
			drop();
		});
		expect(await apply({ picture_shape: "match-feed" })).toMatchObject({
			configChange: { result: "applied" },
		});
		expect(markerShape()).toEqual({
			picture_shape: "match-feed",
			locked_size: "1440x1080",
		});
	});

	test("one that is not about the size keeps it", async () => {
		await onAir({ picture_shape: "match-feed" });
		peer.handleChange((params, reply) => {
			peer.changeEvent(String(params?.attempt_id), "applied");
			reply("applied", undefined, undefined, SIZES["match-feed"]);
		});
		await apply({ framerate: 60 });
		expect(markerShape()).toEqual({
			picture_shape: "match-feed",
			locked_size: "1440x1080",
		});
	});
});

/**
 * Every timer and `performance.now` under the test's hand, sockets real: the
 * orchestrator, the launch transaction and the engine client all count on it.
 */
function controlledClock() {
	let now = performance.now();
	jest.useFakeTimers();
	spyOn(performance, "now").mockImplementation(() => now);
	return (ms: number) => {
		now += ms;
		jest.advanceTimersByTime(ms);
	};
}
const MEASURE_MS = 5_000;

const MATCH_BESIDE_TWO_CAMERAS = {
	picture_shape: "match-feed",
	composition: { layout: "pip-top-right", secondary_input_id: "second" },
} as const;
const TIMED_OUT = {
	success: false,
	failure: { class: "start_timeout" },
} as const;

describe("time limits", () => {
	afterEach(() => {
		jest.useRealTimers();
	});

	/** A Start the engine has read and answers only when told. */
	function heldStart() {
		const asked = Promise.withResolvers<() => void>();
		peer.handleStart((params, answer) => {
			starts.push(params);
			asked.resolve(() => answer({ locked_size: lockFor(params) }));
		});
		return asked.promise;
	}
	/** An Apply the engine has read and answers only when told. */
	function heldChange(size: string) {
		const asked = Promise.withResolvers<() => void>();
		peer.handleChange((_params, reply) =>
			asked.resolve(() => reply("applied", undefined, undefined, size)),
		);
		return asked.promise;
	}

	// One millisecond before the limit the answer still counts; at the limit the
	// Start has ended, whatever arrives later.
	test.each([
		["match the feed", { picture_shape: "match-feed" }, 12_000, true],
		["match the feed", { picture_shape: "match-feed" }, 14_999, true],
		["match the feed", { picture_shape: "match-feed" }, 15_000, false],
		["widescreen", { picture_shape: "widescreen" }, 9_999, true],
		["widescreen", { picture_shape: "widescreen" }, 10_000, false],
		["widescreen", { picture_shape: "widescreen" }, 12_000, false],
		["vertical", { picture_shape: "vertical" }, 10_000, false],
		["match beside two cameras", MATCH_BESIDE_TWO_CAMERAS, 9_999, true],
		["match beside two cameras", MATCH_BESIDE_TWO_CAMERAS, 10_000, false],
	] as const)(
		"a %s Start (%o) the engine answers after %d ms: goes live %p",
		async (_name, config, answeredAt, live) => {
			saved(config);
			const held = heldStart();
			const advance = controlledClock();
			const starting = start();
			const answer = await held;
			advance(answeredAt);
			answer();
			expect(await starting).toMatchObject(
				live ? { success: true } : TIMED_OUT,
			);
			expect(readArmedStreamMarker() !== undefined).toBe(live);
		},
	);

	test("a Start that answers after its limit never names the size of the next one", async () => {
		saved({ picture_shape: "match-feed" });
		const held = heldStart();
		const advance = controlledClock();
		const first = start();
		const late = await held;
		advance(15_000);
		expect(await first).toMatchObject(TIMED_OUT);
		jest.useRealTimers();
		peer.setFacts(vacantFacts);
		peer.useNextStream(STREAM_Y);
		expect(await reconcileStreamSession()).toBe("idle");

		peer.handleStart((params, answer) => {
			starts.push(params);
			answer({ locked_size: "1920x1440" });
		});
		expect(await start()).toMatchObject({ success: true });
		late();
		await backend.settle();
		expect(markerShape().locked_size).toBe("1920x1440");
	});

	test.each([
		[9_999, "recovered"],
		[10_000, "failed"],
	] as const)(
		"a restoration that sends the size measures nothing: answered after %d ms it %s",
		async (answeredAt, outcome) => {
			await onAir({ picture_shape: "match-feed" });
			const held = heldStart();
			const advance = controlledClock();
			const restoring = restart();
			const answer = await held;
			advance(answeredAt);
			answer();
			expect((await restoring).outcome).toBe(outcome);
		},
	);

	test.each([
		[9_999, "1920x1080"],
		[10_000, undefined],
	] as const)(
		"autostart's second Start has the usual limit of its own: answered after %d ms",
		async (answeredAt, size) => {
			saved({ picture_shape: "match-feed" });
			const first = Promise.withResolvers<() => void>();
			const second = Promise.withResolvers<() => void>();
			peer.handleStart((params, answer, refuse) => {
				starts.push(params);
				if (starts.length === 1)
					first.resolve(() => refuse(NO_PICTURE_TO_MATCH));
				else second.resolve(() => answer({ locked_size: lockFor(params) }));
			});
			const advance = controlledClock();
			const starting = autoStartStream();
			const refuse = await first.promise;
			advance(14_999);
			refuse();
			const answer = await second.promise;
			advance(answeredAt);
			answer();
			await starting;
			expect(markerShape().locked_size).toBe(size);
		},
	);

	test.each([
		["match-feed", RECONFIGURE_DEADLINE_MS + MEASURE_MS - 1, "applied"],
		["match-feed", RECONFIGURE_DEADLINE_MS + MEASURE_MS, "rollback_failed"],
		["vertical", RECONFIGURE_DEADLINE_MS - 1, "applied"],
		["vertical", RECONFIGURE_DEADLINE_MS, "rollback_failed"],
	] as const)(
		"a live change to %s answered after %d ms is %s",
		async (shape, answeredAt, result) => {
			await onAir({ picture_shape: "widescreen" });
			const held = heldChange(SIZES[shape]);
			const advance = controlledClock();
			const applying = save({ picture_shape: shape, apply_now: true });
			const answer = await held;
			advance(answeredAt);
			answer();
			expect(await applying).toMatchObject({ configChange: { result } });
		},
	);
});

test("a status message never changes the size", async () => {
	await onAir({ picture_shape: "match-feed" });
	peer.pulse();
	peer.setFacts({ ...peer.facts(), playing: false });
	await backend.settle();
	expect(peer.facts().stream_id).toBe(STREAM_X);
	expect(markerShape()).toEqual({
		picture_shape: "match-feed",
		locked_size: "1440x1080",
	});
});
