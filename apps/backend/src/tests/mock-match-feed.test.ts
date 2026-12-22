import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamingSetConfigInput } from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import type { RuntimeConfig } from "../helpers/config-schemas.ts";
import {
	initMockService,
	resetMockState,
	setStreamingState,
	stopMockService,
} from "../mocks/mock-service.ts";
import {
	resolveMockNetworkIngestSignals,
	setMockNetworkIngestActive,
} from "../mocks/providers/network-ingest.ts";
import {
	getMockActiveEncode,
	getMockEngineCapabilities,
	getMockEngineDevices,
	getMockLastStartParams,
	setMockGatewayActive,
} from "../mocks/providers/streaming.ts";
import {
	getConfig,
	getConfigFilePath,
	setConfigFilePath,
} from "../modules/config.ts";
import {
	capabilitySourceKinds,
	refreshNetworkIngestInfo,
	resetNetworkIngestState,
} from "../modules/network/network-ingest.ts";
import {
	clearCapabilitiesCache,
	getLastCapabilities,
} from "../modules/streaming/capabilities.ts";
import { initPipelines } from "../modules/streaming/pipelines.ts";
import {
	refreshEngineDeviceCache,
	resetEngineDeviceCache,
} from "../modules/streaming/sources.ts";
import {
	getStreamSessionSnapshot,
	noteStreamSessionEngineStatus,
} from "../modules/streaming/stream-session-orchestrator.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import {
	setConfigProcedure,
	streamingStartProcedure,
	streamingStopProcedure,
} from "../rpc/procedures/streaming.procedure.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";

const savedMode = process.env.MOCK_MODE;
let directory: string;
let previousPath: string;
let previousConfig: RuntimeConfig;
const context = () => ({ context: makeRpcContext() });
const save = (input: StreamingSetConfigInput) =>
	call(setConfigProcedure, input, context());
const start = () => call(streamingStartProcedure, {}, context());

async function boot(scenario: string) {
	process.env.MOCK_MODE = "true";
	initMockService(scenario);
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => getMockEngineCapabilities(),
		fetchEngineDevices: async () => getMockEngineDevices(),
	});
	await refreshEngineDeviceCache({
		fetchEngineDevices: async () => getMockEngineDevices(),
	});
}

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "mock-match-feed-"));
	previousPath = getConfigFilePath();
	previousConfig = structuredClone(getConfig());
	setConfigFilePath(join(directory, "config.json"));
	for (const key of Object.keys(getConfig()))
		Reflect.deleteProperty(getConfig(), key);
	Object.assign(getConfig(), {
		max_br: 6000,
		srtla_addr: "127.0.0.1",
		srtla_port: 5000,
		resolution: "1080p",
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
	resetNetworkIngestState();
	for (const key of Object.keys(getConfig()))
		Reflect.deleteProperty(getConfig(), key);
	Object.assign(getConfig(), previousConfig);
	setConfigFilePath(previousPath);
	if (savedMode === undefined) delete process.env.MOCK_MODE;
	else process.env.MOCK_MODE = savedMode;
	await rm(directory, { recursive: true, force: true });
});

test.each([
	["feed-4x3", { source: "usb" }, "1440x1080"],
	["feed-4x3", { source: "usb", resolution: "720p" }, "960x720"],
	["feed-4x3", { source: "hdmi" }, "1920x1080"],
	[
		"pocket3",
		{ source: "pocket3", source_orientation: "portrait" },
		"1080x1920",
	],
] as const)(
	"the %s development engine locks the picture of %o as %s",
	async (scenario, config, size) => {
		await boot(scenario);
		expect(
			await save({ ...config, picture_shape: "match-feed" }),
		).toMatchObject({ success: true });
		expect(await start()).toMatchObject({ success: true });
		expect(getMockLastStartParams()).toMatchObject({
			picture_shape: "match-feed",
		});
		expect(getMockLastStartParams()).not.toHaveProperty("locked_size");
		expect(getMockActiveEncode()).toMatchObject({
			picture_shape: "match-feed",
			resolution: size,
		});
	},
);

test("nobody sends to its network inputs, so there is no picture to match", async () => {
	await boot("caps-full");
	setMockNetworkIngestActive("rtmp", true);
	setMockGatewayActive("rtmp", true);
	await refreshNetworkIngestInfo({
		isRealDevice: async () => false,
		shouldUseMocks: () => true,
		resolveMockSignals: resolveMockNetworkIngestSignals,
		probeServiceActive: async () => false,
		probeMediamtxSrt: async () => false,
		getNetif: () => ({ eth0: { ip: "192.168.1.50", enabled: true } }),
		getSourceKinds: () => capabilitySourceKinds(getLastCapabilities()),
	});
	expect(
		await save({ source: "rtmp", picture_shape: "match-feed" }),
	).toMatchObject({ success: true });
	expect(await start()).toMatchObject({
		success: false,
		is_streaming: false,
		failure: { class: "no_picture_to_match", retriable: false },
	});
	expect(getConfig().picture_shape).toBe("match-feed");

	// It refused before it started anything, so the next Start is free to go.
	expect(getStreamSessionSnapshot().state).toBe("idle");
	await save({ picture_shape: "vertical" });
	expect(await start()).toMatchObject({ success: true });
});
