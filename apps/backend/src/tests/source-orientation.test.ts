import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CAPTURE_SELECTION_CLEAR_FEATURE,
	type CaptureMode,
	CerastreamRpcError,
	connect,
	type GetCapabilitiesResult,
	listDevicesResultSchema,
	PROTOCOL_VERSION,
	rpcRequestSchema,
	SCHEMA_VERSION,
	startParamsSchema,
} from "@ceraui/cerastream";
import {
	type Framerate,
	type Resolution,
	sourcesMessageSchema,
} from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import {
	type RuntimeConfig,
	runtimeConfigSchema,
} from "../helpers/config-schemas.ts";
import { logger } from "../helpers/logger.ts";
import {
	initMockService,
	resetMockState,
	setStreamingState,
	stopMockService,
} from "../mocks/mock-service.ts";
import {
	getMockActiveEncode,
	getMockEngineCapabilities,
	getMockEngineDevices,
	getMockLastStartParams,
} from "../mocks/providers/streaming.ts";
import {
	getConfig,
	getConfigFilePath,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import {
	pinLaunchedAudio,
	pinnedLaunchedAudio,
} from "../modules/streaming/armed-stream-marker.ts";
import {
	clearCapabilitiesCache,
	getCapabilities,
} from "../modules/streaming/capabilities.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { reconcilePersistedSourceOrientation } from "../modules/streaming/persisted-mode-clamp.ts";
import { initPipelines } from "../modules/streaming/pipelines.ts";
import {
	applyObservedEngineDevices,
	getSourcesMessage,
	refreshSourcesForHotplug,
	resetEngineDeviceCache,
} from "../modules/streaming/sources.ts";
import { classifyStartFailure } from "../modules/streaming/start-failure-taxonomy.ts";
import {
	captureArmedStreamConfig,
	runStreamRestoration,
} from "../modules/streaming/stream-restoration.ts";
import {
	noteStreamSessionEngineStatus,
	retireLostStreamSession,
} from "../modules/streaming/stream-session-orchestrator.ts";
import {
	getIsStreaming,
	updateStatus,
} from "../modules/streaming/streaming.ts";
import {
	notificationExists,
	notificationRemove,
} from "../modules/ui/notifications.ts";
import {
	defaultPreviewCaptureDeps,
	type PreviewCaptureDeps,
	previewStartCapture,
} from "../modules/ui/preview-proxy.ts";
import { addClient, removeClient } from "../rpc/events.ts";
import {
	applySwitchInputFollow,
	setConfigProcedure,
	streamingStartProcedure,
	streamingStopProcedure,
} from "../rpc/procedures/streaming.procedure.ts";
import type { AppWebSocket } from "../rpc/types.ts";
import {
	SECOND_STABLE,
	sourceSelectionFixture,
} from "./helpers/applied-source-selection.ts";
import {
	releasedEnd,
	STREAM_Y,
	vacantFacts,
} from "./helpers/authority-engine-peer.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";
import {
	cap,
	engineDevice,
	H264,
	MJPEG,
	OSMO_STABLE,
} from "./helpers/dual-mode-camera.ts";
import { engineReads } from "./helpers/preview-pipe.ts";
import { productionStream } from "./helpers/production-stream.ts";

// A DJI Osmo Pocket 3 as its UVC descriptors read: H.264 offers both
// orientations (4K only in landscape), MJPEG is landscape only.
const POCKET3_MODES: CaptureMode[] = [
	{
		media_type: H264,
		pipeline_kind: "uvc_h264",
		caps: [
			cap(3840, 2160, "30/1", H264),
			cap(1920, 1080, "60/1", H264),
			cap(1920, 1080, "30/1", H264),
			cap(1080, 1920, "30/1", H264),
		],
	},
	{
		media_type: MJPEG,
		pipeline_kind: "mjpeg",
		caps: [cap(1920, 1080, "30/1", MJPEG), cap(1280, 720, "30/1", MJPEG)],
	},
];

const pocket3 = (inputId = "video1") =>
	engineDevice(
		inputId,
		"uvc_h264",
		POCKET3_MODES,
		"DJIPocket3: OsmoPocket3",
		OSMO_STABLE,
	);
const HDMI = engineDevice(
	"hdmi",
	"hdmi",
	[
		{
			media_type: "video/x-raw",
			pipeline_kind: "hdmi",
			caps: [cap(1920, 1080, "60/1", "video/x-raw")],
		},
	],
	"HDMI-RX",
	"hdmi-rx",
);

// What the kernel scan that stands in for a dead engine knows of the camera.
const SCANNED = {
	input_id: "video1",
	device_path: "/dev/video1",
	display_name: "DJIPocket3: OsmoPocket3",
	media_class: "video",
	kind: "usb",
} as const;

/** The camera list after the engine died: the scan replaces it and the probe fails. */
const rescan = (...observed: Parameters<typeof refreshSourcesForHotplug>[0]) =>
	refreshSourcesForHotplug(observed, {
		fetchEngineDevices: async () => {
			throw new Error("the engine is down");
		},
	});
const LISTS_WITHOUT_FORMATS = {
	"the camera without its formats": () => rescan(SCANNED, HDMI),
	"no camera": () => rescan(HDMI),
	"a camera nobody has probed since boot": () => {
		resetEngineDeviceCache();
		return rescan(SCANNED);
	},
} as const;
const listedCamera = () =>
	getSourcesMessage().sources.find((source) => source.id === "video1");
const landscapeOnly = () => {
	const [h264, mjpeg] = POCKET3_MODES as [CaptureMode, CaptureMode];
	return engineDevice(
		"video1",
		"uvc_h264",
		[{ ...h264, caps: h264.caps.filter((c) => c.width > c.height) }, mjpeg],
		"DJIPocket3: OsmoPocket3",
		OSMO_STABLE,
	);
};

const ENGINES = {
	old: { schema: "0.35.0", features: ["picture-shape"], cached: [] },
	capable: {
		schema: SCHEMA_VERSION,
		features: ["picture-shape", "source-orientation"],
		cached: ["picture-shape", "source-orientation"],
	},
	unavailable: {
		schema: SCHEMA_VERSION,
		features: ["picture-shape"],
		cached: ["picture-shape", "source-orientation"],
	},
} as const;
type EngineName = keyof typeof ENGINES;

const NOTICE = "source-orientation-unsupported";
const NOTICE_KEY = "notifications.sourceOrientationUnsupported";

const overridable = (id: string) => ({
	id,
	supports_audio: true,
	supports_resolution_override: true,
	supports_framerate_override: true,
	default_resolution: "1920x1080",
	default_framerate: 30,
});

const caps = (features: readonly string[]): GetCapabilitiesResult => ({
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "3840x2160",
	},
	encoder: {
		codecs: ["h264"],
		bitrate_range: { min: 500, max: 8000, unit: "kbps" },
	},
	sources: ["hdmi", "libuvch264", "usb_mjpeg"].map(overridable),
	features: [...features],
});

let directory: string;
let previousPath: string;
let previousConfig: RuntimeConfig;
let previousStreaming: boolean;
let server: ReturnType<typeof Bun.listen> | undefined;
let backend: CerastreamBackend | undefined;
let requests: Array<{ method: string; params?: unknown }>;
let engineLists: () => unknown[];
let notices: unknown[][];

async function seed(features: readonly string[]): Promise<void> {
	await getCapabilities({
		fetchEngineCapabilities: async () => ({
			caps: caps(features),
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
	applyObservedEngineDevices([pocket3(), HDMI]);
}

describe("Start, autostart and restoration", () => {
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "source-orientation-"));
		previousPath = getConfigFilePath();
		previousConfig = structuredClone(getConfig());
		previousStreaming = getIsStreaming();
		setConfigFilePath(join(directory, "config.json"));
		Object.assign(getConfig(), {
			source: "video1",
			selected_video_input: "video1",
			pipeline: "libuvch264",
			max_br: 6000,
			srt_latency: 2000,
			resolution: "2160p",
			framerate: 30,
			input_mode: undefined,
			picture_shape: undefined,
			source_orientation: undefined,
			composition: undefined,
		});
		requests = [];
		notices = [];
		engineLists = () => [pocket3(), HDMI];
	});

	afterEach(async () => {
		if (backend) {
			await backend.confirmStop();
			await backend.settle();
		}
		server?.stop(true);
		server = undefined;
		backend = undefined;
		pinLaunchedAudio(undefined);
		clearCapabilitiesCache();
		resetEngineDeviceCache();
		for (const key of Object.keys(getConfig()))
			Reflect.deleteProperty(getConfig(), key);
		Object.assign(getConfig(), previousConfig);
		setConfigFilePath(previousPath);
		updateStatus(previousStreaming);
		await rm(directory, { recursive: true, force: true });
	});

	async function engine(name: EngineName) {
		const { schema, features, cached } = ENGINES[name];
		await seed(cached);
		const socketPath = join(directory, "engine.sock");
		server = Bun.listen<{ pending: string }>({
			unix: socketPath,
			socket: {
				open(socket) {
					socket.data = { pending: "" };
				},
				data(socket, bytes) {
					socket.data.pending += bytes.toString();
					const lines = socket.data.pending.split("\n");
					socket.data.pending = lines.pop() ?? "";
					for (const line of lines) {
						const request = rpcRequestSchema.parse(JSON.parse(line));
						requests.push(request);
						const answer = () => {
							switch (request.method) {
								case "hello":
									return {
										protocol: PROTOCOL_VERSION,
										schema_version: schema,
										engine_version: "test",
									};
								case "get-capabilities":
									return caps(features);
								case "list-devices":
									return { devices: engineLists() };
								case "subscribe-events":
									return { subscribed: [] };
								case "start":
									return { session_id: "orientation", state: "streaming" };
								case "stop":
									return { state: "idle" };
								default:
									throw new Error(`Unexpected request: ${request.method}`);
							}
						};
						let reply: Record<string, unknown>;
						try {
							reply = { result: answer() };
						} catch (error) {
							reply = { error: { code: -32603, message: String(error) } };
						}
						socket.write(
							`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply })}\n`,
						);
					}
				},
			},
		});
		backend = new CerastreamBackend({
			connect,
			connectOptions: { socketPath, autoReconnect: false },
			getConfig,
			saveConfig: () => {},
			configPath: join(directory, "engine.json"),
			getActiveInput: () => undefined,
			isEmbeddedAudioActive: () => false,
			bridge: {
				notify: (...args: unknown[]) => notices.push(args),
				notificationExists: () => false,
				removeNotification: () => {},
				broadcastStatus: () => {},
				broadcastBuffering: () => {},
			},
			logger: { debug() {}, info() {}, warn() {}, error() {} },
		});
		return backend;
	}

	async function startWith(
		launch: CerastreamBackend,
		config: RuntimeConfig,
	): Promise<Record<string, unknown>> {
		await launch.start(config, {
			pipeline: "libuvch264",
			host: "127.0.0.1",
			port: 9000,
			streamid: "orientation",
		});
		await launch.settle();
		const sent = requests.find((entry) => entry.method === "start");
		expect(sent).toBeDefined();
		return startParamsSchema.parse(sent?.params) as Record<string, unknown>;
	}

	const orientationNotices = () => notices.filter(([name]) => name === NOTICE);
	const deviceReads = () =>
		requests.filter(({ method }) => method === "list-devices").length;
	const savedFile = async () =>
		runtimeConfigSchema.parse(await Bun.file(getConfigFilePath()).json());

	// Start and autostart launch the saved config; a restoration relaunches the
	// armed snapshot of the stream that was interrupted.
	const LAUNCHES = {
		start: () => structuredClone(getConfig()),
		restoration: () =>
			({ ...captureArmedStreamConfig() }) as unknown as RuntimeConfig,
	} as const;

	for (const [launchName, launchConfig] of Object.entries(LAUNCHES)) {
		for (const engineName of Object.keys(ENGINES) as EngineName[]) {
			for (const saved of [undefined, "portrait", "landscape"] as const) {
				test(`${launchName} on the ${engineName} engine with saved orientation ${saved ?? "none"}`, async () => {
					getConfig().source_orientation = saved;
					saveConfig();
					const launch = await engine(engineName);

					const params = await startWith(launch, launchConfig());

					if (engineName === "capable" && saved !== undefined)
						expect(params.source_orientation).toBe(saved);
					else expect(params).not.toHaveProperty("source_orientation");
					expect([params.resolution, params.framerate]).toEqual([
						"3840x2160",
						30,
					]);
					expect((await savedFile()).source_orientation).toBe(saved);
					const expectNotice = engineName !== "capable" && saved !== undefined;
					expect(orientationNotices()).toHaveLength(expectNotice ? 1 : 0);
					if (expectNotice)
						expect(orientationNotices()[0]?.[7]).toBe(NOTICE_KEY);
					expect(deviceReads()).toBe(0);
				});
			}
		}

		for (const [state, list] of Object.entries(LISTS_WITHOUT_FORMATS)) {
			test(`${launchName} sends the saved Portrait when a rescan left ${state}`, async () => {
				Object.assign(getConfig(), {
					source_orientation: "portrait",
					picture_shape: "vertical",
				});
				saveConfig();
				const launch = await engine("capable");
				const config = launchConfig();
				await list();
				expect(listedCamera()).not.toHaveProperty("inputModes");

				const params = await startWith(launch, config);

				expect([params.source_orientation, params.picture_shape]).toEqual([
					"portrait",
					"vertical",
				]);
				expect(orientationNotices()).toHaveLength(0);
				expect(deviceReads()).toBe(1);
			});
		}
	}

	for (const [answer, lists, told] of [
		["a camera with one orientation", () => [landscapeOnly()], 0],
		["the camera without formats", () => [SCANNED], 1],
		["no such camera", () => [HDMI], 1],
		[
			"an error",
			() => {
				throw new Error("device read failed");
			},
			1,
		],
	] as const) {
		test(`after a rescan, an engine that answers with ${answer} starts without the orientation${told ? " and says the choice stays saved" : ""}`, async () => {
			getConfig().source_orientation = "portrait";
			saveConfig();
			const launch = await engine("capable");
			await rescan(SCANNED, HDMI);
			engineLists = lists as () => unknown[];

			const params = await startWith(launch, structuredClone(getConfig()));

			expect(params).not.toHaveProperty("source_orientation");
			expect(orientationNotices()).toHaveLength(told);
			expect((await savedFile()).source_orientation).toBe("portrait");
		});
	}

	for (const engineName of ["old", "unavailable"] as const) {
		test(`after a rescan, the ${engineName} engine is not asked for its cameras, and the choice stays saved with a notice`, async () => {
			getConfig().source_orientation = "portrait";
			saveConfig();
			const launch = await engine(engineName);
			await rescan(SCANNED, HDMI);

			const params = await startWith(launch, structuredClone(getConfig()));

			expect(params).not.toHaveProperty("source_orientation");
			expect(orientationNotices()).toHaveLength(1);
			expect(deviceReads()).toBe(0);
		});
	}

	for (const [name, config] of [
		["a format with one orientation", { input_mode: "mjpeg" as const }],
		[
			"an HDMI input",
			{ source: "hdmi", selected_video_input: "hdmi", pipeline: "hdmi" },
		],
	] as const) {
		test(`${name} sends nothing and says nothing, and the choice stays saved`, async () => {
			Object.assign(getConfig(), { source_orientation: "portrait", ...config });
			saveConfig();
			const launch = await engine("capable");

			const params = await startWith(launch, structuredClone(getConfig()));

			expect(params).not.toHaveProperty("source_orientation");
			expect(orientationNotices()).toHaveLength(0);
			expect((await savedFile()).source_orientation).toBe("portrait");
		});
	}
});

describe("idle preview start frame", () => {
	let probes: number;
	let previewNotices: number;
	let cameraReads: number;
	let engineLists: () => Awaited<
		ReturnType<PreviewCaptureDeps["listDevices"]>
	>["devices"];

	beforeEach(async () => {
		previousConfig = structuredClone(getConfig());
		Object.assign(getConfig(), {
			source: "video1",
			selected_video_input: "video1",
			resolution: "2160p",
			framerate: 60,
			input_mode: undefined,
			source_orientation: "portrait",
		});
		probes = 0;
		previewNotices = 0;
		cameraReads = 0;
		engineLists = () => [pocket3(), HDMI];
		await seed(["source-orientation"]);
	});

	afterEach(() => {
		clearCapabilitiesCache();
		resetEngineDeviceCache();
		for (const key of Object.keys(getConfig()))
			Reflect.deleteProperty(getConfig(), key);
		Object.assign(getConfig(), previousConfig);
	});

	const deps = (features: readonly string[]): PreviewCaptureDeps => ({
		config: getConfig,
		sources: () => getSourcesMessage().sources,
		liveFeatures: async () => {
			probes += 1;
			return features;
		},
		listDevices: async () => {
			cameraReads += 1;
			return { devices: engineLists() };
		},
		settleNotice: (unsupported) => {
			if (unsupported) previewNotices += 1;
		},
	});

	test("a capable engine gets the orientation with the format and requested axes", async () => {
		expect(
			await previewStartCapture("video1", deps(["source-orientation"])),
		).toEqual({
			source_orientation: "portrait",
			input_mode: "uvc_h264",
			resolution: "3840x2160",
			framerate: 60,
		});
		expect(previewNotices).toBe(0);
	});

	for (const [state, list] of Object.entries(LISTS_WITHOUT_FORMATS)) {
		test(`a rescan that left ${state} still sends the orientation`, async () => {
			await list();
			expect(listedCamera()).not.toHaveProperty("inputModes");
			expect(
				await previewStartCapture("video1", deps(["source-orientation"])),
			).toEqual({
				source_orientation: "portrait",
				input_mode: "uvc_h264",
				resolution: "3840x2160",
				framerate: 60,
			});
			expect([previewNotices, cameraReads]).toEqual([0, 1]);
		});
	}

	test("after a rescan the preview opens as before when the engine lists one orientation, no formats, or takes no choice", async () => {
		await rescan(SCANNED, HDMI);
		engineLists = () => [landscapeOnly()];
		expect(
			await previewStartCapture("video1", deps(["source-orientation"])),
		).toBeUndefined();
		expect([previewNotices, cameraReads]).toEqual([0, 1]);

		engineLists = () => [SCANNED];
		expect(
			await previewStartCapture("video1", deps(["source-orientation"])),
		).toBeUndefined();
		expect([previewNotices, cameraReads]).toEqual([1, 2]);

		expect(
			await previewStartCapture("video1", deps(["picture-shape"])),
		).toBeUndefined();
		expect([previewNotices, cameraReads]).toEqual([2, 2]);
	});

	test("a missing token despite cached support sends nothing, with one notice", async () => {
		expect(
			await previewStartCapture("video1", deps(["picture-shape"])),
		).toBeUndefined();
		expect(previewNotices).toBe(1);
	});

	test("nothing saved, another camera or a one-orientation format leaves the frame alone without asking the engine", async () => {
		getConfig().source_orientation = undefined;
		expect(previewStartCapture("video1", deps(["source-orientation"]))).toBe(
			undefined,
		);
		getConfig().source_orientation = "portrait";
		expect(previewStartCapture("hdmi", deps(["source-orientation"]))).toBe(
			undefined,
		);
		getConfig().input_mode = "mjpeg";
		expect(previewStartCapture("video1", deps(["source-orientation"]))).toBe(
			undefined,
		);
		expect(probes).toBe(0);
		expect(previewNotices).toBe(0);
	});

	test("the notice goes once the engine takes the choice or it no longer applies, and stays when the engine did not answer", async () => {
		const { settleNotice } = defaultPreviewCaptureDeps();
		const raised = () => Boolean(notificationExists(NOTICE));
		const answers = (features: readonly string[] | undefined) => ({
			...deps([]),
			liveFeatures: async () => features,
			settleNotice,
		});
		try {
			await previewStartCapture("video1", answers(["picture-shape"]));
			expect(raised()).toBe(true);
			await previewStartCapture("video1", answers(undefined));
			expect(raised()).toBe(true);
			await previewStartCapture("video1", answers(["source-orientation"]));
			expect(raised()).toBe(false);

			await previewStartCapture("video1", answers(["picture-shape"]));
			expect(raised()).toBe(true);
			getConfig().source_orientation = undefined;
			await previewStartCapture("video1", answers(["picture-shape"]));
			expect(raised()).toBe(false);
		} finally {
			notificationRemove(NOTICE);
		}
	});

	const START = { action: "start", tier: "webcodecs", input_id: "video1" };

	test("the proxy forwards the first preview and a redial with the orientation", async () => {
		const frames = await engineReads(
			(id) => previewStartCapture(id, deps(["source-orientation"])),
			[[START], [START]],
		);
		for (const frame of frames)
			expect(frame).toEqual({
				action: "start",
				tier: "webcodecs",
				input_id: "video1",
				source_orientation: "portrait",
				input_mode: "uvc_h264",
				resolution: "3840x2160",
				framerate: 60,
			});
		expect(frames).toHaveLength(2);
	});

	test("the proxy reads a frame once, and asks for no orientation when the start names no camera", async () => {
		const unnamed = { ...START, input_id: "" };
		const asked: string[] = [];
		const parse = spyOn(JSON, "parse");
		try {
			const frames = await engineReads(
				(id) => {
					asked.push(id);
					return previewStartCapture(id, deps(["source-orientation"]));
				},
				[[START, unnamed]],
			);
			expect(frames[1]).toEqual(unnamed);
			const reads = parse.mock.calls.filter(
				([text]) => text === JSON.stringify(START),
			).length;
			expect({ asked, reads }).toEqual({ asked: ["video1"], reads: 1 });
		} finally {
			parse.mockRestore();
		}
	});

	test("a failed engine read forwards the start as sent, keeps the next frame behind it and logs why", async () => {
		const warn = spyOn(logger, "warn");
		try {
			const frames = await engineReads(
				() => Promise.reject(new Error("engine read failed")),
				[[START, { action: "stop" }]],
			);
			expect(frames).toEqual([START, { action: "stop" }]);
			expect(warn).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({
					input_id: "video1",
					error: "engine read failed",
				}),
			);
		} finally {
			warn.mockRestore();
		}
	});
});

describe("saving the orientation", () => {
	const pocketDevices = () => [pocket3(), { ...HDMI }];

	test("Portrait saves at once on a camera that offers both, and null clears it", async () => {
		const fixture = await sourceSelectionFixture(undefined, pocketDevices());

		expect(
			await fixture.write({ source_orientation: "portrait" }),
		).toMatchObject({
			success: true,
			applied: { source_orientation: "portrait" },
		});
		expect((await fixture.read()).source_orientation).toBe("portrait");

		expect(await fixture.write({ source_orientation: null })).toMatchObject({
			success: true,
		});
		expect((await fixture.read()).source_orientation).toBeUndefined();
	});

	test("in Portrait only a size and rate can be saved that a portrait mode fits in", async () => {
		const fixture = await sourceSelectionFixture(undefined, [pocket3()]);
		await fixture.write({ source_orientation: "portrait" });
		const savable = async (resolution: Resolution, framerate: Framerate) =>
			(await fixture.write({ resolution, framerate })).success;
		expect(await savable("1080p", 30)).toBe(true);
		expect(await savable("2160p", 60)).toBe(true);
		expect(await savable("720p", 30)).toBe(false);
		expect(await savable("1080p", 25)).toBe(false);
		expect(await fixture.read()).toMatchObject({
			resolution: "2160p",
			framerate: 60,
		});
	});

	test("picking Portrait fits the saved size when no portrait mode is that small", async () => {
		const camera = engineDevice(
			"video1",
			"uvc_h264",
			[
				{
					media_type: H264,
					pipeline_kind: "uvc_h264",
					caps: [cap(1280, 720, "30/1", H264), cap(1080, 1920, "30/1", H264)],
				},
			],
			"Webcam",
			OSMO_STABLE,
		);
		const fixture = await sourceSelectionFixture(undefined, [camera]);
		await fixture.write({ resolution: "720p", framerate: 30 });
		expect(
			await fixture.write({ source_orientation: "portrait" }),
		).toMatchObject({ success: true });
		expect(await fixture.read()).toMatchObject({
			source_orientation: "portrait",
			resolution: "1080p",
			framerate: 30,
		});
	});

	test("a format does not name the camera when the layout has it as the second one", async () => {
		const fixture = await sourceSelectionFixture(undefined, pocketDevices());
		// Saved by its number alone, and the second camera has that number now.
		Object.assign(getConfig(), {
			source_stable_id: undefined,
			composition: {
				secondary_input_id: "video5",
				secondary_stable_id: OSMO_STABLE,
				layout: "pip-top-right",
				alpha: 1,
			},
		});
		saveConfig();
		const before = await Bun.file(join(fixture.dir, "config.json")).text();
		const memory = structuredClone(getConfig());
		expect(
			await fixture.write({
				input_mode: "uvc_h264",
				source_orientation: "portrait",
			}),
		).toEqual({
			success: false,
			error: "composition_same_camera",
			applied: {},
		});
		expect(await Bun.file(join(fixture.dir, "config.json")).text()).toBe(
			before,
		);
		expect(getConfig()).toEqual(memory);
	});

	test("while streaming an orientation write is refused and nothing is saved; other saves still go through", async () => {
		const fixture = await sourceSelectionFixture(undefined, pocketDevices());
		await fixture.write({ source_orientation: "landscape" });
		updateStatus(true);
		try {
			const before = await Bun.file(join(fixture.dir, "config.json")).text();
			expect(
				await fixture.write({ source_orientation: "portrait", max_br: 5000 }),
			).toMatchObject({
				success: false,
				error: "source_orientation_streaming",
				applied: {},
			});
			expect(await Bun.file(join(fixture.dir, "config.json")).text()).toBe(
				before,
			);
			expect(await fixture.write({ max_br: 5000 })).toMatchObject({
				success: true,
				applied: { max_br: 5000 },
			});
			expect((await fixture.read()).source_orientation).toBe("landscape");
		} finally {
			updateStatus(false);
		}
	});

	test("Portrait needs a portrait mode in the selected format, and the format cannot leave it behind", async () => {
		const fixture = await sourceSelectionFixture(undefined, pocketDevices());
		await fixture.write({ input_mode: "mjpeg" });
		expect(
			await fixture.write({ source_orientation: "portrait" }),
		).toMatchObject({
			success: false,
			error: "source_orientation_unavailable",
		});
		expect((await fixture.read()).source_orientation).toBeUndefined();

		await fixture.write({ input_mode: "uvc_h264" });
		await fixture.write({ source_orientation: "portrait" });
		expect(await fixture.write({ input_mode: "mjpeg" })).toMatchObject({
			success: false,
			error: "source_orientation_unavailable",
		});
		const saved = await fixture.read();
		expect([saved.input_mode, saved.source_orientation]).toEqual([
			"uvc_h264",
			"portrait",
		]);
	});

	test("a tab hears the orientation and the new camera list from a format save, only the orientation from its own save, nothing from a refused format", async () => {
		const fixture = await sourceSelectionFixture(undefined, pocketDevices());
		const heard: Record<string, unknown>[] = [];
		const tab = {
			data: { isAuthenticated: true, lastActive: 0 },
			send: (message: string) => heard.push(JSON.parse(message)),
		} as unknown as AppWebSocket;
		const frames = async (input: Record<string, unknown>) => {
			heard.length = 0;
			await fixture.write(input);
			return heard.filter((frame) => "config" in frame || "sources" in frame);
		};
		const listed = (frame?: Record<string, unknown>) =>
			sourcesMessageSchema
				.parse(frame?.sources)
				.sources.find((source) => source.id === "video1");
		addClient(tab);
		try {
			const landscape = await frames({ source_orientation: "landscape" });
			expect(landscape).toHaveLength(1);
			expect(landscape[0]).toMatchObject({
				config: { source_orientation: "landscape" },
			});

			const mjpeg = await frames({ input_mode: "mjpeg" });
			expect(mjpeg).toHaveLength(2);
			expect(mjpeg[0]).toMatchObject({
				config: { input_mode: "mjpeg", source_orientation: "landscape" },
			});
			expect(listed(mjpeg[1])).toMatchObject({ selectedInputMode: "mjpeg" });

			const h264 = await frames({ input_mode: "uvc_h264" });
			expect(listed(h264[1])).toMatchObject({ selectedInputMode: "uvc_h264" });
			await frames({ source_orientation: "portrait" });
			expect(await frames({ input_mode: "mjpeg" })).toEqual([]);
		} finally {
			removeClient(tab);
		}
	});

	test("a format saved while the camera is not listed keeps it", async () => {
		const fixture = await sourceSelectionFixture(undefined, pocketDevices());
		await fixture.write({ source_orientation: "portrait" });
		fixture.devices.splice(0, 1);
		applyObservedEngineDevices(fixture.devices);

		const result = await fixture.write({ input_mode: "uvc_h264" });

		expect(result.error).not.toBe("source_orientation_unavailable");
		expect((await fixture.read()).source_orientation).toBe("portrait");
	});

	test("another camera on its number does not decide what can be saved for it", async () => {
		const fixture = await sourceSelectionFixture(undefined, pocketDevices());
		const landscapeOnly = engineDevice(
			"video1",
			"mjpeg",
			POCKET3_MODES.slice(1),
			"Webcam",
			"usb:webcam",
		);
		fixture.devices.splice(0, 1, landscapeOnly);
		applyObservedEngineDevices(fixture.devices);

		expect(
			await fixture.write({ source_orientation: "portrait" }),
		).toMatchObject({ success: true });
		expect((await fixture.read()).source_orientation).toBe("portrait");
	});

	test("selecting another camera clears it; the same camera after a replug keeps it", async () => {
		const fixture = await sourceSelectionFixture(undefined, pocketDevices());
		await fixture.write({ source_orientation: "portrait" });

		fixture.devices.splice(0, 1, pocket3("video5"));
		applyObservedEngineDevices(fixture.devices);
		expect(await fixture.write({ source: "video5" })).toMatchObject({
			success: true,
		});
		expect((await fixture.read()).source_orientation).toBe("portrait");

		expect(await fixture.write({ source: "hdmi" })).toMatchObject({
			success: true,
		});
		expect((await fixture.read()).source_orientation).toBeUndefined();
	});

	test.each(
		(["with a layout", "without a layout"] as const).flatMap((layout) => [
			[layout, "with its identity", "video1"] as const,
			[layout, "with its identity", "video5"] as const,
			[layout, "by its number alone", "video1"] as const,
		]),
	)(
		"a replug keeps everything saved, %s, the camera saved %s, back as %s",
		async (layout, saved, number) => {
			const second = engineDevice(
				"video2",
				"uvc_h264",
				POCKET3_MODES,
				"SECOND",
				"usb:2ca3:0023:SECOND",
			);
			const fixture = await sourceSelectionFixture(undefined, [
				pocket3(),
				second,
				{ ...HDMI },
			]);
			const plug = (...cameras: typeof fixture.devices) => {
				fixture.devices.splice(0, Number.POSITIVE_INFINITY, ...cameras);
				// As the engine sends it, checked against its own schema.
				const listed = listDevicesResultSchema.parse({ devices: cameras });
				return refreshSourcesForHotplug(cameras, {
					fetchEngineDevices: async () => listed,
				});
			};
			const formats = () => {
				const row = getSourcesMessage().sources.find(({ id }) => id === number);
				if (row?.origin !== "capture")
					throw new Error("the camera is not listed");
				return { modes: row.modes, inputModes: row.inputModes };
			};
			const onDisk = async () => {
				const config = await fixture.read();
				return {
					source: config.source,
					source_stable_id: config.source_stable_id,
					source_orientation: config.source_orientation,
					input_mode: config.input_mode,
					composition: config.composition,
				};
			};
			await plug(pocket3(number), second, { ...HDMI });
			const offered = formats();
			expect(offered.inputModes?.length).toBe(POCKET3_MODES.length);
			await plug(pocket3(), second, { ...HDMI });

			const FORMAT = {
				input_mode: "uvc_h264",
				source_orientation: "portrait",
			} as const;
			expect(await fixture.write(FORMAT)).toMatchObject({ success: true });
			const baseline = {
				...FORMAT,
				source: "video1",
				source_stable_id:
					saved === "with its identity" ? OSMO_STABLE : undefined,
				composition:
					layout === "with a layout"
						? ({
								secondary_input_id: "video2",
								secondary_stable_id: "usb:2ca3:0023:SECOND",
								layout: "pip-top-right",
								alpha: 1,
							} as const)
						: undefined,
			};
			Object.assign(getConfig(), {
				source_stable_id: baseline.source_stable_id,
				composition: baseline.composition,
			});
			saveConfig();
			expect(await onDisk()).toEqual(baseline);

			// The replug itself: nobody saves anything.
			await plug(second, { ...HDMI });
			expect(await onDisk()).toEqual(baseline);
			await plug(pocket3(number), second, { ...HDMI });
			const back = { ...baseline, source: number };
			expect(await onDisk()).toEqual(back);
			expect(formats()).toEqual(offered);

			// The same camera, picked again. One that was saved by its number alone counts as
			// another one: it gets its identity, and the format of the old choice goes.
			expect(await fixture.write({ source: number })).toMatchObject({
				success: true,
			});
			const named = { ...back, source_stable_id: OSMO_STABLE };
			expect(await onDisk()).toEqual(
				saved === "with its identity"
					? back
					: { ...named, input_mode: undefined, source_orientation: undefined },
			);
			expect(await fixture.write(FORMAT)).toMatchObject({ success: true });
			expect(await onDisk()).toEqual(named);
		},
	);

	test("a live switch to another camera clears the saved choice and the restore snapshot, never the running camera's", async () => {
		const fixture = await sourceSelectionFixture(undefined, pocketDevices());
		await fixture.write({ source_orientation: "portrait" });
		pinLaunchedAudio(captureArmedStreamConfig() as never);
		expect(pinnedLaunchedAudio()?.source_orientation).toBe("portrait");
		updateStatus(true);
		try {
			applySwitchInputFollow("video1", {
				success: true,
				active_input: "video1",
				gap_ms: 8,
			});
			expect(getConfig().source_orientation).toBe("portrait");

			applySwitchInputFollow("hdmi", {
				success: true,
				active_input: "hdmi",
				gap_ms: 8,
			});
			expect(getConfig().source_orientation).toBeUndefined();
			expect(pinnedLaunchedAudio()?.source_orientation).toBeUndefined();
			expect(fixture.deltas).toEqual([]);
		} finally {
			updateStatus(false);
			pinLaunchedAudio(undefined);
		}
	});

	for (const [phase, kept] of [
		["applied", false],
		["reverted", true],
	] as const) {
		test(`a live source change that ends ${phase} ${kept ? "keeps" : "clears"} it, and never sends it`, async () => {
			const fixture = await sourceSelectionFixture(undefined, pocketDevices());
			await fixture.write({ source_orientation: "portrait" });
			fixture.setChange(async () =>
				phase === "applied"
					? { phase: "applied" }
					: { phase: "reverted", reason: "test" },
			);
			await fixture.start();

			await fixture.write({ source: "hdmi", apply_now: true });

			expect(fixture.deltas).toHaveLength(1);
			expect(fixture.deltas[0]).not.toHaveProperty("source_orientation");
			expect((await fixture.read()).source_orientation).toBe(
				kept ? "portrait" : undefined,
			);
		});
	}
});

test("a live switch there and back keeps the saved choice, and the other camera does not get it", async () => {
	const second = { ...pocket3("video2"), stable_id: SECOND_STABLE };
	const fixture = await sourceSelectionFixture(undefined, [pocket3(), second]);
	await fixture.write({ source_orientation: "portrait" });
	const switchTo = (active_input: string) =>
		applySwitchInputFollow(active_input, { success: true, active_input });
	switchTo("video2");
	expect(getConfig().source_orientation).toBeUndefined();

	switchTo("video1");
	expect((await fixture.read()).source_orientation).toBe("portrait");
});

describe("restoration after saving a different next-start camera", () => {
	for (const [action, target] of [
		["switch", "video2"],
		["apply", "video2"],
		["switch", "video1"],
	] as const) {
		test(`${action} to ${target} restores only that camera's orientation`, async () => {
			const features = [
				...ENGINES.capable.features,
				CAPTURE_SELECTION_CLEAR_FEATURE,
			];
			const devices = [
				pocket3(),
				{ ...pocket3("video2"), stable_id: SECOND_STABLE },
			];
			const stream = await productionStream({
				name: "orientation-restore",
				caps: caps(features),
				peer: { receipts: true, features, devices: () => devices },
				config: {
					pipeline: "libuvch264",
					source: "video1",
					selected_video_input: "video1",
					source_stable_id: OSMO_STABLE,
					source_orientation: "portrait",
					framerate: 30,
				},
			});
			const { peer } = stream;
			const starts: Record<string, unknown>[] = [];
			const context = () => ({ context: makeRpcContext() });
			peer.handleStart((params, answer) => {
				starts.push(params);
				answer();
			});
			peer.handleStop((params, reply) => {
				peer.setFacts({
					...vacantFacts,
					last_end: releasedEnd(String(params?.attempt_id)),
				});
				reply("released");
			});
			try {
				applyObservedEngineDevices(devices);
				expect(
					await call(streamingStartProcedure, {}, context()),
				).toMatchObject({ success: true });
				expect(starts[0]).toMatchObject({
					input_id: "video1",
					source_orientation: "portrait",
				});
				expect(
					await call(setConfigProcedure, { source: "video2" }, context()),
				).toMatchObject({ success: true });
				const saved = await Bun.file(getConfigFilePath()).json();
				expect(saved.source_stable_id).toBe(SECOND_STABLE);
				expect(saved).not.toHaveProperty("source_orientation");
				expect(pinnedLaunchedAudio()?.source_orientation).toBe("portrait");

				if (action === "switch") {
					applySwitchInputFollow(target, {
						success: true,
						active_input: target,
						gap_ms: 8,
					});
				} else {
					peer.handleChange((_params, reply) => reply("applied"));
					expect(
						await call(
							setConfigProcedure,
							{ source: target, apply_now: true },
							context(),
						),
					).toMatchObject({
						success: true,
						configChange: { result: "applied" },
					});
				}
				const pin = pinnedLaunchedAudio();
				peer.restart(crypto.randomUUID());
				peer.setFacts(vacantFacts, false);
				peer.useNextStream(STREAM_Y);
				await retireLostStreamSession();
				expect((await runStreamRestoration({ publish: () => {} })).result).toBe(
					"recovered",
				);
				expect(starts).toHaveLength(2);
				expect(starts[1]?.input_id).toBe(target);
				if (target === "video2")
					expect(starts[1]).not.toHaveProperty("source_orientation");
				else expect(starts[1]?.source_orientation).toBe("portrait");
				expect(pin?.source).toBe(target);
				expect(pin?.source_orientation).toBe(
					target === "video1" ? "portrait" : undefined,
				);
			} finally {
				await call(streamingStopProcedure, undefined, context());
				await stream.close();
				resetEngineDeviceCache();
			}
		});
	}
});

describe("a portrait stream restored after an engine failure", () => {
	const restarted = async (
		devices: CaptureDevice[],
		meanwhile: (
			peer: Awaited<ReturnType<typeof productionStream>>["peer"],
		) => void | Promise<void>,
		failures = 1,
	): Promise<Record<string, unknown> | undefined> => {
		const features = ENGINES.capable.features;
		const { peer, close } = await productionStream({
			name: "orientation-restart",
			caps: caps(features),
			peer: { features, devices: () => devices },
			config: {
				pipeline: "libuvch264",
				source: "video1",
				selected_video_input: "video1",
				source_stable_id: OSMO_STABLE,
				source_orientation: "portrait",
				framerate: 30,
			},
		});
		const starts: Record<string, unknown>[] = [];
		peer.handleStart((params, answer) => {
			starts.push(params);
			answer();
		});
		peer.handleStop((params, reply) => {
			peer.setFacts({
				...vacantFacts,
				last_end: releasedEnd(String(params?.attempt_id)),
			});
			reply("released");
		});
		const context = { context: makeRpcContext() };
		try {
			applyObservedEngineDevices(devices);
			await call(streamingStartProcedure, {}, context);
			expect(starts[0]?.source_orientation).toBe("portrait");
			for (let failure = 1; failure <= failures; failure++) {
				await meanwhile(peer);

				peer.restart(crypto.randomUUID());
				peer.setFacts(vacantFacts, false);
				peer.useNextStream(crypto.randomUUID());
				await retireLostStreamSession();
				await runStreamRestoration({ publish: () => {} });
			}
			return starts[failures];
		} finally {
			await call(streamingStopProcedure, undefined, context);
			await close();
			resetEngineDeviceCache();
		}
	};

	test("is portrait again after a switch there and back", async () => {
		const second = { ...pocket3("video2"), stable_id: SECOND_STABLE };
		const start = await restarted([pocket3(), second], () => {
			for (const active_input of ["video2", "video1"])
				applySwitchInputFollow(active_input, { success: true, active_input });
		});
		expect(start).toMatchObject({
			input_id: "video1",
			source_orientation: "portrait",
		});
	});

	test("is portrait and as large as before when only its portrait size is that large", async () => {
		const turns = [cap(1280, 720, "30/1", H264), cap(1080, 1920, "30/1", H264)];
		const camera = engineDevice(
			"video1",
			"uvc_h264",
			[{ media_type: H264, pipeline_kind: "uvc_h264", caps: turns }],
			"Webcam",
			OSMO_STABLE,
		);
		const second = { ...pocket3("video2"), stable_id: SECOND_STABLE };
		const start = await restarted(
			[camera, second],
			() => {
				for (const active_input of ["video2", "video1"])
					applySwitchInputFollow(active_input, { success: true, active_input });
			},
			2,
		);
		expect(start).toMatchObject({
			input_id: "video1",
			source_orientation: "portrait",
			resolution: "1920x1080",
		});
	});

	test.each([
		["size", { resolution: "720p" }],
		["rate", { framerate: 25 }],
	] as const)(
		"at its own size and rate after a switch there, an Apply of a lower %s, and back",
		async (_what, change) => {
			const lower = [
				cap(1280, 720, "30/1", H264),
				cap(1920, 1080, "30/1", H264),
				cap(1920, 1080, "25/1", H264),
			];
			const second = engineDevice(
				"video2",
				"uvc_h264",
				[{ media_type: H264, pipeline_kind: "uvc_h264", caps: lower }],
				"Webcam",
				SECOND_STABLE,
			);
			const switchTo = (active_input: string) =>
				applySwitchInputFollow(active_input, { success: true, active_input });
			const start = await restarted([pocket3(), second], async (peer) => {
				switchTo("video2");
				peer.handleChange((_params, reply) => reply("applied"));
				expect(
					await call(
						setConfigProcedure,
						{ resolution: "1080p", framerate: 30, ...change, apply_now: true },
						{ context: makeRpcContext() },
					),
				).toMatchObject({ configChange: { result: "applied" } });
				switchTo("video1");
				expect(getConfig()).toMatchObject({
					source_orientation: "portrait",
					resolution: "1080p",
					framerate: 30,
				});
			});
			expect(start).toMatchObject({
				input_id: "video1",
				source_orientation: "portrait",
				resolution: "1920x1080",
				framerate: 30,
			});
		},
	);

	test("does not turn another camera that has the number now", async () => {
		const devices = [pocket3()];
		const start = await restarted(devices, () => {
			const turns = [
				cap(1920, 1080, "30/1", MJPEG),
				cap(1080, 1920, "30/1", MJPEG),
			];
			devices[0] = engineDevice(
				"video1",
				"mjpeg",
				[{ media_type: MJPEG, pipeline_kind: "mjpeg", caps: turns }],
				"Webcam",
				SECOND_STABLE,
			);
			applyObservedEngineDevices(devices);
			// The restart looks for the lost one for a while.
			spyOn(Bun, "sleep").mockResolvedValue(undefined);
		});
		expect(start).toMatchObject({ input_id: "video1", pipeline: "usb_mjpeg" });
		expect(start).not.toHaveProperty("source_orientation");
	});
});

describe("the persisted orientation follows the camera", () => {
	beforeEach(() => {
		previousConfig = structuredClone(getConfig());
	});

	afterEach(() => {
		clearCapabilitiesCache();
		resetEngineDeviceCache();
		for (const key of Object.keys(getConfig()))
			Reflect.deleteProperty(getConfig(), key);
		Object.assign(getConfig(), previousConfig);
	});

	test("a format that lost its portrait modes clears it; a camera that is away keeps it", async () => {
		await seed(["source-orientation"]);
		let persisted = 0;
		Object.assign(getConfig(), {
			source: "video1",
			source_stable_id: OSMO_STABLE,
			source_orientation: "portrait",
			input_mode: undefined,
		});
		expect(
			reconcilePersistedSourceOrientation(
				getSourcesMessage().sources.filter((s) => s.id !== "video1"),
				() => {
					persisted += 1;
				},
			),
		).toBe(false);
		expect(getConfig().source_orientation).toBe("portrait");

		const landscapeOnly = engineDevice(
			"video1",
			"uvc_h264",
			[POCKET3_MODES[0]].map((mode) => ({
				...(mode as CaptureMode),
				caps: (mode as CaptureMode).caps.filter((c) => c.width > c.height),
			})),
			"DJIPocket3: OsmoPocket3",
			OSMO_STABLE,
		);
		applyObservedEngineDevices([landscapeOnly, HDMI]);
		expect(
			reconcilePersistedSourceOrientation(getSourcesMessage().sources, () => {
				persisted += 1;
			}),
		).toBe(true);
		expect(getConfig().source_orientation).toBeUndefined();
		expect(persisted).toBe(1);
	});
});

test("a refused orientation is its own non-retriable start failure, never a shape retry", () => {
	const failure = classifyStartFailure(
		"start-rpc",
		new CerastreamRpcError(
			-32602,
			"invalid params: source-orientation-unavailable",
			"cerastream.params.invalid",
			1,
			{
				code: "cerastream.params.invalid",
				reason: "source-orientation-unavailable",
			},
		),
		"att_orientation",
	);
	expect(failure).toMatchObject({
		class: "start_invalid",
		code: "source_orientation_unavailable",
		retriable: false,
	});
});

describe("the development engine (pocket3) on every source", () => {
	const savedMode = process.env.MOCK_MODE;
	const context = () => ({ context: makeRpcContext() });

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "source-orientation-mock-"));
		previousPath = getConfigFilePath();
		previousConfig = structuredClone(getConfig());
		process.env.MOCK_MODE = "true";
		initMockService("pocket3");
		setConfigFilePath(join(directory, "config.json"));
		clearCapabilitiesCache();
		await initPipelines({
			fetchEngineCapabilities: async () => getMockEngineCapabilities(),
			fetchEngineDevices: async () => getMockEngineDevices(),
		});
		applyObservedEngineDevices(getMockEngineDevices().devices);
		for (const key of Object.keys(getConfig()))
			Reflect.deleteProperty(getConfig(), key);
		Object.assign(getConfig(), {
			max_br: 6000,
			srtla_addr: "127.0.0.1",
			srtla_port: 5000,
			resolution: "2160p",
			framerate: 30,
		});
	});

	afterEach(async () => {
		noteStreamSessionEngineStatus({
			type: "status",
			seq: 1,
			state: "idle",
			streaming: false,
		});
		await call(streamingStopProcedure, undefined, context());
		setStreamingState(false);
		updateStatus(false);
		resetMockState();
		stopMockService();
		clearCapabilitiesCache();
		resetEngineDeviceCache();
		for (const key of Object.keys(getConfig()))
			Reflect.deleteProperty(getConfig(), key);
		Object.assign(getConfig(), previousConfig);
		setConfigFilePath(previousPath);
		if (savedMode === undefined) delete process.env.MOCK_MODE;
		else process.env.MOCK_MODE = savedMode;
		await rm(directory, { recursive: true, force: true });
	});

	test("the idle preview reads the engine's cameras itself when the list lost their formats", async () => {
		await call(
			setConfigProcedure,
			{ source: "pocket3", source_orientation: "portrait" },
			context(),
		);
		applyObservedEngineDevices([{ ...SCANNED, input_id: "pocket3" }]);
		expect(
			getSourcesMessage().sources.find((source) => source.id === "pocket3"),
		).not.toHaveProperty("inputModes");

		expect(await previewStartCapture("pocket3")).toMatchObject({
			source_orientation: "portrait",
			resolution: "3840x2160",
			framerate: 30,
		});
	});

	const CASES = [
		{
			name: "the Pocket 3 in Portrait at 2160p30",
			config: { source: "pocket3" },
			sent: "portrait",
			capture: [1080, 1920, 30],
			output: ["3840x2160", 30],
		},
		{
			name: "the Pocket 3 in Portrait at 1080p60",
			config: { source: "pocket3", resolution: "1080p", framerate: 60 },
			sent: "portrait",
			capture: [1080, 1920, 30],
			output: ["1920x1080", 60],
		},
		{
			name: "the Pocket 3 beside a second camera",
			config: {
				source: "pocket3",
				composition: { layout: "pip-top-right", secondary_input_id: "usb" },
			},
			sent: "portrait",
			capture: [1080, 1920, 30],
			output: ["3840x2160", 30],
		},
		{ name: "an HDMI input", config: { source: "hdmi" } },
	] as const;

	test("with no size or rate saved it opens the mode the engine would: its default size at 30 fps", async () => {
		await call(setConfigProcedure, { source: "pocket3" }, context());
		Object.assign(getConfig(), {
			source_orientation: "landscape",
			resolution: undefined,
			framerate: undefined,
		});
		saveConfig();

		expect(await call(streamingStartProcedure, {}, context())).toMatchObject({
			success: true,
		});

		expect(getMockLastStartParams()).not.toHaveProperty("resolution");
		expect(getMockLastStartParams()).not.toHaveProperty("framerate");
		expect(getMockActiveEncode()?.capture?.active_source).toMatchObject({
			width: 1920,
			height: 1080,
			framerate: 30,
		});
	});

	for (const entry of CASES) {
		test(`${entry.name} with a saved Portrait`, async () => {
			expect(
				await call(setConfigProcedure, { ...entry.config }, context()),
			).toMatchObject({ success: true });
			getConfig().source_orientation = "portrait";
			saveConfig();

			expect(await call(streamingStartProcedure, {}, context())).toMatchObject({
				success: true,
			});

			const params = getMockLastStartParams();
			const encode = getMockActiveEncode();
			if ("sent" in entry) {
				expect(params?.source_orientation).toBe(entry.sent);
				expect(encode?.capture?.active_source).toMatchObject({
					input_id: "pocket3",
					width: entry.capture[0],
					height: entry.capture[1],
					framerate: entry.capture[2],
				});
				expect([encode?.resolution, encode?.framerate]).toEqual([
					...entry.output,
				]);
			} else {
				expect(params).not.toHaveProperty("source_orientation");
				expect(encode?.capture?.active_source).toBeUndefined();
			}
			expect(getConfig().source_orientation).toBe("portrait");
		});
	}
});
