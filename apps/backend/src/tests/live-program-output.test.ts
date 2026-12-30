import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	onTestFinished,
	spyOn,
	test,
} from "bun:test";
import {
	type ActiveEncode,
	CerastreamConnectionError,
	type EventParams,
	type GetCapabilitiesResult,
	SCHEMA_VERSION,
} from "@ceraui/cerastream";
import { statusResponseSchema } from "@ceraui/rpc/schemas";
import { initMockService, stopMockService } from "../mocks/mock-service.ts";
import { getConfig, getConfigFilePath } from "../modules/config.ts";
import {
	clearArmedStreamMarker,
	defaultArmedStreamMarkerDeps,
	pinLaunchedAudio,
	pinnedLaunchedAudio,
	readArmedStreamMarker,
	writeArmedStreamMarker,
} from "../modules/streaming/armed-stream-marker.ts";
import { clearCapabilitiesCache } from "../modules/streaming/capabilities.ts";
import { setApplyNowGateForTest } from "../modules/streaming/config-change-bridge.ts";
import { finishLiveConfigChange } from "../modules/streaming/config-change-receipt.ts";
import {
	dispatchConfigChangeReceipt,
	readInflightMarker,
	stageConfigChange,
} from "../modules/streaming/config-change-staging.ts";
import { reconcilePersistedDeviceMode } from "../modules/streaming/persisted-mode-clamp.ts";
import { initPipelines } from "../modules/streaming/pipelines.ts";
import {
	applyObservedEngineDevices,
	getSourcesMessage,
	resetEngineDeviceCache,
} from "../modules/streaming/sources.ts";
import { acceptStartAudio } from "../modules/streaming/start-audio.ts";
import { runStreamRestoration } from "../modules/streaming/stream-restoration.ts";
import * as engine from "../modules/streaming/streaming-engine.ts";
import { resolveLaunchSource } from "../modules/streaming/streamloop/launch-config.ts";
import { handleORPCMessage } from "../rpc/adapter.ts";
import { buildInitialStatus } from "../rpc/procedures/status.procedure.ts";
import { useConfigClient } from "./helpers/config-client.ts";
import {
	cap,
	engineDevice,
	MJPEG,
	OSMO_STABLE,
	osmo,
} from "./helpers/dual-mode-camera.ts";
import { useScratchWorkingDirectory } from "./helpers/scratch-working-directory.ts";
import {
	bufferingFrame,
	evidenceHarness,
} from "./helpers/stream-engine-evidence.ts";

useScratchWorkingDirectory();
const { tab, socket } = useConfigClient();
const priorMock = process.env.MOCK_MODE;
const priorLaunch = pinnedLaunchedAudio();
const sony = engineDevice(
	"video1",
	"mjpeg",
	[
		{
			media_type: MJPEG,
			pipeline_kind: "mjpeg",
			caps: [cap(1920, 1080, "60/1", MJPEG)],
		},
	],
	"Sony",
	"usb:sony",
);
const native = { resolution: "1080p", framerate: 60 } as const;
const output = { resolution: "720p", framerate: 30 } as const;
const deltas: unknown[] = [];
let live: boolean;
let sessionId: string;
let revert: boolean;
let caps: GetCapabilitiesResult;
let encode: ActiveEncode;

async function save(input: object) {
	tab.sent = [];
	await handleORPCMessage(socket(), {
		id: "save",
		path: ["streaming", "setConfig"],
		input,
	});
	const reply = JSON.parse(tab.sent.at(-1) ?? "null");
	expect(reply.id).toBe("save");
	return reply.result;
}

beforeAll(() => {
	process.env.MOCK_MODE = "true";
	initMockService("caps-full");
});
afterAll(() => {
	stopMockService();
	if (priorMock === undefined) delete process.env.MOCK_MODE;
	else process.env.MOCK_MODE = priorMock;
});
beforeEach(async () => {
	caps = {
		features: ["live-program-output"],
		platform: {
			supports_h265: true,
			hardware_accelerated: true,
			max_resolution: "2160p",
		},
		encoder: {
			codecs: ["h264"],
			bitrate_range: { min: 500, max: 50000, unit: "kbps" },
		},
		sources: ["usb_mjpeg", "libuvch264", "test"].map((id) => ({
			id,
			supports_audio: true,
			supports_resolution_override: true,
			supports_framerate_override: true,
			default_resolution: "1080p",
			default_framerate: 30,
		})),
	};
	encode = {
		codec: "h264",
		input_codec: "mjpeg",
		resolution: "1920x1080",
		framerate: 60,
		passthrough: false,
		pipeline_playing: true,
		active_input: "video1",
		capture: {
			state: "normal",
			live_inputs: ["video1"],
			degraded_inputs: [],
			failover_rate_policy: "retime",
		},
	};
	await initPipelines({
		fetchEngineCapabilities: async () => ({
			caps,
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
	applyObservedEngineDevices([sony, osmo("video2")]);
	live = false;
	sessionId = crypto.randomUUID();
	revert = false;
	deltas.length = 0;
	setApplyNowGateForTest({
		isStreamLive: () => live,
		liveProgram: () => ({ caps, encode, sessionId }),
		dispatch: async (delta) => {
			deltas.push(delta);
			return { result: revert ? "reverted" : "applied", attemptId: "demo" };
		},
	});
	expect(
		(
			await save({
				source: "video1",
				input_mode: "mjpeg",
				relay_protocol: "rist",
				...native,
			})
		).success,
	).toBe(true);
	pinLaunchedAudio({ ...acceptStartAudio().config, ...native });
	const bootId = defaultArmedStreamMarkerDeps.readBootId();
	if (!bootId) throw new Error("Missing test boot ID");
	writeArmedStreamMarker({
		armedAt: 1,
		bootId,
		config: { ...native, locked_size: "1920x1080" },
	});
	live = true;
});
afterEach(() => {
	setApplyNowGateForTest(null);
	pinLaunchedAudio(priorLaunch);
	resetEngineDeviceCache();
	clearCapabilitiesCache();
});

test.each(["Stop", "replacement", "native", "feature loss"])(
	"a delayed temporary Apply cannot write after %s",
	async (edge) => {
		const preset = {
			source: "video2",
			input_mode: "uvc_h264",
			resolution: "1080p",
			framerate: 30,
		};
		expect((await save(preset)).success).toBe(true);
		encode.framerate = 30;
		const request = {
			resolution: "720p",
			apply_now: true,
			temporary_output_for: sessionId,
		};
		const disk = await Bun.file(getConfigFilePath()).text();
		expect(JSON.parse(disk)).toMatchObject(preset);
		if (edge === "Stop") {
			live = false;
			clearArmedStreamMarker();
		} else if (edge === "replacement") {
			sessionId = crypto.randomUUID();
			const marker = readArmedStreamMarker();
			if (!marker) throw new Error("Missing original stream");
			writeArmedStreamMarker({ ...marker, armedAt: 2 });
		} else if (edge === "native") {
			encode.active_input = "video2";
			encode.input_codec = "h264";
			if (!encode.capture) throw new Error("Missing capture");
			encode.capture.live_inputs = ["video2"];
		} else {
			caps.features = [];
		}
		const armed = readArmedStreamMarker();
		const result = await save(request);
		expect(await Bun.file(getConfigFilePath()).text()).toBe(disk);
		expect(getConfig()).toMatchObject(preset);
		expect(readArmedStreamMarker()).toEqual(armed);
		expect(readInflightMarker()).toBeUndefined();
		expect(deltas).toEqual([]);
		expect(result).toMatchObject({
			success: false,
			applied: {},
			error: "live_session_mismatch",
		});
	},
);

test("only an ordinary idle save can write the native 720p preset", async () => {
	live = false;
	clearArmedStreamMarker();
	const preset = {
		source: "video2",
		input_mode: "uvc_h264",
		resolution: "1080p",
		framerate: 30,
	};
	expect((await save(preset)).success).toBe(true);
	const disk = Bun.file(getConfigFilePath());
	const before = await disk.text();
	const size = { resolution: "720p" };
	const refused = await save({ ...size, temporary_output_for: sessionId });
	expect(refused).toMatchObject({ success: false, applied: {} });
	expect(await Bun.file(getConfigFilePath()).text()).toBe(before);
	expect((await save(size)).success).toBe(true);
	expect(await Bun.file(getConfigFilePath()).json()).toMatchObject({
		...preset,
		...size,
	});
	expect(readArmedStreamMarker()).toBeUndefined();
	expect(deltas).toEqual([]);
});

test("1080p60-only MJPEG can deliver live 720p30 without saving a capture preset", async () => {
	const saved = structuredClone(getConfig());
	const disk = await Bun.file(getConfigFilePath()).text();
	expect(JSON.parse(disk).relay_protocol).toBe("rist");
	const result = await save({
		...output,
		apply_now: true,
		temporary_output_for: sessionId,
	});
	expect(result).toEqual({
		success: true,
		applied: output,
		configChange: { result: "applied", attemptId: "demo" },
	});
	expect(deltas).toEqual([output]);
	expect(getConfig()).toEqual(saved);
	expect(await Bun.file(getConfigFilePath()).text()).toBe(disk);
	expect(readArmedStreamMarker()?.liveOutput).toEqual(output);
	expect(readArmedStreamMarker()?.config).toMatchObject(native);
	expect(pinnedLaunchedAudio()).toMatchObject(native);
	await handleORPCMessage(socket(), {
		id: "read",
		path: ["streaming", "getConfig"],
	});
	expect(JSON.parse(tab.sent.at(-1) ?? "null").result).toMatchObject({
		...native,
		relay_protocol: "rist",
		source: "video1",
		input_mode: "mjpeg",
	});
});

test("a JS caller passing relay_protocol: undefined is not changing destination", async () => {
	const disk = await Bun.file(getConfigFilePath()).text();
	const result = await save({
		...output,
		apply_now: true,
		relay_protocol: undefined,
	});
	expect(result.applied).toEqual(output);
	expect(deltas).toEqual([output]);
	expect(await Bun.file(getConfigFilePath()).text()).toBe(disk);
	expect(getConfig().relay_protocol).toBe("rist");
});

test("size only keeps running fps and a later native edit still saves normally", async () => {
	encode.framerate = 25;
	expect((await save({ resolution: "720p", apply_now: true })).success).toBe(
		true,
	);
	expect(readArmedStreamMarker()?.liveOutput).toEqual({
		resolution: "720p",
		framerate: 25,
	});
	encode.resolution = "1280x720";
	expect((await save({ ...native, apply_now: true })).success).toBe(true);
	expect(readArmedStreamMarker()?.liveOutput).toBeUndefined();
	expect(deltas).toEqual([{ resolution: "720p" }, native]);
	expect(getConfig()).toMatchObject(native);
});

test.each([
	{ receipt: false, replacement: false },
	{ receipt: false, replacement: true },
	{ receipt: true, replacement: false },
	{ receipt: true, replacement: true },
])("late Apply after Stop: %o", async ({ receipt, replacement }) => {
	const disk = await Bun.file(getConfigFilePath()).text();
	const original = readArmedStreamMarker();
	if (!original) throw new Error("Missing original stream");
	const attemptId = crypto.randomUUID();
	const key = receipt
		? {
				instance_id: crypto.randomUUID(),
				stream_id: crypto.randomUUID(),
				attempt_id: attemptId,
			}
		: undefined;
	const marker = {
		attemptId,
		startedAt: 1,
		previous: native,
		candidate: output,
		liveOutput: output,
	};
	expect(stageConfigChange(marker, undefined, key)).toBe(true);
	if (key) dispatchConfigChangeReceipt(attemptId, key);
	clearArmedStreamMarker();
	if (replacement) writeArmedStreamMarker({ ...original, armedAt: 2 });
	const armed = readArmedStreamMarker();
	expect(
		await finishLiveConfigChange(attemptId, { result: "applied", attemptId }),
	).toEqual({ result: "applied", attemptId });
	expect(readArmedStreamMarker()).toEqual(armed);
	expect(readInflightMarker()).toBeUndefined();
	expect(await Bun.file(getConfigFilePath()).text()).toBe(disk);
});

test("a keyed Applied receipt never reports saved or overwrites the native lock", async () => {
	const attemptId = crypto.randomUUID();
	const key = {
		instance_id: crypto.randomUUID(),
		stream_id: crypto.randomUUID(),
		attempt_id: attemptId,
	};
	const marker = {
		attemptId,
		startedAt: 1,
		previous: native,
		candidate: output,
		liveOutput: output,
	};
	expect(stageConfigChange(marker, undefined, key)).toBe(true);
	dispatchConfigChangeReceipt(attemptId, key);
	expect(readInflightMarker()?.liveOutput).toEqual(output);
	const result = await finishLiveConfigChange(attemptId, {
		result: "applied",
		attemptId,
		lockedSize: "1280x720",
	});
	expect(result).toEqual({
		result: "applied",
		attemptId,
		lockedSize: "1280x720",
	});
	expect(readArmedStreamMarker()).toMatchObject({
		liveOutput: output,
		config: { ...native, locked_size: "1920x1080" },
	});
	expect(getConfig()).toMatchObject(native);
});

test("a later codec rebuild cannot copy the temporary size into a fresh launch", async () => {
	expect((await save({ ...output, apply_now: true })).success).toBe(true);
	setApplyNowGateForTest({
		isStreamLive: () => true,
		dispatch: async () => ({
			result: "applied",
			attemptId: "codec",
			lockedSize: "1280x720",
		}),
	});
	expect((await save({ video_codec: "h265", apply_now: true })).success).toBe(
		true,
	);
	expect(readArmedStreamMarker()).toMatchObject({
		liveOutput: output,
		config: { ...native, video_codec: "h265", locked_size: "1920x1080" },
	});
});

test("adoption leaves the program alone; a fresh engine gets only the prior native preset", async () => {
	expect((await save({ ...output, apply_now: true })).success).toBe(true);
	pinLaunchedAudio(undefined);
	const launches: unknown[] = [];
	const restore = (streaming: boolean) =>
		runStreamRestoration({
			marker: defaultArmedStreamMarkerDeps,
			runtimeState: async () => (streaming ? "streaming" : "idle"),
			lifecycleState: () => (streaming ? "streaming" : "idle"),
			senderRunning: () => streaming,
			awaitRecovery: async () => {},
			publish() {},
			launch: async (config, _, readEligible) => {
				launches.push([config, readEligible()]);
				return { ok: true };
			},
		});
	expect(await restore(true)).toEqual({ result: "adopted" });
	expect(launches).toEqual([]);
	expect(readArmedStreamMarker()?.liveOutput).toEqual(output);
	const preset = readArmedStreamMarker()?.config;
	expect(preset).toMatchObject({ ...native, locked_size: "1920x1080" });
	expect((await restore(false)).result).toBe("recovered");
	expect(launches).toEqual([[preset, preset]]);
	expect(deltas).toEqual([output]);
});

test("rate edit under cover keeps running size, layout and route, not the saved axes", async () => {
	encode.resolution = "1280x720";
	encode.route_reason = "composition";
	encode.capture = {
		state: "degraded",
		live_inputs: ["video1"],
		degraded_inputs: [{ input_id: "video2" }],
		failover_rate_policy: "adapt",
	};
	expect(
		(
			await save({
				source: "video2",
				input_mode: "uvc_h264",
				resolution: "1080p",
				framerate: 30,
			})
		).success,
	).toBe(true);
	const saved = structuredClone(getConfig());
	const result = await save({ framerate: 25, apply_now: true });
	expect(result.applied).toEqual({ framerate: 25 });
	expect(deltas).toEqual([{ framerate: 25 }]);
	expect(getConfig()).toEqual(saved);
	expect(readArmedStreamMarker()?.liveOutput).toEqual({
		resolution: "720p",
		framerate: 25,
	});
});

test("a missing main during layout grace needs a surviving camera but never repicks it", async () => {
	encode.active_input = "video2";
	encode.switch_targets = [];
	encode.route_reason = "composition";
	encode.capture = {
		state: "degraded",
		live_inputs: ["video1"],
		degraded_inputs: [{ input_id: "video2" }],
		failover_rate_policy: "retime",
	};
	expect((await save({ ...output, apply_now: true })).success).toBe(true);
	encode.capture.live_inputs = [];
	expect((await save({ framerate: 25, apply_now: true })).success).toBe(false);
	expect(deltas).toEqual([output]);
});

test("an ordinary degraded graph needs the named live leg, not just any survivor", async () => {
	encode.capture = {
		state: "degraded",
		live_inputs: ["video1"],
		degraded_inputs: [{ input_id: "video2" }],
		failover_rate_policy: "retime",
	};
	encode.active_input = "video2";
	expect((await save({ ...output, apply_now: true })).success).toBe(false);
	encode.active_input = "video1";
	expect((await save({ ...output, apply_now: true })).success).toBe(true);
	encode.capture.state = "standby";
	expect((await save({ ...output, apply_now: true })).success).toBe(false);
	expect(deltas).toEqual([output]);
});

/** Saves go through a real adopted backend; only the engine's answer is a stub. */
async function adoptProgram(
	sameRead: (stream_id: string) => EventParams[] = () => [],
) {
	const peer = evidenceHarness(true, {
		instanceId: crypto.randomUUID(),
		schemaVersion: SCHEMA_VERSION,
	});
	const session = evidenceHarness(true, {
		connectPeer: async () => ({
			...(await peer.connect()),
			getCapabilities: async () => ({
				...caps,
				features: ["lifecycle-authority", "live-program-output"],
			}),
		}),
	});
	onTestFinished(() => {
		session.dispose();
		peer.dispose();
	});
	const adoption = session.session.reconcile();
	await peer.firstSubscription;
	const client = peer.clients[0];
	if (!client) throw new Error("No session");
	const frame = {
		type: "status",
		state: "streaming",
		streaming: true,
		stream_id: crypto.randomUUID(),
		active_encode: encode,
	} as const;
	client.emit({ ...frame, seq: 1, snapshot: true });
	for (const event of sameRead(frame.stream_id)) client.emit(event);
	expect(await adoption).toBe("streaming");
	setApplyNowGateForTest({
		isStreamLive: () => true,
		liveProgram: () => session.backend.liveProgram(),
		dispatch: async (delta) => {
			deltas.push(delta);
			return { result: "applied", attemptId: "adopted" };
		},
	});
	return { session, client, frame };
}

test("adopted session needs a producing frame on its own connection after a switch", async () => {
	const { session, client, frame } = await adoptProgram();
	const resize = () => save({ ...output, apply_now: true });
	expect((await resize()).success).toBe(false);
	client.emit({ ...frame, seq: 2 });
	using _registry = spyOn(engine, "getStreamingBackend").mockReturnValue(
		session.backend,
	);
	const offer = statusResponseSchema.parse(buildInitialStatus().status);
	expect(offer.program_session).toBeString();
	const boundResize = () =>
		save({
			...output,
			apply_now: true,
			temporary_output_for: offer.program_session,
		});
	expect((await boundResize()).success).toBe(true);
	client.emit({
		type: "switch",
		active_input: "video2",
		mode: "manual",
		seq: 3,
	});
	expect((await resize()).success).toBe(false);
	const { stream_id, ...heartbeat } = frame;
	encode.active_input = "video2";
	encode.input_codec = "h264";
	encode.resolution = "1280x720";
	encode.framerate = 30;
	if (!encode.capture) throw new Error("Missing capture");
	encode.capture.live_inputs = ["video1", "video2"];
	client.emit({ ...heartbeat, attempt_id: stream_id, seq: 4 });
	expect((await save({ framerate: 25, apply_now: true })).success).toBe(true);
	expect(readArmedStreamMarker()?.liveOutput).toEqual({
		resolution: "720p",
		framerate: 25,
	});
	client.emit({ ...frame, stream_id: crypto.randomUUID(), seq: 5 });
	expect(buildInitialStatus().status.program_session).toBeNull();
	expect((await boundResize()).success).toBe(false);
	expect((await resize()).success).toBe(false);
	client.emit({ ...heartbeat, attempt_id: stream_id, seq: 6 });
	expect(session.backend.liveProgram()?.encode?.active_input).toBe("video2");
	// A finished change ends the proof but not the displayed healthy Pocket.
	encode.capture.state = "degraded";
	encode.capture.live_inputs = ["video2"];
	encode.capture.degraded_inputs = [{ input_id: "video1", cause: "no_signal" }];
	// The UI always names the program it edits. Unproven is not another one.
	const upsize = () =>
		save({
			resolution: "1080p",
			apply_now: true,
			temporary_output_for: offer.program_session,
		});
	client.emit({ ...heartbeat, attempt_id: stream_id, seq: 7 });
	client.emit({
		type: "config-change",
		attempt_id: "earlier",
		phase: "applied",
		seq: 1,
	});
	const disk = await Bun.file(getConfigFilePath()).text();
	expect(session.backend.getTelemetry()).toMatchObject({
		active_encode: { resolution: "1280x720", active_input: "video2" },
	});
	expect(await upsize()).toEqual({
		success: false,
		applied: {},
		error: "live_program_unconfirmed",
		configChange: { result: "rejected", reason: "live_program_unconfirmed" },
	});
	expect(await Bun.file(getConfigFilePath()).text()).toBe(disk);
	expect(readInflightMarker()).toBeUndefined();
	expect(deltas).toEqual([output, { framerate: 25 }]);
	client.emit({ ...heartbeat, attempt_id: stream_id, seq: 8 });
	expect((await upsize()).success).toBe(true);
	client.disconnect(new CerastreamConnectionError("lost", undefined, "lost"));
	expect((await resize()).success).toBe(false);
	expect(deltas).toEqual([output, { framerate: 25 }, { resolution: "1080p" }]);
});

test("an edit waits for the status after a change in the take-over read", async () => {
	const { client, frame } = await adoptProgram((attempt_id) => [
		{
			type: "status",
			state: "streaming",
			streaming: true,
			attempt_id,
			active_encode: encode,
			seq: 2,
		},
		{
			type: "config-change",
			attempt_id: "another writer",
			phase: "applied",
			seq: 1,
		},
	]);
	const { stream_id, ...status } = frame;
	client.emit(bufferingFrame(stream_id, 3, true));
	const resize = () => save({ ...output, apply_now: true });
	expect(await resize()).toEqual(refusal("live_program_unconfirmed"));
	expect(deltas).toEqual([]);
	client.emit({ ...status, attempt_id: stream_id, seq: 4 });
	expect((await resize()).success).toBe(true);
	expect(deltas).toEqual([output]);
});

test("a waiting layout can be swapped only while its program is proven", async () => {
	pinLaunchedAudio({
		...acceptStartAudio().config,
		...native,
		source: "video1",
		source_stable_id: "usb:sony",
		composition: {
			secondary_input_id: "video2",
			secondary_stable_id: OSMO_STABLE,
			layout: "pip-bottom-left",
		},
	});
	encode.active_input = "video2";
	encode.switch_targets = [{ input_id: "video2", kind: "capture" }];
	encode.capture = {
		state: "degraded",
		live_inputs: ["video2"],
		degraded_inputs: [{ input_id: "video1", cause: "no_signal" }],
		failover_rate_policy: "retime",
		suspension: {
			kind: "composition_primary_absent",
			since_ms: 1,
			resume_attempts: 0,
		},
	};
	const { session, client, frame } = await adoptProgram();
	using _registry = spyOn(engine, "getStreamingBackend").mockReturnValue(
		session.backend,
	);
	const offer = () => Reflect.get(buildInitialStatus().status, "layout_switch");
	const { stream_id, ...status } = frame;
	const heartbeat = (seq: number) =>
		client.emit({ ...status, attempt_id: stream_id, seq });
	const change = (seq: number, phase: "applied" | "rollback_failed") =>
		client.emit({
			type: "config-change",
			attempt_id: `change ${seq}`,
			phase,
			...(phase === "applied" ? {} : { reason: "picture_unconfirmed_live" }),
			seq,
		});
	heartbeat(2);
	expect(offer()).toEqual({ video2: true });
	client.emit(bufferingFrame(stream_id, 3, true));
	expect(offer()).toEqual({ video2: true });
	change(1, "applied");
	expect(offer()).toBeNull();
	heartbeat(4);
	expect(offer()).toEqual({ video2: true });
	// The engine kept a picture it could not prove. Switch would end the layout then.
	change(2, "rollback_failed");
	heartbeat(5);
	expect(offer()).toEqual({});
	change(3, "applied");
	heartbeat(6);
	expect(offer()).toEqual({ video2: true });
	client.disconnect(new CerastreamConnectionError("lost", undefined, "lost"));
	expect(offer()).toBeNull();
});

/** The ROCK's program at its refused upsize: 720p30 on air, an unused input dark. */
async function adoptSmallProgram() {
	const { session, client, frame } = await adoptProgram();
	const { stream_id, ...status } = frame;
	const heartbeat = (seq: number, patch: Partial<ActiveEncode> = {}) => ({
		...status,
		attempt_id: stream_id,
		seq,
		active_encode: {
			...encode,
			active_input: "video2",
			input_codec: "h264",
			resolution: "1280x720",
			framerate: 30,
			capture: {
				state: "degraded",
				live_inputs: ["video2"],
				degraded_inputs: [{ input_id: "video1", cause: "no_signal" }],
				failover_rate_policy: "retime",
			},
			...patch,
		},
	});
	client.emit(heartbeat(85));
	const programSession = session.backend.liveProgram()?.sessionId;
	if (!programSession) throw new Error("The program is not proven");
	return {
		backend: session.backend,
		client,
		heartbeat,
		programSession,
		stream_id,
		upsize: () =>
			save({
				resolution: "1080p",
				apply_now: true,
				temporary_output_for: programSession,
			}),
	};
}

test.each([
	["starts", [true]],
	["starts and clears", [true, false]],
	["lasts", [true, true, true]],
] as const)(
	"an edit is dispatched once when buffering %s after the last full status",
	async (_, edges) => {
		const { backend, client, programSession, stream_id, upsize } =
			await adoptSmallProgram();
		for (const [i, active] of edges.entries())
			client.emit(bufferingFrame(stream_id, 86 + i, active));
		// The browser drops its live controls when a status withdraws this.
		using _registry = spyOn(engine, "getStreamingBackend").mockReturnValue(
			backend,
		);
		expect(buildInitialStatus().status.program_session).toBe(programSession);
		expect(await upsize()).toEqual({
			success: true,
			applied: { resolution: "1080p" },
			configChange: { result: "applied", attemptId: "adopted" },
		});
		expect(deltas).toEqual([{ resolution: "1080p" }]);
	},
);

const losses: [
	string,
	(program: Awaited<ReturnType<typeof adoptSmallProgram>>) => void,
	string,
][] = [
	[
		"a Switch",
		({ client }) =>
			client.emit({
				type: "switch",
				active_input: "video1",
				mode: "manual",
				seq: 1,
			}),
		"live_program_unconfirmed",
	],
	[
		"another stream",
		({ client, heartbeat }) =>
			client.emit({ ...heartbeat(86), attempt_id: crypto.randomUUID() }),
		"live_program_unconfirmed",
	],
	[
		"a lost connection",
		({ client }) =>
			client.disconnect(
				new CerastreamConnectionError("lost", undefined, "lost"),
			),
		"live_program_unconfirmed",
	],
	[
		"a stopped pipeline",
		({ client, heartbeat }) =>
			client.emit(heartbeat(86, { pipeline_playing: false })),
		"live_program_unconfirmed",
	],
	[
		"a camera transition",
		({ client, heartbeat }) =>
			client.emit(
				heartbeat(86, {
					capture: {
						state: "normal",
						live_inputs: ["video2"],
						degraded_inputs: [],
						failover_rate_policy: "retime",
						transition: { kind: "adapt", since_ms: 1 },
					},
				}),
			),
		"live_camera_unconfirmed",
	],
	[
		"an unplugged camera",
		({ client, heartbeat }) =>
			client.emit(
				heartbeat(86, {
					capture: {
						state: "degraded",
						live_inputs: ["video1"],
						degraded_inputs: [{ input_id: "video2" }],
						failover_rate_policy: "retime",
					},
				}),
			),
		"live_camera_unconfirmed",
	],
	[
		"standby",
		({ client, heartbeat }) =>
			client.emit(
				heartbeat(86, {
					capture: {
						state: "standby",
						live_inputs: [],
						degraded_inputs: [{ input_id: "video2" }],
						failover_rate_policy: "retime",
					},
				}),
			),
		"live_camera_unconfirmed",
	],
];
test.each(losses)(
	"buffering cannot hide %s from an edit",
	async (_, lose, reason) => {
		const program = await adoptSmallProgram();
		const disk = await Bun.file(getConfigFilePath()).text();
		lose(program);
		for (const [seq, active] of [
			[87, true],
			[88, false],
		] as const)
			program.client.emit(bufferingFrame(program.stream_id, seq, active));
		expect(await program.upsize()).toEqual(refusal(reason));
		expect(deltas).toEqual([]);
		expect(readInflightMarker()).toBeUndefined();
		expect(await Bun.file(getConfigFilePath()).text()).toBe(disk);
	},
);

test("reversion leaves both program recovery and the preset untouched", async () => {
	revert = true;
	const saved = structuredClone(getConfig());
	const disk = await Bun.file(getConfigFilePath()).text();
	const result = await save({ resolution: "720p", apply_now: true });
	expect(result.configChange.result).toBe("reverted");
	expect(deltas).toEqual([{ resolution: "720p" }]);
	expect(getConfig()).toEqual(saved);
	expect(await Bun.file(getConfigFilePath()).text()).toBe(disk);
	expect(getConfig().relay_protocol).toBe("rist");
	expect(readArmedStreamMarker()?.config).toMatchObject(native);
});

test.each([
	[
		"idle",
		() => {
			live = false;
		},
	],
	[
		"old engine",
		() => {
			caps.features = [];
		},
	],
	[
		"passthrough",
		() => {
			encode.passthrough = true;
		},
	],
	[
		"unknown route",
		() => {
			delete encode.passthrough;
		},
	],
	[
		"not playing",
		() => {
			encode.pipeline_playing = false;
		},
	],
	[
		"invalid running rate",
		() => {
			encode.framerate = 0;
		},
	],
	[
		"impossible dimensions",
		() => {
			encode.resolution = "0x1080";
		},
	],
	[
		"pending transition",
		() => {
			if (encode.capture)
				encode.capture.transition = { kind: "adapt", since_ms: 1 };
		},
	],
	[
		"suspended passthrough",
		() => {
			if (encode.capture)
				encode.capture.suspension = {
					kind: "passthrough_source_absent",
					since_ms: 1,
					resume_attempts: 1,
				};
		},
	],
	[
		"no capture",
		() => {
			delete encode.capture;
		},
	],
	[
		"no live camera",
		() => {
			if (encode.capture) encode.capture.live_inputs = [];
		},
	],
	[
		"platform limit",
		() => {
			caps.platform.max_resolution = "480p";
		},
	],
	[
		"unavailable running family",
		() => {
			encode.input_codec = "h264";
		},
	],
	[
		"unknown pipeline",
		() => {
			caps.sources = [];
		},
	],
] as const)("refuses a widened pair: %s", async (scenario, prepare) => {
	prepare();
	const saved = structuredClone(getConfig());
	const disk = await Bun.file(getConfigFilePath()).text();
	const reasons = {
		idle: undefined,
		"old engine": "device_mode_unsupported",
		passthrough: "live_program_unconfirmed",
		"unknown route": "live_program_unconfirmed",
		"not playing": "live_program_unconfirmed",
		"invalid running rate": "live_output_unconfirmed",
		"impossible dimensions": "live_output_unconfirmed",
		"pending transition": "live_camera_unconfirmed",
		"suspended passthrough": "live_camera_unconfirmed",
		"no capture": "live_camera_unconfirmed",
		"no live camera": "live_camera_unconfirmed",
		"platform limit": "device_mode_unsupported",
		"unavailable running family": "live_format_unconfirmed",
		"unknown pipeline": "live_capabilities_unconfirmed",
	};
	expect(await save({ ...output, apply_now: true })).toEqual(
		refusal(reasons[scenario]),
	);
	expect(deltas).toEqual([]);
	expect(getConfig()).toEqual(saved);
	expect(await Bun.file(getConfigFilePath()).text()).toBe(disk);
	expect(getConfig().relay_protocol).toBe("rist");
});

test.each([
	{ apply_now: false },
	{ max_br: 7777 },
	{ selected_video_input: "video2" },
	{ pipeline: "libuvch264" },
	{ input_mode: "uvc_h264" },
	{ relay_protocol: "srtla" },
])("does not partially apply a next-start or mixed edit %j", async (extra) => {
	const saved = structuredClone(getConfig());
	expect((await save({ ...output, apply_now: true, ...extra })).success).toBe(
		false,
	);
	expect(deltas).toEqual([]);
	expect(getConfig()).toEqual(saved);
});

async function selectFamily(
	device: ReturnType<typeof engineDevice>,
	format?: "mjpeg" | "uvc_h264" | "uvc_h265",
) {
	applyObservedEngineDevices([device]);
	const result = await save({
		source: device.input_id,
		input_mode: format,
		resolution: "1080p",
		framerate: 30,
	});
	expect(result.success).toBe(true);
	encode.active_input = device.input_id;
	encode.framerate = 30;
	if (!encode.capture) throw new Error("No capture fixture");
	encode.capture.live_inputs = [device.input_id];
}

const avc = "video/x-h264";
const hevc = "video/x-h265";
const dualCodec = engineDevice(
	"video3",
	"uvc_h265",
	[
		{
			media_type: hevc,
			pipeline_kind: "uvc_h265",
			caps: [cap(1920, 1080, "30/1", hevc), cap(1280, 720, "30/1", hevc)],
		},
		{
			media_type: avc,
			pipeline_kind: "uvc_h264",
			caps: [cap(1920, 1080, "30/1", avc)],
		},
	],
	"Dual",
	"usb:dual",
);

async function temporary720() {
	const disk = await Bun.file(getConfigFilePath()).text();
	const reply = await save({ resolution: "720p", apply_now: true });
	expect(reply.applied).toEqual({ resolution: "720p" });
	expect(reply.configChange).toEqual({ result: "applied", attemptId: "demo" });
	expect(deltas).toEqual([{ resolution: "720p" }]);
	expect(getConfig().resolution).toBe("1080p");
	expect(readArmedStreamMarker()?.liveOutput).toEqual(output);
	expect(await Bun.file(getConfigFilePath()).text()).toBe(disk);
}

test.each([undefined, "uvc_h265"] as const)(
	"shared libuvch264 pipeline: H.264 cannot save H.265-only 720p with %s selected",
	async (format) => {
		await selectFamily(dualCodec, format);
		encode.input_codec = "h264";
		expect(getConfig().pipeline).toBe("libuvch264");
		await temporary720();
	},
);

const avc720 = engineDevice(
	"video3",
	"uvc_h265",
	[
		{
			media_type: hevc,
			pipeline_kind: "uvc_h265",
			caps: [cap(1920, 1080, "30/1", hevc)],
		},
		{
			media_type: avc,
			pipeline_kind: "uvc_h264",
			caps: [cap(1920, 1080, "30/1", avc), cap(1280, 720, "30/1", avc)],
		},
	],
	"Auto",
	"usb:auto",
);

async function automaticAvc(device = avc720) {
	caps.encoder.codecs.push("h265");
	await selectFamily(device);
	encode.input_codec = "h264";
	expect((await save({ video_codec: "h264" })).success).toBe(true);
	expect(getConfig().input_mode).toBeUndefined();
	expect(
		getSourcesMessage().sources.find((row) => row.id === "video3"),
	).toMatchObject({
		kind: "uvc_h265",
		selectedInputMode: "uvc_h265",
	});
}

async function expectAvcStart() {
	live = false;
	const launch = await resolveLaunchSource({ ...getConfig() }, "next");
	const peer = evidenceHarness(false, { schemaVersion: SCHEMA_VERSION });
	try {
		expect(await peer.start(launch)).toMatchObject({ result: "started" });
		expect(peer.startRequests).toHaveLength(1);
		expect(peer.startRequests[0]).toMatchObject({
			input_id: "video3",
			pipeline: "libuvch264",
			codec: "h264",
			resolution: "1280x720",
			framerate: 30,
		});
		expect(peer.startRequests[0]).not.toHaveProperty("input_mode");
	} finally {
		peer.dispose();
	}
}

test("resolution-only next Start keeps automatic H.264 through discovery and Start", async () => {
	await automaticAvc();
	expect(await save({ resolution: "720p" })).toEqual({
		success: true,
		applied: { resolution: "720p" },
	});
	expect(deltas).toEqual([]);
	const disk = await Bun.file(getConfigFilePath()).json();
	expect(disk).toMatchObject({ ...output, video_codec: "h264" });
	expect(disk).not.toHaveProperty("input_mode");
	expect(reconcilePersistedDeviceMode(getSourcesMessage().sources)).toBe(false);
	await expectAvcStart();
});

test("re-listing an automatic H.264 preset does not clamp to scalar H.265", async () => {
	await automaticAvc();
	getConfig().resolution = "720p";
	expect(reconcilePersistedDeviceMode(getSourcesMessage().sources)).toBe(false);
	expect(getConfig()).toMatchObject(output);
});

test("fresh automatic H.264 Start fits against H.264 without pinning a format", async () => {
	await automaticAvc();
	getConfig().resolution = "720p";
	await expectAvcStart();
});

test("automatic H.264 cannot save scalar H.265-only 720p or a relay sibling", async () => {
	await automaticAvc(dualCodec);
	await refusesEdit({
		apply_now: false,
		resolution: "720p",
		relay_protocol: "srtla",
	});
	getConfig().resolution = "720p";
	expect(reconcilePersistedDeviceMode(getSourcesMessage().sources)).toBe(true);
	expect(getConfig().resolution).toBe("1080p");
});

test("next Start judges the prospective codec, not the old one or a truncated flat list", async () => {
	await automaticAvc({ ...avc720, caps: [cap(1920, 1080, "30/1", hevc)] });
	expect((await save({ video_codec: "h265" })).success).toBe(true);
	expect(
		(await save({ resolution: "720p", video_codec: "h264" })).success,
	).toBe(true);
	await refusesEdit({
		apply_now: false,
		resolution: "720p",
		video_codec: "h265",
	});
	await expectAvcStart();
});

test("explicit capture wins over an automatic output match on next Start", async () => {
	await automaticAvc();
	await refusesEdit({
		apply_now: false,
		resolution: "720p",
		input_mode: "uvc_h265",
	});
	expect(
		(
			await save({
				resolution: "720p",
				input_mode: "uvc_h264",
				video_codec: "h265",
			})
		).success,
	).toBe(true);
	expect(getConfig()).toMatchObject({
		...output,
		input_mode: "uvc_h264",
		video_codec: "h265",
	});
	expect(
		await resolveLaunchSource({ ...getConfig() }, "explicit"),
	).toMatchObject({
		...output,
		input_mode: "uvc_h264",
		video_codec: "h265",
	});
});

test("resetting the codec uses the advertised default, not the previous H.265 choice", async () => {
	caps.encoder.default_codec = "h264";
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => ({
			caps,
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
	await automaticAvc();
	expect((await save({ video_codec: "h265" })).success).toBe(true);
	expect((await save({ resolution: "720p", video_codec: null })).success).toBe(
		true,
	);
	expect(getConfig().video_codec).toBeUndefined();
	expect(reconcilePersistedDeviceMode(getSourcesMessage().sources)).toBe(false);
	const launch = await resolveLaunchSource({ ...getConfig() }, "default");
	expect(launch).toMatchObject(output);
	expect(launch.input_mode).toBeUndefined();
	expect(launch.video_codec).toBeUndefined();
});

test("legacy flat caps alone cannot invent automatic H.264 capture", async () => {
	const { modes: _families, ...legacy } = avc720;
	caps.features = [];
	await selectFamily(legacy);
	expect((await save({ video_codec: "h264" })).success).toBe(true);
	await refusesEdit({ resolution: "720p", apply_now: false });
	await refusesEdit({ resolution: "720p" }, "device_mode_unsupported");
});

async function automaticHevc() {
	caps.encoder.codecs.push("h265");
	await selectFamily(dualCodec);
	encode.input_codec = encode.codec = "h265";
	expect((await save({ video_codec: "h265" })).success).toBe(true);
	expect(getConfig().input_mode).toBeUndefined();
}

test("automatic H.265 on air cannot save 720p against next Start H.264", async () => {
	await automaticHevc();
	expect((await save({ video_codec: "h264", apply_now: false })).success).toBe(
		true,
	);
	expect(getConfig().video_codec).toBe("h264");
	await temporary720();
});

test("automatic H.265 must check the codec in the same resize", async () => {
	await automaticHevc();
	await refusesEdit({
		video_codec: "h264",
		resolution: "720p",
		relay_protocol: "srtla",
	});
});

test.each([undefined, "h264"] as const)(
	"automatic dual codec cannot infer H.265 from scalar kind with default %s",
	async (codec) => {
		await automaticHevc();
		caps.encoder.default_codec = codec;
		expect((await save({ video_codec: null })).success).toBe(true);
		expect(getConfig().video_codec).toBeUndefined();
		await temporary720();
	},
);

test("an explicit H.265 input still permits a native H.264 transcode", async () => {
	await automaticHevc();
	const result = await save({
		apply_now: true,
		input_mode: "uvc_h265",
		video_codec: "h264",
		...output,
	});
	expect(result.success).toBe(true);
	expect(getConfig()).toMatchObject({
		input_mode: "uvc_h265",
		video_codec: "h264",
		...output,
	});
});

test("automatic H.265 can still save its own native 720p", async () => {
	await automaticHevc();
	expect((await save({ apply_now: true, resolution: "720p" })).success).toBe(
		true,
	);
	expect(getConfig()).toMatchObject({ ...output, video_codec: "h265" });
	expect(readArmedStreamMarker()?.liveOutput).toBeUndefined();
});

function truncatedCamera() {
	const flat = Array.from({ length: 64 }, (_, i) =>
		cap(
			i === 0 ? 1280 : 1920,
			i === 0 ? 720 : 1080,
			i < 2 ? "30/1" : `${i + 60}/1`,
			avc,
		),
	);
	const device = engineDevice(
		"video3",
		"uvc_h264",
		[
			{ media_type: avc, pipeline_kind: "uvc_h264", caps: flat },
			{
				media_type: MJPEG,
				pipeline_kind: "mjpeg",
				caps: [cap(1920, 1080, "30/1", MJPEG)],
			},
		],
		"Truncated",
		"usb:truncated",
	);
	return { ...device, caps: flat };
}

test("64 flat H.264 caps do not lend 720p to a separately listed MJPEG family", async () => {
	await selectFamily(truncatedCamera(), "mjpeg");
	await temporary720();
});

test.each([false, true])(
	"truncated JPEG pick cannot borrow H.264 720p (new source: %s)",
	async (newSource) => {
		const device = truncatedCamera();
		if (newSource) applyObservedEngineDevices([sony, device]);
		else {
			await selectFamily(device, "uvc_h264");
			encode.input_codec = "h264";
		}
		await refusesEdit({
			...(newSource && { source: "video3" }),
			input_mode: "mjpeg",
			...output,
			relay_protocol: "srtla",
		});
	},
);

test("a native JPEG pick can use its own mode missing from flat caps", async () => {
	const device = osmo("video3");
	await selectFamily(
		{ ...device, caps: device.caps?.filter((row) => row.media_type === avc) },
		"uvc_h264",
	);
	encode.input_codec = "h264";
	const result = await save({
		apply_now: true,
		input_mode: "mjpeg",
		...native,
		relay_protocol: "srtla",
	});
	expect(result.success).toBe(true);
	expect(deltas).toEqual([{ input_mode: "mjpeg", ...native }]);
	expect(getConfig()).toMatchObject({
		input_mode: "mjpeg",
		pipeline: "usb_mjpeg",
		...native,
		relay_protocol: "srtla",
	});
});

test("family switch cannot combine saved 1080p60 with a running 720p60 conversion", async () => {
	await selectFamily(
		engineDevice(
			"video3",
			"uvc_h264",
			[
				{
					media_type: avc,
					pipeline_kind: "uvc_h264",
					caps: [cap(1920, 1080, "30/1", avc)],
				},
				{
					media_type: MJPEG,
					pipeline_kind: "mjpeg",
					caps: [cap(1920, 1080, "60/1", MJPEG)],
				},
			],
			"Dual",
			"usb:partial",
		),
		"uvc_h264",
	);
	encode.input_codec = "h264";
	await temporary720();
	deltas.length = 0;
	encode.resolution = "1280x720";
	await refusesEdit({
		input_mode: "mjpeg",
		framerate: 60,
		relay_protocol: "srtla",
	});
});

test("an unplaceable family rate is not positive native evidence", async () => {
	await selectFamily(
		engineDevice(
			"video3",
			"mjpeg",
			[
				{
					media_type: MJPEG,
					pipeline_kind: "mjpeg",
					caps: [cap(1280, 720, "7/3", MJPEG)],
				},
			],
			"Odd rate",
			"usb:odd",
		),
		"mjpeg",
	);
	await temporary720();
});

test.each([true, false])(
	"portrait 1080p ceiling accepts 50 fps via 720x1280 in this family (Apply now: %s)",
	async (apply_now) => {
		caps.features?.push("source-orientation");
		clearCapabilitiesCache();
		await initPipelines({
			fetchEngineCapabilities: async () => ({
				caps,
				schemaVersion: SCHEMA_VERSION,
			}),
			fetchEngineDevices: async () => ({ devices: [] }),
		});
		await selectFamily(
			engineDevice(
				"video3",
				"uvc_h264",
				[
					{
						media_type: avc,
						pipeline_kind: "uvc_h264",
						caps: [
							cap(1920, 1080, "30/1", avc),
							cap(1080, 1920, "30/1", avc),
							cap(720, 1280, "50/1", avc),
						],
					},
				],
				"Portrait",
				"usb:portrait",
			),
			"uvc_h264",
		);
		encode.input_codec = "h264";
		expect((await save({ source_orientation: "portrait" })).success).toBe(true);
		const reply = await save({ apply_now, framerate: 50 });
		expect(reply.applied).toEqual({ framerate: 50 });
		expect(deltas).toEqual(apply_now ? [{ framerate: 50 }] : []);
		expect(await Bun.file(getConfigFilePath()).json()).toMatchObject({
			input_mode: "uvc_h264",
			source_orientation: "portrait",
			resolution: "1080p",
			framerate: 50,
		});
		expect(readArmedStreamMarker()?.liveOutput).toBeUndefined();
		// At 720p the only portrait offer needs 50 fps. No 30 fps preset.
		expect((await save(output)).success).toBe(false);
		expect(getConfig().framerate).toBe(50);
	},
);

test("a proven native family edit still saves both it and a defined sibling", async () => {
	await selectFamily(dualCodec, "uvc_h265");
	encode.input_codec = "h265";
	const reply = await save({
		resolution: "720p",
		apply_now: true,
		relay_protocol: "srtla",
	});
	expect(reply.applied).toEqual({
		resolution: "720p",
		relay_protocol: "srtla",
	});
	expect(deltas).toEqual([{ resolution: "720p" }]);
	expect(await Bun.file(getConfigFilePath()).json()).toMatchObject({
		...output,
		relay_protocol: "srtla",
		input_mode: "uvc_h265",
	});
});

/** A mode the device cannot do keeps the plain error the UI has advice for. */
function refusal(reason = "device_mode_unsupported") {
	return {
		success: false,
		error: reason,
		applied: {},
		...(reason !== "device_mode_unsupported" && {
			configChange: { result: "rejected", reason },
		}),
	};
}

async function refusesEdit(edit: object, reason = "live_output_mixed") {
	const config = structuredClone(getConfig());
	const disk = await Bun.file(getConfigFilePath()).text();
	const marker = readArmedStreamMarker();
	const reply = await save({ apply_now: true, ...edit });
	expect({ reply, deltas, relay: getConfig().relay_protocol }).toEqual({
		reply: refusal(
			"apply_now" in edit && edit.apply_now === false ? undefined : reason,
		),
		deltas: [],
		relay: "rist",
	});
	expect(getConfig()).toEqual(config);
	expect(await Bun.file(getConfigFilePath()).text()).toBe(disk);
	expect(readArmedStreamMarker()).toEqual(marker);
}

test.each([
	{ input_mode: "mjpeg" },
	{ source: "video1" },
	{ pipeline: "usb_mjpeg" },
	{ selected_video_input: "video1" },
	{ input_mode: "mjpeg", source: "video1", pipeline: "usb_mjpeg" },
])(
	"repeated selector %j cannot turn temporary 720p60 into a relay write",
	async (selector) => {
		expect((await save({ ...output, apply_now: true })).success).toBe(true);
		encode.resolution = "1280x720";
		encode.framerate = 30;
		deltas.length = 0;
		await refusesEdit({ ...selector, framerate: 60, relay_protocol: "srtla" });
	},
);

test("a genuine new pick keeps normal native routing", async () => {
	const result = await save({
		apply_now: true,
		source: "video2",
		input_mode: "uvc_h264",
		...output,
	});
	expect(result.success).toBe(true);
	expect(deltas).toEqual([
		{
			input_id: "video2",
			input_mode: "uvc_h264",
			pipeline: "libuvch264",
			...output,
		},
	]);
	expect(getConfig()).toMatchObject({ source: "video2", ...output });
});

test("an explicit new family can replace a working format with its own native pair", async () => {
	await selectFamily(dualCodec, "uvc_h264");
	encode.input_codec = "h264";
	const result = await save({
		apply_now: true,
		input_mode: "uvc_h265",
		...output,
	});
	expect(result.success).toBe(true);
	expect(deltas).toEqual([{ input_mode: "uvc_h265", ...output }]);
	expect(getConfig()).toMatchObject({ input_mode: "uvc_h265", ...output });
});

test("a test pattern on leg b keeps ordinary settings, never temporary camera output", async () => {
	expect((await save({ source: "test", ...native })).success).toBe(true);
	encode.active_input = "b";
	delete encode.capture;
	delete encode.input_codec;
	expect((await save({ ...output, apply_now: true })).success).toBe(true);
	expect(deltas).toEqual([output]);
	expect(getConfig()).toMatchObject(output);
	expect(readArmedStreamMarker()?.liveOutput).toBeUndefined();
});

test.each(["rtmp", "srt"] as const)(
	"a proven %s leg keeps its ordinary rate control",
	async (id) => {
		const descriptor = caps.sources[0];
		if (!descriptor) throw new Error("Missing source descriptor");
		caps.sources.push({
			...descriptor,
			id,
			supports_resolution_override: false,
		});
		clearCapabilitiesCache();
		await initPipelines({
			fetchEngineCapabilities: async () => ({
				caps,
				schemaVersion: SCHEMA_VERSION,
			}),
			fetchEngineDevices: async () => ({ devices: [] }),
		});
		Object.assign(getConfig(), {
			source: id,
			pipeline: id,
			source_stable_id: undefined,
			input_mode: undefined,
			selected_video_input: undefined,
			resolution: undefined,
		});
		encode.active_input = id === "rtmp" ? "rtmp_localhost" : "srt_port_4000";
		if (id === "rtmp") delete encode.capture;
		else if (encode.capture) encode.capture.live_inputs = [];
		expect((await save({ apply_now: true, framerate: 25 })).success).toBe(true);
		expect(deltas).toEqual([{ framerate: 25 }]);
		expect(getConfig().framerate).toBe(25);
		expect(readArmedStreamMarker()?.liveOutput).toBeUndefined();
	},
);

test("a saved test source cannot authorize a missing serving camera", async () => {
	expect((await save({ source: "test", ...native })).success).toBe(true);
	delete encode.capture;
	await refusesEdit(output, "live_camera_unconfirmed");
});

async function rawHdmi() {
	const descriptor = caps.sources[0];
	if (!descriptor) throw new Error("Missing source descriptor");
	caps.sources.push({ ...descriptor, id: "hdmi" });
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => ({
			caps,
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
	await selectFamily({
		...engineDevice("video3", "hdmi", [], "Signal", "hdmi:0"),
		caps: [cap(1920, 1080, "60/1", "video/x-raw")],
	});
	delete encode.input_codec;
}

test.each(["2160p", "4k"])(
	"raw 1080p HDMI keeps %s temporary and refuses a mixed relay",
	async (resolution) => {
		await rawHdmi();
		const edit = { resolution, framerate: 30 } as const;
		const disk = await Bun.file(getConfigFilePath()).text();
		expect((await save({ ...edit, apply_now: true })).success).toBe(true);
		expect(deltas).toEqual([edit]);
		expect(readArmedStreamMarker()?.liveOutput).toEqual(edit);
		expect(await Bun.file(getConfigFilePath()).text()).toBe(disk);
		deltas.length = 0;
		await refusesEdit({ ...edit, relay_protocol: "srtla" });
	},
);

test("4k cannot commit a sibling relay above the HDMI signal", async () => {
	await rawHdmi();
	await refusesEdit({
		resolution: "4k",
		framerate: 30,
		relay_protocol: "srtla",
	});
});

test("a raw HDMI signal permits native downscale with no compressed codec", async () => {
	await rawHdmi();
	expect((await save({ apply_now: true, ...output })).success).toBe(true);
	expect(deltas).toEqual([output]);
	expect(getConfig()).toMatchObject(output);
	expect(readArmedStreamMarker()?.liveOutput).toBeUndefined();
});

test("a native resize cannot smuggle a different non-dispatched pipeline", async () => {
	await selectFamily(dualCodec, "uvc_h265");
	encode.input_codec = "h265";
	await refusesEdit(
		{ resolution: "720p", pipeline: "usb_mjpeg", relay_protocol: "srtla" },
		"live_route_mismatch",
	);
});

test.each([23.98, 24])(
	"the engine cannot apply film output %s",
	async (framerate) => {
		await refusesEdit({ framerate }, "device_mode_unsupported");
	},
);

test.each([
	{ framerate: 23.98 },
	{ framerate: 24 },
	{ resolution: "1x1" },
	{ resolution: "1279x719" },
	{ resolution: "1000x600" },
	{ resolution: "3840x2160", tier: "1080p" },
	{ route_reason: "passthrough" },
	{ input_codec: undefined },
] as const)(
	"refuses invalid running status %j even when replacing both axes",
	async (patch) => {
		Object.assign(encode, patch);
		await refusesEdit(
			output,
			"input_codec" in patch
				? "live_format_unconfirmed"
				: "route_reason" in patch
					? "live_program_unconfirmed"
					: "live_output_unconfirmed",
		);
	},
);

test.each([
	["640x1080", "1920x1080", 60],
	["720p", "1920x1080", 60],
	["1080p", "720p", 60],
	["1080p", "1920x1080", 30],
] as const)(
	"checks running limits as well as requested limits %s / %s / %s",
	async (platform, max_resolution, max_framerate) => {
		caps.platform.max_resolution = platform;
		caps.encoders = [
			{
				codec: "h264",
				max_resolution,
				max_framerate,
				formats: ["NV12"],
				gates: { "4k60": "untested" },
			},
		];
		await refusesEdit(output, "device_mode_unsupported");
	},
);

test.each([
	["1080x1920", "vertical", "1080p"],
	["1000x600", "match-feed", "720p"],
	["640x480", "widescreen", "480p"],
] as const)(
	"accepts valid running %s %s with tier %s",
	async (resolution, picture_shape, tier) => {
		Object.assign(encode, { resolution, picture_shape, tier });
		expect((await save({ apply_now: true, framerate: 29.97 })).success).toBe(
			true,
		);
		expect(deltas).toEqual([{ framerate: 29.97 }]);
		expect(readArmedStreamMarker()?.liveOutput).toEqual({
			resolution: tier,
			framerate: 29.97,
		});
	},
);
