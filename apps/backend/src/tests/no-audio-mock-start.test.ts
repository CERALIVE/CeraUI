/**
 * The mock engine's Start follows the device's rule: it uses the audio configuration
 * it was pressed with, and a choice saved while it is in flight is the next Start's.
 */
import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamingSetConfigInput } from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import {
	getMockState,
	initMockService,
	resetMockState,
	setStreamingState,
	stopMockService,
} from "../mocks/mock-service.ts";
import {
	getMockAudioDevices,
	getMockEngineCapabilities,
	getMockLastStartParams,
	setMockDeviceAttached,
	setMockGatewayActive,
	startMockStreaming,
} from "../mocks/providers/streaming.ts";
import {
	getConfig,
	getConfigFilePath,
	saveConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import { pinnedLaunchedAudio } from "../modules/streaming/armed-stream-marker.ts";
import {
	broadcastAudioSources,
	setMockAudioDevicesProvider,
} from "../modules/streaming/audio.ts";
import { setResolvedAsrcFromStart } from "../modules/streaming/auto-audio.ts";
import { clearCapabilitiesCache } from "../modules/streaming/capabilities.ts";
import { initPipelines } from "../modules/streaming/pipelines.ts";
import {
	refreshEngineDeviceCache,
	resetEngineDeviceCache,
} from "../modules/streaming/sources.ts";
import { noteStreamSessionEngineStatus } from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { sendStatus } from "../modules/ui/status.ts";
import * as ws from "../modules/ui/websocket-server.ts";
import { wrapSocket } from "../rpc/compat.ts";
import { broadcastConfig } from "../rpc/config-broadcast.ts";
import { setAudioMixProcedure } from "../rpc/procedures/audio-mix.procedure.ts";
import {
	buildInitialStatus,
	getStatusProcedure,
} from "../rpc/procedures/status.procedure.ts";
import {
	setConfigProcedure,
	streamingStartProcedure,
	streamingStopProcedure,
	switchAudioProcedure,
} from "../rpc/procedures/streaming.procedure.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";
import { statusClient } from "./helpers/status-client.ts";

const savedMode = process.env.MOCK_MODE;
let directory: string;
let previousPath: string;
let previousConfig: ReturnType<typeof getConfig>;
let reached = Promise.withResolvers<void>();
let gate = Promise.withResolvers<void>();
const context = () => ({ context: makeRpcContext() });

beforeEach(async () => {
	process.env.MOCK_MODE = "true";
	initMockService("caps-full");
	directory = await mkdtemp(join(tmpdir(), "no-audio-mock-"));
	previousPath = getConfigFilePath();
	previousConfig = structuredClone(getConfig());
	setConfigFilePath(join(directory, "config.json"));
	setMockAudioDevicesProvider(getMockAudioDevices);
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => getMockEngineCapabilities(),
	});
	reached = Promise.withResolvers<void>();
	gate = Promise.withResolvers<void>();
	for (const key of Object.keys(getConfig()))
		Reflect.deleteProperty(getConfig(), key);
	Object.assign(getConfig(), { pipeline: "test", max_br: 8000 });
});

async function stop() {
	noteStreamSessionEngineStatus({
		type: "status",
		seq: 1,
		state: "idle",
		streaming: false,
	});
	await call(streamingStopProcedure, undefined, context());
}

afterEach(async () => {
	gate.resolve();
	await stop();
	jest.restoreAllMocks();
	setStreamingState(false);
	updateStatus(false);
	resetMockState();
	stopMockService();
	resetEngineDeviceCache();
	setMockAudioDevicesProvider(undefined);
	clearCapabilitiesCache();
	for (const key of Object.keys(getConfig()))
		Reflect.deleteProperty(getConfig(), key);
	// Forget the keys a save told clients, or a later file's save re-broadcasts them.
	broadcastConfig(getConfig());
	Object.assign(getConfig(), previousConfig);
	setConfigFilePath(previousPath);
	if (savedMode === undefined) delete process.env.MOCK_MODE;
	else process.env.MOCK_MODE = savedMode;
	await rm(directory, { recursive: true, force: true });
});

const pickedInput = {
	id: "RØDE AI-Micro",
	tracks: [1],
	gain_db: -6,
	mute: false,
	delay_ms: 0,
};

async function startWithSaveDuringAdmission(
	payload: { asrc: string },
	saved: string,
	save: StreamingSetConfigInput,
) {
	getConfig().asrc = saved;
	saveConfig();
	const admission = spyOn(
		streamSessionProductionDeps,
		"admitUpdate",
	).mockImplementation(async () => {
		reached.resolve();
		await gate.promise;
		return { allowed: true };
	});
	const started = call(streamingStartProcedure, payload, context());
	await reached.promise;
	expect(await call(setConfigProcedure, save, context())).toMatchObject({
		success: true,
	});
	gate.resolve();
	const result = await started;
	expect(result).toMatchObject({ success: true });
	expect(result.applied?.asrc).toBe(payload.asrc);
	admission.mockImplementation(async () => ({ allowed: true }));
}
const startWithPickDuringAdmission = (
	payload: string,
	saved: string,
	picked: string,
) =>
	startWithSaveDuringAdmission({ asrc: payload }, saved, {
		asrc: picked,
		audio_pick: true,
	});

async function nextStart() {
	await stop();
	expect(await call(streamingStartProcedure, {}, context())).toMatchObject({
		success: true,
	});
}

test("a refused mock request cannot supply live audio proof", async () => {
	spyOn(streamSessionProductionDeps, "admitUpdate").mockResolvedValue({
		allowed: true,
	});
	await refreshEngineDeviceCache();
	getConfig().asrc = pickedInput.id;
	getConfig().audio_inputs = [pickedInput];
	setMockDeviceAttached("audio_rode_ai_micro", false);
	expect(await call(streamingStartProcedure, {}, context())).toMatchObject({
		success: false,
	});
	expect(getMockLastStartParams()?.audio?.inputs).toHaveLength(1);
	expect(getMockState().engineStart).toBeNull();
	expect(buildInitialStatus().status.active_audio).toBeNull();
});

test("mock embedded Main needs a launch choice, not just the admitted wire mix", async () => {
	spyOn(streamSessionProductionDeps, "admitUpdate").mockResolvedValue({
		allowed: true,
	});
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => ({
			...getMockEngineCapabilities(),
			network_embedded_audio: true,
		}),
	});
	await refreshEngineDeviceCache();
	setMockGatewayActive("rtmp", true);
	Object.assign(getConfig(), {
		pipeline: "rtmp",
		asrc: "Auto",
		audio_inputs: [pickedInput, { ...pickedInput, id: "rtmp", tracks: [2] }],
	});
	expect(await call(streamingStartProcedure, {}, context())).toMatchObject({
		success: true,
	});
	const admitted = getMockState().engineStart;
	if (!admitted) throw new Error("Expected an admitted mock mix");
	expect(
		(await call(getStatusProcedure, undefined, context())).active_audio,
	).toMatchObject({
		embedded_primary_id: "rtmp",
		source: null,
		inputs: [
			{ id: "rtmp", tracks: [2], source: null },
			{ id: pickedInput.id, tracks: [1] },
		],
	});
	startMockStreaming(admitted);
	const replay = buildInitialStatus().status.active_audio;
	expect(replay?.inputs?.[0]?.id).toBe("rtmp");
	expect(replay).not.toHaveProperty("embedded_primary_id");
});

const switchAudio = (audio_input_id: string) =>
	call(switchAudioProcedure, { audio_input_id }, context());

test("only an acknowledged mock switch withdraws the microphone and Auto", async () => {
	spyOn(streamSessionProductionDeps, "admitUpdate").mockResolvedValue({
		allowed: true,
	});
	await refreshEngineDeviceCache();
	await broadcastAudioSources();
	const start = (asrc: string) =>
		call(streamingStartProcedure, { asrc, audio_inputs: null }, context());
	const pull = () => call(getStatusProcedure, undefined, context());
	expect(await start(pickedInput.id)).toMatchObject({ success: true });
	setResolvedAsrcFromStart(pickedInput.id, "usb-same-device");
	const frames = spyOn(ws, "broadcastMsg");
	expect(await switchAudio("bt:AA_BB_CC_DD_EE_FF")).toEqual({
		success: false,
		error: "NOT_LIVE_SWITCHABLE",
	});
	expect(await pull()).toMatchObject({
		active_audio: { source: { id: pickedInput.id }, inputs: null },
		resolved_asrc: pickedInput.id,
	});
	expect(frames.mock.calls).not.toContainEqual([
		"status",
		expect.objectContaining({ active_audio: null }),
	]);
	frames.mockClear();
	expect(await switchAudio("silence")).toEqual({
		success: true,
		active_audio_input: "silence",
		gap_ms: 0,
	});
	const withdrawn = {
		active_audio: null,
		resolved_asrc: null,
		resolved_asrc_reason: null,
		resolved_asrc_candidates: null,
		pending_audio_follow_asrc: null,
	};
	const live = { ...withdrawn, is_streaming: true, audio_off_active: false };
	expect(await pull()).toMatchObject(live);
	expect(frames.mock.calls).toContainEqual([
		"status",
		expect.objectContaining(withdrawn),
	]);
	expect(buildInitialStatus().status).toMatchObject(live);
	const legacy: unknown[] = [];
	const client = statusClient((frame) => legacy.push(JSON.parse(frame).status));
	sendStatus(wrapSocket(client));
	expect(legacy).toEqual([expect.objectContaining(live)]);
	expect(pinnedLaunchedAudio()?.audio_silenced).toBe(true);
	await stop();
	expect(getMockState().engineStart).toBeNull();
	expect(await start("Elgato Wave:3")).toMatchObject({ success: true });
	expect((await pull()).active_audio?.source?.id).toBe("Elgato Wave:3");
});

test.each(["RØDE AI-Micro", "HDMI Input"])(
	"mock admission publishes live inputs for %s until Stop",
	async (primary) => {
		spyOn(streamSessionProductionDeps, "admitUpdate").mockResolvedValue({
			allowed: true,
		});
		await refreshEngineDeviceCache();
		await broadcastAudioSources();
		const frames = spyOn(ws, "broadcastMsg");
		const main = "RØDE AI-Micro";
		const second = "Elgato Wave:3";
		const leg = (id: string, track: number) => ({
			id,
			tracks: [track],
			gain_db: 0,
			mute: false,
			delay_ms: 0,
		});
		const saved = [leg(main, 1), leg(second, 2)];
		expect(
			await call(
				setConfigProcedure,
				{ asrc: primary, audio_inputs: saved },
				context(),
			),
		).toMatchObject({ success: true });
		expect(await call(streamingStartProcedure, {}, context())).toMatchObject({
			success: true,
		});
		const admitted = primary === main ? saved : [leg(primary, 1), ...saved];
		const ids =
			primary === main
				? ["audio_rode_ai_micro", "audio_elgato_wave3"]
				: ["audio_rockchiphdmiin", "audio_rode_ai_micro", "audio_elgato_wave3"];
		const wire = admitted.map(({ id: _id, ...input }, i) => {
			const input_id = ids[i];
			if (!input_id) throw new Error("missing fixture selector");
			return { ...input, input_id };
		});
		expect(getMockState().engineStart?.audio?.inputs).toStrictEqual(wire);
		const row = (id: string) => ({ id, kind: "device" as const, label: id });
		const changed = primary === main ? second : primary;
		const active = (gain: number) => ({
			source: row(primary),
			inputs: admitted.map((input) => ({
				...input,
				source: row(input.id),
				gain_db: input.id === changed ? gain : 0,
			})),
		});
		const pull = () => call(getStatusProcedure, undefined, context());
		expect((await pull()).active_audio).toStrictEqual(active(0));
		expect(await switchAudio("silence")).toEqual({
			success: false,
			error: "audio_mix_active",
		});
		expect((await pull()).active_audio).toStrictEqual(active(0));
		expect(frames.mock.calls).toContainEqual([
			"status",
			expect.objectContaining({
				is_streaming: true,
				audio_mix_active: true,
				active_audio: active(0),
			}),
		]);
		expect(
			await call(setConfigProcedure, { asrc: "No audio" }, context()),
		).toMatchObject({ success: true });
		setMockDeviceAttached("audio_elgato_wave3", false);
		expect(buildInitialStatus().status.active_audio).toStrictEqual(active(0));
		expect(
			await call(setAudioMixProcedure, { id: changed, gain_db: -1 }, context()),
		).toMatchObject({
			success: true,
			applies_next_start: false,
			applied: { id: changed, gain_db: -1 },
		});
		expect(getMockState().engineStart?.audio?.inputs).toStrictEqual(
			wire.map((input, i) =>
				admitted[i]?.id === changed ? { ...input, gain_db: -1 } : input,
			),
		);
		expect(frames.mock.calls).toContainEqual([
			"status",
			{ active_audio: active(-1) },
		]);
		expect((await pull()).active_audio).toStrictEqual(active(-1));
		expect(buildInitialStatus().status.active_audio).toStrictEqual(active(-1));
		await stop();
		expect(getMockState().engineStart).toBeNull();
		expect((await pull()).active_audio).toBeNull();
		expect(frames.mock.calls).toContainEqual([
			"status",
			expect.objectContaining({ is_streaming: false, active_audio: null }),
		]);
		expect(await call(streamingStartProcedure, {}, context())).toMatchObject({
			success: true,
		});
		expect(getMockState().engineStart?.audio).toEqual({ mode: "none" });
		expect(await pull()).toMatchObject({
			audio_off_active: true,
			active_audio: { source: null, inputs: null },
		});
		await stop();
		expect(
			await call(
				streamingStartProcedure,
				{ asrc: main, audio_inputs: null },
				context(),
			),
		).toMatchObject({ success: true });
		expect(getMockState().engineStart?.audio).toEqual({
			mode: "device",
			device: "audio_rode_ai_micro",
		});
		expect((await pull()).active_audio).toStrictEqual({
			source: row(main),
			inputs: null,
		});
	},
);

test.each(["Usb audio", "Elgato Wave:3", "No audio"])(
	"No audio saved during admission (%s saved before) leaves a microphone Start as pressed and starts next time",
	async (saved) => {
		await startWithPickDuringAdmission("RØDE AI-Micro", saved, "No audio");
		expect(getMockLastStartParams()?.audio).toMatchObject({ mode: "device" });
		expect(buildInitialStatus().status.audio_off_active).toBe(false);
		expect(getConfig().asrc).toBe("No audio");
		await nextStart();
		expect(getMockLastStartParams()?.audio).toEqual({ mode: "none" });
	},
);

test.each([
	["a mix", { audio_inputs: Array.of(pickedInput) }],
	["Auto", { asrc: "Auto", audio_pick: true }],
] as const)(
	"%s saved during admission is not part of a microphone Start",
	async (_name, later) => {
		await startWithSaveDuringAdmission(
			{ asrc: "RØDE AI-Micro" },
			"RØDE AI-Micro",
			later,
		);
		expect(getMockLastStartParams()?.audio).toMatchObject({ mode: "device" });
		expect(getMockLastStartParams()?.audio?.inputs).toBeUndefined();
		expect(getConfig()).toMatchObject(
			"audio_pick" in later ? { asrc: "Auto" } : later,
		);
	},
);

test.each(["Elgato Wave:3", "RØDE AI-Micro", "No audio"])(
	"a microphone saved during admission (%s saved before) leaves an older No audio payload silent and starts next time",
	async (saved) => {
		await startWithPickDuringAdmission("No audio", saved, "RØDE AI-Micro");
		expect(getMockLastStartParams()?.audio).toEqual({ mode: "none" });
		expect(buildInitialStatus().status.audio_off_active).toBe(true);
		expect(getConfig().asrc).toBe("RØDE AI-Micro");
		await nextStart();
		expect(getMockLastStartParams()?.audio?.mode).not.toBe("none");
		expect(buildInitialStatus().status.audio_off_active).toBe(false);
	},
);
