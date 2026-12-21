import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SCHEMA_VERSION } from "@ceraui/cerastream";
import {
	initMockService,
	setStreamingState,
	shouldUseMocks,
	stopMockService,
} from "../mocks/mock-service.ts";
import {
	getMockActiveEncode,
	getMockEngineCapabilities,
	getMockEngineDevices,
	setMockEngineCapabilities,
} from "../mocks/providers/streaming.ts";
import { getConfig } from "../modules/config.ts";
import {
	clearCapabilitiesCache,
	getCapabilities,
	getLastCapabilities,
	getSupportedTransports,
	MINIMAL_SAFE_CAPABILITIES,
} from "../modules/streaming/capabilities.ts";
import { addClient, removeClient } from "../rpc/events.ts";
import type { AppWebSocket } from "../rpc/types.ts";

// A fake authed local client that records the raw frames it receives, so a
// broadcast can be asserted without a real socket (mirrors status-relay.test.ts).
function makeClient(sent: string[]): AppWebSocket {
	return {
		data: { isAuthenticated: true, lastActive: 0 },
		send: (msg: string) => {
			sent.push(msg);
		},
	} as unknown as AppWebSocket;
}

function capabilitiesBroadcasts(
	sent: string[],
): Array<Record<string, unknown>> {
	return sent
		.map((s) => JSON.parse(s) as Record<string, unknown>)
		.filter((m) => "capabilities" in m);
}

// The mock provider and the capability cache are process-wide singletons; reset
// both and the env between cases so scenarios are exercised deterministically
// regardless of test order.
const ENV_KEYS = ["MOCK_MODE", "MOCK_SCENARIO", "NODE_ENV"] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
	for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
});

afterEach(() => {
	stopMockService();
	clearCapabilitiesCache();
	for (const k of ENV_KEYS) {
		const v = savedEnv[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

function bootMockScenario(scenario: string): void {
	process.env.MOCK_MODE = "true";
	process.env.MOCK_SCENARIO = scenario;
	initMockService(scenario);
	clearCapabilitiesCache();
}

// Mirrors the boot injection at main.ts:133-137 exactly: the mock snapshot flows
// through the real getCapabilities() fallback ladder.
async function resolveLikeBoot() {
	return getCapabilities({
		fetchEngineCapabilities: async () => getMockEngineCapabilities(),
		fetchEngineDevices: async () => getMockEngineDevices(),
	});
}

describe("MOCK_SCENARIO=caps-full", () => {
	test("getCapabilities advertises audio_live_switch and the srt transport", async () => {
		bootMockScenario("caps-full");

		const result = await resolveLikeBoot();

		expect(result.engineUnavailable).toBe(false);
		expect(result.audio_live_switch).toBe(true);
		expect(getSupportedTransports()).toContain("srt");
		// the rich hardware profile flows through (not the TestPattern floor)
		expect(result.platform.supports_h265).toBe(true);
		expect(result.platform.hardware_accelerated).toBe(true);
		expect(result.encoders?.map((encoder) => encoder.codec)).toEqual([
			"h265",
			"h264",
		]);
		expect(
			result.sources.some((s) => s.id === "hdmi" && s.supports_audio),
		).toBe(true);
	});
});

describe("MOCK_SCENARIO=engine-starting", () => {
	test("a cold engine sets the engineStarting flag via the minimal floor", async () => {
		bootMockScenario("engine-starting");

		// the scenario drives the mock fetch to throw (engine not reachable yet)
		expect(() => getMockEngineCapabilities()).toThrow();

		const result = await resolveLikeBoot();

		expect(result.engineStarting).toBe(true);
		expect(result.engineUnavailable).toBe(true);
		// never empty: still the TestPattern-only safe floor
		expect(result.sources).toHaveLength(1);
		expect(result.sources[0]?.id).toBe("test");
	});
});

describe("MOCK_SCENARIO=engine-unavailable", () => {
	test("an unreachable engine sets engineUnavailable, serving the cached snapshot", async () => {
		bootMockScenario("engine-unavailable");

		// the scenario drives the mock fetch to throw (engine down)
		expect(() => getMockEngineCapabilities()).toThrow();

		// engine was reachable once this run → last-known-good is cached...
		await getCapabilities({
			fetchEngineCapabilities: async () => ({
				caps: structuredClone(MINIMAL_SAFE_CAPABILITIES),
				schemaVersion: SCHEMA_VERSION,
			}),
			fetchEngineDevices: async () => ({ devices: [] }),
		});
		// ...then it drops: the scenario fetch throws and the cache is served.
		const result = await resolveLikeBoot();

		expect(result.engineUnavailable).toBe(true);
		// served from cache, NOT the cold minimal floor — distinct from engine-starting.
		expect(result.engineStarting).toBeUndefined();
	});
});

describe("MOCK_SCENARIO=multi-modem-wifi (dev default)", () => {
	test("the default scenario resolves the FULL engine profile, not the floor", async () => {
		bootMockScenario("multi-modem-wifi");

		const snapshot = getMockEngineCapabilities();
		expect(snapshot.caps.encoder.codecs).toEqual(["H264", "H265"]);
		expect(snapshot.caps.encoders?.map((encoder) => encoder.codec)).toEqual([
			"h265",
			"h264",
		]);
		expect(snapshot.caps.platform.hardware_accelerated).toBe(true);
		expect(snapshot.caps.platform.supports_h265).toBe(true);

		const result = await resolveLikeBoot();
		expect(result.platform.supports_h265).toBe(true);
		expect(result.platform.hardware_accelerated).toBe(true);
		expect(
			result.sources.some((s) => s.id === "hdmi" && s.supports_audio),
		).toBe(true);
	});
});

describe("MOCK_SCENARIO=streaming-active", () => {
	test("resolves the full profile and reports a resolved active_encode", async () => {
		bootMockScenario("streaming-active");

		const snapshot = getMockEngineCapabilities();
		expect(snapshot.caps.encoder.codecs).toEqual(["H264", "H265"]);
		expect(snapshot.caps.platform.hardware_accelerated).toBe(true);

		const encode = getMockActiveEncode();
		expect(encode).toEqual({
			codec: "h265",
			route_reason: "not-compressed",
			resolution: "1920x1080",
			framerate: 30,
			active_input: "hdmi",
		});
	});
});

// The mock engine reports the shape a stream actually runs, as the engine does,
// on every source: a saved vertical runs upright alone, widescreen beside two
// cameras, and an engine without the token reports no shape at all. A network
// input keeps the codec it arrived in and its route.
const PIP = { layout: "pip-top-right", secondary_input_id: "hdmi" } as const;
const NETWORK_INPUT_CODEC = { rtmp: "h264", srt: "h265" } as const;

describe("the mock engine reports the picture shape that runs on every source", () => {
	for (const source of [undefined, "hdmi", "rtmp", "srt"] as const) {
		const kept =
			source === "rtmp" || source === "srt"
				? {
						active_input: source,
						input_codec: NETWORK_INPUT_CODEC[source],
						route_reason: "adaptive-active",
					}
				: {};
		for (const [scenario, composition, expected] of [
			[
				"caps-full",
				undefined,
				{
					...kept,
					picture_shape: "vertical",
					resolution: "1080x1920",
					tier: "1080p",
				},
			],
			[
				"caps-full",
				PIP,
				{
					...kept,
					picture_shape: "widescreen",
					resolution: "1920x1080",
					tier: "1080p",
				},
			],
			["streaming-active", undefined, { ...kept, resolution: "1920x1080" }],
			["streaming-active", PIP, { ...kept, resolution: "1920x1080" }],
		] as const) {
			test(`${scenario}, ${source ?? "default"} source: a saved vertical ${composition ? "beside two cameras" : "alone"}`, async () => {
				bootMockScenario(scenario);
				await resolveLikeBoot();
				const config = getConfig();
				const saved = {
					source: config.source,
					picture_shape: config.picture_shape,
					composition: config.composition,
				};
				Object.assign(config, {
					source,
					picture_shape: "vertical",
					composition,
				});
				setStreamingState(true);
				try {
					const encode = getMockActiveEncode();
					expect(encode).toMatchObject(expected);
					if (!("picture_shape" in expected))
						expect(encode).not.toHaveProperty("picture_shape");
				} finally {
					setStreamingState(false);
					Object.assign(config, saved);
				}
			});
		}
	}
});

describe("setMockEngineCapabilities (TEST-ONLY seam)", () => {
	test("rebroadcasts capabilities with the overridden flag in idle state", async () => {
		bootMockScenario("multi-modem-wifi");
		// seed a baseline live snapshot so the seam re-resolves from a known state
		await resolveLikeBoot();

		const sent: string[] = [];
		const client = makeClient(sent);
		addClient(client);
		try {
			await setMockEngineCapabilities({ schemaVersionMismatch: true });
		} finally {
			removeClient(client);
		}

		const caps = capabilitiesBroadcasts(sent);
		expect(caps.length).toBeGreaterThan(0);
		const last = caps[caps.length - 1]?.capabilities as Record<string, unknown>;
		expect(last.schemaVersionMismatch).toBe(true);
		// the re-resolved last-known snapshot carries the flag too
		expect(getLastCapabilities()?.schemaVersionMismatch).toBe(true);
	});

	test("drives both pipewire-capture feature arms with an addressable audio node", async () => {
		bootMockScenario("bt-mic-paired");

		await setMockEngineCapabilities({
			features: ["pipewire-capture"],
			pipewireBluetoothNode: {
				deviceAddress: "AA:BB:CC:11:22:33",
				nodeName: "bluez_input.AA_BB_CC_11_22_33.0",
				displayName: "Jabra Talk 45",
			},
		});

		expect(getLastCapabilities()?.features).toEqual(["pipewire-capture"]);
		const expectedNode = {
			input_id: "bluez_input.AA_BB_CC_11_22_33.0",
			device_path: "bluez_input.AA_BB_CC_11_22_33.0",
			display_name: "Jabra Talk 45",
			media_class: "audio" as const,
			device_address: "AA:BB:CC:11:22:33",
		};
		expect(getMockEngineDevices().devices).toContainEqual(expectedNode);

		await setMockEngineCapabilities({
			features: [],
			pipewireBluetoothNode: null,
		});

		expect(getLastCapabilities()?.features).toEqual([]);
		expect(
			getMockEngineDevices().devices.some((device) =>
				Object.hasOwn(device, "device_address"),
			),
		).toBe(false);
	});
});

describe("production isolation (shouldUseMocks() === false)", () => {
	test("the seam is a no-op and the real default fetch path is left untouched", async () => {
		// Force mocks OFF regardless of the ambient env.
		stopMockService();
		delete process.env.MOCK_MODE;
		process.env.NODE_ENV = "production";

		expect(shouldUseMocks()).toBe(false);

		const sent: string[] = [];
		const client = makeClient(sent);
		addClient(client);
		try {
			await setMockEngineCapabilities({ schemaVersionMismatch: true });
		} finally {
			removeClient(client);
		}
		// no capabilities frame was broadcast — the seam returned immediately.
		expect(capabilitiesBroadcasts(sent)).toHaveLength(0);

		// The boot injection (main.ts:133-137) selects the REAL default fetcher
		// when mocks are off — getMockEngineCapabilities is never wired in, so the
		// production defaultFetchEngineCapabilities path is untouched.
		const bootOverrides = shouldUseMocks()
			? { fetchEngineCapabilities: async () => getMockEngineCapabilities() }
			: {};
		expect(bootOverrides).toEqual({});
	});
});
/// <reference lib="es2022" />
