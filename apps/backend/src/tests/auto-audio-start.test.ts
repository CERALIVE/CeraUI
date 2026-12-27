import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import type { SetAudioMixParams } from "@ceraui/cerastream";
import {
	configMessageSchema,
	type StatusResponse,
	setAudioMixOutputSchema,
	statusResponseSchema,
} from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import { getConfig, getConfigFilePath, saveConfig } from "../modules/config.ts";
import {
	handleSetProfile,
	resetSetProfile,
} from "../modules/remote-control/set-profile.ts";
import { wireSetProfile } from "../modules/remote-control/set-profile-wiring.ts";
import {
	pinnedLaunchedAudio,
	readArmedStreamMarker,
} from "../modules/streaming/armed-stream-marker.ts";
import * as inputs from "../modules/streaming/audio.ts";
import { audioMixSourceId } from "../modules/streaming/audio-mix-status.ts";
import * as auto from "../modules/streaming/auto-audio.ts";
import { cerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import {
	refreshEngineDeviceCache,
	resetEngineDeviceCache,
	setEngineAudioChangeHandler,
} from "../modules/streaming/sources.ts";
import { runStreamRestoration } from "../modules/streaming/stream-restoration.ts";
import {
	reconcileStreamSession,
	retireLostStreamSession,
} from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import { autoStartStream } from "../modules/streaming/streamloop/autostart.ts";
import { sendStatus } from "../modules/ui/status.ts";
import * as ws from "../modules/ui/websocket-server.ts";
import { createWebSocketHandler } from "../rpc/adapter.ts";
import { wrapSocket } from "../rpc/compat.ts";
import { initUiBuildIdentity } from "../rpc/middleware/ui-build.middleware.ts";
import { setAudioMixProcedure } from "../rpc/procedures/audio-mix.procedure.ts";
import {
	buildInitialStatus,
	getStatusProcedure,
} from "../rpc/procedures/status.procedure.ts";
import {
	getConfigProcedure,
	setConfigProcedure,
	streamingStartProcedure,
	streamingStopProcedure,
} from "../rpc/procedures/streaming.procedure.ts";
import { releasedEnd, vacantFacts } from "./helpers/authority-engine-peer.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";
import { osmo } from "./helpers/dual-mode-camera.ts";
import { productionStream } from "./helpers/production-stream.ts";
import { statusClient } from "./helpers/status-client.ts";
import { usbSockets } from "./helpers/usb-sockets.ts";

const group = "usb:9-1";
const camera = { ...osmo(), physical_group_id: group };
const mic = (id: string, port: string) => ({
	input_id: `hw:CARD=${id}`,
	device_path: `hw:CARD=${id}`,
	display_name: id,
	media_class: "audio" as const,
	alsa_card_id: id,
	stable_id: `card:${id}`,
	physical_group_id: port,
});
let stream: Awaited<ReturnType<typeof productionStream>>;
let usb: ReturnType<typeof usbSockets>;
let devices: object[];
const context = () => ({ context: makeRpcContext() });
const start = () => call(streamingStartProcedure, {}, context());
const stop = () => call(streamingStopProcedure, undefined, context());
const status = () => call(getStatusProcedure, undefined, context());
const deviceLess = { source: null, inputs: null };
function legacyStatus() {
	const received: StatusResponse[] = [];
	const client = statusClient((frame) => {
		const raw = JSON.parse(frame).status;
		const parsed = statusResponseSchema.parse(raw);
		expect(raw.active_audio).toStrictEqual(parsed.active_audio);
		received.push(parsed);
	});
	sendStatus(wrapSocket(client));
	expect(received).toHaveLength(1);
	return received[0];
}
const updates: object[] = [];
const mixWrites: SetAudioMixParams[] = [];
const bound = {
	resolved_asrc: "Pocket",
	resolved_asrc_reason: "usb-same-device",
};
const silent = {
	resolved_asrc: null,
	resolved_asrc_reason: "no-same-device-audio",
};
const audio = { codec: "aac", delay_ms: 0 };
const matched = { ...audio, mode: "device", device: "hw:CARD=Pocket" };
const sentAudio = () => stream.peer.starts().map(({ params }) => params?.audio);

async function list(port = group, other = "usb:9-2") {
	devices = [camera, mic("Pocket", port), mic("Other", other)];
	await refreshEngineDeviceCache();
	auto.refreshResolvedAsrcPreview();
}

beforeEach(async () => {
	usb = usbSockets();
	usb.plug(["platform/test.usb/usb9/9-1", "platform/test.usb/usb9/9-2"]);
	resetEngineDeviceCache();
	stream = await productionStream({
		name: "auto-start",
		useDefaultBridge: true,
		recorded: true,
		config: { asrc: "Auto", acodec: "aac" },
		caps: {
			platform: {
				supports_h265: true,
				hardware_accelerated: true,
				max_resolution: "3840x2160",
			},
			encoder: {
				codecs: ["h264"],
				bitrate_range: { min: 500, max: 8000, unit: "kbps" },
			},
			audio_mix: {
				max_inputs: 4,
				max_tracks: 4,
				gain_db_min: -60,
				gain_db_max: 12,
				delay_ms_max: 2000,
			},
			sources: [
				{
					id: "libuvch264",
					supports_audio: true,
					supports_resolution_override: true,
					supports_framerate_override: true,
					default_resolution: "1920x1080",
					default_framerate: 30,
				},
			],
		},
		peer: {
			receipts: true,
			devices: () => devices,
			switchAudio: true,
			onMix: (params) => {
				mixWrites.push(params);
				return {
					inputs: params.inputs.map((input) => ({
						input_id: input.input_id,
						gain_db: input.gain_db === undefined ? 0 : -5,
						mute: input.mute ?? false,
						delay_ms: input.delay_ms ?? 0,
					})),
				};
			},
		},
	});
	spyOn(cerastreamBackend, "getAudioMixInputs").mockImplementation(() =>
		stream.backend.getAudioMixInputs(),
	);
	spyOn(cerastreamBackend, "setAudioMix").mockImplementation((params) =>
		stream.backend.setAudioMix(params),
	);
	spyOn(cerastreamBackend, "getAudioOffActive").mockImplementation(() =>
		stream.backend.getAudioOffActive(),
	);
	stream.peer.handleStop((params, reply) => {
		stream.peer.setFacts({
			...vacantFacts,
			last_end: releasedEnd(String(params?.attempt_id)),
		});
		stream.peer.useNextStream(crypto.randomUUID());
		reply("released");
	});
	for (const [i, id] of ["Pocket", "Other"].entries()) {
		await mkdir(`sound/card${i}/pcmC${i}D0c`, { recursive: true });
		await Bun.write(`sound/card${i}/id`, `${id}\n`);
	}
	await inputs.updateAudioDevices("sound");
	await list("");
	expect(
		await call(setConfigProcedure, { source: "video1" }, context()),
	).toMatchObject({ success: true });
	expect(auto.resolveAutoAsrcFromLiveState().reason).toBe(
		"no-same-device-audio",
	);
	updates.length = 0;
	mixWrites.length = 0;
	auto.setAutoAudioBroadcaster((update) => updates.push(update));
});

afterEach(async () => {
	try {
		setEngineAudioChangeHandler(undefined);
		await stop();
		auto.setAutoAudioBroadcaster(undefined);
		auto.resetAutoAudioState();
		resetEngineDeviceCache();
		await inputs.updateAudioDevices("missing");
	} finally {
		try {
			await stream.close();
		} finally {
			usb.close();
		}
	}
});

function firstDecision() {
	const seen = Promise.withResolvers<void>();
	const resolve = auto.resolveAutoAsrcFromLiveState;
	spyOn(auto, "resolveAutoAsrcFromLiveState").mockImplementationOnce(
		(...args) => {
			const decision = resolve(...args);
			seen.resolve();
			return decision;
		},
	);
	return seen.promise;
}

test("Auto uses the unique camera mic identified during Start despite a later save", async () => {
	const decision = firstDecision();
	const starting = start();
	await decision;
	expect(
		await call(setConfigProcedure, { asrc: "Other" }, context()),
	).toMatchObject({ success: true });
	const identity = "usb:2ca3:0023:OSMO";
	devices = [camera, { ...mic("Pocket", group), stable_id: identity }];
	await refreshEngineDeviceCache();
	expect(await starting).toMatchObject({ success: true });
	expect(sentAudio()).toEqual([matched]);
	expect(await status()).toMatchObject(bound);
	expect(pinnedLaunchedAudio()?.asrc).toBe("Pocket");
	expect(pinnedLaunchedAudio()?.audio_physical_ids).toEqual({
		Pocket: identity,
	});
	expect(getConfig().asrc).toBe("Other");
});

test("Auto timeout stays silent when a match arrives after dispatch before PLAYING", async () => {
	const sent = Promise.withResolvers<() => void>();
	stream.peer.handleStart((_, reply) => sent.resolve(reply));
	const began = performance.now();
	const starting = start();
	const reply = await sent.promise;
	const elapsed = performance.now() - began;
	const during = await status();
	await list();
	const late = buildInitialStatus().status;
	reply();
	expect(await starting).toMatchObject({ success: true });
	expect(sentAudio()).toEqual([audio]);
	expect(during).toMatchObject({ ...silent, stream_lifecycle: "starting" });
	expect(late).toMatchObject(silent);
	expect(during.active_audio).toBeNull();
	expect(late.active_audio).toBeNull();
	expect(await status()).toMatchObject({
		...silent,
		is_streaming: true,
		audio_off_active: false,
		active_audio: deviceLess,
	});
	expect(updates).toEqual([
		{
			...silent,
			resolved_asrc_candidates: null,
			pending_audio_follow_asrc: null,
		},
	]);
	expect(pinnedLaunchedAudio()?.asrc).toBeUndefined();
	expect(elapsed).toBeGreaterThanOrEqual(4000);
	expect(elapsed).toBeLessThan(5000);
	await stop();
	stream.peer.handleStart((_, answer) => answer());
	const again = performance.now();
	expect(await start()).toMatchObject({ success: true });
	expect(performance.now() - again).toBeLessThan(2000);
	expect(sentAudio()).toEqual([audio, matched]);
	expect(await status()).toMatchObject(bound);
}, 10000);

test("Auto asks again through the 3.314 second gap without another hotplug", async () => {
	const decision = firstDecision();
	const starting = start();
	await decision;
	await Bun.sleep(3314);
	expect(sentAudio()).toEqual([]);
	devices = [camera, mic("Pocket", group)];
	expect(await starting).toMatchObject({ success: true });
	expect(sentAudio()).toEqual([matched]);
	expect(await status()).toMatchObject(bound);
	expect(pinnedLaunchedAudio()?.asrc).toBe("Auto");
}, 10000);

test("two same-camera inputs remain ambiguous and send neither", async () => {
	await list(group, group);
	expect(await start()).toMatchObject({ success: true });
	expect(sentAudio()).toEqual([audio]);
	expect(await status()).toMatchObject({
		resolved_asrc: null,
		resolved_asrc_reason: "ambiguous-same-device-audio",
		resolved_asrc_candidates: ["Pocket", "Other"],
	});
}, 10000);

test("a new attachment at the same camera number cannot supply the late mic", async () => {
	const decision = firstDecision();
	const starting = start();
	await decision;
	devices = [
		{ ...camera, physical_group_id: "usb:9-2" },
		mic("Other", "usb:9-2"),
	];
	await refreshEngineDeviceCache();
	expect(await starting).toMatchObject({ success: true });
	expect(sentAudio()).toEqual([audio]);
	expect(await status()).toMatchObject(silent);
});

test("a delayed card cannot move to another camera between probe and write", async () => {
	// Dispatch validation can fail after Prepare. Release that reservation
	// before the next Start, as a peer that still owns it would.
	stream.peer.acceptCancels();
	const probe = inputs.asrcProbe;
	spyOn(inputs, "asrcProbe").mockImplementationOnce(async (key, evidence) => {
		const found = await probe(key, evidence);
		await list("usb:9-2", group);
		return found;
	});
	const decision = firstDecision();
	const starting = start();
	await decision;
	await list();
	expect(await starting).toMatchObject({
		success: false,
		error: "audio_source_probe_failed",
	});
	expect(sentAudio()).toEqual([]);
	expect(stream.peer.cancels()).toHaveLength(1);
	expect(await reconcileStreamSession()).toBe("idle");
	stream.peer.useNextStream(crypto.randomUUID());
	await pick("Other");
	expect(await start()).toMatchObject({ success: true });
	expect(sentAudio()).toEqual([other]);
	expect(await status()).toMatchObject(manual);
});

test("Stop cuts a stalled lookup and its late answer cannot change a new Start", async () => {
	const decision = firstDecision();
	const starting = start();
	await decision;
	const held = stream.peer.holdNextHello();
	try {
		await held.seen;
		const began = performance.now();
		await stop();
		expect(await starting).toMatchObject({ result: "cancelled" });
		expect(performance.now() - began).toBeLessThan(2000);
		expect(sentAudio()).toEqual([]);
		expect(await status()).toMatchObject({ ...silent, is_streaming: false });
		await list();
		expect(await start()).toMatchObject({ success: true });
		devices = [camera, mic("Other", group)];
	} finally {
		held.release();
		await held.closed;
	}
	expect(sentAudio()).toEqual([matched]);
	expect(await status()).toMatchObject(bound);
	expect(auto.resolveAutoAsrcFromLiveState().asrcKey).toBe("Pocket");
});

const other = { ...matched, device: "hw:CARD=Other" };
const single = {
	is_streaming: true,
	audio_mix_active: false,
	audio_off_active: false,
	resolved_asrc_candidates: null,
	pending_audio_follow_asrc: null,
};
const manual = { ...single, resolved_asrc: null, resolved_asrc_reason: null };
const pick = async (asrc: string) => {
	expect(await call(setConfigProcedure, { asrc }, context())).toMatchObject({
		success: true,
	});
};

async function restore(mix = false, legs = 1) {
	const marker = readArmedStreamMarker();
	expect(marker).toBeDefined();
	if (mix) expect(marker?.config.audio_inputs).toHaveLength(legs);
	else expect(marker?.config).toMatchObject({ audio_inputs: null });
	stream.peer.restart(crypto.randomUUID());
	stream.peer.setFacts(vacantFacts, false);
	stream.peer.useNextStream(crypto.randomUUID());
	await retireLostStreamSession();
	expect((await status()).active_audio).toBeNull();
	auto.resetAutoAudioState();
	expect(await runStreamRestoration({ publish: () => {} })).toMatchObject({
		result: "recovered",
	});
}

test.each([false, true])(
	"restore Auto silence from the real marker after a later save (ambiguous: %s)",
	async (ambiguous) => {
		if (ambiguous) await list(group, group);
		const frames = spyOn(ws, "broadcastMsg");
		const decision = firstDecision();
		const starting = start();
		await decision;
		await pick("Other");
		expect(await starting).toMatchObject({ success: true });
		const expected = {
			...single,
			...silent,
			active_audio: deviceLess,
			...(ambiguous && {
				resolved_asrc_reason: "ambiguous-same-device-audio",
				resolved_asrc_candidates: ["Pocket", "Other"],
			}),
		};
		expect(sentAudio()).toEqual([audio]);
		expect(buildInitialStatus().status).toMatchObject(expected);
		expect(frames.mock.calls).toContainEqual([
			"status",
			expect.objectContaining(expected),
		]);
		await list();
		await restore();
		expect(sentAudio()).toEqual([audio, audio]);
		expect(readArmedStreamMarker()?.config).toMatchObject({
			asrc: "Auto",
			auto_audio: { reason: expected.resolved_asrc_reason },
			audio_inputs: null,
		});
		expect(await status()).toMatchObject(expected);
		expect(buildInitialStatus().status).toMatchObject(expected);
		expect(getConfig().asrc).toBe("Other");
		await stop();
		expect(await start()).toMatchObject({ success: true });
		expect(sentAudio()).toEqual([audio, audio, other]);
		expect(await status()).toMatchObject(manual);
	},
	12000,
);

test("a verified readdress publishes the final device rather than its former occupant", async () => {
	const frames = spyOn(ws, "broadcastMsg");
	const identity = "usb:2ca3:0023:OSMO";
	const probe = inputs.asrcProbe;
	spyOn(inputs, "asrcProbe").mockImplementationOnce(async (key, evidence) => {
		const found = await probe(key, evidence);
		devices = [
			camera,
			mic("Pocket", "usb:9-2"),
			{ ...mic("Other", group), stable_id: identity },
		];
		await refreshEngineDeviceCache();
		return found;
	});
	const decision = firstDecision();
	const starting = start();
	await decision;
	devices = [camera, { ...mic("Pocket", group), stable_id: identity }];
	await refreshEngineDeviceCache();
	expect(await starting).toMatchObject({ success: true });
	expect(sentAudio()).toEqual([other]);
	expect(pinnedLaunchedAudio()).toMatchObject({
		asrc: "Other",
		audio_physical_ids: { Other: identity },
	});
	const expected = {
		...single,
		...bound,
		resolved_asrc: "Other",
		active_audio: {
			source: {
				id: "Other",
				kind: "device",
				label: "Other",
				stable_id: identity,
			},
			inputs: null,
		},
	};
	expect(await status()).toMatchObject(expected);
	expect(buildInitialStatus().status).toMatchObject(expected);
	expect(updates.at(-1)).toMatchObject({ ...bound, resolved_asrc: "Other" });
	expect(frames.mock.calls).toContainEqual([
		"status",
		expect.objectContaining(expected),
	]);
	await restore();
	expect(sentAudio()).toEqual([other, other]);
	expect(await status()).toMatchObject(expected);
});

test("a missing group on the same identified camera keeps waiting for fresh proof", async () => {
	const decision = firstDecision();
	const starting = start();
	await decision;
	devices = [osmo(), mic("Other", group)];
	await refreshEngineDeviceCache();
	await Bun.sleep(400);
	const early = sentAudio();
	await list();
	expect(await starting).toMatchObject({ success: true });
	expect(early).toEqual([]);
	expect(sentAudio()).toEqual([matched]);
	expect(await status()).toMatchObject({ ...single, ...bound });
});

test("a manual Start clears idle Auto and a live save cannot bring it back", async () => {
	auto.refreshResolvedAsrcPreview();
	expect(await status()).toMatchObject(silent);
	await pick("Other");
	expect(await start()).toMatchObject({ success: true });
	expect(sentAudio()).toEqual([other]);
	await pick("Auto");
	expect(await status()).toMatchObject(manual);
	expect(buildInitialStatus().status).toMatchObject(manual);
	await list();
	await stop();
	expect(await status()).toMatchObject({ ...bound, is_streaming: false });
});

test("an active mix does not claim the unresolved Auto primary is silence", async () => {
	const leg = { gain_db: -2, mute: false, delay_ms: 0, tracks: [1] };
	expect(
		await call(
			streamingStartProcedure,
			{ audio_inputs: [{ ...leg, id: "Other" }] },
			context(),
		),
	).toMatchObject({ success: true });
	expect(sentAudio()).toEqual([
		{ ...audio, mode: "default", inputs: [{ ...leg, input_id: other.device }] },
	]);
	expect(await status()).toMatchObject({ ...manual, audio_mix_active: true });
	const active: StatusResponse["active_audio"] = {
		source: null,
		inputs: [
			{
				...leg,
				id: "Other",
				source: {
					id: "Other",
					kind: "device",
					label: "Other",
					stable_id: "card:Other",
				},
			},
		],
	};
	expect((await status()).active_audio).toEqual(active);
	const [sent] = sentAudio();
	await list();
	await restore(true);
	expect(sentAudio()).toEqual([sent, sent]);
	expect(await status()).toMatchObject({ ...manual, audio_mix_active: true });
	expect(buildInitialStatus().status.active_audio).toEqual(active);
});

test("idle grace cannot prove a microphone at Start without a fresh camera group", async () => {
	await list();
	expect(await status()).toMatchObject(bound);
	devices = [osmo(), mic("Other", group)];
	await refreshEngineDeviceCache();
	const decision = firstDecision();
	const starting = start();
	await decision;
	await Bun.sleep(300);
	const early = sentAudio();
	await list();
	expect(await starting).toMatchObject({ success: true });
	expect(early).toEqual([]);
	expect(sentAudio()).toEqual([matched]);
});

test("explicit off stays mode none on restore despite a newer Auto preference", async () => {
	await pick("No audio");
	expect(await start()).toMatchObject({ success: true });
	await pick("Auto");
	await list();
	await restore();
	const off = { ...audio, mode: "none" };
	expect(sentAudio()).toEqual([off, off]);
	expect(await status()).toMatchObject({ ...manual, audio_off_active: true });
	expect((await status()).active_audio).toEqual(deviceLess);
	expect(getConfig().asrc).toBe("Auto");
});

test("adoption without launch proof cannot inherit the idle Auto preview", async () => {
	spyOn(streamSessionProductionDeps, "onStreamAdopted").mockImplementation(
		() => {},
	);
	await list();
	expect(await status()).toMatchObject(bound);
	stream.peer.setFacts({
		state: "streaming",
		stream_id: crypto.randomUUID(),
		vacant: false,
		settled: true,
	});
	expect(await reconcileStreamSession()).toBe("streaming");
	expect(buildInitialStatus().status).toMatchObject({
		is_streaming: true,
		active_audio: null,
		resolved_asrc: null,
		resolved_asrc_reason: null,
		resolved_asrc_candidates: null,
	});
	expect(sentAudio()).toEqual([]);
});

test("an acknowledged live switch invalidates the Auto claim", async () => {
	await list();
	expect(await start()).toMatchObject({ success: true });
	expect(await status()).toMatchObject(bound);
	expect(
		await stream.backend.switchAudio({ audio_input_id: "silence" }),
	).toMatchObject({ active_audio_input: "silence" });
	expect(await status()).toMatchObject(manual);
	expect((await status()).active_audio).toBeNull();
	expect(buildInitialStatus().status.active_audio).toBeNull();
	expect(readArmedStreamMarker()?.config).toMatchObject({
		audio_silenced: true,
	});
	expect(readArmedStreamMarker()?.config.auto_audio).toBeUndefined();
});

test("two cameras claiming the same identity during a group gap cannot grant a match", async () => {
	const decision = firstDecision();
	const starting = start();
	await decision;
	devices = [
		osmo(),
		{ ...osmo("video2"), physical_group_id: "usb:9-2" },
		mic("Other", group),
	];
	await refreshEngineDeviceCache();
	await Bun.sleep(250);
	await list("usb:9-2", group);
	expect(await starting).toMatchObject({ success: true });
	expect(sentAudio()).toEqual([audio]);
	expect(await status()).toMatchObject(silent);
});

test("an unanswered lookup cannot keep Start or change its decision after expiry", async () => {
	const decision = firstDecision();
	const starting = start();
	await decision;
	const held = stream.peer.holdNextHello();
	try {
		await held.seen;
		expect(await starting).toMatchObject({ success: true });
		expect(sentAudio()).toEqual([audio]);
		devices = [camera, mic("Other", group)];
	} finally {
		held.release();
		await held.closed;
	}
	expect(await status()).toMatchObject({ ...single, ...silent });
	expect(auto.resolveAutoAsrcFromLiveState().asrcKey).toBeNull();
	expect(sentAudio()).toEqual([audio]);
}, 10000);

const namedMic = (id: string, port: string, product_name: string) => ({
	...mic(id, port),
	stable_id: `usb:2ca3:0023:${product_name.replaceAll(" ", "")}`,
	transport: "usb",
	product_name,
});

const launchedMic = (id: string, label: string) =>
	({
		id,
		kind: "device",
		label,
		product_name: label,
		transport: "usb",
		stable_id: `usb:2ca3:0023:${label.replaceAll(" ", "")}`,
	}) as const;

test.each([false, true])(
	"Third is the live Auto primary outside the saved mix (full: %s)",
	async (full) => {
		const frames = spyOn(ws, "broadcastMsg");
		const ids = ["Primary", "Second", "Third", "Fourth", "Fifth"];
		for (const [index, id] of ids.entries()) {
			const dir = `sound/card${index + 2}`;
			await mkdir(`${dir}/pcmC${index + 2}D0c`, { recursive: true });
			await Bun.write(`${dir}/id`, `${id}\n`);
		}
		await inputs.updateAudioDevices("sound");
		devices = [
			camera,
			...ids.map((id, n) =>
				namedMic(id, id === "Third" ? group : `usb:8-${n}`, `${id} Mic`),
			),
		];
		await refreshEngineDeviceCache();
		const leg = (id: string, track: number) => ({
			id,
			tracks: [track],
			gain_db: 0,
			mute: false,
			delay_ms: 0,
		});
		const saved = [leg("Primary", 1), leg("Second", 2)];
		if (full) saved.push(leg("Fourth", 3), leg("Fifth", 4));
		expect(
			await call(setConfigProcedure, { audio_inputs: saved }, context()),
		).toMatchObject({ success: true });
		// These fields are allowed by the underlying schemas. A parser cannot
		// enforce the smaller public launch projection, especially on raw pushes.
		const rows = inputs.audioSourcesAtDispatch;
		spyOn(inputs, "audioSourcesAtDispatch").mockImplementation(() =>
			rows().map((row) => ({
				...row,
				pcm_spec: "test-pcm",
				detail: "test-detail",
				internal_path: "test-internal",
			})),
		);
		const legs = stream.backend.getAudioMixInputs.bind(stream.backend);
		spyOn(stream.backend, "getAudioMixInputs").mockImplementation(() =>
			legs()?.map((input) => ({
				...input,
				device: "test-selector",
				silent: true,
			})),
		);
		expect(await start()).toMatchObject({ success: true });
		const admitted = [leg("Third", 1), ...saved.slice(full ? 1 : 0)];
		expect(sentAudio()).toEqual([
			{
				...audio,
				mode: "default",
				inputs: admitted.map(({ id, ...entry }) => ({
					...entry,
					input_id: `hw:CARD=${id}`,
				})),
			},
		]);
		expect(getConfig().audio_inputs).toEqual(saved);
		await pick("Second");
		expect(getConfig().asrc).toBe("Second");
		expect(getConfig().audio_inputs).toEqual(saved);
		const sources = stream.backend.getLaunchedAudioSources();
		expect(sources?.primary).toMatchObject({
			id: "Third",
			product_name: "Third Mic",
			pcm_spec: "test-pcm",
			detail: "test-detail",
		});
		expect(stream.backend.getAudioMixInputs()?.[0]).toMatchObject({
			device: "test-selector",
			silent: true,
			input_id: "hw:CARD=Third",
		});
		expect(stream.backend.getAudioMixInputs()?.map(({ id }) => id)).toEqual(
			admitted.map(({ id }) => id),
		);
		expect(sources?.byId.has("Primary")).toBe(!full);
		const active = {
			source: launchedMic("Third", "Third Mic"),
			inputs: admitted.map((input) => ({
				...input,
				source: launchedMic(input.id, `${input.id} Mic`),
			})),
		};
		const live = {
			...single,
			...bound,
			resolved_asrc: "Third",
			audio_mix_active: true,
			active_audio: active,
		};
		expect(await status()).toMatchObject(live);
		expect(buildInitialStatus().status).toMatchObject(live);
		expect((await status()).active_audio).toStrictEqual(active);
		expect(buildInitialStatus().status.active_audio).toStrictEqual(active);
		expect(legacyStatus()?.active_audio).toStrictEqual(active);
		const edge = frames.mock.calls.find(
			([type, body]) =>
				type === "status" &&
				body !== null &&
				typeof body === "object" &&
				"is_streaming" in body &&
				body.is_streaming === true &&
				"resolved_asrc" in body,
		)?.[1];
		if (!edge || typeof edge !== "object" || !("active_audio" in edge))
			throw new Error("missing confirmed audio edge");
		expect(edge.active_audio).toStrictEqual(active);
		expect(frames.mock.calls).toContainEqual([
			"status",
			expect.objectContaining(live),
		]);
		const mute = (id: string) =>
			call(setAudioMixProcedure, { id, mute: true }, context());
		if (full)
			expect(await mute("Primary")).toMatchObject({
				success: false,
				error: "audio_input_unknown",
			});
		expect(await mute("Third")).toMatchObject({
			success: true,
			applies_next_start: false,
			applied: { id: "Third", mute: true },
		});
		expect(mixWrites).toEqual([
			{ inputs: [{ input_id: "hw:CARD=Third", mute: true }] },
		]);
		const muted = {
			...active,
			inputs: active.inputs.map((leg) => ({
				...leg,
				mute: leg.id === "Third",
			})),
		};
		expect((await status()).active_audio).toEqual(muted);
		expect(frames.mock.calls).toContainEqual([
			"status",
			{ active_audio: muted },
		]);
		expect(
			await call(
				setAudioMixProcedure,
				{
					id: "Third",
					gain_db: -4,
					mute: true,
					delay_ms: 123,
				},
				context(),
			),
		).toMatchObject({
			success: true,
			applied: { id: "Third", gain_db: -5, mute: true, delay_ms: 123 },
		});
		const adjusted = {
			...muted,
			inputs: muted.inputs.map((leg) =>
				leg.id === "Third" ? { ...leg, gain_db: -5, delay_ms: 123 } : leg,
			),
		};
		expect(mixWrites.at(-1)).toEqual({
			inputs: [
				{ input_id: "hw:CARD=Third", gain_db: -4, mute: true, delay_ms: 123 },
			],
		});
		expect(frames.mock.calls).toContainEqual([
			"status",
			{ active_audio: adjusted },
		]);
		expect(buildInitialStatus().status.active_audio).toEqual(adjusted);
		expect((await status()).active_audio).toEqual(adjusted);
		expect(getConfig().audio_inputs).toEqual(saved);
		expect(getConfig().asrc).toBe("Second");
	},
);

test.each(["Pocket", "hw:CARD=Pocket"])(
	"public mix identity survives a launch from %s and an acknowledged edit",
	async (key) => {
		const frames = spyOn(ws, "broadcastMsg");
		const defaults = { gain_db: 0, mute: false, delay_ms: 0 };
		await pick("Other");
		getConfig().audio_inputs = [{ ...defaults, id: key, tracks: [2] }];
		expect(await start()).toMatchObject({ success: true });
		const wire = {
			...audio,
			mode: "default",
			inputs: [
				{ ...defaults, input_id: other.device, tracks: [1] },
				{ ...defaults, input_id: matched.device, tracks: [2] },
			],
		};
		expect(sentAudio()).toStrictEqual([wire]);
		const row = (id: string) => ({
			id,
			kind: "device" as const,
			label: id,
			stable_id: `card:${id}`,
		});
		const active = (gain_db: number) => ({
			source: row("Other"),
			inputs: [
				{ ...defaults, id: "Other", tracks: [1], source: row("Other") },
				{
					...defaults,
					id: "Pocket",
					tracks: [2],
					gain_db,
					source: row("Pocket"),
				},
			],
		});
		const snapshots = async (gain: number) => {
			const raw = buildInitialStatus().status;
			for (const snapshot of [
				raw,
				statusResponseSchema.parse(raw),
				await status(),
				legacyStatus(),
			]) {
				expect(snapshot?.active_audio).toStrictEqual(active(gain));
			}
			expect(audioMixSourceId(matched.device)).toBe("Pocket");
		};
		await snapshots(0);
		expect(frames.mock.calls).toContainEqual([
			"status",
			expect.objectContaining({ is_streaming: true, active_audio: active(0) }),
		]);
		await pick("No audio");
		expect(
			await call(
				setAudioMixProcedure,
				{ id: "Pocket", gain_db: -4 },
				context(),
			),
		).toMatchObject({
			success: true,
			applies_next_start: false,
			applied: { id: "Pocket", gain_db: -5 },
		});
		expect(mixWrites).toStrictEqual([
			{ inputs: [{ input_id: matched.device, gain_db: -4 }] },
		]);
		expect(frames.mock.calls).toContainEqual([
			"status",
			{ active_audio: active(-5) },
		]);
		await snapshots(-5);
		expect(await Bun.file(getConfigFilePath()).json()).toMatchObject({
			asrc: "No audio",
			audio_inputs: [pocketLeg("Pocket", -5)],
		});
		await restore(true, 2);
		await snapshots(-5);
		expect(sentAudio()).toStrictEqual([
			wire,
			{
				...wire,
				inputs: [wire.inputs[0], { ...wire.inputs[1], gain_db: -5 }],
			},
		]);
		expect(getConfig().asrc).toBe("No audio");
		await stop();
		expect(await start()).toMatchObject({ success: true });
		expect(sentAudio().at(-1)).toMatchObject({ mode: "none" });
		await stop();
		await pick("Other");
		expect(await start()).toMatchObject({ success: true });
		await snapshots(-5);
		expect(sentAudio().at(-1)).toStrictEqual({
			...wire,
			inputs: [wire.inputs[0], { ...wire.inputs[1], gain_db: -5 }],
		});
	},
);

async function mixerSignIn() {
	const frames: Array<Record<string, unknown>> = [];
	const client = statusClient((frame) => frames.push(JSON.parse(frame)));
	const handler = createWebSocketHandler();
	try {
		await handler.open?.(client);
		const config = configMessageSchema.parse(
			frames.find((frame) => frame.config)?.config,
		);
		const full = frames.find(
			({ status }) =>
				status && typeof status === "object" && "audio_sources" in status,
		);
		return { config, status: statusResponseSchema.parse(full?.status) };
	} finally {
		await handler.close?.(client, 1000, "done");
	}
}

const pocketLeg = (id: string, gain_db = 0) => ({
	id,
	tracks: [2],
	gain_db,
	mute: false,
	delay_ms: 0,
});

function unplugged(id: string) {
	const removal_revision = buildInitialStatus().status.audio_mix_excluded.find(
		(row) => row.id === id,
	)?.removal_revision;
	if (!removal_revision) throw new Error("Missing removal revision");
	return { id, label: id, reason: "unplugged", removal_revision } as const;
}

test("malformed Remove cannot fall back to an unguarded edit", async () => {
	await pick("Other");
	const saved = [pocketLeg("Gone")];
	getConfig().audio_inputs = saved;
	saveConfig();
	const tab = mixTab();
	await initUiBuildIdentity(async () => "current");
	try {
		await tab.open();
		const row = unplugged("Gone");
		expect(tab.view().excluded).toEqual([row]);
		const request = {
			id: row.id,
			include: false,
			removal_revision: row.removal_revision,
		};
		for (const invalid of [{ removal_revision: "" }, { mute: true }]) {
			expect(
				await tab.send("setAudioMix", { ...request, ...invalid }),
			).toMatchObject({ code: "VALIDATION_ERROR" });
			expect((await Bun.file(getConfigFilePath()).json()).audio_inputs).toEqual(
				saved,
			);
		}
		expect(await tab.send("setAudioMix", request)).toEqual({
			success: true,
			applies_next_start: true,
		});
		expect(await Bun.file(getConfigFilePath()).json()).not.toHaveProperty(
			"audio_inputs",
		);
	} finally {
		await tab.close();
		await initUiBuildIdentity(async () => undefined);
	}
});

function mixTab() {
	const handler = createWebSocketHandler();
	const replies = new Map<string, unknown>();
	let rows: ReturnType<typeof configMessageSchema.parse>["audio_inputs"];
	let excluded: StatusResponse["audio_mix_excluded"];
	const client = statusClient((raw) => {
		const frame = JSON.parse(raw);
		if (frame.config?.audio_inputs)
			rows = configMessageSchema.parse(frame.config).audio_inputs;
		if (frame.config_clear?.keys.includes("audio_inputs")) rows = undefined;
		if (frame.status?.audio_mix_excluded)
			excluded = statusResponseSchema.parse(frame.status).audio_mix_excluded;
		if (frame.id) replies.set(frame.id, frame.result ?? frame.error);
	});
	client.data.lastActive = Date.now();
	client.data.uiBuild = "current";
	return {
		open: () => handler.open?.(client),
		close: () => handler.close?.(client, 1000, "done"),
		view: () => ({ rows, excluded }),
		async send(op: string, input: object, wait?: Promise<void>) {
			const id = crypto.randomUUID();
			const payload = JSON.stringify({ id, path: ["streaming", op], input });
			if (wait) await wait;
			await handler.message?.(client, payload);
			return replies.get(id);
		},
	};
}

for (const key of ["Pocket", "hw:CARD=Pocket"]) {
	test.each(["available", "absent", "clear and re-add", "equal", "return"])(
		`queued Remove for ${key} cannot delete a later %s membership`,
		async (mode) => {
			await pick("Other");
			const otherMic = mic("Other", "usb:9-2");
			const original = namedMic("Pocket", group, "Camera Mic");
			const replacement = namedMic("Pocket", "usb:9-3", "Desk Mic");
			await mkdir("second/card0/pcmC0D0c", { recursive: true });
			await Bun.write("second/card0/id", "Other\n");
			const scan = async (device?: typeof original) => {
				devices = device ? [camera, device, otherMic] : [camera, otherMic];
				await inputs.updateAudioDevices(device ? "sound" : "second");
				await refreshEngineDeviceCache();
				await inputs.broadcastAudioSources();
			};
			await scan(original);
			const main = { ...pocketLeg("Other"), tracks: [1] };
			const initial = [main, pocketLeg(key)];
			getConfig().audio_inputs = initial;
			saveConfig();
			await initUiBuildIdentity(async () => "current");
			const a = mixTab();
			const b = mixTab();
			const release = Promise.withResolvers<void>();
			let pending: Promise<unknown> | undefined;
			try {
				await a.open();
				await b.open();
				await scan();
				const row = unplugged("Pocket");
				expect(a.view().excluded).toEqual([row]);
				expect(b.view().excluded).toEqual([row]);
				pending = a.send(
					"setAudioMix",
					{
						id: row.id,
						include: false,
						removal_revision: row.removal_revision,
					},
					release.promise,
				);
				const device = mode === "return" ? original : replacement;
				await scan(device);
				if (mode === "clear and re-add")
					expect(
						await b.send("setConfig", { audio_inputs: null }),
					).toMatchObject({ success: true });
				const gain = mode === "equal" || mode === "return" ? 0 : -11;
				const choice = [main, pocketLeg("Pocket", gain)];
				if (mode !== "return")
					expect(
						await b.send("setConfig", { audio_inputs: choice }),
					).toMatchObject({ success: true });
				if (mode !== "available") {
					await scan();
					const fresh = unplugged("Pocket");
					expect(fresh.removal_revision).not.toBe(row.removal_revision);
					expect(b.view().excluded).toEqual([fresh]);
				}
				const saved = mode === "return" ? initial : choice;
				expect(
					(await Bun.file(getConfigFilePath()).json()).audio_inputs,
				).toEqual(saved);
				release.resolve();
				expect(await pending).toEqual({
					success: false,
					error: "audio_input_stale",
				});
				for (const tab of [a, b]) expect(tab.view().rows).toEqual(choice);
				expect(
					(await Bun.file(getConfigFilePath()).json()).audio_inputs,
				).toEqual(saved);
				expect(mixWrites).toEqual([]);
				await scan(device);
				expect(await a.send("start", {})).toMatchObject({ success: true });
				expect(sentAudio()).toMatchObject([
					{
						inputs: [
							{ input_id: other.device, tracks: [1] },
							{ input_id: matched.device, tracks: [2], gain_db: gain },
						],
					},
				]);
				expect(readArmedStreamMarker()?.config.audio_inputs).toEqual(choice);
			} finally {
				release.resolve();
				await pending;
				await a.close();
				await b.close();
				await initUiBuildIdentity(async () => undefined);
			}
		},
	);
}

for (const mode of ["idle", "Stop", "Stop and refresh", "initially absent"]) {
	test.each(["legacy", "guarded"])(
		`Remove follows the same open tab through ${mode} and replug (%s)`,
		async (action) => {
			await pick("Other");
			const saved = [pocketLeg(matched.device)];
			if (mode === "Stop and refresh")
				saved.unshift({ ...pocketLeg("Other"), tracks: [1] });
			await mkdir("second/card0/pcmC0D0c", { recursive: true });
			await Bun.write("second/card0/id", "Other\n");
			const unplug = async () => {
				devices = [camera, mic("Other", "usb:9-2")];
				await refreshEngineDeviceCache();
				await inputs.updateAudioDevices("second");
			};
			const replug = async () => {
				await inputs.updateAudioDevices("sound");
				await list("");
			};
			if (mode === "initially absent") await unplug();
			getConfig().audio_inputs = saved;
			saveConfig();
			const handler = createWebSocketHandler();
			let ids: string[] | undefined;
			let excluded: StatusResponse["audio_mix_excluded"];
			let result: unknown;
			const client = statusClient((raw) => {
				const frame = JSON.parse(raw);
				if (frame.config?.audio_inputs)
					ids = configMessageSchema
						.parse(frame.config)
						.audio_inputs?.map((leg) => leg.id);
				if (frame.config_clear?.keys.includes("audio_inputs")) ids = undefined;
				if (frame.status?.audio_mix_excluded)
					excluded = statusResponseSchema.parse(
						frame.status,
					).audio_mix_excluded;
				if (frame.id === "remove") result = frame.result;
			});
			client.data.lastActive = Date.now();
			try {
				await handler.open?.(client);
				if (mode === "initially absent") {
					expect(ids).toEqual([matched.device]);
					await replug();
				}
				const live = mode.startsWith("Stop");
				if (live) expect((await start()).success).toBe(true);
				await unplug();
				const missing = unplugged("Pocket");
				expect(excluded).toEqual([missing]);
				if (live) expect((await stop()).success).toBe(true);
				if (mode === "Stop and refresh") await inputs.broadcastAudioSources();
				expect(ids).toEqual(
					mode === "Stop and refresh" ? ["Other", "Pocket"] : ["Pocket"],
				);
				expect(excluded).toEqual([missing]);
				expect((await status()).audio_mix_excluded).toEqual([missing]);
				const request = JSON.stringify({
					id: "remove",
					path: ["streaming", "setAudioMix"],
					input: {
						id: "Pocket",
						include: false,
						...(action === "guarded" && {
							removal_revision: missing.removal_revision,
						}),
					},
				});
				await handler.message?.(client, request);
				expect(result).toEqual({ success: true, applies_next_start: true });
				expect(await Bun.file(getConfigFilePath()).json()).not.toHaveProperty(
					"audio_inputs",
				);
				expect(ids).toBeUndefined();
				expect(excluded).toEqual([]);
				await handler.message?.(client, request);
				expect(result).toEqual({
					success: false,
					error:
						action === "guarded" ? "audio_input_stale" : "audio_input_unknown",
				});
				await replug();
				expect((await start()).success).toBe(true);
				expect(sentAudio()).toHaveLength(live ? 2 : 1);
				expect(sentAudio().at(-1)).toEqual(other);
			} finally {
				await handler.close?.(client, 1000, "done");
			}
		},
	);
}

async function openLiveMix(key: string, gone = false) {
	await pick("Other");
	getConfig().audio_inputs = [
		pocketLeg(key),
		...(gone ? [pocketLeg("Gone")] : []),
	];
	saveConfig();
	expect(await start()).toMatchObject({ success: true });
	const handler = createWebSocketHandler();
	const replies = new Map<number, unknown>();
	const client = statusClient((raw) => {
		const frame = JSON.parse(raw);
		if (frame.id !== undefined) replies.set(frame.id, frame.result);
	});
	client.data.lastActive = Date.now();
	await handler.open?.(client);
	let sequence = 0;
	return {
		async send(input: object) {
			const id = ++sequence;
			if (!handler.message) throw new Error("Missing RPC message handler");
			await handler.message(
				client,
				JSON.stringify({
					id,
					path: ["streaming", "setAudioMix"],
					input: { id: "Pocket", ...input },
				}),
			);
			return setAudioMixOutputSchema.parse(replies.get(id));
		},
		close: () => handler.close?.(client, 1000, "done"),
	};
}

async function checkMixRestart(
	live: ReturnType<typeof pocketLeg>,
	saved = live,
	otherTracks = [1],
) {
	const edited = await mixerSignIn();
	expect(edited.status.audio_mix_excluded).toEqual([]);
	expect(edited.status.active_audio?.inputs?.[1]).toMatchObject(live);
	expect(readArmedStreamMarker()?.config.audio_inputs?.[1]).toEqual(live);
	const disk = await Bun.file(getConfigFilePath()).json();
	await stop();
	expect((await status()).active_audio).toBeNull();
	expect(await start()).toMatchObject({ success: true });
	const restarted = await mixerSignIn();
	const { id: _id, ...values } = saved;
	expect({
		config: edited.config.audio_inputs?.find((leg) => leg.id === "Pocket"),
		disk: disk.audio_inputs.find((leg: { id: string }) => leg.id === "Pocket"),
		wire: sentAudio(),
	}).toMatchObject({
		config: saved,
		disk: saved,
		wire: [
			{
				inputs: [
					{ input_id: other.device },
					{ input_id: matched.device, gain_db: 0 },
				],
			},
			{
				inputs: [
					{ input_id: other.device, tracks: otherTracks },
					{ input_id: matched.device, ...values },
				],
			},
		],
	});
	expect(restarted.status.active_audio?.inputs?.[1]).toMatchObject(saved);
	expect(restarted.status.audio_mix_excluded).toEqual([]);
}

function holdMixReply() {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const original = stream.backend.setAudioMix.bind(stream.backend);
	spyOn(stream.backend, "setAudioMix").mockImplementationOnce(
		async (params) => {
			const reply = await original(params);
			reached.resolve();
			await release.promise;
			return reply;
		},
	);
	return { reached, release };
}

const pickOther = () =>
	call(setConfigProcedure, { asrc: "Other", audio_pick: true }, context());

for (const key of ["Pocket", "hw:CARD=Pocket"]) {
	test.each(["track", "mute", "Stop"])(
		`held implicit main gain across %s on the ${key} mix`,
		async (action) => {
			const page = await openLiveMix(key);
			const { reached, release } = holdMixReply();
			const gain = page.send({ id: "Other", gain_db: -4 });
			try {
				await reached.promise;
				if (action === "Stop") await stop();
				else
					expect(
						await page.send(
							action === "track"
								? { track: { number: 1, on: true } }
								: { mute: true },
						),
					).toMatchObject({ success: true });
			} finally {
				release.resolve();
				await gain;
				await page.close();
			}
			const disk = await Bun.file(getConfigFilePath()).json();
			if (action === "Stop") {
				expect(await gain).toEqual({
					success: false,
					error: "stream_ended_before_audio_saved",
				});
				expect(disk.audio_inputs).toEqual([pocketLeg(key)]);
				expect((await status()).active_audio).toBeNull();
			} else {
				expect(await gain).toMatchObject({
					success: true,
					applied: { id: "Other", gain_db: -5 },
				});
				const live = [
					{ ...pocketLeg("Other", -5), tracks: [1] },
					{ ...pocketLeg("Pocket"), mute: action === "mute" },
				];
				expect((await mixerSignIn()).status.active_audio?.inputs).toMatchObject(
					live,
				);
				expect(readArmedStreamMarker()?.config.audio_inputs).toEqual(live);
				expect(disk.audio_inputs).toEqual([
					live[0],
					{ ...live[1], tracks: action === "track" ? [1, 2] : [2] },
				]);
				await stop();
			}
			expect(await start()).toMatchObject({ success: true });
			expect(sentAudio().at(-1)).toMatchObject({
				inputs: [
					{ input_id: other.device, gain_db: action === "Stop" ? 0 : -5 },
					{
						input_id: matched.device,
						tracks: action === "track" ? [1, 2] : [2],
						mute: action === "mute",
					},
				],
			});
		},
	);

	test(`confirmed ${key} strip keeps its public ID after unplug`, async () => {
		const page = await openLiveMix(key);
		await page.close();
		await mkdir("second/card0/pcmC0D0c", { recursive: true });
		await Bun.write("second/card0/id", "Other\n");
		devices = [camera, mic("Other", "usb:9-2")];
		await refreshEngineDeviceCache();
		await inputs.updateAudioDevices("second");
		const signed = await mixerSignIn();
		expect(signed.config.audio_inputs).toEqual([pocketLeg("Pocket")]);
		expect(signed.status.audio_mix_excluded).toEqual([unplugged("Pocket")]);
		expect(signed.status.active_audio?.inputs?.[1]?.id).toBe("Pocket");
	});

	test(`removing unplugged Gone keeps an overlapping ${key} gain`, async () => {
		const page = await openLiveMix(key, true);
		try {
			expect((await mixerSignIn()).status.audio_mix_excluded).toEqual([
				unplugged("Gone"),
			]);
			const [gain, removed] = await Promise.all([
				page.send({ gain_db: -4 }),
				page.send({ id: "Gone", include: false }),
			]);
			expect(gain).toMatchObject({
				success: true,
				applied: { id: "Pocket", gain_db: -5 },
			});
			expect(removed).toMatchObject({
				success: true,
				applies_next_start: true,
			});
			expect(mixWrites).toEqual([
				{ inputs: [{ input_id: matched.device, gain_db: -4 }] },
			]);
			expect(
				(await mixerSignIn()).config.audio_inputs?.map(({ id }) => id),
			).toEqual(["Other", "Pocket"]);
		} finally {
			await page.close();
		}
		await checkMixRestart(pocketLeg("Pocket", -5));
	});

	test.each([
		"picker",
		"include",
		"other tracks",
		"own tracks",
		"snapshot",
		"remove and re-add",
	])(`pending ${key} gain respects a later %s`, async (action) => {
		const page = await openLiveMix(key);
		const { reached, release } = holdMixReply();
		const gain = page.send({ gain_db: -4 });
		try {
			await reached.promise;
			if (action === "picker") {
				expect(await pickOther()).toMatchObject({ success: true });
			} else if (action === "snapshot") {
				expect(
					await call(
						setConfigProcedure,
						{
							audio_inputs: [
								{ ...pocketLeg("Other"), tracks: [1] },
								pocketLeg("Pocket"),
							],
						},
						context(),
					),
				).toMatchObject({ success: true });
			} else if (action === "remove and re-add") {
				for (const include of [false, true])
					expect(await page.send({ include })).toMatchObject({ success: true });
			} else {
				const delta =
					action === "include"
						? { id: "Other", include: true }
						: action === "own tracks"
							? { track: { number: 1, on: true } }
							: { id: "Other", track: { number: 2, on: true } };
				expect(await page.send(delta)).toMatchObject({
					success: true,
					applies_next_start: true,
				});
			}
		} finally {
			release.resolve();
			await gain;
			await page.close();
		}
		expect(await gain).toMatchObject({
			success: true,
			applied: { gain_db: -5 },
		});
		const live = pocketLeg("Pocket", -5);
		const saved =
			action === "remove and re-add"
				? { ...pocketLeg("Pocket"), tracks: [1] }
				: action === "snapshot"
					? pocketLeg("Pocket")
					: action === "own tracks"
						? { ...live, tracks: [1, 2] }
						: live;
		await checkMixRestart(
			live,
			saved,
			action === "other tracks" ? [1, 2] : [1],
		);
	});

	test.each(["automatic", "manual"])(
		`a picker save during %s admission keeps ${key} public`,
		async (origin) => {
			await pick("Other");
			getConfig().audio_inputs = [pocketLeg(key)];
			saveConfig();
			const entered = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			spyOn(streamSessionProductionDeps, "admitUpdate").mockImplementationOnce(
				async () => {
					entered.resolve();
					await resume.promise;
					return { allowed: true };
				},
			);
			const starting = origin === "automatic" ? autoStartStream() : start();
			try {
				await entered.promise;
				expect(await pickOther()).toMatchObject({ success: true });
			} finally {
				resume.resolve();
				await starting;
			}
			expect(sentAudio()).toHaveLength(1);
			const snapshot = await mixerSignIn();
			expect(snapshot.config.audio_inputs?.map(({ id }) => id)).toEqual([
				"Other",
				"Pocket",
			]);
			expect(snapshot.status.audio_mix_excluded).toEqual([]);
			expect(
				await call(
					setAudioMixProcedure,
					{ id: "Pocket", gain_db: -4 },
					context(),
				),
			).toMatchObject({ success: true });
			await checkMixRestart(pocketLeg("Pocket", -5));
		},
	);

	test(`automatic launch projects ${key} without saving a new preference`, async () => {
		await pick("Other");
		getConfig().audio_inputs = [pocketLeg(key)];
		saveConfig();
		const before = await Bun.file(getConfigFilePath()).text();
		await autoStartStream();
		expect(sentAudio()).toHaveLength(1);
		expect(await Bun.file(getConfigFilePath()).text()).toBe(before);
		const first = await mixerSignIn();
		expect(first.config.audio_inputs).toEqual([pocketLeg("Pocket")]);
		expect(first.status.audio_mix_excluded).toEqual([]);
		expect(
			(await call(getConfigProcedure, undefined, context())).audio_inputs,
		).toEqual(first.config.audio_inputs);
		expect(
			await call(
				setAudioMixProcedure,
				{ id: "Pocket", gain_db: -4 },
				context(),
			),
		).toMatchObject({
			success: true,
			applied: { id: "Pocket", gain_db: -5 },
		});
		await checkMixRestart(pocketLeg("Pocket", -5));
	});

	for (const { name, edits, final } of [
		{
			name: "delay and gain",
			edits: [{ delay_ms: 110 }, { delay_ms: 110, gain_db: -4 }],
			final: { delay_ms: 110, gain_db: -5 },
		},
		{
			name: "mute then unmute",
			edits: [{ mute: true }, { mute: false }],
			final: { mute: false },
		},
		{
			name: "four delays",
			edits: [110, 220, 330, 440].map((delay_ms) => ({ delay_ms })),
			final: { delay_ms: 440 },
		},
	]) {
		test(`overlapping ${name} for ${key} keeps the last application`, async () => {
			const page = await openLiveMix(key);
			try {
				const answers = await Promise.all(edits.map(page.send));
				expect(answers).toHaveLength(edits.length);
				for (const answer of answers)
					expect(answer).toMatchObject({
						success: true,
						applies_next_start: false,
					});
				expect(answers.at(-1)?.applied).toMatchObject({
					id: "Pocket",
					...final,
				});
				expect(mixWrites).toEqual(
					edits.map((edit) => ({
						inputs: [{ input_id: matched.device, ...edit }],
					})),
				);
				expect(await page.send({ id: "Absent", mute: true })).toMatchObject({
					success: false,
					error: "audio_input_unknown",
				});
				expect(mixWrites).toHaveLength(edits.length);
			} finally {
				await page.close();
			}
			await checkMixRestart({ ...pocketLeg("Pocket"), ...final });
		});
	}

	test.each(["save", "repeat", "live"])(
		`a delayed ${key} reply cannot overwrite a later %s value`,
		async (later) => {
			const page = await openLiveMix(key);
			const saveDelay = (delay_ms: number) =>
				call(
					setConfigProcedure,
					{
						audio_inputs: [
							{ ...pocketLeg("Other"), tracks: [1] },
							{ ...pocketLeg("Pocket"), delay_ms },
						],
					},
					context(),
				);
			if (later === "repeat")
				expect(await saveDelay(220)).toMatchObject({ success: true });
			const { reached, release } = holdMixReply();
			const early = page.send({ delay_ms: 110 });
			const newer = { ...pocketLeg("Pocket"), delay_ms: 220 };
			try {
				await reached.promise;
				if (later !== "live") {
					expect(await saveDelay(220)).toMatchObject({ success: true });
				} else {
					expect(await page.send({ delay_ms: 220 })).toMatchObject({
						success: true,
						applied: { delay_ms: 220 },
					});
				}
			} finally {
				release.resolve();
				await early;
				await page.close();
			}
			expect(await early).toMatchObject({
				success: true,
				applied: { delay_ms: 110 },
			});
			await checkMixRestart(
				later === "live" ? newer : { ...newer, delay_ms: 110 },
				newer,
			);
		},
	);
}

test("profile restart and marker recovery never copy a projected mix into preferences", async () => {
	await pick("Other");
	const original = [pocketLeg(matched.device)];
	getConfig().audio_inputs = structuredClone(original);
	saveConfig();
	await autoStartStream();
	wireSetProfile();
	try {
		expect(
			await handleSetProfile({
				commandId: crypto.randomUUID(),
				config: {
					presetId: "balanced",
					latencyMs: 2000,
					fecEnabled: false,
					recoveryMode: "standard",
				},
			}),
		).toMatchObject({ status: "applied" });
	} finally {
		resetSetProfile();
	}
	expect(sentAudio()).toHaveLength(2);
	expect((await mixerSignIn()).config.audio_inputs).toEqual([
		pocketLeg("Pocket"),
	]);
	expect((await Bun.file(getConfigFilePath()).json()).audio_inputs).toEqual(
		original,
	);
	await restore(true, 2);
	expect(sentAudio()).toEqual(Array(3).fill(sentAudio()[0]));
	expect((await mixerSignIn()).status.audio_mix_excluded).toEqual([]);
	expect((await Bun.file(getConfigFilePath()).json()).audio_inputs).toEqual(
		original,
	);
});

test.each(["Pocket", "hw:CARD=Pocket"])(
	"ordinary Stop and Start keeps the applied mix value for %s",
	async (key) => {
		await pick("Other");
		getConfig().audio_inputs = [pocketLeg(key)];
		saveConfig();
		expect(await start()).toMatchObject({ success: true });
		const first = await mixerSignIn();
		expect(
			await call(
				setAudioMixProcedure,
				{ id: "Pocket", gain_db: -4 },
				context(),
			),
		).toMatchObject({
			success: true,
			applies_next_start: false,
			applied: { id: "Pocket", gain_db: -5 },
		});
		const edited = await mixerSignIn();
		const disk = await Bun.file(getConfigFilePath()).json();
		await stop();
		expect((await status()).active_audio).toBeNull();
		expect(await start()).toMatchObject({ success: true });
		const second = await mixerSignIn();
		const pull = await call(getConfigProcedure, undefined, context());
		const saved = (snapshot: typeof first) => ({
			keys: snapshot.config.audio_inputs?.map(({ id }) => id),
			excluded: snapshot.status.audio_mix_excluded,
			live: snapshot.status.active_audio?.inputs?.[1]?.gain_db,
		});
		expect({
			first: saved(first),
			edited: saved(edited),
			disk: disk.audio_inputs,
			second: saved(second),
			pull: pull.audio_inputs,
			requests: sentAudio(),
		}).toStrictEqual({
			first: { keys: ["Pocket"], excluded: [], live: 0 },
			edited: { keys: ["Other", "Pocket"], excluded: [], live: -5 },
			disk: [{ ...pocketLeg("Other"), tracks: [1] }, pocketLeg("Pocket", -5)],
			second: { keys: ["Other", "Pocket"], excluded: [], live: -5 },
			pull: [{ ...pocketLeg("Other"), tracks: [1] }, pocketLeg("Pocket", -5)],
			requests: [0, -5].map((gain_db) => ({
				...audio,
				mode: "default",
				inputs: [
					{
						input_id: other.device,
						tracks: [1],
						gain_db: 0,
						mute: false,
						delay_ms: 0,
					},
					{
						input_id: matched.device,
						tracks: [2],
						gain_db,
						mute: false,
						delay_ms: 0,
					},
				],
			})),
		});
	},
);

test.each(["Pocket", "hw:CARD=Pocket"])(
	"an edit to the launched %s cannot change a replacement saved under the same key",
	async (key) => {
		await pick("Other");
		const otherMic = mic("Other", "usb:9-2");
		devices = [camera, namedMic("Pocket", group, "Camera Mic"), otherMic];
		await refreshEngineDeviceCache();
		getConfig().audio_inputs = [pocketLeg(key)];
		expect(await start()).toMatchObject({ success: true });
		devices = [camera, namedMic("Pocket", "usb:9-3", "Desk Mic"), otherMic];
		await refreshEngineDeviceCache();
		await inputs.broadcastAudioSources();
		const future = [
			{ ...pocketLeg("Other"), tracks: [1] },
			pocketLeg("Pocket", -11),
		];
		expect(
			await call(setConfigProcedure, { audio_inputs: future }, context()),
		).toMatchObject({ success: true });
		expect(
			await call(
				setAudioMixProcedure,
				{ id: "Pocket", gain_db: -4 },
				context(),
			),
		).toMatchObject({
			success: true,
			applied: { id: "Pocket", gain_db: -5 },
		});
		const current = await mixerSignIn();
		expect(current.status.active_audio?.inputs?.[1]).toMatchObject({
			id: "Pocket",
			gain_db: -5,
			source: { product_name: "Camera Mic" },
		});
		expect(current.config.audio_inputs).toEqual(future);
		expect((await Bun.file(getConfigFilePath()).json()).audio_inputs).toEqual(
			future,
		);
		await stop();
		expect(await start()).toMatchObject({ success: true });
		expect((await status()).active_audio?.inputs?.[1]).toMatchObject({
			id: "Pocket",
			gain_db: -11,
			source: { product_name: "Desk Mic" },
		});
		expect(sentAudio()).toMatchObject([
			{
				inputs: [
					{ input_id: other.device },
					{ input_id: matched.device, gain_db: 0 },
				],
			},
			{
				inputs: [
					{ input_id: other.device },
					{ input_id: matched.device, gain_db: -11 },
				],
			},
		]);
	},
);

test("a selector cannot follow a new occupant between press and dispatch", async () => {
	await pick("Other");
	devices = [
		camera,
		namedMic("Pocket", group, "Camera Mic"),
		mic("Other", "usb:9-2"),
	];
	await refreshEngineDeviceCache();
	getConfig().audio_inputs = [
		{ id: matched.device, tracks: [2], gain_db: 0, mute: false, delay_ms: 0 },
	];
	const probe = inputs.asrcProbe;
	spyOn(inputs, "asrcProbe").mockImplementationOnce(async (key, evidence) => {
		const found = await probe(key, evidence);
		devices = [
			camera,
			namedMic("Pocket", group, "Desk Mic"),
			mic("Other", "usb:9-2"),
		];
		await refreshEngineDeviceCache();
		return found;
	});
	expect(await start()).toMatchObject({
		success: false,
		error: "audio_source_probe_failed",
	});
	expect(sentAudio()).toEqual([]);
	expect((await status()).active_audio).toBeNull();
});

test("an unmapped engine selector grants no public control or identity", async () => {
	await pick("Other");
	const id = "hw:CARD=Missing";
	getConfig().audio_inputs = [
		{ id, tracks: [2], gain_db: 0, mute: false, delay_ms: 0 },
	];
	expect(await start()).toMatchObject({ success: true });
	expect(sentAudio()).toMatchObject([
		{ inputs: [{ input_id: other.device }, { input_id: id }] },
	]);
	expect(await status()).toMatchObject({
		audio_mix_active: true,
		active_audio: null,
	});
	expect(buildInitialStatus().status.active_audio).toBeNull();
	expect(legacyStatus()?.active_audio).toBeNull();
	expect(
		await call(setAudioMixProcedure, { id, mute: true }, context()),
	).toEqual({
		success: false,
		error: "audio_input_unknown",
	});
	expect(mixWrites).toEqual([]);
});

test("the accepted poll publishes Camera Mic after Desk Mic occupied Pocket", async () => {
	const desk = namedMic("Pocket", "usb:9-2", "Desk Mic");
	const own = namedMic("Pocket", group, "Camera Mic");
	devices = [camera, desk];
	await refreshEngineDeviceCache();
	await inputs.broadcastAudioSources();
	const pocket = () =>
		buildInitialStatus().status.audio_sources.find(({ id }) => id === "Pocket");
	expect(pocket()).toMatchObject({
		product_name: "Desk Mic",
		stable_id: desk.stable_id,
	});
	const frames = spyOn(ws, "broadcastMsg");
	const refreshed = Promise.withResolvers<void>();
	setEngineAudioChangeHandler((current) => {
		refreshed.resolve(
			Promise.resolve().then(() =>
				inputs.reresolveAudioForEngineChange(current),
			),
		);
	});
	const decision = firstDecision();
	const starting = start();
	await decision;
	devices = [camera, own];
	expect(await starting).toMatchObject({ success: true });
	await refreshed.promise;
	expect(sentAudio()).toEqual([matched]);
	expect(pinnedLaunchedAudio()?.audio_physical_ids).toEqual({
		Pocket: own.stable_id,
	});
	const atLaunch = pocket();
	await refreshEngineDeviceCache();
	const afterRepeat = (await status()).audio_sources?.find(
		({ id }) => id === "Pocket",
	);
	const expected = {
		id: "Pocket",
		kind: "device",
		label: "Camera Mic",
		product_name: "Camera Mic",
		transport: "usb",
		stable_id: own.stable_id,
	} as const;
	expect([atLaunch, afterRepeat]).toEqual([expected, expected]);
	expect((await status()).active_audio).toEqual({
		source: expected,
		inputs: null,
	});
	expect(frames.mock.calls).toContainEqual([
		"status",
		expect.objectContaining({
			audio_sources: expect.arrayContaining([expected]),
		}),
	]);
});

test.each(["Auto", "Pocket"])(
	"Pocket reuse without a switch keeps the dispatched %s identity on sign-in",
	async (pickAtPress) => {
		const frames = spyOn(ws, "broadcastMsg");
		const own = namedMic("Pocket", group, "Camera Mic");
		const replacement = namedMic("Pocket", "usb:9-2", "Desk Mic");
		devices = [camera, own];
		await refreshEngineDeviceCache();
		await inputs.broadcastAudioSources();
		await pick(pickAtPress);
		expect(await start()).toMatchObject({ success: true });
		await pick("Other");
		devices = [camera, replacement, mic("Other", "usb:9-3")];
		await refreshEngineDeviceCache();
		await inputs.broadcastAudioSources();
		expect(sentAudio()).toEqual([matched]);
		expect(pinnedLaunchedAudio()?.audio_physical_ids).toEqual({
			Pocket: own.stable_id,
		});
		expect(getConfig().asrc).toBe("Other");
		expect(stream.backend.getLaunchedAudioSources()?.primary).toMatchObject({
			id: "Pocket",
			product_name: "Camera Mic",
			stable_id: own.stable_id,
		});
		const expected = {
			source: launchedMic("Pocket", "Camera Mic"),
			inputs: null,
		};
		expect(frames.mock.calls).toContainEqual([
			"status",
			expect.objectContaining({ ...single, active_audio: expected }),
		]);
		const legacy = legacyStatus();
		if (!legacy) throw new Error("missing status");
		for (const snapshot of [
			buildInitialStatus().status,
			await status(),
			legacy,
		]) {
			expect(snapshot).toMatchObject(pickAtPress === "Auto" ? bound : manual);
			expect(
				snapshot.audio_sources?.find(({ id }) => id === "Pocket"),
			).toMatchObject({
				product_name: "Desk Mic",
				stable_id: replacement.stable_id,
			});
			// A fresh connection must learn both identities, not just today's roster.
			expect(JSON.stringify(snapshot)).toContain(own.stable_id);
			expect(snapshot.active_audio).toEqual(expected);
		}
		await stop();
		expect((await status()).active_audio).toBeNull();
		expect(buildInitialStatus().status.active_audio).toBeNull();
		expect(frames.mock.calls).toContainEqual([
			"status",
			expect.objectContaining({
				stream_lifecycle: "stopping",
				active_audio: null,
			}),
		]);
		expect(await start()).toMatchObject({ success: true });
		expect(sentAudio()).toEqual([matched, other]);
		expect((await status()).active_audio).toEqual({
			source: {
				id: "Other",
				kind: "device",
				label: "Other",
				stable_id: "card:Other",
			},
			inputs: null,
		});
	},
);

test.each(["disconnect", "replacement", "switch"])(
	"the previous microphone cannot survive a session %s",
	async (edge) => {
		await list();
		expect(await start()).toMatchObject({ success: true });
		expect((await status()).active_audio?.source?.id).toBe("Pocket");
		const live = Promise.withResolvers<unknown>();
		const withdrawn = Promise.withResolvers<unknown>();
		const broadcast = ws.broadcastMsg;
		spyOn(ws, "broadcastMsg").mockImplementation((...args) => {
			const [type, body] = args;
			if (
				type === "status" &&
				body &&
				typeof body === "object" &&
				"active_encode" in body &&
				"active_audio" in body
			) {
				if (body.active_audio === null) withdrawn.resolve(body);
				else live.resolve(body);
			}
			broadcast(...args);
		});
		stream.peer.pulse(false, stream.peer.starts()[0]?.peer);
		expect(await live.promise).toMatchObject({
			active_audio: {
				source: { id: "Pocket", stable_id: "card:Pocket" },
				inputs: null,
			},
		});
		if (edge === "disconnect") {
			stream.peer.restart(crypto.randomUUID());
			stream.peer.setFacts(vacantFacts, false);
		} else if (edge === "switch") {
			await stream.backend.switchAudio({ audio_input_id: "silence" });
		} else {
			stream.peer.setFacts(
				{
					state: "streaming",
					stream_id: crypto.randomUUID(),
					vacant: false,
					settled: true,
				},
				false,
			);
			stream.peer.pulse(false, stream.peer.starts()[0]?.peer);
		}
		expect(await withdrawn.promise).toMatchObject({ active_audio: null });
		expect((await status()).active_audio).toBeNull();
		expect(buildInitialStatus().status.active_audio).toBeNull();
		expect(sentAudio()).toEqual([matched]);
		if (edge !== "switch") {
			stream.peer.setFacts(vacantFacts);
			await retireLostStreamSession();
		}
	},
);
