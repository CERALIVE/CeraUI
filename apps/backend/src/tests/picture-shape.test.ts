import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	COMPOSITION_FEATURE,
	COMPOSITION_GEOMETRY_FEATURE,
	connect,
	type GetCapabilitiesResult,
	PROTOCOL_VERSION,
	rpcRequestSchema,
	SCHEMA_VERSION,
	startParamsSchema,
} from "@ceraui/cerastream";
import { presetRect } from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import {
	type RuntimeConfig,
	runtimeConfigSchema,
} from "../helpers/config-schemas.ts";
import {
	getConfig,
	getConfigFilePath,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import { pinLaunchedAudio } from "../modules/streaming/armed-stream-marker.ts";
import {
	clearCapabilitiesCache,
	getCapabilities,
} from "../modules/streaming/capabilities.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { setApplyNowGateForTest } from "../modules/streaming/config-change-bridge.ts";
import { buildEngineEncodeSnapshot } from "../modules/streaming/config-change-reconcile-wiring.ts";
import {
	type InflightConfigMarker,
	judgeInflightMarker,
} from "../modules/streaming/config-change-staging.ts";
import { captureArmedStreamConfig } from "../modules/streaming/stream-restoration.ts";
import {
	getIsStreaming,
	updateStatus,
} from "../modules/streaming/streaming.ts";
import { setConfigProcedure } from "../rpc/procedures/streaming.procedure.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";
import { useScratchWorkingDirectory } from "./helpers/scratch-working-directory.ts";

useScratchWorkingDirectory();

// Engines a device can meet. `cached` is what the capability cache was last told;
// the starting connection's own `get-capabilities` is what decides.
const ENGINES = {
	old: { schema: "0.33.0", features: [], cached: [] },
	capable: {
		schema: SCHEMA_VERSION,
		features: ["picture-shape"],
		cached: ["picture-shape"],
	},
	unavailable: {
		schema: SCHEMA_VERSION,
		features: [],
		cached: ["picture-shape"],
	},
} as const;
type EngineName = keyof typeof ENGINES;

const NOTICE = "picture-shape-unsupported";
const SIZES = { widescreen: "1920x1080", vertical: "1080x1920" } as const;

const caps = (features: readonly string[]): GetCapabilitiesResult => ({
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "1920x1080",
	},
	encoder: {
		codecs: ["h264"],
		bitrate_range: { min: 500, max: 8000, unit: "kbps" },
	},
	sources: [],
	features: [...features],
});

let directory: string;
let previousPath: string;
let previousConfig: RuntimeConfig;
let previousStreaming: boolean;
let server: ReturnType<typeof Bun.listen> | undefined;
let backend: CerastreamBackend | undefined;
let requests: Array<{ method: string; params?: unknown }>;
let notices: unknown[][];

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "picture-shape-"));
	previousPath = getConfigFilePath();
	previousConfig = structuredClone(getConfig());
	previousStreaming = getIsStreaming();
	setConfigFilePath(join(directory, "config.json"));
	Object.assign(getConfig(), {
		pipeline: "hdmi",
		max_br: 6000,
		srt_latency: 2000,
		balancer: "adaptive",
		resolution: "1080p",
		picture_shape: undefined,
		composition: undefined,
	});
	requests = [];
	notices = [];
});

afterEach(async () => {
	if (backend) {
		await backend.confirmStop();
		await backend.settle();
	}
	server?.stop(true);
	server = undefined;
	backend = undefined;
	setApplyNowGateForTest(null);
	pinLaunchedAudio(undefined);
	clearCapabilitiesCache();
	for (const key of Object.keys(getConfig()))
		Reflect.deleteProperty(getConfig(), key);
	Object.assign(getConfig(), previousConfig);
	setConfigFilePath(previousPath);
	updateStatus(previousStreaming);
	await rm(directory, { recursive: true, force: true });
});

async function engine(name: EngineName, extra: readonly string[] = []) {
	const { schema, features, cached } = ENGINES[name];
	await getCapabilities({
		fetchEngineCapabilities: async () => ({
			caps: caps([...cached, ...extra]),
			schemaVersion: schema,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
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
					let result: unknown;
					switch (request.method) {
						case "hello":
							result = {
								protocol: PROTOCOL_VERSION,
								schema_version: schema,
								engine_version: "test",
							};
							break;
						case "get-capabilities":
							result = caps([...features, ...extra]);
							break;
						case "subscribe-events":
							result = { subscribed: [] };
							break;
						case "start": {
							const shape = (request.params as { picture_shape?: string })
								.picture_shape as keyof typeof SIZES | undefined;
							result = {
								...(shape === undefined ? {} : { locked_size: SIZES[shape] }),
								session_id: "shape-test",
								state: "streaming",
							};
							break;
						}
						case "stop":
							result = { state: "idle" };
							break;
						default:
							throw new Error(`Unexpected engine request: ${request.method}`);
					}
					socket.write(
						`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`,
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

async function savedFile(): Promise<RuntimeConfig> {
	return runtimeConfigSchema.parse(await Bun.file(getConfigFilePath()).json());
}

async function startWith(
	launch: CerastreamBackend,
	config: RuntimeConfig,
): Promise<Record<string, unknown>> {
	await launch.start(config, {
		pipeline: "hdmi",
		host: "127.0.0.1",
		port: 9000,
		streamid: "shape-test",
	});
	await launch.settle();
	const sent = requests.find((entry) => entry.method === "start");
	expect(sent).toBeDefined();
	return startParamsSchema.parse(sent?.params) as Record<string, unknown>;
}

const shapeNotices = () => notices.filter(([name]) => name === NOTICE);

// The two launch paths an operator can meet without pressing anything new:
// a saved config (Start and autostart both launch it) and a restoration, which
// relaunches the armed snapshot of the stream that was interrupted.
const LAUNCHES = {
	start: () => structuredClone(getConfig()),
	restoration: () =>
		({ ...captureArmedStreamConfig() }) as unknown as RuntimeConfig,
} as const;

for (const [launchName, launchConfig] of Object.entries(LAUNCHES)) {
	for (const engineName of Object.keys(ENGINES) as EngineName[]) {
		for (const saved of [undefined, "widescreen", "vertical"] as const) {
			test(`${launchName} on the ${engineName} engine with saved shape ${saved ?? "none"}`, async () => {
				getConfig().picture_shape = saved;
				saveConfig();
				const launch = await engine(engineName);

				const params = await startWith(launch, launchConfig());

				if (engineName === "capable") {
					expect(params.picture_shape).toBe(saved ?? "widescreen");
				} else {
					expect(params).not.toHaveProperty("picture_shape");
				}
				expect(params).not.toHaveProperty("locked_size");
				expect((await savedFile()).picture_shape).toBe(saved);
				const expectNotice = engineName !== "capable" && saved === "vertical";
				expect(shapeNotices()).toHaveLength(expectNotice ? 1 : 0);
				if (expectNotice)
					expect(shapeNotices()[0]?.[7]).toBe(
						"notifications.pictureShapeUnsupported",
					);
			});
		}
	}
}

for (const engineName of Object.keys(ENGINES) as EngineName[]) {
	for (const [applyName, input] of [
		["shape-only", { picture_shape: "vertical" }],
		["mixed", { picture_shape: "vertical", resolution: "720p" }],
	] as const) {
		test(`${applyName} Apply on the ${engineName} engine`, async () => {
			saveConfig();
			const launch = await engine(engineName);
			await startWith(launch, structuredClone(getConfig()));
			updateStatus(true);
			const dispatch = mock(async () => ({
				result: "applied" as const,
				attemptId: "apply-1",
			}));
			setApplyNowGateForTest({
				isStreamLive: () => true,
				takesPictureShape: () => launch.takesPictureShape(),
				dispatch,
			});
			const before = await Bun.file(getConfigFilePath()).text();

			const result = await call(
				setConfigProcedure,
				{ ...input, apply_now: true },
				{ context: makeRpcContext() },
			);

			if (engineName === "capable") {
				expect(dispatch).toHaveBeenCalledTimes(1);
				expect(dispatch.mock.calls[0]?.[0]).toEqual(
					applyName === "mixed"
						? { picture_shape: "vertical", resolution: "720p" }
						: { picture_shape: "vertical" },
				);
				expect(result).toMatchObject({
					success: true,
					applied: { picture_shape: "vertical" },
				});
				expect((await savedFile()).picture_shape).toBe("vertical");
			} else {
				expect(result).toMatchObject({
					success: false,
					error: "picture_shape_unsupported",
				});
				expect(result.applied).not.toHaveProperty("picture_shape");
				expect(dispatch).not.toHaveBeenCalled();
				expect(await Bun.file(getConfigFilePath()).text()).toBe(before);
			}
		});
	}
}

const TWO_CAMERAS = {
	layout: "pip-top-right",
	secondary_input_id: "second-camera",
} as const;

test("vertical cannot be saved over a two-camera layout, nor a layout over vertical", async () => {
	await getCapabilities({
		fetchEngineCapabilities: async () => ({
			caps: caps(["picture-shape", "composition"]),
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
	for (const [saved, input] of [
		[{ composition: TWO_CAMERAS }, { picture_shape: "vertical" }],
		[{ picture_shape: "vertical" }, { composition: TWO_CAMERAS }],
	] as const) {
		Object.assign(getConfig(), {
			composition: undefined,
			picture_shape: undefined,
			...saved,
		});
		saveConfig();
		const before = await Bun.file(getConfigFilePath()).text();

		const result = await call(setConfigProcedure, input, {
			context: makeRpcContext(),
		});

		expect(result).toMatchObject({
			success: false,
			error: "picture_shape_needs_one_camera",
		});
		expect(result.applied).not.toHaveProperty("picture_shape");
		expect(result.applied).not.toHaveProperty("composition");
		expect(await Bun.file(getConfigFilePath()).text()).toBe(before);
	}
});

test("a saved vertical the engine cannot take never holds back a two-camera layout", async () => {
	await getCapabilities({
		fetchEngineCapabilities: async () => ({
			caps: caps(["composition"]),
			schemaVersion: "0.33.0",
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
	getConfig().picture_shape = "vertical";
	saveConfig();

	const result = await call(
		setConfigProcedure,
		{ composition: TWO_CAMERAS },
		{ context: makeRpcContext() },
	);

	expect(result).toMatchObject({
		success: true,
		applied: { composition: TWO_CAMERAS },
	});
	const saved = await savedFile();
	expect(saved.composition).toMatchObject(TWO_CAMERAS);
	expect(saved.picture_shape).toBe("vertical");
});

// A saved vertical beside two cameras (kept from an engine that could not take
// the shape) never reaches an engine together with them: every launch runs the
// shape the engine can, says why once, and keeps the choice.
const BESIDE_TWO_CAMERAS: Record<
	EngineName,
	readonly [sent: string | undefined, notice: string]
> = {
	old: [undefined, "notifications.pictureShapeUnsupported"],
	capable: ["widescreen", "notifications.pictureShapeNeedsOneCamera"],
	unavailable: [undefined, "notifications.pictureShapeUnsupported"],
};

for (const [launchName, launchConfig] of Object.entries(LAUNCHES)) {
	for (const engineName of Object.keys(ENGINES) as EngineName[]) {
		const [sent, notice] = BESIDE_TWO_CAMERAS[engineName];
		test(`${launchName} on the ${engineName} engine with a saved vertical beside two cameras never sends vertical`, async () => {
			Object.assign(getConfig(), {
				picture_shape: "vertical",
				composition: TWO_CAMERAS,
			});
			saveConfig();
			const launch = await engine(engineName, [COMPOSITION_FEATURE]);

			const params = await startWith(launch, launchConfig());

			expect(params.composition).toMatchObject(TWO_CAMERAS);
			expect(params.picture_shape).toBe(sent);
			expect(shapeNotices()).toHaveLength(1);
			expect(shapeNotices()[0]?.[7]).toBe(notice);
			expect((await savedFile()).picture_shape).toBe("vertical");
		});
	}
}

// Beside two cameras every stream runs widescreen, whatever shape is saved, so
// editing a layout that already runs is never held back by a saved vertical.
const LAYOUT_EDITS = {
	position: { composition_patch: { layout: "pip-bottom-right" } },
	opacity: { composition_patch: { alpha: 0.5 } },
	size: { composition_rect: presetRect("pip-bottom-left") },
	swap: { composition_patch: { secondary_input_id: "third-camera" } },
} as const;

for (const engineName of Object.keys(ENGINES) as EngineName[]) {
	for (const [editName, edit] of Object.entries(LAYOUT_EDITS)) {
		test(`a live ${editName} edit beside a saved vertical goes through on the ${engineName} engine`, async () => {
			Object.assign(getConfig(), {
				picture_shape: "vertical",
				composition: TWO_CAMERAS,
			});
			saveConfig();
			const launch = await engine(engineName, [
				COMPOSITION_FEATURE,
				COMPOSITION_GEOMETRY_FEATURE,
			]);
			await startWith(launch, structuredClone(getConfig()));
			pinLaunchedAudio(captureArmedStreamConfig() as never);
			updateStatus(true);
			const dispatch = mock(async () => ({
				result: "applied" as const,
				attemptId: "apply-1",
			}));
			setApplyNowGateForTest({
				isStreamLive: () => true,
				takesPictureShape: () => launch.takesPictureShape(),
				dispatch,
			});

			const result = await call(
				setConfigProcedure,
				{ ...edit, apply_now: true },
				{ context: makeRpcContext() },
			);

			expect(result).toMatchObject({ success: true });
			expect(dispatch).toHaveBeenCalledTimes(1);
			expect(dispatch.mock.calls[0]?.[0]).toHaveProperty("composition");
			expect(dispatch.mock.calls[0]?.[0]).not.toHaveProperty("picture_shape");
			expect((await savedFile()).picture_shape).toBe("vertical");
		});
	}
}

for (const [engineName, features] of [
	["old", [COMPOSITION_FEATURE]],
	["capable", ["picture-shape", COMPOSITION_FEATURE]],
] as const) {
	test(`an idle layout edit beside a saved vertical is saved on the ${engineName} engine`, async () => {
		await getCapabilities({
			fetchEngineCapabilities: async () => ({
				caps: caps(features),
				schemaVersion: SCHEMA_VERSION,
			}),
			fetchEngineDevices: async () => ({ devices: [] }),
		});
		Object.assign(getConfig(), {
			picture_shape: "vertical",
			composition: TWO_CAMERAS,
		});
		saveConfig();

		const result = await call(setConfigProcedure, LAYOUT_EDITS.position, {
			context: makeRpcContext(),
		});

		expect(result).toMatchObject({
			success: true,
			applied: { composition: { layout: "pip-bottom-right" } },
		});
		const saved = await savedFile();
		expect(saved.composition?.layout).toBe("pip-bottom-right");
		expect(saved.picture_shape).toBe("vertical");
	});
}

// The bitrate rides the refused save: nothing is saved and nothing reaches the
// running engine, so the stream keeps the bitrate it had.
for (const engineName of ["old", "unavailable"] as const) {
	test(`a refused live Vertical Apply beside a bitrate change leaves the bitrate alone on the ${engineName} engine`, async () => {
		saveConfig();
		const launch = await engine(engineName);
		await startWith(launch, structuredClone(getConfig()));
		updateStatus(true);
		const dispatch = mock(async () => ({
			result: "applied" as const,
			attemptId: "apply-1",
		}));
		setApplyNowGateForTest({
			isStreamLive: () => true,
			takesPictureShape: () => launch.takesPictureShape(),
			dispatch,
		});
		const before = await Bun.file(getConfigFilePath()).text();
		requests.length = 0;

		const result = await call(
			setConfigProcedure,
			{ picture_shape: "vertical", max_br: 5500, apply_now: true },
			{ context: makeRpcContext() },
		);

		expect(result).toMatchObject({
			success: false,
			error: "picture_shape_unsupported",
		});
		expect(result.applied).not.toHaveProperty("max_br");
		expect(dispatch).not.toHaveBeenCalled();
		expect(await Bun.file(getConfigFilePath()).text()).toBe(before);
		expect(getConfig().max_br).toBe(6000);
		expect(requests).toEqual([]);
	});
}

test("a pending vertical change settles on the engine's tier, never read as 1440p", () => {
	const vertical = buildEngineEncodeSnapshot({
		lifecycle: () => "streaming",
		activeEncode: () => ({
			codec: "h264",
			resolution: "1080x1920",
			framerate: 30,
			picture_shape: "vertical",
			tier: "1080p",
		}),
		liveness: () => ({ pipelinePlaying: true, framesEmitted: 10 }),
	});
	const mixed: InflightConfigMarker = {
		attemptId: "apply-1",
		startedAt: 0,
		candidate: { resolution: "1080p", picture_shape: "vertical" },
		previous: { resolution: "720p" },
	};
	expect(judgeInflightMarker(mixed, vertical)).toEqual({
		action: "persist_candidate",
	});

	const shapeOnly: InflightConfigMarker = {
		attemptId: "apply-2",
		startedAt: 0,
		candidate: { picture_shape: "vertical" },
		previous: { resolution: "1080p" },
	};
	const stillWidescreen = buildEngineEncodeSnapshot({
		lifecycle: () => "streaming",
		activeEncode: () => ({
			codec: "h264",
			resolution: "1920x1080",
			framerate: 30,
		}),
		liveness: () => ({ pipelinePlaying: true, framesEmitted: 10 }),
	});
	expect(judgeInflightMarker(shapeOnly, vertical)).toEqual({
		action: "persist_candidate",
	});
	expect(judgeInflightMarker(shapeOnly, stillWidescreen)).toEqual({
		action: "retain_previous",
	});
});

test("widescreen is saved beside a two-camera layout, and the key is echoed", async () => {
	Object.assign(getConfig(), { composition: TWO_CAMERAS });
	saveConfig();

	const result = await call(
		setConfigProcedure,
		{ picture_shape: "widescreen" },
		{ context: makeRpcContext() },
	);

	expect(result).toMatchObject({
		success: true,
		applied: { picture_shape: "widescreen" },
	});
	expect((await savedFile()).picture_shape).toBe("widescreen");
});
