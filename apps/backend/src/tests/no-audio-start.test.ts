/**
 * A Start uses the audio configuration carried by the Start request; saves made
 * while it is in flight apply to the next Start only.
 *
 * A Start waits on several things between the operator's press and the engine
 * request. These tests hold each of them on the real route (the Start RPC, the
 * production orchestrator, session, updateConfig, startStream and the real engine
 * adapter over a fake client) and save another audio choice meanwhile.
 */
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	jest,
	onTestFinished,
	spyOn,
	test,
} from "bun:test";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	EventParams,
	GetCapabilitiesResult,
	ReloadConfigParams,
	SetAudioMixParams,
	StartParams,
} from "@ceraui/cerastream";
import {
	ATTEMPT_SCOPED_START_FEATURE,
	type CerastreamClient,
	CerastreamConnectionError,
	CerastreamRpcError,
	connect,
	LIFECYCLE_AUTHORITY_FEATURE,
	type ListDevicesResult,
	SCHEMA_VERSION,
	STATUS_SNAPSHOT_FEATURE,
} from "@ceraui/cerastream";
import {
	type CaptureStreamSource,
	COMPOSITION_FEATURE,
} from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import {
	getConfig,
	getConfigFilePath,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import * as remoteRelays from "../modules/remote/remote-relays.ts";
import { configPatchOp } from "../modules/remote-control/self-fencing-config.ts";
import {
	handleSetProfile,
	resetSetProfile,
} from "../modules/remote-control/set-profile.ts";
import { wireSetProfile } from "../modules/remote-control/set-profile-wiring.ts";
import { setup } from "../modules/setup.ts";
import {
	defaultArmedStreamMarkerDeps,
	pinLaunchedAudio,
	readArmedStreamMarker,
} from "../modules/streaming/armed-stream-marker.ts";
import * as audio from "../modules/streaming/audio.ts";
import * as autoAudio from "../modules/streaming/auto-audio.ts";
import * as bindMapSpawn from "../modules/streaming/bind-map-spawn.ts";
import {
	bluetoothAudioSourceId,
	isBluetoothAudioSourceId,
	resetBluetoothAudioForTest,
	setBluetoothAudioDepsForTest,
} from "../modules/streaming/bluetooth-audio.ts";
import { clearCapabilitiesCache } from "../modules/streaming/capabilities.ts";
import {
	CerastreamBackend,
	cerastreamBackend,
} from "../modules/streaming/cerastream-backend.ts";
import {
	commitStagedConfigChange,
	reconcileInflightConfigChange,
} from "../modules/streaming/config-change-persistence.ts";
import * as stagingModule from "../modules/streaming/config-change-staging.ts";
import {
	defaultStagingDeps,
	readInflightMarker,
	releaseStagedConfigChange,
	type StagedConfigFields,
	stageConfigChange,
} from "../modules/streaming/config-change-staging.ts";
import {
	initPipelines,
	type Pipeline,
} from "../modules/streaming/pipelines.ts";
import { setPreviewEncodeReplayTransport } from "../modules/streaming/preview-encode-replay.ts";
import * as sourceDiscovery from "../modules/streaming/sources.ts";
import {
	getEngineDeviceCache,
	refreshEngineDeviceCache,
	refreshSourcesForHotplug,
	resetEngineDeviceCache,
	setEngineAudioChangeHandler,
	tryRefreshEngineDeviceCache,
} from "../modules/streaming/sources.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import { acceptStartAudio } from "../modules/streaming/start-audio.ts";
import {
	armStreamRestoration,
	captureArmedStreamConfig,
	runStreamRestoration,
} from "../modules/streaming/stream-restoration.ts";
import {
	changeStreamSessionConfig,
	noteStreamSessionEngineStatus,
	reconcileStreamSession,
	retireLostStreamSession,
} from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { autoStartStream } from "../modules/streaming/streamloop/autostart.ts";
import type { StreamingProcess } from "../modules/streaming/streamloop/process-runner.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import {
	setStartStreamDepsForTest,
	startStream,
} from "../modules/streaming/streamloop/start-stream.ts";
import * as notifications from "../modules/ui/notifications.ts";
import { sendStatus } from "../modules/ui/status.ts";
import * as websocketServer from "../modules/ui/websocket-server.ts";
import { broadcastConfig } from "../rpc/config-broadcast.ts";
import { addClient, removeClient } from "../rpc/events.ts";
import { setAudioMixProcedure } from "../rpc/procedures/audio-mix.procedure.ts";
import {
	buildInitialStatus,
	getStatusProcedure,
} from "../rpc/procedures/status.procedure.ts";
import {
	applySwitchInputFollow,
	getConfigProcedure,
	reloadAudioDelayProcedure,
	setConfigProcedure,
	setStreamingProcedureDepsForTest,
	streamingStartProcedure,
	streamingStopProcedure,
	switchAudioProcedure,
} from "../rpc/procedures/streaming.procedure.ts";
import {
	INSTANCE_A,
	STREAM_X,
	STREAM_Y,
} from "./helpers/authority-engine-peer.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";
import { scopedStartPeer } from "./helpers/scoped-start-peer.ts";
import { evidenceHarness } from "./helpers/stream-engine-evidence.ts";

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
	audio_mix: {
		max_inputs: 4,
		max_tracks: 4,
		gain_db_min: -60,
		gain_db_max: 12,
		delay_ms_max: 2000,
	},
};
const entry = (id: string, tracks: number[]) => ({
	id,
	tracks,
	gain_db: 0,
	mute: false,
	delay_ms: 0,
});
const savedMix = [entry("Primary", [1]), entry("Second", [2])];
const mixOnTheWire = [
	{ ...entry("", [1]), input_id: "hw:CARD=primary" },
	{ ...entry("", [2]), input_id: "hw:CARD=second" },
].map(({ id: _id, ...input }) => input);

const TEST_PIPELINE = {
	source: "test",
	name: "Test",
	hardware: "rk3588",
	description: "test",
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	audio_kind: "selectable",
} satisfies Pipeline;

let directory: string;
let previousPath: string;
let previousConfig: ReturnType<typeof getConfig>;
let previousIps: string | undefined;
const env = { ...process.env };
let engine: ReturnType<typeof evidenceHarness>;
let probe: { mock: { calls: unknown[][] } };
let gate: ReturnType<typeof Promise.withResolvers<void>>;
let reached: ReturnType<typeof Promise.withResolvers<void>>;

const hold = async () => {
	reached.resolve();
	await gate.promise;
};
const GATES: Record<string, () => void> = {
	"update admission": () => {
		spyOn(streamSessionProductionDeps, "admitUpdate").mockImplementation(
			async () => {
				await hold();
				return { allowed: true };
			},
		);
	},
	"relay address lookup": () => {
		spyOn(srtla, "resolveSrtla").mockImplementation(async (addr) => {
			await hold();
			return addr;
		});
	},
	"bond preparation": () => {
		spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementation(
			async () => {
				await hold();
				return published();
			},
		);
	},
	"preview replay": () => {
		getConfig().previewEncode = "software";
		setPreviewEncodeReplayTransport(hold);
	},
};

const published = () => ({
	ok: true as const,
	generation: 1,
	changed: true,
	sidecarPath: join(directory, "ips.bindmap.json"),
});

beforeEach(async () => {
	delete process.env.MOCK_MODE;
	process.env.NODE_ENV = "test";
	directory = await mkdtemp(join(tmpdir(), "no-audio-start-"));
	process.env.CERALIVE_STREAMING_MARKER = join(directory, "streaming");
	previousPath = getConfigFilePath();
	previousConfig = structuredClone(getConfig());
	previousIps = setup.ips_file;
	setup.ips_file = join(directory, "ips");
	await Bun.write(setup.ips_file, "192.0.2.2\n");
	setConfigFilePath(join(directory, "config.json"));
	for (const key of Object.keys(getConfig()))
		Reflect.deleteProperty(getConfig(), key);
	Object.assign(getConfig(), {
		pipeline: "test",
		asrc: "No audio",
		audio_inputs: structuredClone(savedMix),
		delay: 0,
		max_br: 8000,
		srt_latency: 2000,
		bitrate_overlay: false,
		relay_protocol: "srtla",
		srtla_addr: "127.0.0.1",
		srtla_port: 5000,
		srt_streamid: "no-audio",
	});
	saveConfig();
	audio.setMockAudioDevicesProvider(() => ({
		Primary: "hw:CARD=primary",
		Second: "hw:CARD=second",
		Third: "hw:CARD=third",
	}));
	updateStatus(false);
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => ({
			caps: CAPS,
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
	gate = Promise.withResolvers<void>();
	reached = Promise.withResolvers<void>();
	engine = evidenceHarness(false, { schemaVersion: "0.24.0" });
	spyOn(cerastreamBackend, "getAudioOffActive").mockImplementation(() =>
		engine.backend.getAudioOffActive(),
	);
	setStartStreamDepsForTest({
		getStreamingBackend: () => engine.backend,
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
	spyOn(streamSessionProductionDeps, "queryRuntime").mockImplementation(
		async () => "idle",
	);
	spyOn(streamSessionProductionDeps, "stopRuntime").mockImplementation(
		async () => engine.backend.confirmStop(),
	);
	spyOn(streamSessionProductionDeps, "onStreamArmed").mockImplementation(
		() => {},
	);
	spyOn(streamSessionProductionDeps, "onStreamCommitted").mockImplementation(
		() => {},
	);
	probe = spyOn(audio, "asrcProbe").mockImplementation(async (asrc) => asrc);
	spyOn(srtla, "resolveSrtla").mockImplementation(async (addr) => addr);
	spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementation(async () =>
		published(),
	);
});

afterEach(async () => {
	gate.resolve();
	await stop();
	jest.restoreAllMocks();
	setStartStreamDepsForTest(null);
	setPreviewEncodeReplayTransport(null);
	engine.dispose();
	audio.setMockAudioDevicesProvider(undefined);
	clearCapabilitiesCache();
	for (const key of Object.keys(getConfig()))
		Reflect.deleteProperty(getConfig(), key);
	Object.assign(getConfig(), previousConfig);
	setConfigFilePath(previousPath);
	setup.ips_file = previousIps;
	for (const key of ["NODE_ENV", "MOCK_MODE", "CERALIVE_STREAMING_MARKER"]) {
		if (env[key] === undefined) delete process.env[key];
		else process.env[key] = env[key];
	}
	await rm(directory, { recursive: true, force: true });
});

const start = (input = {}) =>
	call(streamingStartProcedure, input, { context: makeRpcContext() });
const pick = (asrc: string) =>
	call(
		setConfigProcedure,
		{ asrc, audio_pick: true },
		{ context: makeRpcContext() },
	);
async function stop() {
	noteStreamSessionEngineStatus({
		type: "status",
		seq: 1,
		state: "idle",
		streaming: false,
	});
	await call(streamingStopProcedure, undefined, { context: makeRpcContext() });
	updateStatus(false);
}
const launchedAudio = () => engine.startRequests.map(({ audio }) => audio);
const disk = () => Bun.file(getConfigFilePath()).json();

test.each(Object.keys(GATES))(
	"a microphone picked during %s leaves the accepted No audio Start without audio, and the next Start uses the pick",
	async (stage) => {
		GATES[stage]?.();
		const started = start();
		await reached.promise;
		expect(launchedAudio()).toEqual([]);
		expect(await pick("Primary")).toMatchObject({ success: true });
		gate.resolve();
		expect(await started).toMatchObject({ success: true });
		expect(launchedAudio()).toEqual([{ mode: "none", delay_ms: 0 }]);
		expect(probe.mock.calls).toEqual([]);
		expect(await disk()).toMatchObject({
			asrc: "Primary",
			audio_inputs: savedMix,
		});

		await stop();
		expect(await start()).toMatchObject({ success: true });
		expect(launchedAudio()[1]).toEqual({
			mode: "default",
			inputs: mixOnTheWire,
			delay_ms: 0,
		});
	},
);

// The Live screen's Start carries every saved stream field, `asrc` included.
const uiStart = (asrc: string, extra = {}) =>
	start({
		pipeline: "test",
		delay: 0,
		max_br: 8000,
		srt_latency: 2000,
		bitrate_overlay: false,
		relay_protocol: "srtla",
		srtla_addr: "127.0.0.1",
		srtla_port: 5000,
		srt_streamid: "no-audio",
		asrc,
		...extra,
	});

const managedRelayStart = {
	relay_server: "ceralive:managed",
	relay_account: "ceralive:account",
	relay_streamid_override: "operator-override",
};
const startManagedRelay = (selection = managedRelayStart) =>
	start({ asrc: "No audio", ...selection });
const managedRelays = {
	servers: {
		managed: {
			type: "srtla",
			name: "Managed relay",
			addr: "127.0.0.1",
			port: 5000,
		},
	},
	accounts: {
		account: { name: "Managed account", ingest_key: "managed-stream" },
	},
} as const;

test("Start refuses a disabled managed account before launching the engine", async () => {
	const cwd = process.cwd();
	process.chdir(directory);
	try {
		remoteRelays.updateCachedRelays({
			...managedRelays,
			accounts: {
				account: { ...managedRelays.accounts.account, disabled: true },
			},
		});
		expect(await startManagedRelay()).toMatchObject({
			success: false,
			failure: { class: "start_invalid", phase: "params" },
		});
		expect(engine.startRequests).toEqual([]);
	} finally {
		remoteRelays.clearCachedRelays();
		process.chdir(cwd);
	}
});

test.each(["owner change", "disabled account", "key rotation"] as const)(
	"Start cannot save or launch a retired relay selection after held DNS: %s",
	async (change) => {
		const cwd = process.cwd();
		process.chdir(directory);
		try {
			const accounts = {
				account: managedRelays.accounts.account,
				"tenant:account": { name: "Tenant account", ingest_key: "tenant-key" },
			};
			remoteRelays.updateCachedRelays({ ...managedRelays, accounts });
			GATES["relay address lookup"]?.();
			const started = startManagedRelay({
				...managedRelayStart,
				relay_account: "custom:tenant:account",
				relay_streamid_override:
					change === "key rotation"
						? ""
						: managedRelayStart.relay_streamid_override,
			});
			await reached.promise;
			try {
				if (change === "owner change") {
					const rotation = configPatchOp("device.remoteKeyChange");
					await rotation.apply({ remote_key: "replacement" });
					rotation.commit?.();
				} else {
					remoteRelays.updateCachedRelays({
						...managedRelays,
						accounts: {
							...accounts,
							"tenant:account":
								change === "key rotation"
									? {
											...accounts["tenant:account"],
											ingest_key: "new-tenant-key",
										}
									: { ...accounts["tenant:account"], disabled: true },
						},
					});
				}
			} finally {
				gate.resolve();
			}
			expect(await started).toMatchObject({
				success: false,
				failure: { class: "start_invalid", phase: "params" },
			});
			expect(engine.startRequests).toEqual([]);
			expect(await disk()).not.toHaveProperty("relay_server");
		} finally {
			remoteRelays.clearCachedRelays();
			process.chdir(cwd);
		}
	},
);

// The last of each is a save that repeats the pick that was already saved.
const ORDERINGS = Object.keys(GATES).flatMap((stage) =>
	(["Second", "Primary", "No audio"] as const).map(
		(saved) => [stage, saved] as const,
	),
);

test.each(ORDERINGS)(
	"No audio saved during %s (%s saved before) leaves the microphone Start as pressed, stays saved and starts next time",
	async (stage, saved) => {
		getConfig().asrc = saved;
		saveConfig();
		GATES[stage]?.();
		const started = uiStart("Primary");
		await reached.promise;
		expect(await pick("No audio")).toMatchObject({ success: true });
		gate.resolve();
		const result = await started;
		expect(result).toMatchObject({ success: true });
		expect(launchedAudio()).toEqual([
			{ mode: "default", inputs: mixOnTheWire, delay_ms: 0 },
		]);
		expect(await disk()).toMatchObject({
			asrc: "No audio",
			audio_inputs: savedMix,
		});

		await stop();
		expect(await start()).toMatchObject({ success: true });
		expect(launchedAudio()[1]).toEqual({ mode: "none", delay_ms: 0 });
		expect(result.applied?.asrc).toBe("Primary");
	},
);

test.each(ORDERINGS)(
	"a microphone saved during %s (%s saved before) survives an older No audio Start payload, which stays silent",
	async (stage, saved) => {
		getConfig().asrc = saved;
		saveConfig();
		GATES[stage]?.();
		const started = uiStart("No audio");
		await reached.promise;
		expect(await pick("Primary")).toMatchObject({ success: true });
		gate.resolve();
		const result = await started;
		expect(result).toMatchObject({ success: true });
		expect(launchedAudio()).toEqual([{ mode: "none", delay_ms: 0 }]);
		expect(await disk()).toMatchObject({ asrc: "Primary" });

		await stop();
		expect(await start()).toMatchObject({ success: true });
		expect(launchedAudio()[1]).toEqual({
			mode: "default",
			inputs: mixOnTheWire,
			delay_ms: 0,
		});
		expect(result.applied?.asrc).toBe("No audio");
	},
);

test("without a newer save the Start payload's own pick is still saved and launched", async () => {
	getConfig().asrc = "Second";
	saveConfig();
	expect(await uiStart("No audio")).toMatchObject({
		success: true,
		applied: { asrc: "No audio" },
	});
	expect(launchedAudio()).toEqual([{ mode: "none", delay_ms: 0 }]);
	expect(await disk()).toMatchObject({ asrc: "No audio" });
});

test("a Start pressed with a microphone that is unplugged meanwhile is refused, and No audio saved since stays saved", async () => {
	getConfig().asrc = "Second";
	saveConfig();
	GATES["update admission"]?.();
	const started = uiStart("Primary");
	await reached.promise;
	await pick("No audio");
	audio.setMockAudioDevicesProvider(() => ({ Second: "hw:CARD=second" }));
	gate.resolve();
	expect(await started).toMatchObject({
		success: false,
		error: "start_invalid",
		failure: { class: "start_invalid", phase: "params", retriable: false },
	});
	expect(launchedAudio()).toEqual([]);
	expect(await disk()).toMatchObject({ asrc: "No audio" });
});

test("a Start pressed with no pick saved is refused although a microphone is saved meanwhile", async () => {
	delete getConfig().asrc;
	saveConfig();
	GATES["update admission"]?.();
	const started = start();
	await reached.promise;
	await pick("Primary");
	gate.resolve();
	expect(await started).toMatchObject({
		success: false,
		failure: { class: "start_invalid", phase: "params" },
	});
	expect(launchedAudio()).toEqual([]);
	expect(await disk()).toMatchObject({ asrc: "Primary" });
});

test("a missing microphone pressed with no pick saved is refused although it is saved meanwhile", async () => {
	delete getConfig().asrc;
	saveConfig();
	GATES["update admission"]?.();
	const started = uiStart("Gone");
	await reached.promise;
	expect(
		await call(
			setConfigProcedure,
			{ asrc: "Gone" },
			{ context: makeRpcContext() },
		),
	).toMatchObject({ success: true });
	gate.resolve();
	expect(await started).toMatchObject({
		success: false,
		failure: { class: "start_invalid", phase: "params" },
	});
	expect(launchedAudio()).toEqual([]);
	expect(await disk()).toMatchObject({ asrc: "Gone" });
});

test("a saved microphone that is missing at the press is still waited for after another pick is saved", async () => {
	getConfig().asrc = "Gone";
	getConfig().audio_inputs = undefined;
	saveConfig();
	GATES["update admission"]?.();
	const started = start();
	await reached.promise;
	await pick("Primary");
	gate.resolve();
	expect(await started).toMatchObject({ success: true });
	expect(probe.mock.calls).toEqual([["Gone"]]);
	expect(await disk()).toMatchObject({ asrc: "Primary" });
});

const newerMix = [entry("Primary", [1]), entry("Second", [1])];
const context = () => ({ context: makeRpcContext() });

test("a Start requesting a cleared mix does not fall back to the saved mix", async () => {
	getConfig().asrc = "Primary";
	saveConfig();

	expect(await uiStart("Primary", { audio_inputs: null })).toMatchObject({
		success: true,
	});
	expect(launchedAudio()).toEqual([device("Primary")]);
	expect(await disk()).not.toHaveProperty("audio_inputs");
});

test.each(["settings", "membership", "level"] as const)(
	"a %s clear reaches the other tab without changing the already admitted mix",
	async (writer) => {
		getConfig().asrc = "Primary";
		getConfig().audio_inputs =
			writer === "level"
				? [{ ...entry("Primary", [1]), mute: true }]
				: structuredClone(newerMix);
		const sent: string[] = [];
		const { ws: tab } = makeRpcContext(sent);
		addClient(tab);
		try {
			broadcastConfig(getConfig());
			expect(JSON.parse(sent.splice(0)[0] ?? "{}").config.audio_inputs).toEqual(
				getConfig().audio_inputs,
			);
			GATES["update admission"]?.();
			const started = uiStart("Primary", { audio_inputs: savedMix });
			await reached.promise;
			try {
				const result =
					writer === "settings"
						? await call(setConfigProcedure, { audio_inputs: null }, context())
						: await call(
								setAudioMixProcedure,
								writer === "membership"
									? { id: "Second", include: false }
									: { id: "Primary", mute: false },
								context(),
							);
				expect(result.success).toBe(true);
				const [config, clear, ...rest] = sent
					.map((frame) => JSON.parse(frame))
					.filter((frame) => "config" in frame || "config_clear" in frame);
				expect(config?.config).not.toHaveProperty("audio_inputs");
				expect(clear?.config_clear).toEqual({ keys: ["audio_inputs"] });
				expect(rest).toEqual([]);
			} finally {
				gate.resolve();
				expect(await started).toMatchObject({ success: true });
			}
			expect(launchedAudio()).toEqual([
				{ mode: "default", inputs: mixOnTheWire, delay_ms: 0 },
			]);
			expect(await disk()).not.toHaveProperty("audio_inputs");
			await stop();
			expect(await start()).toMatchObject({ success: true });
			expect(launchedAudio()[1]).toEqual(device("Primary"));
		} finally {
			removeClient(tab);
		}
	},
);

test.each([
	[
		"a saved mix",
		() => call(setConfigProcedure, { audio_inputs: newerMix }, context()),
		newerMix,
	],
	[
		"the mix cleared again",
		() => call(setConfigProcedure, { audio_inputs: null }, context()),
		undefined,
	],
	[
		"a membership edit",
		() => call(setAudioMixProcedure, { id: "Third", include: true }, context()),
		[...savedMix, entry("Third", [1])],
	],
	[
		"a level edit",
		() => call(setAudioMixProcedure, { id: "Second", gain_db: -6 }, context()),
		[savedMix[0], { ...entry("Second", [2]), gain_db: -6 }],
	],
] as const)(
	"%s saved during update admission survives an older mix in the Start payload",
	async (name, save, expected) => {
		getConfig().asrc = "Primary";
		if (name === "the mix cleared again") getConfig().audio_inputs = undefined;
		saveConfig();
		GATES["update admission"]?.();
		const started = uiStart("Primary", {
			audio_inputs: [entry("Primary", [1]), entry("Third", [2])],
		});
		await reached.promise;
		expect(await save()).toMatchObject({ success: true });
		gate.resolve();
		expect(await started).toMatchObject({ success: true });
		expect((await disk()).audio_inputs).toEqual(expected);
	},
);

test("a pick saved during update admission replaces the Start's pick and not its mix", async () => {
	getConfig().asrc = "Primary";
	saveConfig();
	GATES["update admission"]?.();
	const own = [entry("Primary", [1]), entry("Third", [2])];
	const started = uiStart("Primary", { audio_inputs: own });
	await reached.promise;
	await pick("No audio");
	gate.resolve();
	expect(await started).toMatchObject({ success: true });
	expect(await disk()).toMatchObject({ asrc: "No audio", audio_inputs: own });
});

test("a card that re-enumerated during update admission keeps its migrated pick", async () => {
	getConfig().asrc = "Second";
	saveConfig();
	GATES["update admission"]?.();
	const started = uiStart("Second");
	await reached.promise;
	expect(
		audio.reconcileConfiguredAudioIdentity(
			new Map([["Primary", { stable_id: "mic" }]]) as never,
			{ Primary: "hw:CARD=primary" },
			new Map([["Second", "mic"]]),
		),
	).toBe(true);
	gate.resolve();
	expect(await started).toMatchObject({ success: true });
	expect(await disk()).toMatchObject({ asrc: "Primary" });
});

test("a card that re-enumerated during update admission does not undo the payload's own No audio", async () => {
	getConfig().asrc = "Second";
	saveConfig();
	GATES["update admission"]?.();
	const started = uiStart("No audio");
	await reached.promise;
	audio.reconcileConfiguredAudioIdentity(
		new Map([["Primary", { stable_id: "mic" }]]) as never,
		{ Primary: "hw:CARD=primary" },
		new Map([["Second", "mic"]]),
	);
	gate.resolve();
	expect(await started).toMatchObject({ success: true });
	expect(launchedAudio()).toEqual([{ mode: "none", delay_ms: 0 }]);
	expect(await disk()).toMatchObject({ asrc: "No audio" });
});

const offActive = async () => ({
	snapshot: buildInitialStatus().status.audio_off_active,
	pulled: (await call(getStatusProcedure, undefined, context()))
		.audio_off_active,
});
const offOnConnect = () => {
	const send = jest.fn((_frame: string) => {});
	sendStatus({ send } as never);
	return send.mock.calls
		.map(([frame]) => JSON.parse(frame).status)
		.find((status) => status?.is_streaming !== undefined)?.audio_off_active;
};

test("the running stream says it is silent whatever is saved, and Stop withdraws it", async () => {
	const frames = spyOn(websocketServer, "broadcastMsg");
	const sent = () =>
		frames.mock.calls
			.filter(([type]) => type === "status")
			.map(([, body]) => body as Record<string, unknown>)
			.filter((body) => "audio_off_active" in body)
			.map(({ is_streaming, audio_off_active }) => [
				is_streaming,
				audio_off_active,
			]);
	expect(await offActive()).toEqual({ snapshot: false, pulled: false });
	GATES["preview replay"]?.();
	const started = start();
	await reached.promise;
	await pick("Primary");
	gate.resolve();
	expect(await started).toMatchObject({ success: true });
	expect(getConfig().asrc).toBe("Primary");
	expect(await offActive()).toEqual({ snapshot: true, pulled: true });
	expect(offOnConnect()).toBe(true);
	expect(sent().at(-1)).toEqual([true, true]);

	await stop();
	expect(await offActive()).toEqual({ snapshot: false, pulled: false });
	expect(sent().at(-1)).toEqual([false, false]);

	expect(await start()).toMatchObject({ success: true });
	expect(await offActive()).toEqual({ snapshot: false, pulled: false });
	await pick("No audio");
	expect(await offActive()).toEqual({ snapshot: false, pulled: false });
});

test("a stream adopted after Stop carries no claim left over from the stream before it", async () => {
	expect(await start()).toMatchObject({ success: true });
	expect((await offActive()).snapshot).toBe(true);
	await stop();
	updateStatus(true);
	expect(await offActive()).toEqual({ snapshot: undefined, pulled: undefined });
});

test("autostart keeps the No audio it was accepted with", async () => {
	spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.2"]);
	GATES["relay address lookup"]?.();
	const started = autoStartStream();
	await reached.promise;
	await pick("Primary");
	gate.resolve();
	await started;
	expect(launchedAudio()).toEqual([{ mode: "none", delay_ms: 0 }]);
	expect(await disk()).toMatchObject({ asrc: "Primary" });
});

test("a Start that itself asks for No audio keeps it when the saved pick is a microphone", async () => {
	getConfig().asrc = "Primary";
	saveConfig();
	GATES["preview replay"]?.();
	const started = start({ asrc: "No audio" });
	await reached.promise;
	await pick("Primary");
	gate.resolve();
	expect(await started).toMatchObject({ success: true });
	expect(launchedAudio()).toEqual([{ mode: "none", delay_ms: 0 }]);
});

test.each(Object.keys(GATES))(
	"No audio picked during %s of a microphone Start counts for the next Start",
	async (stage) => {
		getConfig().asrc = "Primary";
		saveConfig();
		GATES[stage]?.();
		const started = start();
		await reached.promise;
		await pick("No audio");
		gate.resolve();
		expect(await started).toMatchObject({ success: true });
		expect(launchedAudio()).toEqual([
			{ mode: "default", inputs: mixOnTheWire, delay_ms: 0 },
		]);
		expect(await disk()).toMatchObject({ asrc: "No audio" });
	},
);

test("a pick outside the mix saved during the relay address lookup keeps its mix too", async () => {
	GATES["relay address lookup"]?.();
	const started = start();
	await reached.promise;
	await pick("Third");
	gate.resolve();
	await started;
	expect(launchedAudio()).toEqual([{ mode: "none", delay_ms: 0 }]);
	expect(await disk()).toMatchObject({
		asrc: "Third",
		audio_inputs: [entry("Third", [1]), ...savedMix],
	});
});

test("the running No audio stream is what an engine restart restores, not the later pick", async () => {
	GATES["preview replay"]?.();
	const started = start();
	await reached.promise;
	await pick("Primary");
	gate.resolve();
	await started;
	expect(getConfig().asrc).toBe("Primary");
	expect(captureArmedStreamConfig().asrc).toBe("No audio");

	await stop();
	await start();
	expect(captureArmedStreamConfig().asrc).toBe("Primary");
});

const HDMI: CaptureStreamSource = {
	origin: "capture",
	id: "hdmi-rx",
	pipelineId: "test",
	kind: "hdmi",
	displayName: "Rockchip HDMI-RX",
	devicePath: "/dev/video0",
	modes: [],
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	audioKind: "selectable",
	available: true,
};

async function launchAutoOnDeadHdmi() {
	const resolution = autoAudio.resolveAutoAsrc({
		source: HDMI,
		audioDevices: { HDMI: "rockchiphdmiin" },
		engineAudio: [],
		networkEmbeddedAudio: undefined,
		captureCapableCardIds: new Set(["primary"]),
	});
	expect(resolution).toEqual({
		asrcKey: "No audio",
		cardId: null,
		reason: "no-capture-audio",
	});
	spyOn(autoAudio, "resolveAutoAsrcFromLiveState").mockReturnValue(resolution);
	getConfig().asrc = "Auto";
	expect(
		await startStream(
			TEST_PIPELINE,
			"192.0.2.10",
			5000,
			"auto",
			{},
			"auto",
			undefined,
			acceptStartAudio(),
		),
	).toEqual({ success: true });
	return launchedAudio()[0];
}

test("Auto on a card that cannot capture is not the operator's No audio: a saved mix is still sent", async () => {
	expect(await launchAutoOnDeadHdmi()).toEqual({
		mode: "default",
		inputs: mixOnTheWire,
		delay_ms: 0,
	});
});

test("No audio picked while Auto's card is being checked counts for the next Start", async () => {
	spyOn(autoAudio, "resolveAutoAsrcFromLiveState").mockReturnValue({
		asrcKey: "Primary",
		cardId: "primary",
		reason: "usb-same-device",
	});
	getConfig().asrc = "Auto";
	saveConfig();
	spyOn(audio, "asrcProbe").mockImplementation(async (asrc) => {
		await hold();
		return asrc;
	});
	const started = start();
	await reached.promise;
	await pick("No audio");
	gate.resolve();
	expect(await started).toMatchObject({ success: true });
	expect(launchedAudio()).toEqual([
		{ mode: "default", inputs: mixOnTheWire, delay_ms: 0 },
	]);
	expect(await disk()).toMatchObject({ asrc: "No audio" });
});

test("Auto on a card that cannot capture without a saved mix still starts without audio", async () => {
	getConfig().audio_inputs = undefined;
	expect(await launchAutoOnDeadHdmi()).toEqual({ mode: "none", delay_ms: 0 });
	updateStatus(true);
	expect(await offActive()).toEqual({ snapshot: false, pulled: false });
});

// ─── Saves at every point a Start waits ──────────────────────────────────────

const wrapClient = (extra: (client: CerastreamClient) => object) => {
	const deps = engine.backend["deps"];
	const connect = deps.connect;
	spyOn(deps, "connect").mockImplementation(async (options) => {
		const client = await connect(options);
		return Object.assign(client, extra(client));
	});
};
const holdStreamSubscription = () =>
	wrapClient((client) => {
		const subscribe = client.subscribeEvents;
		return {
			subscribeEvents: async (
				...args: Parameters<CerastreamClient["subscribeEvents"]>
			) => {
				if (args[0]?.topics === undefined) await hold();
				return subscribe(...args);
			},
		};
	});
/** An engine that prepares a scoped attempt before its Start request. */
const scopedEngine = (held: "getCapabilities" | "prepareStart") => {
	engine.dispose();
	engine = evidenceHarness(false, { schemaVersion: "0.25.0" });
	wrapClient(() => ({
		getCapabilities: async () => {
			if (held === "getCapabilities") await hold();
			return { ...CAPS, features: [ATTEMPT_SCOPED_START_FEATURE] };
		},
		prepareStart: async (
			submit?: Parameters<CerastreamClient["prepareStart"]>[0],
		) => {
			submit?.(undefined);
			if (held === "prepareStart") await hold();
			return { attempt_id: "attempt-1", expires_in_ms: 10_000 };
		},
		cancelStart: async (attempt: unknown) => attempt,
	}));
};

test.each(["owner change", "key rotation", "override"] as const)(
	"Start rechecks the selected relay during prepareStart: %s",
	async (change) => {
		const cwd = process.cwd();
		process.chdir(directory);
		try {
			remoteRelays.updateCachedRelays(managedRelays);
			scopedEngine("prepareStart");
			const started = startManagedRelay({
				...managedRelayStart,
				relay_streamid_override:
					change === "key rotation"
						? ""
						: managedRelayStart.relay_streamid_override,
			});
			await reached.promise;
			try {
				if (change === "owner change") {
					const rotation = configPatchOp("device.remoteKeyChange");
					await rotation.apply({ remote_key: "replacement" });
					rotation.commit?.();
				} else {
					remoteRelays.updateCachedRelays({
						...managedRelays,
						accounts: {
							account: {
								...managedRelays.accounts.account,
								ingest_key: "new-key",
							},
						},
					});
				}
			} finally {
				gate.resolve();
			}
			if (change === "override") {
				expect(await started).toMatchObject({ success: true });
				expect(engine.startRequests.map(({ srt }) => srt.streamid)).toEqual([
					managedRelayStart.relay_streamid_override,
				]);
			} else {
				expect(await started).toMatchObject({
					success: false,
					failure: { class: "start_invalid", phase: "params" },
				});
				expect(engine.startRequests).toEqual([]);
			}
		} finally {
			remoteRelays.clearCachedRelays();
			process.chdir(cwd);
		}
	},
);

const holdProbe = (settle: (asrc: string) => string) =>
	spyOn(audio, "asrcProbe").mockImplementationOnce(async (asrc) => {
		await hold();
		return settle(asrc);
	});

// Every await between the Start request and the engine request, in order.
const AWAITS: Record<string, () => void | Promise<void>> = {
	"runtime reconcile": async () => {
		expect(await start()).toMatchObject({ success: true });
		engine.startRequests.length = 0;
		updateStatus(false);
		spyOn(streamSessionProductionDeps, "queryRuntime").mockImplementation(
			async () => {
				await hold();
				return "idle";
			},
		);
	},
	...GATES,
	"microphone list refresh": () => {
		spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementationOnce(
			async () => {
				getConfig().audio_backend = "pipewire";
				return published();
			},
		);
		spyOn(audio, "refreshBluetoothAudioDevices").mockImplementationOnce(
			async () => {
				getConfig().audio_backend = undefined;
				await hold();
			},
		);
	},
	"audio probe": () => {
		holdProbe((asrc) => asrc);
	},
	"sender address list": () => {
		const file = Bun.file;
		spyOn(Bun, "file").mockImplementation(((path: string, options?: object) =>
			path === setup.ips_file
				? {
						text: async () => {
							await hold();
							return "192.0.2.2\n";
						},
					}
				: file(path, options)) as typeof Bun.file);
	},
	"sender capability check": () => {
		spyOn(bindMapSpawn, "resolveBindMapArgs").mockImplementation(async () => {
			await hold();
			return [];
		});
	},
	"engine queue": () => {
		void engine.backend["enqueue"](() => gate.promise, "set-bitrate");
		const run = engine.backend.start.bind(engine.backend);
		spyOn(engine.backend, "start").mockImplementation((...args) => {
			const result = run(...args);
			reached.resolve();
			return result;
		});
	},
	"engine connect": () => {
		const deps = engine.backend["deps"];
		const connect = deps.connect;
		spyOn(deps, "connect").mockImplementation(async (options) => {
			await hold();
			return connect(options);
		});
	},
	"engine subscribe": () => {
		wrapClient((client) => {
			const subscribe = client.subscribeEvents.bind(client);
			return {
				subscribeEvents: async (
					...args: Parameters<CerastreamClient["subscribeEvents"]>
				) => {
					await hold();
					return subscribe(...args);
				},
			};
		});
	},
	"engine capability check": () => scopedEngine("getCapabilities"),
	"engine start preparation": () => scopedEngine("prepareStart"),
	"start retry wait": () => {
		getConfig().previewEncode = "software";
		setPreviewEncodeReplayTransport(async () => {
			setPreviewEncodeReplayTransport(async () => {});
			throw new Error("engine restarting");
		});
		const schedule = globalThis.setTimeout;
		spyOn(globalThis, "setTimeout").mockImplementation(((
			callback: () => void,
			ms?: number,
		) => {
			if (ms !== 2_000) return schedule(callback, ms);
			void hold().then(callback);
			return 0;
		}) as typeof setTimeout);
	},
};

const wire = (id: string, tracks: number[]) => {
	const { id: _id, ...input } = entry("", tracks);
	return { ...input, input_id: `hw:CARD=${id.toLowerCase()}` };
};
const mixed = (...inputs: ReturnType<typeof wire>[]) => ({
	mode: "default" as const,
	inputs,
	delay_ms: 0,
});
const device = (id: string) => ({
	mode: "device" as const,
	device: `hw:CARD=${id}`,
	delay_ms: 0,
});
const silent = { mode: "none" as const, delay_ms: 0 };
const otherMix = [entry("Primary", [1]), entry("Second", [1])];

const SHAPES = ["mix", "single"] as const;
type Shape = (typeof SHAPES)[number];
/** What each press sends, with a saved mix and with one input. */
const PRESSED = {
	Primary: {
		mix: mixed(wire("Primary", [1]), wire("Second", [2])),
		single: device("Primary"),
	},
	Auto: {
		mix: mixed(wire("Third", [1]), wire("Primary", [1]), wire("Second", [2])),
		single: device("Third"),
	},
	"No audio": { mix: silent, single: silent },
} satisfies Record<string, Record<Shape, object>>;
type Pressed = keyof typeof PRESSED;
/** The microphone each press checks; none without audio. */
const PROBED: Record<Pressed, unknown[] | undefined> = {
	Primary: ["Primary"],
	Auto: ["Third"],
	"No audio": undefined,
};

interface LaterSave {
	save: () => Promise<unknown>;
	saved: Record<string, unknown>;
	/** What the next Start sends; the audio pick decides when it is absent. */
	next?: Record<Shape, object>;
}
const LATER: Record<string, LaterSave> = {
	"No audio": {
		save: () => pick("No audio"),
		saved: { asrc: "No audio" },
		next: PRESSED["No audio"],
	},
	"a different microphone": {
		save: () => pick("Second"),
		saved: { asrc: "Second" },
		next: {
			mix: mixed(wire("Second", [2]), wire("Primary", [1])),
			single: device("Second"),
		},
	},
	"a different mix": {
		save: () => call(setConfigProcedure, { audio_inputs: otherMix }, context()),
		saved: { audio_inputs: otherMix },
	},
	Auto: {
		save: () => pick("Auto"),
		saved: { asrc: "Auto" },
		next: PRESSED.Auto,
	},
	"a different delay": {
		save: () => call(setConfigProcedure, { delay: 120 }, context()),
		saved: { delay: 120 },
	},
};
const later = (name: string): LaterSave => {
	const choice = LATER[name];
	if (choice === undefined) throw new Error(name);
	return choice;
};

function savePressed(asrc: string, shape: Shape) {
	getConfig().asrc = asrc;
	getConfig().audio_inputs =
		shape === "mix" ? structuredClone(savedMix) : undefined;
	saveConfig();
	spyOn(autoAudio, "resolveAutoAsrcFromLiveState").mockReturnValue({
		asrcKey: "Third",
		cardId: "third",
		reason: "usb-same-device",
	});
}
// Each shape also takes one of the two ways a Start states its audio: the whole
// configuration in the request, or nothing but the saved one.
const press = (asrc: string, shape: Shape) =>
	shape === "mix" ? uiStart(asrc) : start();
async function expectSaved(asrc: string, shape: Shape, choice: LaterSave) {
	const { asrc: pickOnDisk, audio_inputs, delay } = await disk();
	expect({ asrc: pickOnDisk, audio_inputs, delay }).toEqual({
		asrc,
		audio_inputs: shape === "mix" ? savedMix : undefined,
		delay: 0,
		...choice.saved,
	});
}

const EVERY_AWAIT = (Object.keys(PRESSED) as Pressed[]).flatMap((asrc) =>
	Object.keys(AWAITS)
		// A No audio Start has no microphone to check.
		.filter((point) => asrc !== "No audio" || point !== "audio probe")
		.flatMap((point) =>
			Object.keys(LATER)
				.filter((name) => name !== asrc)
				.flatMap((name) =>
					SHAPES.map((shape) => [asrc, name, point, shape] as const),
				),
		),
);

test.each(EVERY_AWAIT)(
	"a Start pressed with %s ignores %s saved during %s, which the next Start sends (%s saved)",
	async (asrc, name, point, shape) => {
		const choice = later(name);
		savePressed(asrc, shape);
		await AWAITS[point]?.();
		const started = press(asrc, shape);
		await reached.promise;
		expect(await choice.save()).toMatchObject({ success: true });
		expect(launchedAudio()).toEqual([]);
		gate.resolve();
		const result = await started;
		expect(result).toMatchObject({ success: true });
		expect(launchedAudio()).toEqual([PRESSED[asrc][shape]]);
		expect(probe.mock.calls.at(-1)).toEqual(PROBED[asrc]);
		expect((await offActive()).snapshot).toBe(asrc === "No audio");
		expect(captureArmedStreamConfig()).toMatchObject({ asrc, delay: 0 });
		if (shape === "mix") expect(result.applied?.asrc).toBe(asrc);
		await expectSaved(asrc, shape, choice);

		if (choice.next === undefined) return;
		await stop();
		expect(await start()).toMatchObject({ success: true });
		expect(launchedAudio()[1]).toEqual(choice.next[shape]);
	},
);

test.each(
	Object.keys(LATER).flatMap((name) =>
		SHAPES.map((shape) => [name, shape] as const),
	),
)(
	"%s saved while the engine answers the Start is not part of it (%s saved)",
	async (name, shape) => {
		const choice = later(name);
		savePressed("Primary", shape);
		engine.holdStart(gate.promise);
		const started = press("Primary", shape);
		await engine.startDispatched;
		expect(await choice.save()).toMatchObject({ success: true });
		gate.resolve();
		expect(await started).toMatchObject({ success: true });
		expect(launchedAudio()).toEqual([PRESSED.Primary[shape]]);
		expect(captureArmedStreamConfig()).toMatchObject({
			asrc: "Primary",
			delay: 0,
		});
		await expectSaved("Primary", shape, choice);
	},
);

test.each(
	Object.keys(LATER).flatMap((name) =>
		SHAPES.map((shape) => [name, shape] as const),
	),
)(
	"%s saved during the check of the pressed microphone does not excuse it from failing (%s saved)",
	async (name, shape) => {
		const choice = later(name);
		savePressed("Primary", shape);
		holdProbe((asrc) => {
			throw new audio.AudioProbeTimeoutError(asrc);
		});
		const started = press("Primary", shape);
		await reached.promise;
		expect(await choice.save()).toMatchObject({ success: true });
		gate.resolve();
		expect(await started).toMatchObject({
			success: false,
			error: "audio_source_probe_failed",
			failure: {
				class: "audio_source_unavailable",
				phase: "params",
				retriable: false,
			},
		});
		expect(launchedAudio()).toEqual([]);
		await expectSaved("Primary", shape, choice);

		if (choice.next === undefined) return;
		expect(await start()).toMatchObject({ success: true });
		expect(launchedAudio()).toEqual([choice.next[shape]]);
	},
);

test("a Start pressed with No audio never checks the microphone saved during it", async () => {
	savePressed("No audio", "mix");
	const asked = holdProbe((asrc) => asrc);
	await AWAITS["sender address list"]?.();
	const started = uiStart("No audio");
	await reached.promise;
	await pick("Primary");
	gate.resolve();
	expect(await started).toMatchObject({ success: true });
	expect(asked.mock.calls).toEqual([]);
	expect(launchedAudio()).toEqual([silent]);
	expect(await disk()).toMatchObject({
		asrc: "Primary",
		audio_inputs: savedMix,
	});
});

test.each([true, false])(
	"a codec saved during update admission is the next Start's (stated in the request: %p)",
	async (stated) => {
		savePressed("Primary", "mix");
		getConfig().acodec = "aac";
		saveConfig();
		GATES["update admission"]?.();
		const started = stated ? uiStart("Primary", { acodec: "aac" }) : start();
		await reached.promise;
		expect(
			await call(setConfigProcedure, { acodec: "opus" }, context()),
		).toMatchObject({ success: true });
		gate.resolve();
		expect(await started).toMatchObject({ success: true });
		expect(launchedAudio()).toEqual([{ ...PRESSED.Primary.mix, codec: "aac" }]);
		expect(captureArmedStreamConfig().acodec).toBe("aac");
		expect(await disk()).toMatchObject({ acodec: "opus" });
	},
);

// Only the BlueALSA arm lists this microphone, so "pipewire" takes it off the list.
async function listBluetoothMic() {
	const address = "AA:BB:CC:11:22:33";
	setBluetoothAudioDepsForTest({
		readEnumeratedPcms: async () => [
			{
				path: "/org/bluealsa/hci0/dev_AA_BB_CC_11_22_33/sco/source",
				address,
				codec: "mSBC",
				sampleRateHz: 16_000,
				channels: 1,
			},
		],
		readRegistryDevices: () => [
			{ address, name: "Mic", alias: "Mic", connected: true, scoCapable: true },
		],
		engineSupportsPcmSpec: () => true,
		engineSupportsPipewireCapture: () => false,
		readEngineAudioDevices: () => [],
		readAudioProvider: async () => "bluealsa",
	});
	await audio.refreshBluetoothAudioDevices();
	const id = bluetoothAudioSourceId(address);
	expect(audio.getAudioDevices()[id]).toBeDefined();
	return id;
}
async function unlistBluetoothMic() {
	resetBluetoothAudioForTest();
	setBluetoothAudioDepsForTest({
		readEnumeratedPcms: async () => [],
		readRegistryDevices: () => [],
		engineSupportsPcmSpec: () => false,
		engineSupportsPipewireCapture: () => false,
		readEngineAudioDevices: () => [],
		readAudioProvider: async () => "bluealsa",
	});
	await audio.refreshBluetoothAudioDevices();
	resetBluetoothAudioForTest();
}

test.each(["update admission", "sender capability check"])(
	"an audio backend saved during %s does not take the pressed Bluetooth microphone away",
	async (point) => {
		try {
			const id = await listBluetoothMic();
			savePressed("Primary", "single");
			await AWAITS[point]?.();
			const started = uiStart(id);
			await reached.promise;
			// What saving the backend does once the engine offers it.
			getConfig().audio_backend = "pipewire";
			saveConfig();
			await audio.refreshBluetoothAudioDevices();
			gate.resolve();
			expect(await started).toMatchObject({ success: true });
			expect(launchedAudio()).toEqual([
				{
					mode: "device",
					device: "bluealsa:DEV=AA:BB:CC:11:22:33,PROFILE=sco",
					delay_ms: 0,
				},
			]);
			// The list is the saved backend's again once the Start is done.
			expect(audio.getAudioDevices()[id]).toBeUndefined();
			expect(await disk()).toMatchObject({ audio_backend: "pipewire" });
		} finally {
			await unlistBluetoothMic();
		}
	},
);

test("an audio backend saved during update admission is the next Start's", async () => {
	savePressed("Primary", "single");
	GATES["update admission"]?.();
	const started = start();
	await reached.promise;
	getConfig().audio_backend = "pipewire";
	saveConfig();
	gate.resolve();
	expect(await started).toMatchObject({ success: true });
	expect(launchedAudio()).toEqual([PRESSED.Primary.single]);
});

test("the pressed mix shares nothing with the saved one", async () => {
	savePressed("Primary", "mix");
	GATES["update admission"]?.();
	const started = start();
	await reached.promise;
	for (const input of getConfig().audio_inputs ?? []) input.gain_db = -6;
	gate.resolve();
	expect(await started).toMatchObject({ success: true });
	expect(launchedAudio()).toEqual([PRESSED.Primary.mix]);
});

test("a bitrate changed while the microphone is checked still reaches the engine", async () => {
	savePressed("Primary", "single");
	holdProbe((asrc) => asrc);
	const started = start();
	await reached.promise;
	getConfig().max_br = 4000;
	gate.resolve();
	expect(await started).toMatchObject({ success: true });
	expect(engine.startRequests[0]?.bitrate.max_bitrate).toBe(4000);
});

test("Auto follows the camera this Start launches, not one chosen for later", async () => {
	savePressed("Auto", "single");
	getConfig().source = "camera-b";
	spyOn(autoAudio, "resolveAutoAsrcFromLiveState").mockImplementation(
		(source = getConfig().source) => {
			const asrcKey = source === "camera-a" ? "Second" : "Third";
			return { asrcKey, cardId: asrcKey, reason: "usb-same-device" };
		},
	);
	expect(
		await startStream(
			TEST_PIPELINE,
			"192.0.2.10",
			5000,
			"restored",
			{},
			"restored",
			{ source: "camera-a" },
			acceptStartAudio(),
		),
	).toEqual({ success: true });
	expect(launchedAudio()).toEqual([device("Second")]);
});

test.each(["update admission", "start retry wait"])(
	"a card that re-enumerated during %s is started and saved under its new id",
	async (point) => {
		savePressed("Primary", "single");
		await AWAITS[point]?.();
		const started = uiStart("Second");
		await reached.promise;
		const remembered = new Map([["Second", "mic"]]);
		const identities = new Map([["Third", { stable_id: "mic" }]]) as never;
		const devices = { Third: "hw:CARD=third" };
		audio.reconcileConfiguredAudioIdentity(identities, devices, remembered);
		audio.setMockAudioDevicesProvider(() => ({ ...devices }));
		const successor = audio.audioIdentitySuccessor;
		spyOn(audio, "audioIdentitySuccessor").mockImplementation((asrc) =>
			successor(asrc, identities, devices, remembered),
		);
		gate.resolve();
		expect(await started).toMatchObject({ success: true });
		expect(launchedAudio()).toEqual([device("Third")]);
		expect(await disk()).toMatchObject({ asrc: "Third" });
	},
);

test.each(Object.keys(LATER))(
	"an automatic start ignores %s saved while it waits for recovery",
	async (name) => {
		const choice = later(name);
		savePressed("Primary", "mix");
		spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.2"]);
		spyOn(streamSessionProductionDeps, "awaitRecovery").mockImplementation(
			hold,
		);
		const started = autoStartStream();
		await reached.promise;
		expect(await choice.save()).toMatchObject({ success: true });
		gate.resolve();
		await started;
		expect(launchedAudio()).toEqual([PRESSED.Primary.mix]);
		await expectSaved("Primary", "mix", choice);
	},
);

test.each(["its stop", "update admission"])(
	"a restart for a new stream profile ignores No audio saved during %s",
	async (point) => {
		savePressed("Primary", "mix");
		expect(await start()).toMatchObject({ success: true });
		wireSetProfile();
		GATES[point]?.();
		if (point === "its stop")
			spyOn(streamSessionProductionDeps, "stopRuntime").mockImplementation(
				async () => {
					await hold();
					return engine.backend.confirmStop();
				},
			);
		try {
			const configured = handleSetProfile({
				commandId: "11111111-1111-4111-8111-111111111112",
				config: {
					presetId: "balanced",
					latencyMs: 2000,
					fecEnabled: false,
					recoveryMode: "standard",
				},
			});
			await reached.promise;
			await pick("No audio");
			gate.resolve();
			await configured;
			expect(launchedAudio()).toEqual([
				PRESSED.Primary.mix,
				PRESSED.Primary.mix,
			]);
			expect(await disk()).toMatchObject({ asrc: "No audio" });
		} finally {
			resetSetProfile();
		}
	},
);

// ─── Engine restarts ─────────────────────────────────────────────────────────
// The production marker, its hooks, the restoration runner and its own launch.

let armed: string | undefined;
function keepMarker() {
	armed = undefined;
	const marker = defaultArmedStreamMarkerDeps;
	spyOn(marker, "readBootId").mockReturnValue("boot");
	spyOn(marker, "readMarker").mockImplementation(() => armed);
	spyOn(marker, "writeMarker").mockImplementation((_path, contents) => {
		armed = contents;
	});
	spyOn(marker, "removeMarker").mockImplementation(() => {
		armed = undefined;
	});
	spyOn(streamSessionProductionDeps, "onStreamArmed").mockImplementation(() => {
		armStreamRestoration();
	});
}
/** The control link drops; the engine itself may still run. */
function loseLink() {
	Object.assign(engine.backend["deps"], {
		onSessionConnectionLost: () => {},
		onEngineUnreachable: () => {},
	});
	engine.backend["noteConnectionLoss"](
		engine.backend["client"],
		new CerastreamConnectionError("the engine died"),
		"test",
	);
}
async function loseEngine() {
	loseLink();
	await retireLostStreamSession();
}
const restore = () => runStreamRestoration({ publish: () => {} });
async function restart() {
	await loseEngine();
	expect((await restore()).result).toBe("recovered");
	return launchedAudio().at(-1);
}
type StatusFrame = Extract<EventParams, { type: "status" }>;

/** This backend finds the stream the engine still runs. */
async function adopt(
	status: StatusFrame = {
		type: "status",
		seq: 1,
		state: "streaming",
		streaming: true,
	},
) {
	const adopting = engine.backend.reconcileRuntimeState();
	// The signed peer supplies its snapshot on the new authority subscription.
	// Its earlier delay probe has already consumed the legacy test handshake.
	if (status.vacant === undefined) {
		await engine.probeSubscribed;
		engine.clients.at(-1)?.emit(status);
	}
	expect(await adopting).toBe("streaming");
}
/** A new backend process: it has no pin and adopts the stream the engine still runs. */
async function restartBackend(status?: StatusFrame) {
	pinLaunchedAudio(undefined);
	engine.backend = new CerastreamBackend(engine.backend["deps"]);
	await adopt(status);
}
/** The same process adopts its own stream again, with no marker written for it. */
async function relinkUnarmed(status?: StatusFrame) {
	armed = undefined;
	loseLink();
	await adopt(status);
}

type MixUpdate = SetAudioMixParams["inputs"][number];
/** Routes the live RPCs to this stream's engine, which answers with what it applied. */
function liveEngine(
	answer: <T>(asked: T) => T | Promise<T> = (asked) => asked,
	applied: (update: MixUpdate) => MixUpdate = (update) => update,
	replyToReload: CerastreamClient["reloadConfig"] = async (params) => ({
		applied: await answer(params),
	}),
) {
	const reloads: ReloadConfigParams[] = [];
	wrapClient((client) => {
		const raw = Reflect.get(client, "rawRequest");
		return {
			setAudioMix: async ({ inputs }: SetAudioMixParams) => ({
				inputs: await Promise.all(
					inputs.map(async (update) => {
						const running = engine.backend
							.getAudioMixInputs()
							?.find(({ input_id }) => input_id === update.input_id);
						return {
							gain_db: running?.gain_db ?? 0,
							mute: running?.mute ?? false,
							delay_ms: running?.delay_ms ?? 0,
							...applied(await answer(update)),
						};
					}),
				),
			}),
			reloadConfig: async (params: ReloadConfigParams) => {
				reloads.push(params);
				return replyToReload(params);
			},
			setBitrate: async (params: { max_bitrate: number }) => ({
				applied: params,
			}),
			rawRequest: async (method: string, params: { audio_input_id: string }) =>
				method === "switch-audio"
					? {
							active_audio_input: (await answer(params)).audio_input_id,
							mode: "manual",
						}
					: raw(method, params),
		};
	});
	const live = () => engine.backend;
	spyOn(cerastreamBackend, "getAudioMixInputs").mockImplementation(() =>
		live().getAudioMixInputs(),
	);
	spyOn(cerastreamBackend, "setAudioMix").mockImplementation((params) =>
		live().setAudioMix(params),
	);
	spyOn(cerastreamBackend, "reloadAudioDelay").mockImplementation((...args) =>
		live().reloadAudioDelay(...args),
	);
	spyOn(cerastreamBackend, "switchAudio").mockImplementation((params) =>
		live().switchAudio(params),
	);
	return reloads;
}
const editMix = (id: string, edit: object) =>
	call(setAudioMixProcedure, { id, ...edit }, context());
const liveEdit = async (id: string, edit: object) =>
	expect(await editMix(id, edit)).toMatchObject({
		success: true,
		applies_next_start: false,
	});
const delayLive = (delay_ms: number) =>
	call(reloadAudioDelayProcedure, { delay_ms }, context());
/** Only an engine before 0.4.0 applies a live delay: it gets the unsigned delay_ms. */
function unsignedDelayEngine(scoped = false) {
	engine.dispose();
	engine = evidenceHarness(false, {
		schemaVersion: scoped ? "0.28.0" : "0.3.0",
	});
	if (!scoped) return;
	const deps = engine.backend["deps"];
	const open = deps.connect;
	deps.connect = async (options) =>
		Object.assign(await open(options), {
			getCapabilities: async () => ({
				...CAPS,
				features: [ATTEMPT_SCOPED_START_FEATURE],
			}),
			prepareStart: async (
				submit?: Parameters<CerastreamClient["prepareStart"]>[0],
			) => {
				submit?.(undefined);
				return { attempt_id: STREAM_X, expires_in_ms: 10_000 };
			},
		});
}
/** An engine that speaks lifecycle authority: each Start binds the stream it prepared. */
const playingDelaySnapshot = {
	type: "status",
	seq: 1,
	state: "streaming",
	streaming: true,
	stream_id: STREAM_X,
	vacant: false,
	snapshot: true,
	capture_transition_active: false,
	active_encode: {
		codec: "h264",
		resolution: "1920x1080",
		framerate: 30,
		pipeline_playing: true,
	},
} satisfies StatusFrame;

const producingLegacyStatus = {
	type: "status",
	seq: 2,
	state: "streaming",
	streaming: true,
	attempt_id: STREAM_X,
	active_encode: playingDelaySnapshot.active_encode,
} satisfies StatusFrame;

test("live audio delay reattaches to the launch audio recorded for the same stream", async () => {
	authorityEngine();
	const reloads = liveEngine();
	await running("No audio", "mix");
	await pick("Primary");
	expect(await disk()).toMatchObject({ asrc: "Primary" });

	await restartBackend(playingDelaySnapshot);

	expect(await offActive()).toEqual({ snapshot: true, pulled: true });
	expect({ result: await delayLive(150), reloads }).toEqual({
		result: { success: false, error: "RELOAD_FAILED" },
		reloads: [],
	});
});

test("live audio delay rejects an adopted producing stream that owns no matching launch record", async () => {
	authorityEngine(undefined, () => ({
		...playingDelaySnapshot,
		stream_id: STREAM_Y,
	}));
	const reloads = liveEngine(undefined, undefined, async (params) => ({
		live: "applied",
		applied: params,
	}));
	await running("Primary", "mix");

	await restartBackend({ ...playingDelaySnapshot, stream_id: STREAM_Y });

	expect(await offActive()).toEqual({ snapshot: undefined, pulled: undefined });
	expect({ result: await delayLive(150), reloads }).toEqual({
		result: { success: false, error: "RELOAD_FAILED" },
		reloads: [],
	});
});

test("live audio delay accepts a producing engine's audio mode without a matching marker", async () => {
	const live = { ...playingDelaySnapshot, audio_launch: "single" as const };
	const reloads = signedDelayEngine(() => live);
	await running("Primary", "single");

	await restartBackend(live);

	expect(await offActive()).toEqual({ snapshot: false, pulled: false });
	expect({ result: await delayLive(150), reloads }).toEqual({
		result: { success: true, delay_ms: 150 },
		reloads: [
			{ live_only: true, stream_id: STREAM_X, audio: { delay_ms_signed: 150 } },
		],
	});
});

function authorityEngine(
	holdCapabilities?: () => Promise<void>,
	sample: () => StatusFrame = () => playingDelaySnapshot,
) {
	engine.dispose();
	engine = evidenceHarness(false, { schemaVersion: SCHEMA_VERSION });
	// A plain wrap of this test's own harness: `liveEngine` stacks its spy on top.
	const deps = engine.backend["deps"];
	const open = deps.connect;
	let released = false;
	deps.connect = async (options) => {
		const client = await open(options);
		const subscribe = client.subscribeEvents;
		const start = client.start;
		const raw = Reflect.get(client, "rawRequest") as
			| ((method: string, params: unknown) => Promise<unknown>)
			| undefined;
		const stop = client.stop;
		return Object.assign(client, {
			hello: { ...client.hello, instance_id: INSTANCE_A },
			getCapabilities: async () => {
				if (holdCapabilities !== undefined) await holdCapabilities();
				return {
					...CAPS,
					features: [
						ATTEMPT_SCOPED_START_FEATURE,
						LIFECYCLE_AUTHORITY_FEATURE,
						STATUS_SNAPSHOT_FEATURE,
					],
				};
			},
			prepareStart: async (
				submit?: Parameters<CerastreamClient["prepareStart"]>[0],
			) => {
				submit?.(undefined);
				return { attempt_id: STREAM_X, expires_in_ms: 10_000 };
			},
			start: (...args: Parameters<typeof start>) => {
				released = false;
				return start(...args);
			},
			rawRequest: (method: string, params: unknown) => {
				if (method === "start") released = false;
				return raw?.(method, params);
			},
			stop: async (params?: { attempt_id: string }) => {
				const reply = await stop();
				released = true;
				return params === undefined
					? reply
					: { outcome: "released", attempt_id: params.attempt_id };
			},
			subscribeEvents: async (
				...args: Parameters<CerastreamClient["subscribeEvents"]>
			) => {
				const subscription = await subscribe(...args);
				if (args[0].snapshot === true && args[0].topics?.includes("status"))
					args[1](
						released
							? {
									type: "status",
									seq: 1,
									state: "idle",
									streaming: false,
									snapshot: true,
									vacant: true,
									last_end: {
										stream_id: STREAM_X,
										outcome: "released",
										cause: "operator",
										live_ms: 1,
									},
								}
							: sample(),
					);
				return subscription;
			},
		});
	};
}

function signedDelayEngine(
	sample?: () => StatusFrame,
	beforeApply?: () => Promise<void>,
) {
	authorityEngine(undefined, sample);
	return liveEngine(undefined, undefined, async (params) => {
		await beforeApply?.();
		return { live: "applied", applied: params };
	});
}
const switchLive = (audio_input_id: string) =>
	call(switchAudioProcedure, { audio_input_id }, context());
async function running(asrc: string, shape: Shape) {
	keepMarker();
	savePressed(asrc, shape);
	expect(await start()).toMatchObject({ success: true });
}

const mutedSecond = mixed(wire("Primary", [1]), {
	...wire("Second", [2]),
	mute: true,
});

test.each([
	["mute", { mute: true }],
	["gain", { gain_db: -12 }],
	["delay", { delay_ms: 300 }],
])(
	"a live %s the engine acknowledged is still on after an engine restart",
	async (_name, edit) => {
		liveEngine();
		await running("Primary", "mix");
		await liveEdit("Second", edit);
		expect(await restart()).toEqual(
			mixed(wire("Primary", [1]), { ...wire("Second", [2]), ...edit }),
		);
	},
);

test("an engine restart restores the level the engine applied, not the one asked for", async () => {
	liveEngine(undefined, (update) => ({ ...update, gain_db: -11 }));
	await running("Primary", "mix");
	await liveEdit("Second", { gain_db: -20 });
	expect(await restart()).toEqual(
		mixed(wire("Primary", [1]), { ...wire("Second", [2]), gain_db: -11 }),
	);
});

test("a live mute answered after Stop and Start does not save into the new session", async () => {
	const received = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	liveEngine(async (update) => {
		received.resolve();
		await release.promise;
		return update;
	});
	await running("Primary", "mix");
	const before = structuredClone(getConfig().audio_inputs);
	const writing = editMix("Second", { mute: true });
	try {
		await received.promise;
		expect(
			await call(streamingStopProcedure, undefined, context()),
		).toMatchObject({ success: true, result: "stopped" });
		expect(await start()).toMatchObject({ success: true });
		expect(launchedAudio().at(-1)).toEqual(PRESSED.Primary.mix);
	} finally {
		release.resolve();
		await writing;
	}
	expect(getConfig().audio_inputs).toEqual(before);
	expect((await disk()).audio_inputs).toEqual(before);
	expect(await writing).toEqual({
		success: false,
		error: "stream_ended_before_audio_saved",
	});
});

test.each(["during Stop", "after Stop"] as const)(
	"a live mute answered %s before the next Start does not write or broadcast settings",
	async (when) => {
		const received = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const stopping = Promise.withResolvers<void>();
		const finishStop = Promise.withResolvers<void>();
		liveEngine(async (update) => {
			received.resolve();
			await release.promise;
			return update;
		});
		await running("Primary", "mix");
		spyOn(streamSessionProductionDeps, "stopRuntime").mockImplementation(
			async () => {
				stopping.resolve();
				await finishStop.promise;
				await engine.backend.confirmStop();
			},
		);
		const before = structuredClone(getConfig().audio_inputs);
		const bytes = await Bun.file(getConfigFilePath()).text();
		const sent: string[] = [];
		const { ws: tab } = makeRpcContext(sent);
		addClient(tab);
		const writing = editMix("Second", { mute: true });
		await received.promise;
		const stopReply = call(streamingStopProcedure, undefined, context());
		try {
			await stopping.promise;
			if (when === "after Stop") {
				finishStop.resolve();
				expect(await stopReply).toMatchObject({
					success: true,
					result: "stopped",
				});
			}
			sent.length = 0;
			release.resolve();
			const reply = await writing;
			expect(getConfig().audio_inputs).toEqual(before);
			expect(await Bun.file(getConfigFilePath()).text()).toBe(bytes);
			expect(
				sent
					.map((frame) => JSON.parse(frame))
					.filter((frame) => "config" in frame || "config_clear" in frame),
			).toEqual([]);
			expect(reply).toEqual({
				success: false,
				error: "stream_ended_before_audio_saved",
			});
		} finally {
			removeClient(tab);
			release.resolve();
			finishStop.resolve();
			await Promise.all([writing, stopReply]);
		}
	},
);

test("a live mute the engine refused is not restored", async () => {
	liveEngine(() => {
		throw new CerastreamRpcError(-32602, "refused", "cerastream.refused", 1);
	});
	await running("Primary", "mix");
	expect(await editMix("Second", { mute: true })).toMatchObject({
		success: false,
	});
	expect(await restart()).toEqual(PRESSED.Primary.mix);
});

test.each(["Third", "Auto"])(
	"a live mute of %s, the main input outside the pressed mix, is still on after an engine restart",
	async (asrc) => {
		liveEngine();
		await running(asrc, "mix");
		await liveEdit("Third", { mute: true });
		expect(await restart()).toEqual(
			mixed(
				{ ...wire("Third", [1]), mute: true },
				wire("Primary", [1]),
				wire("Second", [2]),
			),
		);
	},
);

test("a live mute is still on after an engine restart although the mix was cleared for the next Start", async () => {
	liveEngine();
	await running("Primary", "mix");
	await call(setConfigProcedure, { audio_inputs: null }, context());
	await liveEdit("Second", { mute: true });
	expect(await disk()).not.toHaveProperty("audio_inputs");
	expect(await restart()).toEqual(mutedSecond);
});

test("a live mute is still on after an engine restart, and a mix edited for the next Start waits for it", async () => {
	liveEngine();
	await running("Primary", "mix");
	for (const [id, include] of [
		["Third", true],
		["Second", false],
	] as const)
		expect(await editMix(id, { include })).toMatchObject({
			success: true,
			applies_next_start: true,
		});
	await liveEdit("Second", { mute: true });
	expect(await restart()).toEqual(mutedSecond);
	expect(await disk()).toMatchObject({
		audio_inputs: [entry("Primary", [1]), entry("Third", [1])],
	});
});

test("a live mute is still on after a second engine restart", async () => {
	liveEngine();
	await running("Primary", "mix");
	await liveEdit("Second", { mute: true });
	await restart();
	expect(await restart()).toEqual(mutedSecond);
});

test("a live mute acknowledged before the stream is armed is still on after an engine restart", async () => {
	liveEngine();
	keepMarker();
	spyOn(streamSessionProductionDeps, "onStreamArmed").mockImplementation(
		() => {},
	);
	savePressed("Primary", "mix");
	expect(await start()).toMatchObject({ success: true });
	await liveEdit("Second", { mute: true });
	armStreamRestoration();
	expect(await restart()).toEqual(mutedSecond);
});

test("a live mute is still on when the backend and then the engine restart", async () => {
	liveEngine();
	await running("Primary", "mix");
	await liveEdit("Second", { mute: true });
	await restartBackend();
	expect(await restart()).toEqual(mutedSecond);
});

// Each answered by the engine only after Stop and a new Start.
test.each([
	["mix edit", "mix", () => editMix("Second", { mute: true })],
	["delay", "mix", () => delayLive(150)],
	["switch to silence", "single", () => switchLive("silence")],
] as const)(
	"a %s of the stream before is not restored into this one",
	async (name, shape, change) => {
		let held = true;
		const holdWrite = async () => {
			if (held) {
				held = false;
				await hold();
			}
		};
		if (name === "delay") signedDelayEngine(undefined, holdWrite);
		else
			liveEngine(async (asked) => {
				await holdWrite();
				return asked;
			});
		await running("Primary", shape);
		const changing = change();
		await reached.promise;
		await stop();
		expect(await start()).toMatchObject({ success: true });
		gate.resolve();
		await changing;
		expect(await restart()).toEqual(PRESSED.Primary[shape]);
	},
);

test("a live delay reload the engine applied is still on after an engine restart", async () => {
	signedDelayEngine();
	await running("Primary", "mix");
	expect(await delayLive(150)).toEqual({ success: true, delay_ms: 150 });
	expect(await restart()).toEqual({ ...PRESSED.Primary.mix, delay_ms: 150 });
});

describe("live audio delay release acceptance (legacy peer)", () => {
	test.each([150, 0])(
		"an unsigned %i ms echo during an unobserved graph gap cannot apply or save",
		async (delay_ms) => {
			unsignedDelayEngine();
			// The old engine echoes even when there is no graph to mutate.
			const reloads = liveEngine(undefined, undefined, async () => ({
				applied: { audio: { delay_ms } },
			}));
			getConfig().delay = 60;
			await running("Primary", "mix");

			expect(await delayLive(delay_ms)).toEqual({
				success: false,
				error: "LIVE_NEXT_START_ONLY",
			});
			expect(reloads).toEqual([]);
			expect(await disk()).toMatchObject({ delay: 60 });
			expect(await restart()).toMatchObject({ delay_ms: 60 });
		},
	);

	test.each([150, 0])(
		"saves %i ms for the next Start without a live write on an unsigned peer",
		async (delay) => {
			const reloads = liveEngine();
			getConfig().delay = 60;
			await running("Primary", "mix");
			await call(setConfigProcedure, { delay: 120 }, context());

			expect(await delayLive(delay)).toEqual({
				success: false,
				error: "LIVE_NEXT_START_ONLY",
			});
			expect(reloads).toEqual([]);
			expect(await disk()).toMatchObject({ delay: 120 });
			expect(
				await call(setConfigProcedure, { delay }, context()),
			).toMatchObject({
				success: true,
				applied: { delay },
			});
			expect(reloads).toEqual([]);
			expect(await disk()).toMatchObject({ delay });
			await stop();
			expect(await start()).toMatchObject({ success: true });
			expect(engine.startRequests.at(-1)?.audio).toMatchObject({
				delay_ms: delay,
			});
		},
	);

	test("refuses a negative live request without changing the stream or the saved delay", async () => {
		const reloads = liveEngine();
		getConfig().delay = 60;
		await running("Primary", "mix");

		const result = await delayLive(-120);
		expect(result.success).toBe(false);
		expect(result.error).toBe("NEGATIVE_NEXT_START_ONLY");
		expect(result).not.toHaveProperty("delay_ms");
		expect(reloads).toEqual([]);
		expect(await restart()).toMatchObject({ delay_ms: 60 });
		expect(await disk()).toMatchObject({ delay: 60 });
	});

	test("does not report success when the engine returns no applied audio delay", async () => {
		authorityEngine();
		const reloads = liveEngine(undefined, undefined, async () => ({
			live: "applied",
			applied: {},
		}));
		getConfig().delay = 60;
		await running("Primary", "mix");

		const result = await delayLive(150);
		expect(result.success).toBe(false);
		expect(result).not.toHaveProperty("delay_ms");
		expect(reloads).toEqual([
			{ live_only: true, stream_id: STREAM_X, audio: { delay_ms_signed: 150 } },
		]);
		expect(await restart()).toMatchObject({ delay_ms: 60 });
		expect(await disk()).toMatchObject({ delay: 60 });
	});

	test("refuses a retired launch's late receipt without touching the successor marker", async () => {
		const received = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		signedDelayEngine(undefined, async () => {
			received.resolve();
			await release.promise;
		});
		spyOn(streamSessionProductionDeps, "streamAuthority").mockImplementation(
			() => engine.backend.authorityPeer(),
		);
		spyOn(streamSessionProductionDeps, "stopTarget").mockImplementation(() =>
			engine.backend.stopTarget(),
		);
		spyOn(streamSessionProductionDeps, "stopRuntime").mockImplementation(
			async (_generation, _confirm, request) => {
				const settled = engine.backend.settleStop(
					request ?? {},
					async () => {},
				);
				if (settled === undefined) throw new Error("Expected a scoped Stop");
				await settled;
			},
		);
		await running("Primary", "mix");
		const writing = delayLive(150);
		try {
			await received.promise;
			expect(
				await call(streamingStopProcedure, undefined, context()),
			).toMatchObject({ success: true, result: "stopped" });
			expect(await start()).toMatchObject({ success: true });
			expect(readArmedStreamMarker()?.config.delay).toBe(0);
		} finally {
			release.resolve();
			await writing;
		}

		expect(readArmedStreamMarker()?.config.delay).toBe(0);
		const result = await writing;
		expect(result.success).toBe(false);
		expect(result).not.toHaveProperty("delay_ms");
		expect(await disk()).toMatchObject({ delay: 0 });
	});
});

describe("live audio delay on a stream bound under lifecycle authority", () => {
	/** The engine applied one more than asked, so an echoed request would show. */
	const appliedPlusOne: CerastreamClient["reloadConfig"] = async (params) => ({
		live: "applied",
		applied: {
			audio: { delay_ms_signed: (params.audio?.delay_ms_signed ?? 0) + 1 },
		},
	});

	const provisional = { ...playingDelaySnapshot, active_encode: undefined };
	const delayRefused = { success: false, error: "RELOAD_FAILED" } as const;

	test.each([
		["after a new Start acknowledgement", async () => {}],
		["after adoption on backend restart", () => restartBackend(provisional)],
		["after same-process reconnect", () => relinkUnarmed(provisional)],
		["after a marker restore acknowledges Start", restart],
	] as const)("requires settled playback %s", async (_path, enter) => {
		let cut: StatusFrame = provisional;
		authorityEngine(undefined, () => cut);
		const reloads = liveEngine(undefined, undefined, appliedPlusOne);
		await running("Primary", "mix");
		await enter();

		expect({ result: await delayLive(150), reloads }).toEqual({
			result: delayRefused,
			reloads: [],
		});
		cut = playingDelaySnapshot;
		expect(await delayLive(150)).toEqual({ success: true, delay_ms: 151 });
		expect(reloads).toEqual([
			{ live_only: true, stream_id: STREAM_X, audio: { delay_ms_signed: 150 } },
		]);
	});

	test.each([
		["Apply's provisional replacement", provisional],
		[
			"an internal capture rebuild",
			{ ...playingDelaySnapshot, capture_transition_active: true },
		],
		[
			"a stopped graph",
			{
				...playingDelaySnapshot,
				active_encode: {
					...playingDelaySnapshot.active_encode,
					pipeline_playing: false,
				},
			},
		],
		["a replacement stream", { ...playingDelaySnapshot, stream_id: STREAM_Y }],
		[
			"an engine-accepted Stop",
			{ ...playingDelaySnapshot, stop_cause: "operator" },
		],
	] as const)(
		"does not reuse a previously playing cut for %s",
		async (_path, unavailable) => {
			let cut: StatusFrame = playingDelaySnapshot;
			authorityEngine(undefined, () => cut);
			const reloads = liveEngine(undefined, undefined, appliedPlusOne);
			await running("Primary", "mix");
			expect(await delayLive(120)).toEqual({ success: true, delay_ms: 121 });

			cut = unavailable;
			expect({ result: await delayLive(150), reloads }).toEqual({
				result: delayRefused,
				reloads: [
					{
						live_only: true,
						stream_id: STREAM_X,
						audio: { delay_ms_signed: 120 },
					},
				],
			});
		},
	);

	test("refuses a write without sending a reload while capability negotiation is pending", async () => {
		authorityEngine(hold);
		savePressed("Primary", "mix");
		const reloads = liveEngine(undefined, undefined, (params) =>
			params.live_only === true
				? appliedPlusOne(params)
				: Promise.resolve({ applied: params }),
		);
		const launching = start();
		try {
			await reached.promise;
			expect({ result: await delayLive(150), reloads }).toEqual({
				result: { success: false, error: "RELOAD_FAILED" },
				reloads: [],
			});
		} finally {
			gate.resolve();
			await launching;
		}
		expect(await launching).toMatchObject({ success: true });
		expect({ result: await delayLive(150), reloads }).toEqual({
			result: { success: true, delay_ms: 151 },
			reloads: [
				{
					live_only: true,
					stream_id: STREAM_X,
					audio: { delay_ms_signed: 150 },
				},
			],
		});
	});

	test.each([-120, 0, 150])(
		"applies %i ms to the bound stream only and restores what the engine applied",
		async (delay) => {
			authorityEngine();
			const reloads = liveEngine(undefined, undefined, appliedPlusOne);
			getConfig().delay = 60;
			await running("Primary", "mix");
			await call(setConfigProcedure, { delay: 120 }, context());

			expect(await delayLive(delay)).toEqual({
				success: true,
				delay_ms: delay + 1,
			});
			expect(reloads).toEqual([
				{
					live_only: true,
					stream_id: STREAM_X,
					audio: { delay_ms_signed: delay },
				},
			]);
			expect(await restart()).toMatchObject({ delay_ms: delay + 1 });
			expect(await disk()).toMatchObject({ delay: delay + 1 });
		},
	);

	test.each([
		["next_only", { live: "next_only" }],
		["not_live", { live: "not_live" }],
		["signed-less applied", { live: "applied", applied: { audio: {} } }],
	] as const)(
		"a %s reply is no proof: nothing follows and nothing is retried",
		async (_name, reply) => {
			authorityEngine();
			const reloads = liveEngine(undefined, undefined, async (params) => ({
				applied: params,
				...reply,
			}));
			getConfig().delay = 60;
			await running("Primary", "mix");

			expect(await delayLive(-120)).toEqual({
				success: false,
				error: "RELOAD_FAILED",
			});
			expect(reloads).toHaveLength(1);
			expect(await restart()).toMatchObject({ delay_ms: 60 });
			expect(await disk()).toMatchObject({ delay: 60 });
		},
	);

	test("a peer that speaks authority but bound no stream is sent nothing", async () => {
		const unbound = { ...playingDelaySnapshot, stream_id: undefined };
		authorityEngine(undefined, () => unbound);
		const reloads = liveEngine();
		await running("Primary", "mix");
		// The adopted frame names no stream.
		await restartBackend(unbound);

		expect(await delayLive(150)).toEqual({
			success: false,
			error: "RELOAD_FAILED",
		});
		expect(reloads).toEqual([]);
	});
});

describe("live audio delay on the legacy route", () => {
	test("cached streaming after a backend restart cannot authorize a live delay", async () => {
		unsignedDelayEngine(true);
		const reloads = liveEngine(undefined, undefined, async () => ({
			applied: { audio: { delay_ms: 151 } },
		}));
		getConfig().delay = 60;
		await running("Primary", "mix");
		await restartBackend({
			type: "status",
			seq: 1,
			state: "streaming",
			streaming: true,
			snapshot: true,
			attempt_id: STREAM_X,
		});

		expect((await offActive()).snapshot).toBe(false);
		expect({ result: await delayLive(150), reloads }).toEqual({
			result: { success: false, error: "LIVE_NEXT_START_ONLY" },
			reloads: [],
		});
		expect(await disk()).toMatchObject({ delay: 60 });
	});

	test("an adopted legacy stream still cannot prove an unsigned live delay", async () => {
		unsignedDelayEngine(true);
		const reloads = liveEngine();
		await running("Primary", "mix");
		await restartBackend({ ...producingLegacyStatus, seq: 1, snapshot: true });
		engine.clients.at(-1)?.emit(producingLegacyStatus);

		expect((await offActive()).snapshot).toBe(false);
		expect({ result: await delayLive(150), reloads }).toEqual({
			result: { success: false, error: "LIVE_NEXT_START_ONLY" },
			reloads: [],
		});
	});

	test.each(["Apply dispatch", "Stop dispatch"] as const)(
		"refuses writes while %s is held",
		async (operation) => {
			const reloads = signedDelayEngine();
			await running("Primary", "mix");
			if (operation === "Apply dispatch")
				spyOn(
					streamSessionProductionDeps,
					"changeRuntimeConfig",
				).mockImplementation(async () => {
					await hold();
					return { phase: "applied" };
				});
			else
				spyOn(streamSessionProductionDeps, "stopRuntime").mockImplementation(
					async () => {
						await hold();
						await engine.backend.confirmStop();
					},
				);
			const settling =
				operation === "Apply dispatch"
					? changeStreamSessionConfig({ resolution: "1280x720" })
					: call(streamingStopProcedure, undefined, context());
			try {
				await reached.promise;
				expect({ result: await delayLive(150), reloads }).toEqual({
					result: { success: false, error: "RELOAD_FAILED" },
					reloads: [],
				});
			} finally {
				gate.resolve();
				await settling;
			}
			if (operation === "Apply dispatch")
				expect(await delayLive(150)).toEqual({ success: true, delay_ms: 150 });
		},
	);
});

test("live audio delay refuses a No Audio launch even after a different source is saved", async () => {
	unsignedDelayEngine();
	const reloads = liveEngine();
	getConfig().delay = 60;
	await running("No audio", "mix");
	await pick("Primary");
	expect(await disk()).toMatchObject({ asrc: "Primary", delay: 60 });

	expect({ result: await delayLive(150), reloads }).toEqual({
		result: { success: false, error: "RELOAD_FAILED" },
		reloads: [],
	});
	expect(await disk()).toMatchObject({ delay: 60 });

	expect(
		await call(setConfigProcedure, { delay: -120 }, context()),
	).toMatchObject({
		success: true,
		applied: { delay: -120 },
	});
	expect({ saved: (await disk()).delay, reloads }).toEqual({
		saved: -120,
		reloads: [],
	});
});

// A reply that only echoes the signed request has applied nothing.
test("a signed live delay the engine only echoed is neither restated nor restored", async () => {
	authorityEngine();
	const reloads = liveEngine();
	await running("Primary", "mix");
	spyOn(engine.backend["deps"], "getConfig").mockImplementation(getConfig);
	expect(await delayLive(150)).toEqual({
		success: false,
		error: "RELOAD_FAILED",
	});
	engine.backend.reloadConfig();
	await engine.backend.settle();
	expect(reloads.at(-1)?.audio).toEqual({ delay_ms_signed: 0 });
	expect(await restart()).toEqual(PRESSED.Primary.mix);
});

test("a general reload ignores a next-Start-only save and restates the confirmed live delay", async () => {
	authorityEngine();
	const reloads = liveEngine(undefined, undefined, async (params) => ({
		live: "applied",
		applied: params,
	}));
	await running("Primary", "mix");
	spyOn(engine.backend["deps"], "getConfig").mockImplementation(getConfig);
	const reload = async () => {
		engine.backend.reloadConfig();
		await engine.backend.settle();
		return reloads.at(-1)?.audio;
	};
	await call(setConfigProcedure, { delay: 120 }, context());
	expect(await reload()).toEqual({ delay_ms_signed: 0 });
	expect(await delayLive(150)).toEqual({ success: true, delay_ms: 150 });
	expect(await reload()).toEqual({ delay_ms_signed: 150 });
	expect(await disk()).toMatchObject({ delay: 150 });
});

test("live audio delay publishes the confirmed save to open and reconnecting clients", async () => {
	authorityEngine();
	const received = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const reloads = liveEngine(undefined, undefined, async (params) => {
		if (params.audio?.delay_ms_signed === 150) {
			received.resolve();
			await release.promise;
			return { live: "applied", applied: { audio: { delay_ms_signed: 151 } } };
		}
		return { applied: params };
	});
	getConfig().delay = 60;
	await running("Primary", "mix");
	const sent: string[] = [];
	const { ws: tab } = makeRpcContext(sent);
	addClient(tab);
	const frames = () =>
		sent.flatMap((frame) => {
			const { config } = JSON.parse(frame);
			return config ? [config.delay] : [];
		});
	const write = delayLive(150);
	try {
		await received.promise;
		expect(await disk()).toMatchObject({ delay: 60 });
		expect(frames()).toEqual([]);
		expect(await delayLive(200)).toEqual({
			success: false,
			error: "RELOAD_FAILED",
		});
		expect(reloads).toEqual([
			{ live_only: true, stream_id: STREAM_X, audio: { delay_ms_signed: 150 } },
		]);
		release.resolve();
		expect(await write).toEqual({ success: true, delay_ms: 151 });
		expect(frames()).toEqual([151]);
		expect(buildInitialStatus().config.delay).toBe(151);
	} finally {
		release.resolve();
		await write;
		removeClient(tab);
	}
});

test("live audio delay reports a disk failure without exposing the new value as saved", async () => {
	signedDelayEngine();
	getConfig().delay = 60;
	await running("Primary", "mix");
	setConfigFilePath(join(directory, "missing-parent", "config.json"));
	let result: Awaited<ReturnType<typeof delayLive>>;
	try {
		result = await delayLive(150);
	} finally {
		setConfigFilePath(join(directory, "config.json"));
	}
	expect(result).toEqual({ success: false, error: "SAVE_FAILED" });
	expect(buildInitialStatus().config.delay).toBe(60);
	expect(await disk()).toMatchObject({ delay: 60 });
	expect(await restart()).toMatchObject({ delay_ms: 150 });
});

test.each([
	["after a backend restart", restartBackend],
	["again before it was armed", relinkUnarmed],
])(
	"a live reload of a stream adopted %s restates its running delay",
	async (_when, adopted) => {
		const reloads = signedDelayEngine();
		await running("Primary", "mix");
		spyOn(engine.backend["deps"], "getConfig").mockImplementation(getConfig);
		expect(await delayLive(150)).toEqual({ success: true, delay_ms: 150 });
		await call(setConfigProcedure, { delay: 120 }, context());
		await adopted(playingDelaySnapshot);
		engine.backend.reloadConfig();
		await engine.backend.settle();
		expect(reloads.at(-1)?.audio).toEqual({ delay_ms_signed: 150 });
	},
);

test.each([
	[
		"delay",
		"mix",
		() => delayLive(150),
		{ ...PRESSED.Primary.mix, delay_ms: 150 },
	],
	["switch to silence", "single", () => switchLive("silence"), silent],
] as const)(
	"a live %s made after a backend restart is still on after an engine restart",
	async (name, shape, change, restored) => {
		if (name === "delay") signedDelayEngine();
		else liveEngine();
		await running("Primary", shape);
		await restartBackend(name === "delay" ? playingDelaySnapshot : undefined);
		expect(await change()).toMatchObject({ success: true });
		expect(await restart()).toEqual(restored);
	},
);

test.each(["armed", "not armed yet"])(
	"a microphone switched to silence live (%s) stays off the air after an engine restart",
	async (when) => {
		liveEngine();
		keepMarker();
		if (when !== "armed")
			spyOn(streamSessionProductionDeps, "onStreamArmed").mockImplementation(
				() => {},
			);
		savePressed("Primary", "single");
		expect(await start()).toMatchObject({ success: true });
		expect(await switchLive("silence")).toMatchObject({ success: true });
		// This stream was still launched with its microphone.
		expect((await offActive()).snapshot).toBe(false);
		if (when !== "armed") armStreamRestoration();
		expect(await restart()).toEqual(silent);
		expect((await offActive()).snapshot).toBe(true);
	},
);

test("a microphone switched back on live is on the air after an engine restart", async () => {
	liveEngine();
	await running("Primary", "single");
	await switchLive("silence");
	await switchLive("hw:CARD=Primary");
	expect(await restart()).toEqual(PRESSED.Primary.single);
});

const LATER_AUDIO: typeof LATER = {
	...LATER,
	"a different codec": {
		save: () => call(setConfigProcedure, { acodec: "opus" }, context()),
		saved: { acodec: "opus" },
	},
	"a different audio backend": {
		save: async () => {
			getConfig().audio_backend = "pipewire";
			saveConfig();
			return { success: true };
		},
		saved: { audio_backend: "pipewire" },
	},
};
test.each(
	(Object.keys(PRESSED) as Pressed[]).flatMap((asrc) =>
		Object.keys(LATER_AUDIO)
			.filter((name) => name !== asrc)
			.flatMap((name) => SHAPES.map((shape) => [asrc, name, shape] as const)),
	),
)(
	"an engine restart restores the stream pressed with %s, not %s saved while it ran (%s saved)",
	async (asrc, name, shape) => {
		const choice = LATER_AUDIO[name];
		if (choice === undefined) throw new Error(name);
		await running(asrc, shape);
		expect(await choice.save()).toMatchObject({ success: true });
		expect(await restart()).toEqual(PRESSED[asrc][shape]);
		expect(probe.mock.calls.at(-1)).toEqual(PROBED[asrc]);
		expect(await disk()).toMatchObject(choice.saved);
		expect((await offActive()).snapshot).toBe(asrc === "No audio");
	},
);

/** An apply-now change the engine answered `applied`, committed as the save does. */
function applyLive(candidate: StagedConfigFields) {
	expect(
		stageConfigChange(
			{ attemptId: "change", startedAt: 1, candidate, previous: {} },
			{
				markerPath: "unused",
				readMarker: () => undefined,
				writeMarker: () => {},
				removeMarker: () => {},
			},
		),
	).toBe(true);
	return commitStagedConfigChange("change");
}
// Live changes of the stream that are not its audio, with another pick saved.
const OTHER_LIVE_CHANGES: Record<string, () => Promise<void> | void> = {
	"the bitrate": async () => {
		spyOn(engine.backend["deps"], "getConfig").mockImplementation(getConfig);
		expect(await engine.backend.setBitrate({ max_br: 4000 })).toBe(4000);
		await engine.backend.settle();
	},
	"the video source": () => {
		setStreamingProcedureDepsForTest({
			getSourcesMessage: () => ({ sources: [HDMI] }) as never,
		});
		try {
			applySwitchInputFollow("hdmi-rx", { success: true });
		} finally {
			setStreamingProcedureDepsForTest(null);
		}
		expect(getConfig().source).toBe("hdmi-rx");
	},
	"an encoder setting": () => {
		expect(applyLive({ resolution: "720p" })).toEqual({ resolution: "720p" });
	},
	"the stream profile": async () => {
		await setProfile();
	},
};
async function setProfile() {
	wireSetProfile();
	try {
		await handleSetProfile({
			commandId: "11111111-1111-4111-8111-111111111113",
			config: {
				presetId: "balanced",
				latencyMs: 2000,
				fecEnabled: false,
				recoveryMode: "standard",
			},
		});
	} finally {
		resetSetProfile();
	}
}
test.each(Object.keys(OTHER_LIVE_CHANGES))(
	"changing %s live leaves a live mute on after an engine restart, and No audio saved later waits for the next Start",
	async (name) => {
		liveEngine();
		await running("Primary", "mix");
		await liveEdit("Second", { mute: true });
		await OTHER_LIVE_CHANGES[name]?.();
		await pick("No audio");
		expect(await restart()).toEqual(mutedSecond);
		expect(await disk()).toMatchObject({ asrc: "No audio" });
	},
);

// ─── The rest of the stream an engine restart restores ──────────────────────
// The marker is the request the launch sent, kept current by the changes the
// engine acknowledged; a save for the next Start never reaches it.

async function launch(saved: Partial<ReturnType<typeof getConfig>>) {
	Object.assign(getConfig(), saved);
	saveConfig();
	expect(await start()).toMatchObject({ success: true });
}
async function streaming(saved: Partial<ReturnType<typeof getConfig>>) {
	keepMarker();
	await launch(saved);
}
const onTheAir = () => engine.startRequests.at(-1);
const forNextStart = (input: object) =>
	call(setConfigProcedure, input, context());

test.each(["relay address lookup", "bond preparation"] as const)(
	"Start uses the saved bitrate without writing stale bitrate after %s",
	async (boundary) => {
		engine.dispose();
		engine = evidenceHarness(false, {
			schemaVersion: "0.24.0",
			configStore: { getConfig, saveConfig },
		});
		GATES[boundary]?.();
		const starting = start({ max_br: 7000 });
		try {
			await awaitLaunchBoundary(starting);
			expect(await forNextStart({ max_br: 4000 })).toMatchObject({
				success: true,
			});
		} finally {
			gate.resolve();
		}
		expect(await starting).toMatchObject({ success: true });
		expect({
			wire: onTheAir()?.bitrate.max_bitrate,
			disk: (await disk()).max_br,
		}).toEqual({ wire: 4000, disk: 4000 });
	},
);

test("restoring the recorded bitrate leaves the next Start's saved bitrate alone", async () => {
	engine.dispose();
	engine = evidenceHarness(false, {
		schemaVersion: "0.24.0",
		configStore: { getConfig, saveConfig },
	});
	await streaming({ max_br: 8000 });
	expect(await forNextStart({ max_br: 4000 })).toMatchObject({ success: true });
	await restart();
	expect({
		wire: onTheAir()?.bitrate.max_bitrate,
		disk: (await disk()).max_br,
	}).toEqual({ wire: 8000, disk: 4000 });
});

const productionSourceCommit = streamSessionProductionDeps.onStreamCommitted;

function watchStreamedSourceCommit(): Promise<void> {
	const committed = Promise.withResolvers<void>();
	const write = sourceDiscovery.noteStreamedSourceCommitted;
	spyOn(sourceDiscovery, "noteStreamedSourceCommitted").mockImplementation(
		(...args) => {
			const changed = write(...args);
			committed.resolve();
			return changed;
		},
	);
	spyOn(streamSessionProductionDeps, "onStreamCommitted").mockImplementation(
		(...args) => productionSourceCommit?.(...args),
	);
	return committed.promise;
}

function discoveryCamera(inputId: string, stableId: string) {
	return {
		input_id: inputId,
		device_path: inputId,
		display_name: stableId,
		media_class: "video",
		kind: "hdmi",
		stable_id: stableId,
	} satisfies ListDevicesResult["devices"][number];
}

async function seedCameraDiscovery(devices: ListDevicesResult["devices"]) {
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => ({
			caps: {
				...CAPS,
				sources: [
					...CAPS.sources,
					{
						id: "hdmi",
						supports_audio: true,
						supports_resolution_override: true,
						supports_framerate_override: true,
						default_resolution: "1080p",
						default_framerate: 30,
					},
				],
			},
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices }),
	});
	await refreshEngineDeviceCache({
		fetchEngineDevices: async () => ({ devices }),
	});
}

test.each(["Start", "restoration"] as const)(
	"%s remembers the confirmed camera on disk, not the camera saved for next Start",
	async (origin) => {
		const original = discoveryCamera("/dev/video0", "camera-a");
		const next = discoveryCamera("/dev/video1", "camera-b");
		resetEngineDeviceCache();
		await seedCameraDiscovery([original, next]);
		Object.assign(getConfig(), {
			source: original.input_id,
			source_stable_id: original.stable_id,
			selected_video_input: original.input_id,
		});
		saveConfig();
		try {
			let committed: Promise<void>;
			if (origin === "restoration") {
				keepMarker();
				expect(await start()).toMatchObject({ success: true });
				expect(await forNextStart({ source: next.input_id })).toMatchObject({
					success: true,
				});
				committed = watchStreamedSourceCommit();
				await restart();
			} else {
				committed = watchStreamedSourceCommit();
				GATES["relay address lookup"]?.();
				const starting = start();
				try {
					await awaitLaunchBoundary(starting);
					expect(await forNextStart({ source: next.input_id })).toMatchObject({
						success: true,
					});
				} finally {
					gate.resolve();
				}
				expect(await starting).toMatchObject({ success: true });
			}
			expect(onTheAir()?.input_id).toBe(original.input_id);
			await committed;
			expect(await disk()).toMatchObject({
				source: next.input_id,
				source_stable_id: next.stable_id,
				selected_video_input: next.input_id,
				last_streamed_source: original.input_id,
				last_streamed_source_stable_id: original.stable_id,
			});
		} finally {
			resetEngineDeviceCache();
		}
	},
);

test.each(["current", "overtaken by hotplug"] as const)(
	"sole-camera bootstrap uses the real discovery cache when its probe is %s",
	async (scenario) => {
		const original = discoveryCamera("/dev/video0", "camera-a");
		const next = discoveryCamera("/dev/video0", "camera-b");
		const answered = Promise.withResolvers<ListDevicesResult>();
		const probing = Promise.withResolvers<void>();
		delete getConfig().pipeline;
		saveConfig();
		resetEngineDeviceCache();
		await seedCameraDiscovery([original]);
		setStreamingProcedureDepsForTest({
			refreshDevices: (_deps, current) =>
				tryRefreshEngineDeviceCache(
					{
						fetchEngineDevices: () => {
							probing.resolve();
							return answered.promise;
						},
					},
					current,
				),
		});
		const starting = start();
		try {
			expect(
				await Promise.race([
					probing.promise.then(() => "probe"),
					starting.then(() => "finished"),
				]),
			).toBe("probe");
			if (scenario === "overtaken by hotplug") {
				await refreshSourcesForHotplug([next], {
					fetchEngineDevices: async () => ({ devices: [next] }),
				});
				expect(
					getEngineDeviceCache().map((device) => device.stable_id),
				).toEqual(["camera-b"]);
			}
			answered.resolve({ devices: [original] });
			const result = await starting;
			if (scenario === "current") {
				expect(result).toMatchObject({ success: true });
				expect(onTheAir()?.input_id).toBe(original.input_id);
				expect(await disk()).toMatchObject({
					source: original.input_id,
					source_stable_id: "camera-a",
				});
			} else {
				expect({
					success: result.success,
					wire: onTheAir(),
					source: (await disk()).source,
					discovery: getEngineDeviceCache().map((device) => device.stable_id),
				}).toEqual({
					success: false,
					wire: undefined,
					source: undefined,
					discovery: ["camera-b"],
				});
			}
		} finally {
			answered.resolve({ devices: [] });
			await starting;
			setStreamingProcedureDepsForTest(null);
			resetEngineDeviceCache();
		}
	},
);

test.each(["answers", "fails"] as const)(
	"a camera plugged in just before Start's camera probe reaches the Source list when that probe %s",
	async (outcome) => {
		const original = discoveryCamera("/dev/video0", "camera-a");
		const plugged = discoveryCamera("/dev/video1", "camera-b");
		const hotplugAnswer = Promise.withResolvers<ListDevicesResult>();
		const hotplugProbing = Promise.withResolvers<void>();
		const startProbing = Promise.withResolvers<void>();
		delete getConfig().pipeline;
		saveConfig();
		resetEngineDeviceCache();
		await seedCameraDiscovery([original]);
		setStreamingProcedureDepsForTest({
			refreshDevices: (_deps, current) =>
				tryRefreshEngineDeviceCache(
					{
						fetchEngineDevices: async () => {
							startProbing.resolve();
							if (outcome === "fails") throw new Error("engine busy");
							return { devices: [original, plugged] };
						},
					},
					current,
				),
		});
		const sent: string[] = [];
		const { ws: tab } = makeRpcContext(sent);
		addClient(tab);
		const hotplug = refreshSourcesForHotplug([original, plugged], {
			fetchEngineDevices: () => {
				hotplugProbing.resolve();
				return hotplugAnswer.promise;
			},
		});
		await hotplugProbing.promise;
		const starting = start();
		try {
			expect(
				await Promise.race([
					startProbing.promise.then(() => "probe"),
					starting.then(() => "finished"),
				]),
			).toBe("probe");
			// The hotplug's own probe answers late, from before camera-b enumerated.
			hotplugAnswer.resolve({ devices: [original] });
			await hotplug;
			await starting;
			const published = sent
				.map(
					(frame) =>
						(JSON.parse(frame) as { sources?: { sources: { id: string }[] } })
							.sources?.sources,
				)
				.filter((sources) => sources !== undefined)
				.at(-1);
			expect({
				published: published
					?.map((source) => source.id)
					.filter((id) => id.startsWith("/dev/"))
					.sort(),
				discovery: getEngineDeviceCache()
					.map((device) => device.stable_id)
					.sort(),
			}).toEqual({
				published: ["/dev/video0", "/dev/video1"],
				discovery: ["camera-a", "camera-b"],
			});
		} finally {
			removeClient(tab);
			hotplugAnswer.resolve({ devices: [] });
			await hotplug;
			await starting;
			setStreamingProcedureDepsForTest(null);
			resetEngineDeviceCache();
		}
	},
);

test("a stale Go Live echo cannot undo video settings that just committed", async () => {
	expect(applyLive({ resolution: "720p", framerate: 30 })).toEqual({
		resolution: "720p",
		framerate: 30,
	});
	expect(await start({ resolution: "1080p", framerate: 60 })).toMatchObject({
		success: true,
	});
	expect(onTheAir()).toMatchObject({ resolution: "1280x720", framerate: 30 });
	expect(await disk()).toMatchObject({ resolution: "720p", framerate: 30 });
});

test.each(["relay address lookup", "bond preparation"] as const)(
	"Start pins video, including an absent framerate, across %s without undoing a save",
	async (boundary) => {
		getConfig().resolution = "1080p";
		saveConfig();
		GATES[boundary]?.();
		const starting = start();
		await awaitLaunchBoundary(starting);
		try {
			expect(
				await forNextStart({ resolution: "2160p", framerate: 60 }),
			).toMatchObject({ success: true });
		} finally {
			gate.resolve();
		}
		expect(await starting).toMatchObject({ success: true });
		expect(onTheAir()?.resolution).toBe("1920x1080");
		expect(onTheAir()?.framerate).not.toBe(60);
		expect(await disk()).toMatchObject({ resolution: "2160p", framerate: 60 });
	},
);

/** The cameras as the engine last listed them, for the tap and for the launch. */
function engineListed(...cameras: CaptureStreamSource[]) {
	const message = () => ({
		hardware: "rk3588" as const,
		sources: cameras.map((camera) => ({
			...camera,
			signal: "present" as const,
		})),
	});
	spyOn(sourceDiscovery, "getSourcesMessage").mockImplementation(message);
	return message;
}

test("a recycled source echo cannot replace the configured camera's anchor", async () => {
	const original = { ...HDMI, id: "camera-new", stableId: "camera-original" };
	const recycled = { ...HDMI, stableId: "camera-replacement" };
	Object.assign(getConfig(), {
		source: recycled.id,
		source_stable_id: original.stableId,
		selected_video_input: recycled.id,
	});
	saveConfig();
	setStreamingProcedureDepsForTest({
		getSourcesMessage: engineListed(recycled, original),
	});
	try {
		expect(await start({ source: recycled.id })).toMatchObject({
			success: true,
		});
		expect(onTheAir()?.input_id).toBe(original.id);
		expect(await disk()).toMatchObject({
			source: recycled.id,
			source_stable_id: original.stableId,
			selected_video_input: recycled.id,
		});
	} finally {
		setStreamingProcedureDepsForTest(null);
	}
});

test("a source migration during relay lookup survives the current Start", async () => {
	const previous = { ...HDMI, stableId: "camera-original" };
	const successor = { ...previous, id: "camera-new" };
	Object.assign(getConfig(), {
		source: previous.id,
		source_stable_id: previous.stableId,
		selected_video_input: previous.id,
	});
	saveConfig();
	setStreamingProcedureDepsForTest({
		getSourcesMessage: engineListed(previous),
	});
	GATES["relay address lookup"]?.();
	const starting = start();
	try {
		await awaitLaunchBoundary(starting);
		// This is the same tuple update the successful discovery migration writes.
		Object.assign(getConfig(), {
			source: successor.id,
			selected_video_input: successor.id,
		});
		saveConfig();
		gate.resolve();
		expect(await starting).toMatchObject({ success: true });
		expect(onTheAir()?.input_id).toBe(previous.id);
		expect(await disk()).toMatchObject({
			source: successor.id,
			source_stable_id: successor.stableId,
			selected_video_input: successor.id,
		});
	} finally {
		gate.resolve();
		setStreamingProcedureDepsForTest(null);
	}
});

test.each([{}, { pipeline: "test" }] as const)(
	"the first Start with %j remembers the sole camera, not a request-supplied pipeline",
	async (input) => {
		const camera = { ...HDMI, stableId: "camera-original" };
		delete getConfig().pipeline;
		saveConfig();
		setStreamingProcedureDepsForTest({
			getSourcesMessage: engineListed(camera),
			refreshDevices: async () => () => true,
		});
		try {
			expect(await start(input)).toMatchObject({ success: true });
			expect(onTheAir()?.input_id).toBe(camera.id);
			expect(await disk()).toMatchObject({
				source: camera.id,
				pipeline: camera.pipelineId,
				selected_video_input: camera.id,
				source_stable_id: camera.stableId,
			});
		} finally {
			setStreamingProcedureDepsForTest(null);
		}
	},
);

test("a saved source-less pipeline does not bootstrap the sole camera", async () => {
	setStreamingProcedureDepsForTest({
		getSourcesMessage: () => ({ hardware: "rk3588", sources: [HDMI] }),
	});
	try {
		expect(await start()).toMatchObject({ success: true });
		expect(onTheAir()?.pipeline).toBe("test");
		expect(onTheAir()?.input_id).toBeUndefined();
		expect(await disk()).not.toHaveProperty("source");
	} finally {
		setStreamingProcedureDepsForTest(null);
	}
});
test.each([
	"saved pipeline",
	"recycled camera",
	"unanswered discovery",
] as const)(
	"bootstrap does not write or dispatch after %s invalidates the candidate",
	async (change) => {
		const camera = { ...HDMI, stableId: "camera-original" };
		let discovered = camera;
		delete getConfig().pipeline;
		saveConfig();
		setStreamingProcedureDepsForTest({
			getSourcesMessage: () => ({ hardware: "rk3588", sources: [discovered] }),
			refreshDevices: async () =>
				change === "unanswered discovery" ? undefined : () => true,
		});
		GATES["relay address lookup"]?.();
		const starting = start({ source: camera.id });
		try {
			await awaitLaunchBoundary(starting);
			if (change === "saved pipeline") {
				getConfig().pipeline = "test";
				saveConfig();
			}
			if (change === "recycled camera")
				discovered = { ...camera, stableId: "camera-replacement" };
			gate.resolve();
			expect(await starting).toMatchObject({ success: false });
			expect(onTheAir()).toBeUndefined();
			expect(await disk()).not.toHaveProperty("source");
			expect((await disk()).pipeline).toBe(
				change === "saved pipeline" ? "test" : undefined,
			);
		} finally {
			gate.resolve();
			setStreamingProcedureDepsForTest(null);
		}
	},
);

function holdVideoVerdict() {
	const settle = stagingModule.stagedChangeSettled;
	spyOn(stagingModule, "stagedChangeSettled").mockImplementation(() => {
		const result = settle();
		if (result !== undefined) reached.resolve();
		return result;
	});
	const attemptId = "held-video";
	expect(
		stageConfigChange(
			{
				attemptId,
				startedAt: 1,
				candidate: { resolution: "720p" },
				previous: { resolution: "1080p" },
			},
			{
				markerPath: "unused",
				readMarker: () => undefined,
				writeMarker: () => {},
				removeMarker: () => {},
			},
		),
	).toBe(true);
	return () => commitStagedConfigChange(attemptId);
}

test("autostart validates settings only after the held verdict settles", async () => {
	spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.2"]);
	getConfig().pipeline = "old-unoffered-pipeline";
	const finish = holdVideoVerdict();
	const starting = autoStartStream();
	try {
		await awaitLaunchBoundary(starting);
		getConfig().pipeline = "test";
	} finally {
		finish();
	}
	await starting;
	expect(onTheAir()).toMatchObject({
		pipeline: "test",
		resolution: "1280x720",
	});
});

test.each(["cleared", "planned shutdown", "same marker updated"] as const)(
	"restoration rejudges a marker %s during the admission wait",
	async (change) => {
		await streaming({ resolution: "1080p" });
		await loseEngine();
		const finish = holdVideoVerdict();
		const restoring = restore();
		try {
			await awaitLaunchBoundary(restoring);
			if (change === "cleared") armed = undefined;
			if (change === "planned shutdown") {
				const marker = readArmedStreamMarker();
				if (marker === undefined) throw new Error("expected an armed stream");
				armed = JSON.stringify({
					...marker,
					plannedShutdown: { reason: "shutdown", at: 1 },
				});
			}
		} finally {
			finish();
		}
		if (change === "same marker updated") {
			expect(await restoring).toMatchObject({ result: "recovered" });
			expect(onTheAir()?.resolution).toBe("1280x720");
		} else {
			expect(await restoring).toMatchObject({ result: "blocked" });
			expect(engine.startRequests).toHaveLength(1);
		}
	},
);

const crashedChange = (staging: typeof defaultStagingDeps) =>
	stageConfigChange(
		{
			attemptId: "crashed",
			startedAt: 1,
			candidate: { resolution: "720p" },
			previous: { resolution: "1080p" },
		},
		staging,
	);

test("a resolution applied live is what an engine restart restores, and the restart after it", async () => {
	await streaming({ resolution: "1080p" });
	expect(applyLive({ resolution: "720p" })).toEqual({ resolution: "720p" });
	await restart();
	await restart();
	expect(engine.startRequests.map(({ resolution }) => resolution)).toEqual([
		"1920x1080",
		"1280x720",
		"1280x720",
	]);
});

test("a resolution saved for the next Start is not what a second engine restart restores", async () => {
	await streaming({ resolution: "1080p" });
	expect(await forNextStart({ resolution: "2160p" })).toMatchObject({
		success: true,
	});
	await restart();
	await restart();
	expect(engine.startRequests.map(({ resolution }) => resolution)).toEqual([
		"1920x1080",
		"1920x1080",
		"1920x1080",
	]);
	expect(await disk()).toMatchObject({ resolution: "2160p" });
});

test("a resolution the stream was started without is not taken from the next Start's save by an engine restart", async () => {
	await streaming({});
	expect(await forNextStart({ resolution: "2160p" })).toMatchObject({
		success: true,
	});
	await restart();
	expect(onTheAir()).not.toHaveProperty("resolution");
});

test("a resolution cleared only in storage stays as launched, not the next Start's save", async () => {
	await streaming({ resolution: "1080p" });
	// change-config never sends a resolution clear, so the engine keeps 1080p.
	applyLive({ resolution: null });
	expect(await forNextStart({ resolution: "2160p" })).toMatchObject({
		success: true,
	});
	await restart();
	expect(onTheAir()?.resolution).toBe("1920x1080");
});

test("the layout the stream ran with is what an engine restart restores, until it is disabled live", async () => {
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => ({
			caps: { ...CAPS, features: [COMPOSITION_FEATURE] },
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
	const layout = {
		secondary_input_id: "camera-b",
		layout: "pip-top-right",
	} as const;
	await streaming({ composition: layout });
	await restart();
	applyLive({ composition: null });
	await restart();
	expect(engine.startRequests.map(({ composition }) => composition)).toEqual([
		layout,
		layout,
		undefined,
	]);
});

test("a video source switched live is what an engine restart restores", async () => {
	await streaming({ selected_video_input: "/dev/video9" });
	await OTHER_LIVE_CHANGES["the video source"]?.();
	const switched = getConfig().selected_video_input;
	expect(switched).not.toBe("/dev/video9");
	await restart();
	expect(engine.startRequests.map(({ input_id }) => input_id)).toEqual([
		"/dev/video9",
		switched,
	]);
});

test("a video source picked while the engine is down is the next Start's, not the restoration's", async () => {
	await streaming({ selected_video_input: "/dev/video9" });
	await loseEngine();
	updateStatus(false);
	await OTHER_LIVE_CHANGES["the video source"]?.();
	expect((await restore()).result).toBe("recovered");
	expect(onTheAir()?.input_id).toBe("/dev/video9");
	expect(await disk()).toMatchObject({ source: "hdmi-rx" });
});

test("a bitrate changed live is what an engine restart restores", async () => {
	liveEngine();
	await streaming({});
	await OTHER_LIVE_CHANGES["the bitrate"]?.();
	await restart();
	expect(
		engine.startRequests.map(({ bitrate }) => bitrate.max_bitrate),
	).toEqual([8000, 4000]);
});

test("a change proven by reconciliation after a backend restart is what an engine restart restores", async () => {
	await streaming({ resolution: "1080p" });
	const staging = {
		...defaultStagingDeps,
		markerPath: join(directory, "config.inflight.json"),
	};
	expect(crashedChange(staging)).toBe(true);
	// The backend that staged it dies; the engine keeps running the change.
	releaseStagedConfigChange();
	await restartBackend();
	expect(
		reconcileInflightConfigChange(
			{
				streaming: true,
				resolution: "720p",
				pipelinePlaying: true,
				framesEmitted: 1,
			},
			staging,
		),
	).toBe("persisted_candidate");
	await restart();
	expect(onTheAir()?.resolution).toBe("1280x720");
	expect(await disk()).toMatchObject({ resolution: "720p" });
});

test("an applied change whose config.json write fails is still what an engine restart restores, and stays for reconciliation", async () => {
	await streaming({ resolution: "1080p" });
	const staging = {
		...defaultStagingDeps,
		markerPath: join(directory, "config.inflight.json"),
	};
	expect(crashedChange(staging)).toBe(true);
	setConfigFilePath(join(directory, "unwritable", "config.json"));
	try {
		expect(() => commitStagedConfigChange("crashed")).toThrow();
	} finally {
		setConfigFilePath(join(directory, "config.json"));
	}
	expect(readInflightMarker(staging)?.candidate).toEqual({
		resolution: "720p",
	});
	await restart();
	expect(onTheAir()?.resolution).toBe("1280x720");
});

// ─── Only what the engine acknowledged, from the request actually sent ────────

const sentBitrates = () =>
	engine.startRequests.map(({ bitrate }) => bitrate.max_bitrate);
/** The running engine answers live bitrates with `answer`. */
const answerBitrate = (answer: (max_bitrate: number) => Promise<unknown>) =>
	Object.assign(Reflect.get(engine.backend, "client"), {
		setBitrate: ({ max_bitrate }: { max_bitrate: number }) =>
			answer(max_bitrate),
	});

test.each([
	[
		"refused",
		async (_max_bitrate: number): Promise<never> => {
			throw new CerastreamRpcError(
				-32602,
				"invalid params",
				"cerastream.params.invalid",
				1,
			);
		},
	],
	[
		"left to the source",
		async (max_bitrate: number) => ({
			applied: { max_bitrate },
			bitrate_control: "source-fixed",
			reason: "passthrough",
		}),
	],
] as const)(
	"a live bitrate the engine %s is not what an engine restart restores",
	async (_how, answer) => {
		await streaming({});
		answerBitrate(answer);
		spyOn(engine.backend["deps"], "getConfig").mockImplementation(getConfig);
		expect(await engine.backend.setBitrate({ max_br: 4000 })).toBeUndefined();
		expect(await disk()).toMatchObject({ max_br: 8000 });
		await restart();
		expect(sentBitrates()).toEqual([8000, 8000]);
	},
);

test("a live bitrate the engine had not answered when it died is not what the restart restores", async () => {
	await streaming({});
	const sent = Promise.withResolvers<void>();
	const answered = Promise.withResolvers<void>();
	answerBitrate(async (max_bitrate) => {
		sent.resolve();
		await answered.promise;
		return { applied: { max_bitrate } };
	});
	const pending = engine.backend.setBitrate({ max_br: 4000 });
	await sent.promise;
	await loseEngine();
	answered.resolve();
	expect(await pending).toBeUndefined();
	await engine.backend.settle();
	expect((await restore()).result).toBe("recovered");
	expect(sentBitrates()).toEqual([8000, 8000]);
});

test.each([8000, 7000])(
	"recovery restores the acknowledged live ceiling without overwriting a newer %i kbps preference",
	async (savedCeiling) => {
		engine.dispose();
		engine = evidenceHarness(false, {
			schemaVersion: "0.24.0",
			configStore: { getConfig, saveConfig },
		});
		await streaming({});
		const sent = Promise.withResolvers<void>();
		const answered = Promise.withResolvers<void>();
		answerBitrate(async (max_bitrate) => {
			sent.resolve();
			await answered.promise;
			return { applied: { max_bitrate }, bitrate_control: "encoder" };
		});

		const pending = engine.backend.setBitrate({ max_br: 4000 });
		await sent.promise;
		const preference = await forNextStart({ max_br: savedCeiling });
		answered.resolve();

		expect(preference).toMatchObject({
			success: true,
			applied: { max_br: savedCeiling },
		});
		expect(await pending).toBeUndefined();
		expect(await disk()).toMatchObject({ max_br: savedCeiling });

		await restart();

		expect(sentBitrates()).toEqual([8000, 4000]);
		const freshConfig = await call(getConfigProcedure, undefined, context());
		expect({
			disk: (await disk()).max_br,
			browser: freshConfig.max_br,
		}).toEqual({ disk: savedCeiling, browser: savedCeiling });
	},
);

test("two live bitrates the engine applied in turn restore the second", async () => {
	await streaming({});
	answerBitrate(async (max_bitrate) => ({
		applied: { max_bitrate },
		bitrate_control: "encoder",
	}));
	const writes = [4000, 5000].map((max_br) =>
		engine.backend.setBitrate({ max_br }),
	);
	expect(await Promise.all(writes)).toEqual([4000, 5000]);
	await engine.backend.settle();
	await restart();
	expect(sentBitrates()).toEqual([8000, 5000]);
});

/** The engine (again) reports the failover-rate-policy feature. */
const advertise = async () => {
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => ({
			caps: { ...CAPS, features: ["failover-rate-policy"] },
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
};

test("a bitrate, balancer and failover policy saved while the engine prepares the Start are not what a restart restores", async () => {
	await advertise();
	keepMarker();
	Object.assign(getConfig(), {
		balancer: "adaptive",
		failover_rate_policy: "retime",
	});
	saveConfig();
	await AWAITS["engine start preparation"]?.();
	const started = start();
	await reached.promise;
	expect(
		await forNextStart({
			max_br: 4000,
			balancer: "fixed",
			failover_rate_policy: "adapt",
		}),
	).toMatchObject({ success: true });
	gate.resolve();
	expect(await started).toMatchObject({ success: true });
	await loseEngine();
	// The reconnect heal reads the engine's capabilities again before restoring.
	await advertise();
	expect((await restore()).result).toBe("recovered");
	expect(
		engine.startRequests.map(({ bitrate, failover_rate_policy }) => [
			bitrate.max_bitrate,
			bitrate.balancer,
			failover_rate_policy,
		]),
	).toEqual([
		[8000, "adaptive", "retime"],
		[8000, "adaptive", "retime"],
	]);
});

/**
 * cerastream's reload as CeraUI sends it (no live target): it applies the encoder
 * ceiling and the failover policy, echoes everything it was sent, and answers
 * `next-session` for an audio backend alone.
 */
const reloadLikeCerastream = async (params: ReloadConfigParams) => ({
	applied: params,
	bitrate_control: "encoder",
	...(params.audio?.backend === undefined ? {} : { applies: "next-session" }),
});
test.each([
	["without", {}],
	["with", { audio_backend: "pipewire" }],
] as const)(
	"a reload %s an audio backend restores only the bitrate and failover policy it applied",
	async (_with, backend) => {
		await advertise();
		await streaming({ balancer: "adaptive", failover_rate_policy: "retime" });
		Object.assign(Reflect.get(engine.backend, "client"), {
			reloadConfig: reloadLikeCerastream,
		});
		spyOn(Reflect.get(engine.backend, "deps"), "getConfig").mockImplementation(
			getConfig,
		);
		Object.assign(getConfig(), {
			max_br: 4000,
			balancer: "fixed",
			srt_latency: 3000,
			failover_rate_policy: "adapt",
			...backend,
		});
		engine.backend.reloadConfig();
		await engine.backend.settle();
		await loseEngine();
		await advertise();
		expect((await restore()).result).toBe("recovered");
		const restored = onTheAir();
		expect([
			restored?.bitrate.max_bitrate,
			restored?.failover_rate_policy,
			restored?.bitrate.balancer,
			restored?.srt.latency_ms,
		]).toEqual([4000, "adapt", "adaptive", 2000]);
	},
);

test("a live switch to an input of another pipeline restores that input on the pipeline that ran", async () => {
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => ({
			caps: {
				...CAPS,
				sources: [
					...CAPS.sources,
					{
						id: "other",
						supports_audio: true,
						supports_resolution_override: true,
						supports_framerate_override: true,
						default_resolution: "1080p",
						default_framerate: 30,
					},
				],
			},
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
	await streaming({ selected_video_input: "/dev/video9" });
	setStreamingProcedureDepsForTest({
		getSourcesMessage: () =>
			({ sources: [{ ...HDMI, pipelineId: "other" }] }) as never,
	});
	try {
		applySwitchInputFollow("hdmi-rx", { success: true });
	} finally {
		setStreamingProcedureDepsForTest(null);
	}
	expect(getConfig().pipeline).toBe("other");
	await restart();
	expect(
		engine.startRequests.map(({ pipeline, input_id }) => [pipeline, input_id]),
	).toEqual([
		["test", "/dev/video9"],
		["test", "hdmi-rx"],
	]);
});

/** The production marker file, in a directory a test can make unwritable. */
function markerFile() {
	const dir = join(directory, "marker");
	mkdirSync(dir);
	const deps = defaultArmedStreamMarkerDeps;
	const previous = deps.markerPath;
	const path = join(dir, "stream.armed.json");
	Object.defineProperty(deps, "markerPath", { value: path });
	spyOn(deps, "readBootId").mockReturnValue("boot");
	spyOn(streamSessionProductionDeps, "onStreamArmed").mockImplementation(() => {
		armStreamRestoration();
	});
	return {
		dir,
		path,
		release: () => {
			chmodSync(dir, 0o700);
			if (existsSync(path)) chmodSync(path, 0o600);
			Object.defineProperty(deps, "markerPath", { value: previous });
		},
	};
}

test("a marker that cannot follow an applied change is retired, never restored stale", async () => {
	const marker = markerFile();
	try {
		await launch({ resolution: "1080p" });
		chmodSync(marker.dir, 0o500);
		expect(applyLive({ resolution: "720p" })).toEqual({ resolution: "720p" });
		await loseEngine();
		expect(await restore()).toEqual({ result: "blocked", reason: "no_marker" });
		expect(engine.startRequests).toHaveLength(1);
	} finally {
		marker.release();
	}
});

test("an operator Stop whose marker cannot be deleted leaves nothing any restart could restore", async () => {
	const marker = markerFile();
	try {
		await launch({});
		chmodSync(marker.dir, 0o500);
		await stop();
		expect(await Bun.file(marker.path).text()).toBe("");
		expect(await restore()).toEqual({ result: "blocked", reason: "no_marker" });
		expect(engine.startRequests).toHaveLength(1);
	} finally {
		marker.release();
	}
});

test("an operator Stop whose marker can be neither deleted nor emptied is never restored by this process", async () => {
	const marker = markerFile();
	try {
		await launch({});
		chmodSync(marker.path, 0o400);
		chmodSync(marker.dir, 0o500);
		await stop();
		expect(await restore()).toEqual({ result: "blocked", reason: "no_marker" });
		expect(engine.startRequests).toHaveLength(1);
	} finally {
		marker.release();
	}
});

test("a layout the engine refuses on restoration restores the primary input alone", async () => {
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => ({
			caps: { ...CAPS, features: [COMPOSITION_FEATURE] },
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
	const layout = {
		secondary_input_id: "camera-b",
		layout: "pip-top-right",
	} as const;
	await streaming({ composition: layout });
	// The second camera is unplugged before the engine comes back.
	wrapClient((client) => {
		const raw = Reflect.get(client, "rawRequest");
		return {
			rawRequest: async (method: string, params: StartParams) => {
				if (method === "start" && params.composition !== undefined)
					throw new CerastreamRpcError(
						-32602,
						"invalid params: secondary-unavailable: capture input 'camera-b' is not available",
						"cerastream.params.invalid",
						null,
						{
							code: "cerastream.params.invalid",
							capture_causes: [
								{ device: "camera-b", cause: "secondary-unavailable" },
							],
						},
					);
				return raw(method, params);
			},
		};
	});
	await restart();
	await restart();
	expect(engine.startRequests.map(({ composition }) => composition)).toEqual([
		layout,
		undefined,
		undefined,
	]);
});

const RESTORE_AWAITS: typeof AWAITS = {
	...AWAITS,
	"runtime reconcile": () => {
		spyOn(streamSessionProductionDeps, "queryRuntime").mockImplementation(
			async () => {
				await hold();
				return "idle";
			},
		);
	},
};
test.each(
	Object.keys(RESTORE_AWAITS).flatMap((point) =>
		Object.keys(LATER)
			.filter((name) => name !== "Auto")
			.map((name) => [name, point] as const),
	),
)(
	"%s saved during %s of a restoration counts for the next Start",
	async (name, point) => {
		const choice = later(name);
		await running("Primary", "mix");
		await loseEngine();
		await RESTORE_AWAITS[point]?.();
		const restoring = restore();
		await Promise.race([reached.promise, restoring]);
		expect(await choice.save()).toMatchObject({ success: true });
		gate.resolve();
		expect((await restoring).result).toBe("recovered");
		expect(launchedAudio().at(-1)).toEqual(PRESSED.Primary.mix);
		expect(probe.mock.calls.at(-1)).toEqual(PROBED.Primary);
		await expectSaved("Primary", "mix", choice);
	},
);

test("a silent stream is still silent after an engine restart and says so", async () => {
	await running("No audio", "mix");
	await pick("Primary");
	await loseEngine();
	updateStatus(false);
	expect((await offActive()).snapshot).toBe(false);
	expect((await restore()).result).toBe("recovered");
	expect(launchedAudio().at(-1)).toEqual(silent);
	expect(await offActive()).toEqual({ snapshot: true, pulled: true });
});

test("a marker from before the mix was recorded restores its pick with the saved mix and backend", async () => {
	await running("Primary", "mix");
	const marker = JSON.parse(armed ?? "");
	delete marker.config.audio_inputs;
	armed = JSON.stringify(marker);
	getConfig().asrc = "Second";
	getConfig().audio_inputs = structuredClone(otherMix);
	getConfig().audio_backend = "pipewire";
	expect(await restart()).toEqual({
		...mixed(wire("Primary", [1]), wire("Second", [1])),
		backend: "pipewire",
	});
});

/** The first look of the real check, without its wait. */
const lookForMicrophone = () =>
	spyOn(audio, "asrcProbe").mockImplementation(async (asrc) => {
		if (isBluetoothAudioSourceId(asrc))
			await audio.refreshBluetoothAudioDevices();
		if (!(asrc in audio.getAudioDevices()))
			throw new audio.AudioProbeTimeoutError(asrc);
		return asrc;
	});
const BLUETOOTH = "bluealsa:DEV=AA:BB:CC:11:22:33,PROFILE=sco";
const BLUETOOTH_SHAPES = ["the main input", "another mix input"] as const;
const bluetoothOnTheWire = (as: (typeof BLUETOOTH_SHAPES)[number]) =>
	as === "the main input"
		? { mode: "device" as const, device: BLUETOOTH, delay_ms: 0 }
		: mixed(wire("Primary", [1]), {
				...wire("", [2]),
				input_id: BLUETOOTH,
			});
/** A saved Bluetooth microphone, listed, and the save that takes it off the list. */
async function savedBluetooth(as: (typeof BLUETOOTH_SHAPES)[number]) {
	const id = await listBluetoothMic();
	lookForMicrophone();
	getConfig().asrc = as === "the main input" ? id : "Primary";
	getConfig().audio_inputs =
		as === "the main input"
			? undefined
			: [entry("Primary", [1]), entry(id, [2])];
	saveConfig();
	return async () => {
		getConfig().audio_backend = "pipewire";
		saveConfig();
		await audio.refreshBluetoothAudioDevices();
	};
}

const ENTRIES: Record<
	string,
	(saveBackend: () => Promise<void>) => Promise<unknown>
> = {
	"the Start button": async (saveBackend) => {
		GATES["update admission"]?.();
		const started = start();
		await reached.promise;
		await saveBackend();
		gate.resolve();
		return started;
	},
	"a retried Start": async (saveBackend) => {
		await AWAITS["start retry wait"]?.();
		const started = start();
		await reached.promise;
		await saveBackend();
		gate.resolve();
		return started;
	},
	"an automatic start": async (saveBackend) => {
		spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.2"]);
		GATES["relay address lookup"]?.();
		const started = autoStartStream();
		await reached.promise;
		await saveBackend();
		gate.resolve();
		return started;
	},
	"a restart for a new stream profile": async (saveBackend) => {
		expect(await start()).toMatchObject({ success: true });
		spyOn(streamSessionProductionDeps, "stopRuntime").mockImplementation(
			async () => {
				await hold();
				return engine.backend.confirmStop();
			},
		);
		const configured = setProfile();
		await reached.promise;
		await saveBackend();
		gate.resolve();
		return configured;
	},
	"an engine restart": async (saveBackend) => {
		keepMarker();
		expect(await start()).toMatchObject({ success: true });
		await saveBackend();
		return restart();
	},
	"a retried engine restart": async (saveBackend) => {
		keepMarker();
		expect(await start()).toMatchObject({ success: true });
		await loseEngine();
		await AWAITS["start retry wait"]?.();
		const restoring = restore();
		await reached.promise;
		await saveBackend();
		gate.resolve();
		return restoring;
	},
};
test.each(
	Object.keys(ENTRIES).flatMap((name) =>
		BLUETOOTH_SHAPES.map((as) => [name, as] as const),
	),
)(
	"%s launches its Bluetooth microphone as %s although another audio backend is saved meanwhile",
	async (name, as) => {
		try {
			const saveBackend = await savedBluetooth(as);
			let launches = 0;
			await ENTRIES[name]?.(async () => {
				launches = launchedAudio().length;
				await saveBackend();
			});
			expect(launchedAudio().slice(launches)).toEqual([bluetoothOnTheWire(as)]);
			// The list is the saved backend's again once the launch is done.
			expect(Object.values(audio.getAudioDevices())).not.toContain(BLUETOOTH);
			expect(await disk()).toMatchObject({ audio_backend: "pipewire" });
		} finally {
			await unlistBluetoothMic();
		}
	},
);

test("a Bluetooth microphone that dropped is waited for after an engine restart", async () => {
	try {
		await savedBluetooth("the main input");
		keepMarker();
		expect(await start()).toMatchObject({ success: true });
		await pick("Primary");
		await unlistBluetoothMic();
		spyOn(audio, "asrcProbe").mockImplementation(async (asrc) => {
			await hold();
			return asrc;
		});
		await loseEngine();
		const restoring = restore();
		await Promise.race([reached.promise, restoring]);
		await listBluetoothMic();
		gate.resolve();
		expect((await restoring).result).toBe("recovered");
		expect(launchedAudio().at(-1)).toEqual(
			bluetoothOnTheWire("the main input"),
		);
	} finally {
		await unlistBluetoothMic();
	}
});

test("an unplugged microphone is waited for after an engine restart although another one is saved", async () => {
	await running("Second", "single");
	await pick("Primary");
	audio.setMockAudioDevicesProvider(() => ({ Primary: "hw:CARD=primary" }));
	expect(await restart()).toEqual(device("Second"));
	expect(probe.mock.calls.at(-1)).toEqual(["Second"]);
});

function reenumerate(from: string, to: string) {
	const devices = {
		Primary: "hw:CARD=primary",
		Second: "hw:CARD=second",
		Third: "hw:CARD=third",
	};
	Reflect.deleteProperty(devices, from);
	const successor = audio.audioIdentitySuccessor;
	audio.setMockAudioDevicesProvider(() => ({ ...devices }));
	spyOn(audio, "audioIdentitySuccessor").mockImplementation((asrc) =>
		successor(
			asrc,
			new Map([[to, { stable_id: "mic" }]]) as never,
			devices,
			new Map([[from, "mic"]]),
		),
	);
}

test("a microphone that re-enumerated is restored under its new id", async () => {
	await running("Second", "single");
	await pick("Primary");
	reenumerate("Second", "Third");
	expect(await restart()).toEqual(device("Third"));
});

test.each(SHAPES)(
	"a microphone that re-enumerates while the stream is restored is launched under its new id (%s)",
	async (shape) => {
		await running("Primary", shape);
		await loseEngine();
		GATES["bond preparation"]?.();
		const restoring = restore();
		await reached.promise;
		reenumerate("Primary", "Third");
		gate.resolve();
		expect((await restoring).result).toBe("recovered");
		expect(launchedAudio().at(-1)).toEqual(
			shape === "mix"
				? mixed(wire("Third", [1]), wire("Second", [2]))
				: device("Third"),
		);
	},
);

test("a microphone muted live that re-enumerated is still muted after an engine restart", async () => {
	liveEngine();
	await running("Primary", "mix");
	await liveEdit("Primary", { mute: true });
	reenumerate("Primary", "Third");
	expect(await restart()).toEqual(
		mixed({ ...wire("Third", [1]), mute: true }, wire("Second", [2])),
	);
});

const ORIGINAL_MIC = "usb:1a2b:3c4d:rekey-mic";
const UNRELATED_MIC = "usb:1a2b:3c4d:unrelated-mic";

async function physicalMicScan(
	ids: readonly string[],
	usb?: {
		readonly instance: string;
		readonly port: string;
		readonly product: string;
	},
) {
	const sound = join(directory, "identity-cards");
	await rm(sound, { recursive: true, force: true });
	await mkdir(sound);
	for (const [index, id] of ids.entries()) {
		const card = join(sound, `card${index}`);
		await mkdir(join(card, `pcmC${index}D0c`), { recursive: true });
		await Bun.write(join(card, "id"), `${id}\n`);
		if (usb !== undefined) {
			const parent = join(directory, usb.instance, usb.port);
			const iface = join(parent, `${usb.port}:1.0`);
			await mkdir(iface, { recursive: true });
			await Bun.write(
				join(parent, "uevent"),
				`DEVTYPE=usb_device\nPRODUCT=${usb.product}/100\n`,
			);
			await symlink(iface, join(card, "device"));
		}
	}
	return sound;
}

async function listPhysicalMics(
	...cards: ReadonlyArray<readonly [id: string, stableId: string]>
) {
	const sound = await physicalMicScan(cards.map(([id]) => id));
	await audio.updateAudioDevices(sound);
	await answerPhysicalMics(...cards);
	await audio.broadcastAudioSources();
}

async function answerPhysicalMics(
	...cards: ReadonlyArray<
		readonly [id: string, stableId: string, physicalGroupId?: string]
	>
) {
	await refreshEngineDeviceCache({
		fetchEngineDevices: async () => ({
			devices: cards.map(([id, stable_id, physical_group_id]) => ({
				alsa_card_id: id,
				input_id: `hw:CARD=${id}`,
				device_path: `hw:CARD=${id}`,
				media_class: "audio",
				display_name: "Recovery microphone",
				stable_id,
				...(physical_group_id === undefined ? {} : { physical_group_id }),
			})),
		}),
	});
}

test.each([
	{ name: "the coherent original", instance: "original" },
	{ name: "an indistinguishable same-report replacement", instance: "other" },
	{
		name: "the same identity moved with a stale roster port",
		instance: "original",
		port: "5-2",
	},
	{ name: "a different USB model at the same port", product: "1a2b/3c4e" },
	{ name: "a different reported identity", differentId: true },
	{ name: "a duplicated identity", duplicate: true },
	{ name: "a scanned input omitted by the roster", missing: true },
	{
		name: "a legacy address-only marker despite the model mismatch",
		product: "1a2b/3c4e",
		legacy: true,
	},
])(
	"Start and restoration with $name at the saved selector",
	async ({
		instance,
		product,
		port,
		differentId,
		duplicate,
		missing,
		legacy,
	}) => {
		const peer = await scopedStartPeer("legacy-success");
		const clients: CerastreamClient[] = [];
		onTestFinished(async () => {
			for (const client of clients) await client.close();
		});
		engine.dispose();
		engine = evidenceHarness(false, {
			connectPeer: async (opts) => {
				const client = await connect({ ...opts, socketPath: peer.path });
				clients.push(client);
				return client;
			},
		});
		setEngineAudioChangeHandler(() => {});
		const sameRow = ["micOld", ORIGINAL_MIC, "usb:5-1"] as const;
		const original = {
			instance: "original",
			port: "5-1",
			product: "1a2b/3c4d",
		};
		const expectedAudio = mixed({
			...wire("", [1]),
			input_id: "hw:CARD=micOld",
		});
		const changedRow = ["micOld", UNRELATED_MIC, "usb:5-1"] as const;
		try {
			await audio.updateAudioDevices(
				await physicalMicScan(["micOld"], original),
			);
			await answerPhysicalMics(sameRow);
			keepMarker();
			getConfig().asrc = "Pipeline default";
			getConfig().audio_inputs = [entry("micOld", [1])];
			saveConfig();
			expect(await start()).toMatchObject({ success: true });
			expect(peer.startAudio).toEqual([expectedAudio]);
			expect(readArmedStreamMarker()?.config.audio_physical_ids).toEqual({
				micOld: ORIGINAL_MIC,
			});
			const saved = await Bun.file(getConfigFilePath()).text();
			if (legacy) {
				const marker = readArmedStreamMarker();
				if (marker === undefined) throw new Error("expected an armed stream");
				const {
					audio_physical_ids: _physical,
					audio_unverified_ids: _unverified,
					...config
				} = marker.config;
				armed = JSON.stringify({ ...marker, config });
			}

			await loseEngine();
			await audio.updateAudioDevices(
				await physicalMicScan(duplicate ? ["micOld", "micTwin"] : ["micOld"], {
					instance: instance ?? "other",
					port: port ?? original.port,
					product: product ?? original.product,
				}),
			);
			if (missing) await answerPhysicalMics();
			else if (differentId) await answerPhysicalMics(changedRow);
			else if (duplicate)
				await answerPhysicalMics(sameRow, ["micTwin", ORIGINAL_MIC, "usb:5-2"]);
			else await answerPhysicalMics(sameRow);
			const failures = spyOn(
				streamSessionProductionDeps,
				"reportTerminalFailure",
			);
			if (instance !== undefined || legacy) {
				expect((await restore()).result).toBe("recovered");
				expect(peer.startAudio).toEqual([expectedAudio, expectedAudio]);
				if (legacy) {
					expect(readArmedStreamMarker()?.config).not.toHaveProperty(
						"audio_physical_ids",
					);
				}
				if (port !== undefined) {
					await loseEngine();
					expect(await reconcileStreamSession()).toBe("idle");
					expect(await start()).toMatchObject({ success: true });
					expect(peer.startAudio).toEqual([
						expectedAudio,
						expectedAudio,
						expectedAudio,
					]);
				}
			} else {
				expect(await restore()).toMatchObject({
					result: "failed",
					reason: "start_failed",
				});
				expect(failures.mock.calls.map(([failure]) => failure.class)).toEqual([
					"audio_source_unavailable",
				]);
				expect(peer.startAudio).toEqual([expectedAudio]);
				expect(await Bun.file(getConfigFilePath()).text()).toEqual(saved);

				if (differentId) {
					// A fresh press captures the current report. Change it only after
					// admission so this attempt has an expected identity to enforce.
					await answerPhysicalMics(sameRow);
					GATES["update admission"]?.();
				}
				const starting = start();
				if (differentId) {
					try {
						await awaitLaunchBoundary(starting);
						await answerPhysicalMics(changedRow);
					} finally {
						gate.resolve();
					}
				}
				expect(await starting).toMatchObject({
					success: false,
					failure: { class: "audio_source_unavailable" },
				});
				expect(peer.startAudio).toEqual([expectedAudio]);
			}
			expect(await Bun.file(getConfigFilePath()).text()).toEqual(saved);
		} finally {
			await listPhysicalMics();
			audio.resetRememberedAudioIdentities();
			setEngineAudioChangeHandler(undefined);
		}
	},
);

async function awaitLaunchBoundary(finishing: Promise<unknown>) {
	expect(
		await Promise.race([
			reached.promise.then(() => "audio boundary"),
			finishing.then(() => "completed before audio boundary"),
		]),
	).toBe("audio boundary");
}

test.each([
	"waiting for the microphone",
	"subscribing the engine client",
	"preparing a scoped engine Start",
] as const)(
	"restoration sends the known physical microphone's new id exactly once after its address is recycled while %s",
	async (stage) => {
		// Drive the same ALSA scan and inventory join in one controlled hotplug tick.
		setEngineAudioChangeHandler(() => {});
		try {
			if (stage === "preparing a scoped engine Start") {
				engine.dispose();
				engine = evidenceHarness(false, { schemaVersion: "0.25.0" });
			}
			await listPhysicalMics(["micOld", ORIGINAL_MIC]);
			keepMarker();
			liveEngine();
			getConfig().asrc = "micOld";
			getConfig().audio_inputs = [entry("micOld", [1]), entry("Second", [2])];
			getConfig().audio_backend = "alsa";
			saveConfig();
			expect(await start()).toMatchObject({ success: true });
			await liveEdit("micOld", { mute: true, gain_db: -9, delay_ms: 120 });
			expect(await pick("Third")).toMatchObject({ success: true });
			getConfig().audio_backend = "pipewire";
			saveConfig();
			const saved = await disk();
			await loseEngine();
			const launches = engine.startRequests.length;
			spyOn(audio, "asrcProbe").mockRestore();

			if (stage === "waiting for the microphone") {
				await listPhysicalMics();
				const notify = notifications.notificationBroadcast;
				spyOn(notifications, "notificationBroadcast").mockImplementation(
					(...args) => {
						if (args[0] === "asrc_not_found") reached.resolve();
						return notify(...args);
					},
				);
			} else if (stage === "subscribing the engine client") {
				spyOn(engine.backend["deps"], "connect").mockRestore();
				holdStreamSubscription();
			} else {
				spyOn(engine.backend["deps"], "connect").mockRestore();
				wrapClient(() => ({
					getCapabilities: async () => ({
						...CAPS,
						features: [ATTEMPT_SCOPED_START_FEATURE],
					}),
					prepareStart: async (
						submit?: Parameters<CerastreamClient["prepareStart"]>[0],
					) => {
						submit?.(undefined);
						await hold();
						return { attempt_id: "rekey-attempt", expires_in_ms: 10_000 };
					},
					cancelStart: async (attempt: unknown) => attempt,
				}));
			}
			const restoring = restore();
			try {
				expect(
					await Promise.race([
						reached.promise.then(() => "rekey boundary"),
						restoring.then(({ result }) => result),
					]),
				).toBe("rekey boundary");
				expect(engine.startRequests.slice(launches)).toEqual([]);
				await listPhysicalMics(
					["micNew", ORIGINAL_MIC],
					["micOld", UNRELATED_MIC],
				);
				expect(
					audio
						.deriveAudioSources()
						.filter(({ id }) => id === "micNew" || id === "micOld")
						.map(({ id, stable_id }) => [id, stable_id]),
				).toEqual([
					["micNew", ORIGINAL_MIC],
					["micOld", UNRELATED_MIC],
				]);
			} finally {
				gate.resolve();
			}

			expect((await restoring).result).toBe("recovered");
			expect(launchedAudio().slice(launches)).toEqual([
				{
					...mixed(
						{
							input_id: "hw:CARD=micNew",
							tracks: [1],
							mute: true,
							gain_db: -9,
							delay_ms: 120,
						},
						wire("Second", [2]),
					),
					backend: "alsa",
				},
			]);
			if (stage === "preparing a scoped engine Start")
				expect(engine.startRequests.at(-1)).toHaveProperty(
					"attempt_id",
					"rekey-attempt",
				);
			expect(await disk()).toEqual(saved);
		} finally {
			audio.clearAsrcProbeReject();
			await listPhysicalMics();
			audio.resetRememberedAudioIdentities();
			setEngineAudioChangeHandler(undefined);
		}
	},
	20_000,
);

test.each([
	"missing at the real probe",
	"ambiguous at late dispatch",
	"only in a stale engine roster at dispatch",
] as const)(
	"restoration never opens the unrelated occupant when the pinned mic is %s",
	async (when) => {
		setEngineAudioChangeHandler(() => {});
		try {
			await listPhysicalMics(["micOld", ORIGINAL_MIC]);
			await running("micOld", "single");
			expect(await pick("Third")).toMatchObject({ success: true });
			const failures = spyOn(
				streamSessionProductionDeps,
				"reportTerminalFailure",
			);
			await loseEngine();
			const launches = engine.startRequests.length;
			spyOn(audio, "asrcProbe").mockRestore();
			if (when === "missing at the real probe") {
				await listPhysicalMics(["micOld", UNRELATED_MIC]);
				const notify = notifications.notificationBroadcast;
				spyOn(notifications, "notificationBroadcast").mockImplementation(
					(...args) => {
						if (args[0] === "asrc_not_found") reached.resolve();
						return notify(...args);
					},
				);
			} else holdStreamSubscription();

			const restoring = restore();
			try {
				await awaitLaunchBoundary(restoring);
				expect(engine.startRequests.slice(launches)).toEqual([]);
				if (when === "ambiguous at late dispatch")
					await listPhysicalMics(
						["micOld", UNRELATED_MIC],
						["micNew", ORIGINAL_MIC],
						["micAlso", ORIGINAL_MIC],
					);
				if (when === "only in a stale engine roster at dispatch") {
					const sound = await physicalMicScan(["micNew", "micOld"]);
					await refreshEngineDeviceCache({
						fetchEngineDevices: async () => {
							throw new Error("list-devices unreachable during hotplug");
						},
					});
					await audio.updateAudioDevices(sound);
				}
			} finally {
				audio.clearAsrcProbeReject();
				gate.resolve();
			}
			const result = await restoring;
			expect(launchedAudio().slice(launches)).toEqual([]);
			expect(result).toMatchObject({
				result: "failed",
				reason: "start_failed",
			});
			expect(failures.mock.calls.map(([failure]) => failure.class)).toEqual([
				"audio_source_unavailable",
			]);
			expect(await disk()).toMatchObject({ asrc: "Third" });
		} finally {
			await listPhysicalMics();
			audio.resetRememberedAudioIdentities();
			setEngineAudioChangeHandler(undefined);
		}
	},
);

test.each([
	["picker", "micOld", "micOld"],
	["Auto", "hdmirx", "Auto"],
	["used mix input", "micOld", "Pipeline default"],
	["mix input also chosen by Auto", "hdmirx", "Auto"],
] as const)(
	"a fresh Start refuses a scanned %s choice missing from an answered roster",
	async (choice, card, asrc) => {
		setEngineAudioChangeHandler(() => {});
		try {
			await listPhysicalMics([card, ORIGINAL_MIC], ["micOther", UNRELATED_MIC]);
			await answerPhysicalMics(["micOther", UNRELATED_MIC]);
			getConfig().asrc = asrc;
			getConfig().audio_inputs =
				choice === "used mix input" ||
				choice === "mix input also chosen by Auto"
					? [entry(card, [1])]
					: undefined;
			getConfig().audio_backend = "alsa";
			saveConfig();
			const saved = await Bun.file(getConfigFilePath()).text();
			spyOn(audio, "asrcProbe").mockRestore();

			if (asrc === "Auto") {
				const resolution = autoAudio.resolveAutoAsrc({
					source: HDMI,
					audioDevices: audio.getAudioDevices(),
					engineAudio: [],
					networkEmbeddedAudio: undefined,
					captureCapableCardIds: audio.getAudioCaptureCardIds(),
				});
				expect(resolution).toEqual({
					asrcKey: card,
					cardId: card,
					reason: "hdmi",
				});
				spyOn(autoAudio, "resolveAutoAsrcFromLiveState").mockReturnValue(
					resolution,
				);
			}
			if (choice === "Auto") holdStreamSubscription();
			else GATES["update admission"]?.();
			const starting = start({ asrc });
			try {
				if (choice === "Auto") {
					// Auto admits a concrete input at launch; its real probe may
					// refuse before the adapter reaches the subscription boundary.
					await Promise.race([reached.promise, starting]);
				} else {
					await awaitLaunchBoundary(starting);
				}
				expect(engine.startRequests).toEqual([]);
				await listPhysicalMics(["micNew", ORIGINAL_MIC], [card, UNRELATED_MIC]);
			} finally {
				gate.resolve();
			}
			const result = await starting;
			expect(launchedAudio()).toEqual([]);
			expect(result).toMatchObject({
				success: false,
				failure: { class: "audio_source_unavailable" },
			});
			expect(await Bun.file(getConfigFilePath()).text()).toEqual(saved);
		} finally {
			await listPhysicalMics();
			audio.resetRememberedAudioIdentities();
			setEngineAudioChangeHandler(undefined);
		}
	},
);

// On the PipeWire arm the HDMI-RX card's node can be missing while its capture
// PCM is there, and the engine re-enumerates that exact card at Start. CeraUI
// hands it over instead of refusing; everything else stays refused.
test.each([
	{ choice: "Auto", card: "HDMIIN", asrc: "Auto", sent: true },
	{ choice: "picker", card: "HDMIIN", asrc: "HDMIIN", sent: true },
	{
		choice: "picker before the roster answered",
		card: "HDMIIN",
		asrc: "HDMIIN",
		unanswered: true,
		sent: false,
	},
	{
		choice: "picker without a capture PCM",
		card: "HDMIIN",
		asrc: "HDMIIN",
		noCapture: true,
		sent: false,
	},
	{ choice: "picker", card: "micOld", asrc: "micOld", sent: false },
])(
	"on PipeWire a $choice choice of $card missing from the roster reaches the engine: $sent",
	async ({ card, asrc, unanswered, noCapture, sent }) => {
		setEngineAudioChangeHandler(() => {});
		try {
			clearCapabilitiesCache();
			await initPipelines({
				fetchEngineCapabilities: async () => ({
					caps: {
						...CAPS,
						audio_backends: {
							supported: ["alsa", "pipewire"],
							active: "pipewire",
						},
					},
					schemaVersion: SCHEMA_VERSION,
				}),
				fetchEngineDevices: async () => ({ devices: [] }),
			});
			const sound = await physicalMicScan([card]);
			if (noCapture)
				await rm(join(sound, "card0", "pcmC0D0c"), { recursive: true });
			await audio.updateAudioDevices(sound);
			if (!unanswered) await answerPhysicalMics(["micOther", UNRELATED_MIC]);
			getConfig().asrc = asrc;
			getConfig().audio_inputs = undefined;
			saveConfig();
			const saved = await Bun.file(getConfigFilePath()).text();
			spyOn(audio, "asrcProbe").mockRestore();
			if (asrc === "Auto") {
				const resolution = autoAudio.resolveAutoAsrc({
					source: HDMI,
					audioDevices: audio.getAudioDevices(),
					engineAudio: [],
					networkEmbeddedAudio: undefined,
					captureCapableCardIds: audio.getAudioCaptureCardIds(),
				});
				expect(resolution).toEqual({
					asrcKey: card,
					cardId: card,
					reason: "hdmi",
				});
				spyOn(autoAudio, "resolveAutoAsrcFromLiveState").mockReturnValue(
					resolution,
				);
			}

			const result = await start({ asrc });
			if (sent) {
				expect(result).toMatchObject({ success: true });
				expect(launchedAudio()).toEqual([device(card)]);
			} else {
				expect(result).toMatchObject({
					success: false,
					failure: { class: "audio_source_unavailable" },
				});
				expect(launchedAudio()).toEqual([]);
				expect(await Bun.file(getConfigFilePath()).text()).toEqual(saved);
			}
		} finally {
			await listPhysicalMics();
			audio.resetRememberedAudioIdentities();
			setEngineAudioChangeHandler(undefined);
		}
	},
);

test.each([
	["a duplicate stable ID", ORIGINAL_MIC, ORIGINAL_MIC],
	["a model-only USB ID", "usb:1a2b:3c4d", undefined],
] as const)(
	"a Start pressed with %s does not open the other unit that remains",
	async (_description, stableId, alreadyPresent) => {
		setEngineAudioChangeHandler(() => {});
		try {
			await listPhysicalMics(
				["micOld", stableId],
				...(alreadyPresent === undefined
					? []
					: ([["micOther", alreadyPresent]] as const)),
			);
			getConfig().audio_inputs = undefined;
			getConfig().audio_backend = "alsa";
			saveConfig();
			GATES["update admission"]?.();
			const starting = start({ asrc: "micOld" });
			try {
				await awaitLaunchBoundary(starting);
				expect(engine.startRequests).toEqual([]);
				await listPhysicalMics(["micOther", stableId]);
			} finally {
				gate.resolve();
			}
			const result = await starting;
			expect(launchedAudio()).toEqual([]);
			expect(result).toMatchObject({
				success: false,
				failure: { class: "audio_source_unavailable" },
			});
		} finally {
			await listPhysicalMics();
			audio.resetRememberedAudioIdentities();
			setEngineAudioChangeHandler(undefined);
		}
	},
);

test("a single admitted microphone survives recycled addresses, cold adoption, and repeated engine loss", async () => {
	setEngineAudioChangeHandler(() => {});
	try {
		await listPhysicalMics(["micOld", ORIGINAL_MIC]);
		keepMarker();
		getConfig().audio_inputs = undefined;
		getConfig().audio_backend = "alsa";
		saveConfig();
		GATES["update admission"]?.();
		const starting = start({ asrc: "micOld" });
		try {
			await awaitLaunchBoundary(starting);
			await listPhysicalMics(["micNew", ORIGINAL_MIC]);
		} finally {
			gate.resolve();
		}
		expect(await starting).toMatchObject({ success: true });
		expect(launchedAudio()).toEqual([{ ...device("micNew"), backend: "alsa" }]);
		expect(await pick("Third")).toMatchObject({ success: true });
		getConfig().audio_backend = "pipewire";
		saveConfig();
		const saved = await disk();

		await restartBackend();
		expect(await offActive()).toEqual({
			snapshot: undefined,
			pulled: undefined,
		});
		for (const [previous, next] of [
			["micNew", "micNext"],
			["micNext", "micFinal"],
		] as const) {
			await loseEngine();
			pinLaunchedAudio(undefined);
			audio.resetRememberedAudioIdentities();
			await listPhysicalMics([next, ORIGINAL_MIC], [previous, UNRELATED_MIC]);
			const launches = engine.startRequests.length;
			expect((await restore()).result).toBe("recovered");
			expect(launchedAudio().slice(launches)).toEqual([
				{ ...device(next), backend: "alsa" },
			]);
		}
		expect(await disk()).toEqual(saved);
	} finally {
		await listPhysicalMics();
		audio.resetRememberedAudioIdentities();
		setEngineAudioChangeHandler(undefined);
	}
});

test("two known mix legs that swap addresses keep distinct devices, tracks and applied settings", async () => {
	setEngineAudioChangeHandler(() => {});
	try {
		await listPhysicalMics(
			["micLeft", ORIGINAL_MIC],
			["micRight", UNRELATED_MIC],
		);
		keepMarker();
		liveEngine();
		getConfig().asrc = "micLeft";
		getConfig().audio_inputs = [entry("micLeft", [1]), entry("micRight", [2])];
		saveConfig();
		expect(await start()).toMatchObject({ success: true });
		await liveEdit("micRight", { gain_db: -9, delay_ms: 120 });
		expect(await pick("Third")).toMatchObject({ success: true });
		await loseEngine();
		await listPhysicalMics(
			["micLeft", UNRELATED_MIC],
			["micRight", ORIGINAL_MIC],
		);
		const launches = engine.startRequests.length;
		expect((await restore()).result).toBe("recovered");
		expect(launchedAudio().slice(launches)).toEqual([
			mixed(
				{ ...wire("", [1]), input_id: "hw:CARD=micRight" },
				{
					...wire("", [2]),
					input_id: "hw:CARD=micLeft",
					gain_db: -9,
					delay_ms: 120,
				},
			),
		]);
	} finally {
		await listPhysicalMics();
		audio.resetRememberedAudioIdentities();
		setEngineAudioChangeHandler(undefined);
	}
});

test("restoration refuses a known mix leg that would collapse onto a separate address-only leg", async () => {
	setEngineAudioChangeHandler(() => {});
	try {
		await listPhysicalMics(["micOld", ORIGINAL_MIC], ["micNew", "card:micNew"]);
		keepMarker();
		getConfig().asrc = "Pipeline default";
		getConfig().audio_inputs = [entry("micOld", [1]), entry("micNew", [2])];
		saveConfig();
		expect(await start()).toMatchObject({ success: true });
		expect(launchedAudio()).toEqual([
			mixed(
				{ ...wire("", [1]), input_id: "hw:CARD=micOld" },
				{ ...wire("", [2]), input_id: "hw:CARD=micNew" },
			),
		]);
		expect(readArmedStreamMarker()?.config.audio_physical_ids).toEqual({
			micOld: ORIGINAL_MIC,
		});
		const failures = spyOn(
			streamSessionProductionDeps,
			"reportTerminalFailure",
		);
		await loseEngine();
		await listPhysicalMics(["micOld", UNRELATED_MIC], ["micNew", ORIGINAL_MIC]);
		expect(await restore()).toMatchObject({
			result: "failed",
			reason: "start_failed",
		});
		expect(launchedAudio().slice(1)).toEqual([]);
		expect(failures.mock.calls.map(([failure]) => failure.class)).toEqual([
			"audio_source_unavailable",
		]);
	} finally {
		await listPhysicalMics();
		audio.resetRememberedAudioIdentities();
		setEngineAudioChangeHandler(undefined);
	}
});

test("a model-only mix leg opens at its unchanged address but cannot be restored", async () => {
	setEngineAudioChangeHandler(() => {});
	try {
		await listPhysicalMics(["micModel", "usb:1a2b:3c4d"]);
		keepMarker();
		getConfig().asrc = "Pipeline default";
		getConfig().audio_inputs = [entry("micModel", [1])];
		saveConfig();
		expect(await start()).toMatchObject({ success: true });
		expect(launchedAudio()).toEqual([
			mixed({ ...wire("", [1]), input_id: "hw:CARD=micModel" }),
		]);
		expect(readArmedStreamMarker()?.config).not.toHaveProperty(
			"audio_physical_ids",
		);
		const failures = spyOn(
			streamSessionProductionDeps,
			"reportTerminalFailure",
		);
		await loseEngine();
		expect(await restore()).toMatchObject({
			result: "failed",
			reason: "start_failed",
		});
		expect(launchedAudio().slice(1)).toEqual([]);
		expect(failures.mock.calls.map(([failure]) => failure.class)).toEqual([
			"audio_source_unavailable",
		]);
	} finally {
		await listPhysicalMics();
		audio.resetRememberedAudioIdentities();
		setEngineAudioChangeHandler(undefined);
	}
});

test("legacy address-only markers do not gain an identity from the current occupant", async () => {
	setEngineAudioChangeHandler(() => {});
	try {
		await listPhysicalMics(["micOld", ORIGINAL_MIC]);
		await running("micOld", "single");
		const marker = JSON.parse(armed ?? "");
		delete marker.config.audio_physical_ids;
		armed = JSON.stringify(marker);
		await loseEngine();
		pinLaunchedAudio(undefined);
		audio.resetRememberedAudioIdentities();
		await listPhysicalMics(["micOld", UNRELATED_MIC]);
		expect((await restore()).result).toBe("recovered");
		expect(launchedAudio().slice(1)).toEqual([device("micOld")]);
		expect(readArmedStreamMarker()?.config).not.toHaveProperty(
			"audio_physical_ids",
		);
	} finally {
		await listPhysicalMics();
		audio.resetRememberedAudioIdentities();
		setEngineAudioChangeHandler(undefined);
	}
});

test("restoration follows the physical microphone Auto actually launched without rewriting Auto", async () => {
	setEngineAudioChangeHandler(() => {});
	try {
		await listPhysicalMics(["micOld", ORIGINAL_MIC]);
		keepMarker();
		savePressed("Auto", "single");
		spyOn(autoAudio, "resolveAutoAsrcFromLiveState").mockReturnValue({
			asrcKey: "micOld",
			cardId: "micOld",
			reason: "usb-same-device",
		});
		expect(await start()).toMatchObject({ success: true });
		expect(launchedAudio()).toEqual([device("micOld")]);
		await loseEngine();
		// Auto's live resolver still says micOld, which now names another device.
		await listPhysicalMics(["micNew", ORIGINAL_MIC], ["micOld", UNRELATED_MIC]);
		expect((await restore()).result).toBe("recovered");
		expect(launchedAudio().slice(1)).toEqual([device("micNew")]);
		expect(await disk()).toMatchObject({ asrc: "Auto" });
	} finally {
		await listPhysicalMics();
		audio.resetRememberedAudioIdentities();
		setEngineAudioChangeHandler(undefined);
	}
});

test("a re-enumerated mix input whose new id is already in the mix is not sent twice", async () => {
	await running("Primary", "mix");
	getConfig().audio_inputs = [entry("Second", [1]), entry("Third", [2])];
	getConfig().asrc = "Third";
	await stop();
	const launches = engine.startRequests.length;
	holdStreamSubscription();
	const starting = start();
	try {
		expect(
			await Promise.race([
				reached.promise.then(() => "subscription"),
				starting.then(() => "Start finished"),
			]),
		).toBe("subscription");
		reenumerate("Second", "Third");
	} finally {
		gate.resolve();
	}
	expect(await starting).toMatchObject({ success: true });
	expect(launchedAudio().slice(launches)).toEqual([
		mixed(wire("Third", [2]), {
			...wire("Second", [1]),
			input_id: "hw:CARD=Second",
		}),
	]);
	expect(acceptStartAudio().config.audio_inputs?.map(({ id }) => id)).toEqual([
		"Second",
		"Third",
	]);
});
