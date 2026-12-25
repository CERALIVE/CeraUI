import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	test,
} from "bun:test";

import { rm } from "node:fs/promises";

import { type GetCapabilitiesResult, SCHEMA_VERSION } from "@ceraui/cerastream";
import type { RelaysCache } from "../helpers/config-schemas.ts";
import { initMockService, stopMockService } from "../mocks/mock-service.ts";
import { getConfig } from "../modules/config.ts";
import {
	getRelays,
	setRelaysCacheMock,
} from "../modules/remote/remote-relays.ts";
import {
	initPipelines,
	setMockHardware,
} from "../modules/streaming/pipelines.ts";
import { mergePersistedStartConfig } from "../modules/streaming/start-config-merge.ts";
import { withStreamLaunchOwnership } from "../modules/streaming/stream-launch-ownership.ts";
import { updateConfig } from "../modules/streaming/streaming.ts";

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

const RELAYS = {
	servers: {
		managed: {
			type: "srtla",
			name: "Managed relay",
			addr: "127.0.0.3",
			port: 7000,
		},
	},
	accounts: {
		account: { name: "Managed account", ingest_key: "managed-stream" },
	},
};

const provide = () => ({
	fetchEngineCapabilities: async () => ({
		caps: CAPS,
		schemaVersion: SCHEMA_VERSION,
	}),
	fetchEngineDevices: async () => ({ devices: [] }),
});

const savedMockMode = process.env.MOCK_MODE;
let previousConfig: ReturnType<typeof getConfig>;
let previousRelays: RelaysCache | undefined;
/**
 * ABSENCE MUST ROUND-TRIP AS ABSENCE — hence `undefined`, never `""`.
 *
 * `config.json` is a gitignored runtime artifact, so a fresh checkout has none.
 * Reading it unconditionally threw ENOENT out of `beforeEach`, and `afterEach`
 * then wrote that empty snapshot back, leaving a file the rest of the suite
 * inherited. Which state a run lands in is decided by Bun's file-discovery
 * order, so it broke only once an unrelated change moved this file ahead of
 * whichever test creates the artifact.
 */
let configFile: string | undefined;

function setValidManualConfig(): void {
	Object.assign(getConfig(), {
		delay: 137,
		pipeline: "test",
		max_br: 4321,
		srt_latency: 2456,
		bitrate_overlay: true,
		relay_protocol: "srtla",
		relay_server: undefined,
		relay_account: undefined,
		srtla_addr: "127.0.0.1",
		srtla_port: 5000,
		srt_streamid: "persisted-stream",
	});
}

beforeAll(async () => {
	process.env.MOCK_MODE = "true";
	initMockService("caps-full");
	setMockHardware("rk3588");
	await initPipelines(provide());
});

beforeEach(async () => {
	previousConfig = structuredClone(getConfig());
	previousRelays = structuredClone(getRelays());
	const persisted = Bun.file("config.json");
	configFile = (await persisted.exists()) ? await persisted.text() : undefined;
	setRelaysCacheMock(structuredClone(RELAYS));
	setValidManualConfig();
});

afterEach(async () => {
	delete getConfig().selected_ingest_endpoint;
	Object.assign(getConfig(), previousConfig);
	setRelaysCacheMock(previousRelays);
	if (configFile === undefined) await rm("config.json", { force: true });
	else await Bun.write("config.json", configFile);
});

afterAll(async () => {
	stopMockService();
	setMockHardware("rk3588");
	await initPipelines();
	if (savedMockMode === undefined) delete process.env.MOCK_MODE;
	else process.env.MOCK_MODE = savedMockMode;
});

test("empty start input hydrates every required field without mutating its caller", async () => {
	const params = {};
	const result = await updateConfig(params);

	expect(result).toMatchObject({
		srtlaAddr: "127.0.0.1",
		srtlaPort: 5000,
		streamid: "persisted-stream",
	});
	expect(result.pipeline.source).toBe("test");
	expect(params).toEqual({});
	expect(getConfig()).toMatchObject({
		delay: 137,
		pipeline: "test",
		max_br: 4321,
		srt_latency: 2456,
		bitrate_overlay: true,
	});
});

test("only defined request fields override persisted values", () => {
	const effective = mergePersistedStartConfig(getConfig(), {
		delay: 222,
		pipeline: undefined,
	});

	expect(effective.delay).toBe(222);
	expect(effective.pipeline).toBe("test");
});

test("manual endpoint input clears a persisted managed relay and account", async () => {
	Object.assign(getConfig(), {
		relay_server: "managed",
		relay_account: "account",
		srtla_addr: undefined,
		srtla_port: undefined,
		srt_streamid: undefined,
	});
	const requested = {
		srtla_addr: "127.0.0.2",
		srtla_port: 6000,
		srt_streamid: "manual-stream",
	};

	const result = await updateConfig(requested);

	expect(result).toMatchObject({
		srtlaAddr: "127.0.0.2",
		srtlaPort: 6000,
		streamid: "manual-stream",
	});
	expect(getConfig()).toMatchObject({
		srtla_addr: "127.0.0.2",
		srtla_port: 6000,
		srt_streamid: "manual-stream",
	});
	expect(getConfig().relay_server).toBeUndefined();
	expect(getConfig().relay_account).toBeUndefined();
	expect(requested).toEqual({
		srtla_addr: "127.0.0.2",
		srtla_port: 6000,
		srt_streamid: "manual-stream",
	});
});

test("managed relay input clears persisted manual endpoint fields", async () => {
	const result = await updateConfig({
		relay_server: "managed",
		relay_account: "account",
	});

	expect(result).toMatchObject({
		srtlaAddr: "127.0.0.3",
		srtlaPort: 7000,
		streamid: "managed-stream",
	});
	expect(getConfig()).toMatchObject({
		relay_server: "managed",
		relay_account: "account",
	});
	expect(getConfig().srtla_addr).toBeUndefined();
	expect(getConfig().srtla_port).toBeUndefined();
	expect(getConfig().srt_streamid).toBeUndefined();
});

test("unrelated partial input preserves the saved managed destination", async () => {
	Object.assign(getConfig(), {
		relay_server: "managed",
		relay_account: "account",
		srtla_addr: undefined,
		srtla_port: undefined,
		srt_streamid: undefined,
	});

	const result = await updateConfig({ max_br: 5678 });

	expect(result).toMatchObject({
		srtlaAddr: "127.0.0.3",
		srtlaPort: 7000,
		streamid: "managed-stream",
	});
	expect(getConfig()).toMatchObject({
		max_br: 5678,
		relay_server: "managed",
		relay_account: "account",
	});
});

test("explicit stream id overrides a persisted managed account", async () => {
	Object.assign(getConfig(), {
		relay_server: "managed",
		relay_account: "account",
		srtla_addr: undefined,
		srtla_port: undefined,
		srt_streamid: undefined,
	});

	const result = await updateConfig({ srt_streamid: "override-stream" });

	expect(result.streamid).toBe("override-stream");
	expect(getConfig().relay_account).toBeUndefined();
	expect(getConfig().srt_streamid).toBe("override-stream");
});

test("schema projection excludes credential and unknown fields", () => {
	const effective = mergePersistedStartConfig(
		{
			...getConfig(),
			password_hash: "persisted-secret",
			remote_key: "persisted-token",
		},
		{ max_br: 5555, password_hash: "request-secret" },
	);

	expect(effective.max_br).toBe(5555);
	expect(effective).not.toHaveProperty("password_hash");
	expect(effective).not.toHaveProperty("remote_key");
});

test("an invalid effective persisted config still fails validation", async () => {
	getConfig().delay = undefined;
	let failure: unknown;

	try {
		await updateConfig({});
	} catch (error: unknown) {
		failure = error;
	}

	expect(failure).toBeInstanceOf(Error);
	if (!(failure instanceof Error))
		throw new Error("expected updateConfig to fail");
	expect(failure.message).toContain("Invalid audio delay");
});

test("the saved slot stays with its destination and goes with another one", async () => {
	getConfig().selected_ingest_endpoint = "slot";
	await updateConfig({ srtla_addr: "127.0.0.1", srtla_port: 5000 });
	expect(getConfig().selected_ingest_endpoint).toBe("slot");

	// Another slot on the saved address is for this Start alone.
	await updateConfig({ selected_ingest_endpoint: "other-slot" });
	expect(getConfig().selected_ingest_endpoint).toBe("slot");

	// A stream ID for this Start alone is never saved, so neither is the change.
	const once = await updateConfig({ relay_streamid_override: "one-off" });
	expect(once.streamid).toBe("one-off");
	expect(once.snapshot.selected_ingest_endpoint).toBeUndefined();
	expect(getConfig().selected_ingest_endpoint).toBe("slot");

	const other = await updateConfig({
		srtla_addr: "127.0.0.2",
		srtla_port: 5000,
		srt_streamid: "other-stream",
	});
	expect(other.snapshot.selected_ingest_endpoint).toBeUndefined();
	expect(getConfig().selected_ingest_endpoint).toBeUndefined();
});

test("a saved slot does not stop the destination from following its relay", async () => {
	Object.assign(getConfig(), {
		selected_ingest_endpoint: "slot",
		srtla_addr: "127.0.0.3",
		srtla_port: 7000,
		srt_streamid: "managed-stream",
	});
	await updateConfig({});
	expect(getConfig()).toMatchObject({
		selected_ingest_endpoint: "slot",
		relay_server: "managed",
		relay_account: "account",
	});
});

test("recovery goes back to the slot a Start named, not to the saved address", async () => {
	getConfig().selected_ingest_endpoint = "slot";
	let launched: Awaited<ReturnType<typeof updateConfig>> | undefined;
	await withStreamLaunchOwnership(
		{
			origin: "ui",
			attemptId: "other",
			generation: 1,
			cancelled: () => false,
			managed: {
				id: "other-slot",
				attemptId: "other",
				streamid: "other-slot-stream",
				endpoint: { host: "192.0.2.10", srtlaPort: 5010 },
				current: () => true,
			},
		},
		async () => {
			launched = await updateConfig({ selected_ingest_endpoint: "other-slot" });
		},
	);
	expect(launched?.snapshot).toMatchObject({
		selected_ingest_endpoint: "other-slot",
		srtla_addr: "192.0.2.10",
		srtla_port: 5010,
		srt_streamid: "other-slot-stream",
	});
	expect(getConfig()).toMatchObject({
		selected_ingest_endpoint: "slot",
		srtla_addr: "127.0.0.1",
		srt_streamid: "persisted-stream",
	});
});

/** A Start took its settings, then somebody saved `choice` while it waited. */
async function startsWhileSaving(
	requested: Parameters<typeof updateConfig>[0],
	choice: Partial<ReturnType<typeof getConfig>>,
) {
	const saved = structuredClone(getConfig());
	Object.assign(getConfig(), choice);
	return updateConfig(requested, undefined, { saved });
}
const ON_RELAY = {
	relay_server: "managed",
	relay_account: "account",
	srtla_addr: undefined,
	srtla_port: undefined,
	srt_streamid: undefined,
};
const BY_HAND = {
	relay_server: undefined,
	relay_account: undefined,
	srtla_addr: "127.0.0.4",
	srtla_port: 8000,
	srt_streamid: "newer-stream",
};
const destination = () => {
	const { relay_server, relay_account, selected_ingest_endpoint } = getConfig();
	const { srtla_addr, srtla_port, srt_streamid } = getConfig();
	return {
		...{ relay_server, relay_account, selected_ingest_endpoint },
		...{ srtla_addr, srtla_port, srt_streamid },
	};
};

test("a relay saved while a Start to an address waits is for the next one", async () => {
	expect(await startsWhileSaving({}, ON_RELAY)).toMatchObject({
		srtlaAddr: "127.0.0.1",
		streamid: "persisted-stream",
	});
	expect(destination()).toEqual({
		...ON_RELAY,
		selected_ingest_endpoint: undefined,
	});
});

test("an address saved while a Start to a relay waits is for the next one", async () => {
	Object.assign(getConfig(), ON_RELAY);

	expect(await startsWhileSaving({}, BY_HAND)).toMatchObject({
		srtlaAddr: "127.0.0.3",
		streamid: "managed-stream",
	});
	expect(destination()).toEqual({
		...BY_HAND,
		selected_ingest_endpoint: undefined,
	});
});

const TO_A_SLOT = {
	srtla_addr: "127.0.0.2",
	srtla_port: 6000,
	srt_streamid: "slot-stream",
	selected_ingest_endpoint: "slot-a",
};

test("an address saved while a Start to a platform slot waits does not get that slot", async () => {
	expect(await startsWhileSaving(TO_A_SLOT, BY_HAND)).toMatchObject({
		srtlaAddr: "127.0.0.2",
	});
	expect(destination()).toEqual({
		...BY_HAND,
		selected_ingest_endpoint: undefined,
	});
});

test("a platform slot saved while a Start waits keeps the address it was saved with", async () => {
	const before = destination();

	await startsWhileSaving(TO_A_SLOT, { selected_ingest_endpoint: "slot-b" });
	expect(destination()).toEqual({
		...before,
		selected_ingest_endpoint: "slot-b",
	});
});

test("a Start saves the destination it names when nobody saved another one", async () => {
	await startsWhileSaving(TO_A_SLOT, { max_br: 4000, bitrate_overlay: false });
	expect(getConfig()).toMatchObject({
		...TO_A_SLOT,
		max_br: 4000,
		bitrate_overlay: false,
	});
});
