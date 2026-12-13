/**
 * Go Live may carry a stale settings echo. A dashboard Start may be empty.
 * While a change a Stop cut short is still settling, such a Start is refused
 * visibly and writes nothing, so a newer value is never silently replaced and a
 * pair is never split. Driven through the real Start RPC and the real
 * merge-and-save of a start (`updateConfig`); only the engine launch is a
 * stand-in that records what it would start with.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type GetCapabilitiesResult,
	SCHEMA_VERSION,
} from "@ceralive/cerastream";
import type { StreamingConfigInput } from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import {
	getConfig,
	getConfigFilePath,
	setConfigFilePath,
} from "../modules/config.ts";
import { clearCapabilitiesCache } from "../modules/streaming/capabilities.ts";
import { commitStagedConfigChange } from "../modules/streaming/config-change-persistence.ts";
import {
	clearStagedConfigChange,
	defaultStagingDeps,
	type StagedConfigFields,
	stageConfigChange,
} from "../modules/streaming/config-change-staging.ts";
import { initPipelines } from "../modules/streaming/pipelines.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";
import { updateConfig, updateStatus } from "../modules/streaming/streaming.ts";
import {
	setStreamingProcedureDepsForTest,
	streamingStartProcedure,
} from "../rpc/procedures/streaming.procedure.ts";
import type { RPCContext } from "../rpc/types.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";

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
			supports_audio: false,
			supports_resolution_override: true,
			supports_framerate_override: true,
			default_resolution: "1080p",
			default_framerate: 30,
		},
	],
};

const SAVED = {
	pipeline: "test",
	delay: 0,
	max_br: 5000,
	srt_latency: 2000,
	srtla_addr: "127.0.0.1",
	srtla_port: 5000,
	srt_streamid: "stream",
	resolution: "1080p",
	framerate: 30,
} as const;

const REFUSED = {
	success: false,
	result: "busy",
	error: "change_settling",
} as const;

const saved = { mode: process.env.MOCK_MODE, env: process.env.NODE_ENV };
let dir: string;
let priorPath: string;
let prior: Record<string, unknown>;
/** The resolution and framerate the stand-in launch found saved, per start. */
let launchedWith: Array<string>;

/** A change a Stop cut short, held as the procedure holds it until its verdict. */
const holdChange = (candidate: StagedConfigFields) =>
	stageConfigChange({
		attemptId: "held",
		startedAt: 1,
		candidate,
		previous: { resolution: "1080p", framerate: 30 },
	});

/** The handler reads the socket's address once, as the request reaches it. */
function arrivingContext(onArrival: () => void): RPCContext {
	const context = makeRpcContext();
	Object.defineProperty(context.ws, "remoteAddress", {
		get: () => {
			onArrival();
			return "127.0.0.1";
		},
	});
	return context;
}

/** A Start sent while the change is held; the change then settles as `applied`. */
async function startDuringHold(input: StreamingConfigInput) {
	const arrived = Promise.withResolvers<void>();
	const started = call(streamingStartProcedure, input, {
		context: arrivingContext(arrived.resolve),
	});
	await arrived.promise;
	commitStagedConfigChange("held");
	return started;
}

const persisted = async () => {
	const text = await readFile(join(dir, "config.json"), "utf8").catch(
		() => undefined,
	);
	return text === undefined ? undefined : JSON.parse(text);
};

const savedMode = () =>
	`${getConfig().resolution}@${String(getConfig().framerate)}`;

beforeEach(async () => {
	delete process.env.MOCK_MODE;
	process.env.NODE_ENV = "test";
	dir = await mkdtemp(join(tmpdir(), "start-held-change-"));
	priorPath = getConfigFilePath();
	setConfigFilePath(join(dir, "config.json"));
	const config = getConfig() as Record<string, unknown>;
	prior = Object.fromEntries(
		[...Object.keys(SAVED), "source", "selected_video_input"].map((key) => [
			key,
			config[key],
		]),
	);
	Object.assign(config, SAVED, {
		source: undefined,
		selected_video_input: undefined,
	});
	let marker: string | undefined;
	spyOn(defaultStagingDeps, "readMarker").mockImplementation(() => marker);
	spyOn(defaultStagingDeps, "writeMarker").mockImplementation(
		(_path, contents) => {
			marker = contents;
		},
	);
	spyOn(defaultStagingDeps, "removeMarker").mockImplementation(() => {
		marker = undefined;
	});
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => ({
			caps: CAPS,
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
	launchedWith = [];
	const session = createStreamSessionOrchestrator({
		createAttemptId: () => "start-held-change",
		setStreamingStatus: () => {},
		stopRuntime: async () => {},
		queryRuntime: async () => "idle",
	});
	setStreamingProcedureDepsForTest({
		startSession: session.start,
		validatePersistedPipeline: () => ({ valid: true }),
		startStream: async (_conn, params, _generation, _attemptId, startAudio) => {
			await updateConfig(params, startAudio);
			launchedWith.push(savedMode());
			return { success: true as const };
		},
	});
});

afterEach(async () => {
	setStreamingProcedureDepsForTest(null);
	updateStatus(false);
	clearStagedConfigChange();
	spyOn(defaultStagingDeps, "readMarker").mockRestore();
	spyOn(defaultStagingDeps, "writeMarker").mockRestore();
	spyOn(defaultStagingDeps, "removeMarker").mockRestore();
	clearCapabilitiesCache();
	Object.assign(getConfig(), prior);
	setConfigFilePath(priorPath);
	await rm(dir, { recursive: true, force: true });
	for (const [key, value] of [
		["MOCK_MODE", saved.mode],
		["NODE_ENV", saved.env],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

test("a Go Live with a newer value while a cut change is settling is refused: nothing starts, and only the change's own value is saved", async () => {
	holdChange({ resolution: "720p" });

	expect(
		await startDuringHold({ ...SAVED, resolution: "1440p" }),
	).toMatchObject(REFUSED);
	expect(launchedWith).toEqual([]);
	expect(await persisted()).toMatchObject({
		resolution: "720p",
		framerate: 30,
	});
	expect(savedMode()).toBe("720p@30");
});

test("a Start never splits its resolution and framerate across a held change: it is refused whole", async () => {
	holdChange({ resolution: "2160p" });

	expect(
		await startDuringHold({ ...SAVED, resolution: "1080p", framerate: 60 }),
	).toMatchObject(REFUSED);
	expect(launchedWith).toEqual([]);
	expect(await persisted()).toMatchObject({
		resolution: "2160p",
		framerate: 30,
	});
	expect(savedMode()).toBe("2160p@30");
});

test("a Start sent after the change settled keeps the committed video values", async () => {
	holdChange({ resolution: "720p" });
	commitStagedConfigChange("held");

	expect(
		await call(
			streamingStartProcedure,
			{ ...SAVED, resolution: "1440p", framerate: 60 },
			{ context: makeRpcContext() },
		),
	).toMatchObject({ success: true });
	expect(launchedWith).toEqual(["720p@30"]);
	expect(await persisted()).toMatchObject({
		resolution: "720p",
		framerate: 30,
	});
});
