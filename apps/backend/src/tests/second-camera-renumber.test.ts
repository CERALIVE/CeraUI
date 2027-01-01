/**
 * The main and the second camera of a layout stay the same physical cameras when
 * they come back under another `/dev/video` number.
 *
 * Real saves, Starts, live edits, hotplug refreshes and a restoration, against
 * an engine on a real socket that knows only the cameras plugged in now: it
 * opens the camera behind the number it is sent and refuses a number nobody has.
 * Two cameras with one identity are told apart by the USB port the engine
 * reports, and one is never used in the other's place.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { basename } from "node:path";
import {
	captureStatusSchema,
	type GetCapabilitiesResult,
	SCHEMA_VERSION,
} from "@ceraui/cerastream";
import type {
	CompositionConfig,
	StreamingSetConfigInput,
} from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import { runtimeConfigSchema } from "../helpers/config-schemas.ts";
import { AUTOSTART_CAMERA_TIMEOUT } from "../helpers/timing-constants.ts";
import { getConfig, getConfigFilePath, saveConfig } from "../modules/config.ts";
import * as configSaves from "../modules/config-save-listeners.ts";
import {
	handleSetProfile,
	resetSetProfile,
} from "../modules/remote-control/set-profile.ts";
import { wireSetProfile } from "../modules/remote-control/set-profile-wiring.ts";
import { setMockActiveEncodeProvider } from "../modules/streaming/active-encode-status.ts";
import {
	followLiveAudio,
	pinLaunchedAudio,
	readArmedStreamMarker,
} from "../modules/streaming/armed-stream-marker.ts";
import { getPendingAudioFollowAsrc } from "../modules/streaming/auto-audio.ts";
import * as bindMapSpawn from "../modules/streaming/bind-map-spawn.ts";
import * as capabilities from "../modules/streaming/capabilities.ts";
import {
	noteCaptureStatus,
	setCaptureResilienceDepsForTest,
} from "../modules/streaming/capture-resilience.ts";
import { compositionRevision } from "../modules/streaming/composition-revision.ts";
import { readInflightMarker } from "../modules/streaming/config-change-staging.ts";
import {
	createDeviceRegistry,
	deriveKind,
	deviceRegistry,
	fromEngineDevice,
} from "../modules/streaming/devices.ts";
import { setLifecycleIndicatorDepsForTest } from "../modules/streaming/lifecycle-indicators.ts";
import { automaticStartPending } from "../modules/streaming/operator-stop-intent.ts";
import { CLAMPED_MODE_NOTIFICATION } from "../modules/streaming/persisted-mode-clamp.ts";
import * as sources from "../modules/streaming/sources.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import { DEFAULT_START_RETRY_POLICY } from "../modules/streaming/start-failure-taxonomy.ts";
import { runStreamRestoration } from "../modules/streaming/stream-restoration.ts";
import {
	getStreamSessionSnapshot,
	reconcileStreamSession,
	retireLostStreamSession,
} from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import { getIsStreaming } from "../modules/streaming/streaming.ts";
import { autoStartStream } from "../modules/streaming/streamloop/autostart.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import * as notifications from "../modules/ui/notifications.ts";
import { defaultPreviewProxyDeps } from "../modules/ui/preview-proxy.ts";
import {
	applySwitchInputFollow,
	setConfigProcedure,
	streamingStartProcedure,
	streamingStopProcedure,
	switchInputProcedure,
} from "../rpc/procedures/streaming.procedure.ts";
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
	OSMO_MODES,
} from "./helpers/dual-mode-camera.ts";
import { productionStream } from "./helpers/production-stream.ts";
import { usbSockets } from "./helpers/usb-sockets.ts";

const FEATURES = ["composition", "composition-geometry"];
const CAPS: GetCapabilitiesResult = {
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "3840x2160",
	},
	encoder: {
		codecs: ["h264"],
		bitrate_range: { min: 500, max: 8000, unit: "kbps" },
	},
	sources: ["hdmi", "libuvch264", "usb_mjpeg"].map((id) => ({
		id,
		supports_audio: true,
		supports_resolution_override: true,
		supports_framerate_override: true,
		default_resolution: "1920x1080",
		default_framerate: 30,
	})),
	features: FEATURES,
};

/**
 * A USB port is written as its bus number at the first boot and the port behind it.
 * The kernel gives a controller another bus number at another boot.
 */
let rebooted: Readonly<Record<string, number>> = {};
const busNow = (usbPort: string) => {
	const [bus = "", port] = usbPort.split("-");
	return { controller: bus, bus: rebooted[bus] ?? Number(bus), port };
};
const camera =
	(name: string, usbPort: string, serial = name) =>
	(number: number) => {
		const { controller, bus, port } = busNow(usbPort);
		sockets.set(
			`usb:${bus}-${port}`,
			`platform/fc${controller}00000.usb/xhci-hcd.${bus + 10}.auto/usb${bus}/${bus}-${port}`,
		);
		return engineDevice(
			`video${number}`,
			"uvc_h264",
			OSMO_MODES,
			name,
			`usb:2ca3:0023:${serial}`,
			`${bus}-${port}`,
		);
	};
/** Where the kernel has each USB port named so far in this boot. */
const sockets = new Map<string, string>();
const main = camera("MAIN", "5-1");
const inset = camera("INSET", "5-2");
const other = camera("OTHER", "5-3");

const commitStream = streamSessionProductionDeps.onStreamCommitted;

const LAYOUT: CompositionConfig = {
	secondary_input_id: "video2",
	layout: "pip-top-right",
	alpha: 1,
};

let plugged: ReturnType<typeof main>[];
let usb: ReturnType<typeof usbSockets>;
let stream: Awaited<ReturnType<typeof productionStream>>;
/** The name of the second camera each accepted Start or live edit put on air. */
let onAir: (string | undefined)[];
/** The name of the main camera each accepted Start put on air. */
let mainOnAir: (string | undefined)[];
let sent: { secondary_input_id: string }[];
/** What happens to the cameras during the next Start, which fails by it. */
let interrupt: (() => void) | undefined;
/** The text of every camera notice on screen. */
const shown = new Map<string, string>();

const second = (params: Record<string, unknown> | undefined) =>
	params?.composition as { secondary_input_id: string } | undefined;
const nameOf = (id: unknown) =>
	plugged.find((row) => row.input_id === id)?.display_name;
const open = (params: Record<string, unknown> | undefined) => {
	const layout = second(params);
	if (layout === undefined) return true;
	sent.push(layout);
	return nameOf(layout.secondary_input_id) !== undefined;
};
/**
 * As engine v2026.12.0: a Start that it refuses is gone at once and cannot be cancelled
 * any more. Its status is free and names that Start as released.
 */
function forgetStart({ attempt_id }: Record<string, unknown>): void {
	const last_end = releasedEnd(String(attempt_id));
	stream.peer.setFacts({ ...vacantFacts, last_end });
	stream.peer.useNextStream(crypto.randomUUID());
}
const record = (params: Record<string, unknown> | undefined) =>
	onAir.push(nameOf(second(params)?.secondary_input_id));

/** The kernel has a number for each of these cameras, and none for the `open` ones. */
function kernelHas(cameras: typeof plugged, open: typeof plugged = []): void {
	const placed = (rows: typeof plugged) =>
		rows.flatMap(({ physical_group_id, device_path }) => {
			const path = sockets.get(physical_group_id ?? "");
			return path === undefined ? [] : [[path, basename(device_path)] as const];
		});
	const numbers = placed(cameras);
	usb.plug(
		[...numbers, ...placed(open)].map(([path]) => path),
		numbers,
	);
}

/** The cameras plugged in from now on, as a hotplug reports them. */
async function plug(...cameras: typeof plugged): Promise<void> {
	await plugWhileEngineLists(cameras, cameras);
}
/**
 * CeraUI's own scan sees numbers and names. The rest is the engine's to say, whose
 * list can still be the one from before, or not come.
 */
async function plugWhileEngineLists(
	listed: typeof plugged | undefined,
	cameras: typeof plugged,
	open: typeof plugged = [],
): Promise<void> {
	plugged = cameras;
	kernelHas(cameras, open);
	await sources.refreshSourcesForHotplug(
		cameras.map(({ input_id, device_path, display_name }) => ({
			input_id,
			device_path,
			display_name,
			media_class: "video",
			kind: deriveKind(display_name),
		})),
		{
			fetchEngineDevices: async () => {
				if (listed === undefined) throw new Error("the engine is away");
				return { devices: listed } as never;
			},
		},
	);
}

const context = () => ({ context: makeRpcContext() });
const save = (input: StreamingSetConfigInput) =>
	call(setConfigProcedure, input, context());
const start = () => call(streamingStartProcedure, {}, context());
const stop = () => call(streamingStopProcedure, undefined, context());
const saved = async () =>
	(await Bun.file(getConfigFilePath()).json()).composition as
		| CompositionConfig
		| undefined;

beforeEach(async () => {
	usb = usbSockets();
	rebooted = {};
	onAir = [];
	mainOnAir = [];
	sent = [];
	shown.clear();
	setCaptureResilienceDepsForTest({
		sources: () => sources.getSourcesMessage().sources,
		networkInput: () => false,
		notify: (name, _type, message) => {
			shown.set(name, message);
		},
		removeNotification: (name) => {
			shown.delete(name);
		},
		emitEvent: () => undefined,
		now: () => 0,
		setTimer: () => 0,
		clearTimer: () => undefined,
	});
	stream = await productionStream({
		name: "second-camera",
		caps: CAPS,
		recorded: true,
		peer: {
			receipts: true,
			features: FEATURES,
			captureTargets: ["video1", "video2", "video3", "video4", "video5"],
			// What the engine lists by itself is what the kernel has.
			devices: () => {
				kernelHas(plugged);
				return plugged;
			},
		},
	});
	stream.peer.handleStart((params, answer, refused) => {
		const refuse: typeof refused = (...reason) => {
			forgetStart(params);
			refused(...reason);
		};
		// A Start that names no camera opens the first one.
		const mainId = params?.input_id ?? plugged[0]?.input_id;
		if (interrupt !== undefined) {
			interrupt();
			interrupt = undefined;
			const cause = "source-changed";
			return refuse(cause, {
				capture_causes: [{ device: String(mainId), cause }],
			});
		}
		if (nameOf(mainId) === undefined)
			return refuse("no_signal", {
				capture_causes: [{ device: String(mainId), cause: "no_signal" }],
			});
		const device = second(params)?.secondary_input_id;
		// One camera cannot be both.
		if (!open(params) || device === mainId) {
			const cause = "secondary-unavailable";
			return refuse(cause, { capture_causes: [{ device, cause }] });
		}
		mainOnAir.push(nameOf(mainId));
		record(params);
		answer();
	});
	stream.peer.handleChange((params, reply, _drop, refuse) => {
		if (!open(params)) return refuse("cerastream.params.invalid");
		record(params);
		reply("applied");
	});
	stream.peer.handleStop((params, reply) => {
		stream.peer.setFacts({
			...vacantFacts,
			last_end: releasedEnd(String(params?.attempt_id)),
		});
		stream.peer.useNextStream(STREAM_Y);
		reply("released");
	});
	sources.resetEngineDeviceCache();
	await plug(main(1), inset(2));
	expect(await save({ source: "video1" })).toMatchObject({ success: true });
	expect(await save({ composition: LAYOUT })).toMatchObject({ success: true });
});

afterEach(async () => {
	await stop();
	sources.resetEngineDeviceCache();
	await stream.close();
	usb.close();
	setCaptureResilienceDepsForTest(null);
	// The identity is CeraUI's own: no request to the engine carries it.
	for (const layout of sent)
		expect(layout).not.toHaveProperty("secondary_stable_id");
});

const EDITS: Record<string, StreamingSetConfigInput> = {
	"a preset": { composition_patch: { layout: "pip-bottom-left" } },
	"a move and resize": {
		composition_rect: { x: 0.1, y: 0.1, width: 0.25, height: 0.25 },
	},
	"the opacity": { composition_patch: { alpha: 0.5 } },
};

// The number it had is free, or another camera has it by now.
const RETURNS = {
	"its number is free": () => [main(1), inset(5)],
	"another camera has its number": () => [main(1), other(2), inset(5)],
	"the main camera has its number": () => [main(2), inset(1)],
} as const;

for (const [where, cameras] of Object.entries(RETURNS)) {
	for (const [name, edit] of Object.entries(EDITS)) {
		test(`live, ${where}: ${name} reaches the camera that came back`, async () => {
			expect(await start()).toMatchObject({ success: true });
			await plug(...cameras());

			expect(await save({ ...edit, apply_now: true })).toMatchObject({
				success: true,
				configChange: { result: "applied" },
			});
			expect(onAir).toEqual(["INSET", "INSET"]);
		});
	}

	test(`${where}: the next Start opens the camera that came back`, async () => {
		await plug(...cameras());

		expect(await start()).toMatchObject({ success: true });
		expect(onAir).toEqual(["INSET"]);
	});
}

const UNAVAILABLE = {
	success: false,
	failure: {
		class: "capture_source_unavailable",
		captureCause: "secondary-unavailable",
	},
};
const MOVE: StreamingSetConfigInput = {
	composition_patch: { layout: "pip-bottom-left" },
	apply_now: true,
};

/** The engine dies under the running stream, and CeraUI brings the stream back. */
async function engineDies(meanwhile = async () => {}): Promise<string> {
	stream.peer.restart(crypto.randomUUID());
	stream.peer.setFacts(vacantFacts, false);
	stream.peer.useNextStream(STREAM_Y);
	await retireLostStreamSession();
	await meanwhile();
	return (await runStreamRestoration({ publish: () => {} })).result;
}

test("the saved layout names the new number, and an edit made before it is not refused as stale", async () => {
	const before = compositionRevision(getConfig());
	await plug(main(1), other(2), inset(5));

	expect(await saved()).toMatchObject({
		...LAYOUT,
		secondary_input_id: "video5",
	});
	expect(compositionRevision(getConfig())).toBe(before);
});

test("what CeraUI reads back after a restart still names the camera, also in the middle of a live edit", async () => {
	const camera = { secondary_stable_id: inset(2).stable_id };
	const file = await Bun.file(getConfigFilePath()).json();
	expect(runtimeConfigSchema.parse(file).composition).toMatchObject(camera);

	expect(await start()).toMatchObject({ success: true });
	const reached = Promise.withResolvers<() => void>();
	stream.peer.handleChange((_params, reply) =>
		reached.resolve(() => reply("applied")),
	);
	const editing = save(MOVE);
	const answer = await reached.promise;
	expect(readInflightMarker()?.candidate).toMatchObject({
		composition: camera,
		saved_composition: camera,
	});
	answer();
	expect(await editing).toMatchObject({ success: true });
});

test("away, with its number taken by another camera: Start is refused, nothing is sent and the choice stays", async () => {
	await plug(main(1), other(2));

	expect(await start()).toMatchObject(UNAVAILABLE);
	expect(sent).toEqual([]);
	expect(await saved()).toMatchObject(LAYOUT);

	await plug(main(1), other(2), inset(5));
	expect(await start()).toMatchObject({ success: true });
	expect(onAir).toEqual(["INSET"]);
});

test("away live, with its number taken by another camera: an edit is refused, nothing is sent, and it works once the camera is back", async () => {
	expect(await start()).toMatchObject({ success: true });
	await plug(main(1), other(2));

	expect(await save(MOVE)).toMatchObject({
		success: false,
		error: "source_taken_over",
	});
	expect(sent).toHaveLength(1);
	expect(await saved()).toMatchObject(LAYOUT);

	await plug(main(1), other(2), inset(5));
	expect(await save(MOVE)).toMatchObject({ success: true });
	expect(onAir).toEqual(["INSET", "INSET"]);
});

test("the operator can choose the camera that has its number now, live and for the next Start", async () => {
	expect(await start()).toMatchObject({ success: true });
	await plug(main(1), other(2));

	const choice = { composition_patch: { secondary_input_id: "video2" } };
	expect(await save({ ...choice, apply_now: true })).toMatchObject({
		success: true,
	});
	await plug(main(1), inset(2), other(6));
	expect(await save(MOVE)).toMatchObject({ success: true });
	expect(onAir).toEqual(["INSET", "OTHER", "OTHER"]);
	expect((await saved())?.secondary_input_id).toBe("video6");
});

test("cameras that swap numbers between the press and the launch keep their places", async () => {
	const prepared = await preparation.prepareSrtlaIpAddresses("");
	spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementationOnce(
		async () => {
			await plug(main(1), other(2), inset(5));
			return prepared;
		},
	);
	expect(await start()).toMatchObject({ success: true });
	expect(onAir).toEqual(["INSET"]);
});

/** A receive profile pushed from the platform restarts the running stream. */
async function switchProfile(): Promise<string> {
	wireSetProfile();
	try {
		const { status } = await handleSetProfile({
			commandId: crypto.randomUUID(),
			config: {
				presetId: "balanced",
				latencyMs: 2500,
				fecEnabled: false,
				recoveryMode: "standard",
			},
		});
		return status;
	} finally {
		resetSetProfile();
	}
}

/** The engine's next status frame, with only the main input live. */
const mainIsLive = (id = "video1", ...others: string[]) =>
	noteCaptureStatus(
		captureStatusSchema.parse({
			state: "live",
			live_inputs: [id, ...others],
			degraded_inputs: [],
			failover_rate_policy: "retime",
		}),
		true,
		id,
	);
const LEFT_OUT = "Camera INSET lost \u2014 streaming continues on MAIN";

// CeraUI launches these by itself, so they keep the main camera on air.
describe.each([
	["restored after an engine failure", engineDies, "recovered"],
	["restarted for a new profile", switchProfile, "applied"],
] as const)("a stream %s", (_why, relaunch, done) => {
	test("has the camera that came back", async () => {
		expect(await start()).toMatchObject({ success: true });
		await plug(main(1), other(2), inset(5));

		expect(await relaunch()).toBe(done);
		expect(onAir).toEqual(["INSET", "INSET"]);
		mainIsLive();
		expect([...shown.values()]).toEqual([]);
	});

	test("runs the main camera alone while the second one is away and another has its number", async () => {
		expect(await start()).toMatchObject({ success: true });
		await plug(main(1), other(2));

		expect(await relaunch()).toBe(done);
		expect(onAir).toEqual(["INSET", undefined]);
		expect(await saved()).toMatchObject(LAYOUT);
		mainIsLive();
		expect([...shown.values()]).toEqual([LEFT_OUT]);
		mainIsLive();
		expect([...shown.values()]).toEqual([LEFT_OUT]);
		noteCaptureStatus(undefined, false);
		expect([...shown.values()]).toEqual([]);
	});
});

describe("two cameras of one model, with the main one alone after an engine failure", () => {
	const POCKET = "Osmo Pocket 3";
	const restored = async (
		left: ReturnType<typeof camera>,
		right: ReturnType<typeof camera>,
		alone: ReturnType<typeof camera>,
	) => {
		await plug(left(1), right(2));
		expect(await save({ source: "video1" })).toMatchObject({ success: true });
		expect(
			await save({ composition_patch: { secondary_input_id: "video2" } }),
		).toMatchObject({ success: true });
		expect(await start()).toMatchObject({ success: true });
		await plug(alone(1));
		expect(await engineDies()).toBe("recovered");
	};

	test("the operator is told, also when both have the same name", async () => {
		const left = camera(POCKET, "5-1", "LEFT");
		await restored(left, camera(POCKET, "5-2", "RIGHT"), left);
		mainIsLive();
		expect([...shown.values()]).toEqual([
			`Camera ${POCKET} lost \u2014 streaming continues on ${POCKET}`,
		]);
	});

	test("the operator is told which of two with one serial it was", async () => {
		// The engine numbers two cameras of one name while both are plugged in.
		await restored(
			camera(`${POCKET} #1`, "5-1", "POCKET"),
			camera(`${POCKET} #2`, "5-2", "POCKET"),
			camera(POCKET, "5-1", "POCKET"),
		);
		mainIsLive();
		expect([...shown.values()]).toEqual([
			`Camera ${POCKET} #2 lost \u2014 streaming continues on ${POCKET}`,
		]);
	});

	test("once the operator puts that camera on air, it is not called lost", async () => {
		const left = camera(POCKET, "5-1", "LEFT");
		const right = camera(POCKET, "5-2", "RIGHT");
		await restored(left, right, left);
		await plug(left(1), right(5));
		mainIsLive("video5");
		expect([...shown.values()]).toEqual([]);
	});
});

describe("a stream restored after an engine failure", () => {
	const RENUMBERED_MAIN = {
		"its number is free": () => [inset(2), main(6)],
		"another camera has its number": () => [other(1), inset(2), main(6)],
		"the second camera has its number": () => [inset(1), main(2)],
	};
	const both = [
		["MAIN", "MAIN"],
		["INSET", "INSET"],
	];
	beforeEach(async () => {
		expect(await start()).toMatchObject({ success: true });
	});

	describe.each(Object.entries(RENUMBERED_MAIN))(
		"has the main camera that came back, and %s",
		(_who, cameras) => {
			test("before the engine failed", async () => {
				await plug(...cameras());

				expect(await engineDies()).toBe("recovered");
				expect([mainOnAir, onAir]).toEqual(both);
			});

			test("while the engine was away", async () => {
				await plugWhileEngineLists(undefined, cameras());

				expect(await engineDies()).toBe("recovered");
				expect([mainOnAir, onAir]).toEqual(both);
			});
		},
	);

	test("has it again after the next failure", async () => {
		await plug(other(1), inset(2), main(6));
		expect(await engineDies()).toBe("recovered");
		await plug(other(6), inset(2), main(8));

		expect(await engineDies()).toBe("recovered");
		expect(mainOnAir).toEqual(["MAIN", "MAIN", "MAIN"]);
	});

	test("goes on with the camera that took the number of a main one that is gone", async () => {
		await plug(other(1), inset(2));

		expect(await engineDies()).toBe("recovered");
		expect(mainOnAir).toEqual(["MAIN", "OTHER"]);
		expect(await source()).toBe("video1");
	});

	test("names that number also when an older CeraUI started it without one", async () => {
		followLiveAudio({ selected_video_input: undefined });
		pinLaunchedAudio(undefined);
		await plug(inset(2), other(1));

		expect(await engineDies()).toBe("recovered");
		expect(stream.peer.starts().at(-1)?.params?.input_id).toBe("video1");
		expect(mainOnAir).toEqual(["MAIN", "OTHER"]);
	});

	test("has it when a newer scan overtook the engine's camera list", async () => {
		const before = { devices: plugged } as never;
		spyOn(capabilities, "defaultFetchEngineDevices").mockImplementationOnce(
			async () => {
				await plugWhileEngineLists(undefined, [other(1), inset(2), main(6)]);
				return before;
			},
		);

		expect(await engineDies()).toBe("recovered");
		expect(mainOnAir).toEqual(["MAIN", "MAIN"]);
	});

	test("does not need the engine's camera list", async () => {
		spyOn(capabilities, "defaultFetchEngineDevices").mockRejectedValue(
			new Error("no answer"),
		);

		expect(await engineDies()).toBe("recovered");
		expect([mainOnAir, onAir]).toEqual(both);
	});
});

test("a restored layout has its second camera, also beside a main camera without an identity", async () => {
	const plain = { ...main(1), stable_id: undefined } as never;
	await plug(plain, inset(2));
	expect(await save({ source: "video1" })).toMatchObject({ success: true });
	expect(await start()).toMatchObject({ success: true });
	await plugWhileEngineLists(undefined, [plain, other(2), inset(5)]);

	expect(await engineDies()).toBe("recovered");
	expect(onAir).toEqual(["INSET", "INSET"]);
});

/**
 * An automatic start, up to its end or to where it waits for the main camera. Then
 * `giveUp` lets the time for that run out.
 */
async function automaticStart() {
	const waits = Promise.withResolvers<() => void>();
	const schedule = globalThis.setTimeout;
	using _timers = spyOn(globalThis, "setTimeout").mockImplementation(((
		run: () => void,
		ms?: number,
	) => {
		if (ms === AUTOSTART_CAMERA_TIMEOUT) waits.resolve(run);
		return schedule(run, ms);
	}) as typeof setTimeout);
	const ended = autoStartStream();
	const giveUp = await Promise.race([waits.promise, ended]);
	return { ended, giveUp: () => giveUp?.() };
}
const engineGivesNoList = () =>
	spyOn(capabilities, "defaultFetchEngineDevices").mockRejectedValue(
		new Error("no answer"),
	);
const REFUSED = "notifications.streamStartCaptureSourceUnavailableFailed";
/** What the operator was told about a start, without the notices about links. */
const startNotices = () =>
	stream.notices.flatMap(([, key]) =>
		key?.startsWith("notifications.stream") ? [key] : [],
	);

describe("an automatic start that comes before CeraUI has the camera list", () => {
	beforeEach(ceraUiRestarts);

	test("opens the chosen cameras under the numbers they have now", async () => {
		plugged = [other(1), main(2), inset(6)];

		await autoStartStream();
		expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
	});

	test("sends nothing while the engine does not say which camera is where, and asks again", async () => {
		plugged = [other(1), main(2), inset(6)];
		const asked = engineGivesNoList();
		const retry = { ...DEFAULT_START_RETRY_POLICY, baseDelayMs: 1 };
		Object.assign(streamSessionProductionDeps, { retryPolicy: retry });

		try {
			const { ended, giveUp } = await automaticStart();
			asked.mockRejectedValueOnce(new Error("no answer"));
			asked.mockResolvedValue({ devices: plugged } as never);
			giveUp();
			await ended;
		} finally {
			Object.assign(streamSessionProductionDeps, { retryPolicy: undefined });
		}
		expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
	});

	test("does not need the list when no camera was saved with an identity", async () => {
		const config = getConfig();
		delete config.source_stable_id;
		delete config.composition;
		engineGivesNoList();

		await autoStartStream();
		expect(mainOnAir).toEqual(["MAIN"]);
	});
});

const AWAY = {
	"its number is free": () => [inset(2)],
	"another camera has its number": () => [other(1), inset(2)],
};

describe("an automatic start that comes before the main camera", () => {
	// It was on air before, so CeraUI lists it as lost while it is away.
	beforeEach(async () => {
		const { stable_id: stableId } = main(1);
		sources.noteStreamedSourceCommitted({ sourceId: "video1", stableId });
		await ceraUiRestarts();
	});

	describe.each(Object.entries(AWAY))("%s", (_who, cameras) => {
		beforeEach(() => plug(...cameras()));

		test("waits, and starts when the camera is there", async () => {
			const { ended } = await automaticStart();
			expect(automaticStartPending()).toBe(true);
			await plug(...cameras());
			expect(stream.peer.starts()).toEqual([]);

			await plug(...cameras(), main(6));
			await ended;
			expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
			expect(startNotices()).toEqual([]);
			expect(automaticStartPending()).toBe(false);
		});

		test("gives up after a while, sends nothing and says so", async () => {
			const { ended, giveUp } = await automaticStart();
			giveUp();
			await ended;

			expect(stream.peer.starts()).toEqual([]);
			expect(startNotices()).toEqual([REFUSED]);
			expect(await source()).toBe("video1");
			expect(automaticStartPending()).toBe(false);
			await plug(...cameras(), main(6));
			expect(mainOnAir).toEqual([]);
		});

		test("does not start after a Stop", async () => {
			const { ended } = await automaticStart();
			await stop();
			await ended;
			await plug(...cameras(), main(6));

			expect(stream.peer.starts()).toEqual([]);
			expect(startNotices()).toEqual([]);
		});
	});

	test("leaves a camera that was saved without an identity to the engine", async () => {
		await plug({ ...main(1), stable_id: undefined } as never, inset(2));
		await save({ source: "video1" });
		await plug(inset(2));

		await autoStartStream();
		expect(stream.peer.starts()).toHaveLength(1);
	});

	test("waits while a camera that looks the same has its number", async () => {
		await plug(main(1), inset(2), mainTwin(3));
		await ceraUiRestarts();
		await plug(mainTwin(1), inset(2));

		const { ended } = await automaticStart();
		await plug(mainTwin(1), inset(2), main(6));
		await ended;
		expect(mainOnAir).toEqual(["MAIN"]);
	});

	test("waits for the engine, whose list names the camera", async () => {
		engineGivesNoList();
		const { ended } = await automaticStart();
		await plugWhileEngineLists(undefined, [main(1), inset(2)]);
		expect(stream.peer.starts()).toEqual([]);

		spyOn(capabilities, "defaultFetchEngineDevices").mockResolvedValue({
			devices: plugged,
		} as never);
		await plug(main(1), inset(2));
		await ended;
		expect(mainOnAir).toEqual(["MAIN"]);
	});

	test("looks for a connection again when the last one was lost meanwhile", async () => {
		await plug(inset(2));
		const { ended } = await automaticStart();
		spyOn(srtla, "genSrtlaIpList").mockReturnValueOnce([]);
		await plug(main(1), inset(2));

		await ended;
		expect(stream.peer.starts()).toEqual([]);
		expect(automaticStartPending()).toBe(true);
	});

	test("starts with the camera the operator chooses meanwhile", async () => {
		await plug(other(4), inset(2));
		const { ended } = await automaticStart();
		await save({ source: "video4" });
		await plug(other(4), inset(2));

		await ended;
		expect(mainOnAir).toEqual(["OTHER"]);
	});

	test("leaves a stream alone that the operator started meanwhile", async () => {
		await plug(other(4), inset(2));
		const { ended } = await automaticStart();
		await save({ source: "video4" });
		expect(await start()).toMatchObject({ success: true });
		await plug(other(4), inset(2), main(6));

		await ended;
		expect(mainOnAir).toEqual(["OTHER"]);
		expect(startNotices()).toEqual([]);
	});
});

describe("a profile changed while the main camera is away", () => {
	test.each(Object.entries(AWAY))(
		"leaves the running stream alone and waits for the next Start: %s",
		async (_who, cameras) => {
			expect(await start()).toMatchObject({ success: true });
			await plug(...cameras());

			expect(await switchProfile()).toBe("unapplied");
			expect(getStreamSessionSnapshot().state).toBe("streaming");
			expect(mainOnAir).toEqual(["MAIN"]);
			expect(getConfig().srt_latency).toBe(2500);

			await plug(main(6), inset(2));
			expect(await switchProfile()).toBe("applied");
			expect(mainOnAir).toEqual(["MAIN", "MAIN"]);
		},
	);

	test("applies at once when nothing is streaming", async () => {
		await plug(other(1), inset(2));

		expect(await switchProfile()).toBe("applied");
		expect(mainOnAir).toEqual([]);
	});
});

describe("a launch nobody tapped, without the second camera", () => {
	/** The main camera is on air alone, once, and the operator knows why. */
	const mainAlone = async (
		before: string[] = [],
		id = "video1",
		message = LEFT_OUT,
	) => {
		expect(mainOnAir).toEqual([...before.map(() => "MAIN"), "MAIN"]);
		expect(onAir).toEqual([...before, undefined]);
		expect(startNotices()).toEqual([]);
		expect(await saved()).toMatchObject(LAYOUT);
		mainIsLive(id);
		expect([...shown.values()]).toEqual([message]);
	};
	/** As an older CeraUI saved it. */
	const layoutWithoutIdentity = () =>
		delete getConfig().composition?.secondary_stable_id;
	// It was on air as the main camera before, so CeraUI lists it as lost.
	beforeEach(() => {
		const { stable_id: stableId } = inset(2);
		sources.noteStreamedSourceCommitted({ sourceId: "video2", stableId });
	});

	test("an automatic start goes ahead", async () => {
		await ceraUiRestarts();
		plugged = [main(1)];

		await autoStartStream();
		await mainAlone();
	});

	test("an automatic start goes ahead when both are late and the main one is first", async () => {
		await ceraUiRestarts();
		await plug();
		const { ended } = await automaticStart();
		await plug(main(1));
		await ended;
		await plug(main(1), inset(2));

		await mainAlone();
	});

	test("a changed profile keeps the stream on air", async () => {
		expect(await start()).toMatchObject({ success: true });
		await plug(main(1));

		expect(await switchProfile()).toBe("applied");
		await mainAlone(["INSET"]);
	});

	test("an automatic start goes ahead with a layout that was saved without an identity", async () => {
		layoutWithoutIdentity();
		await ceraUiRestarts();
		plugged = [main(1)];

		await autoStartStream();
		await mainAlone();
	});

	describe("an automatic start with a layout without an identity, whose camera has another number now", () => {
		const startsWith = async (...cameras: typeof plugged) => {
			await ceraUiRestarts();
			plugged = cameras;
			await autoStartStream();
		};
		beforeEach(() => {
			layoutWithoutIdentity();
		});

		test("names it, until the operator puts it on air", async () => {
			await startsWith(main(1), inset(5));
			await mainAlone();

			mainIsLive("video5");
			expect([...shown.values()]).toEqual([]);
		});

		test("does not name the main camera, which had the number before", async () => {
			await plug(main(2), inset(1));
			await startsWith(main(1), inset(5));
			await mainAlone();
		});

		test("goes ahead when the main camera has the number", async () => {
			await startsWith(main(2), inset(1));
			await mainAlone([], "video2");
		});

		test("names the number when it can have been one of several cameras", async () => {
			await plug(main(1), other(2));
			await startsWith(main(1), other(3), inset(5));
			await mainAlone([], "video1", LEFT_OUT.replace("INSET", "video2"));
		});
	});

	test("an automatic start does not leave out a camera only because it has no list yet", async () => {
		layoutWithoutIdentity();
		delete getConfig().source_stable_id;
		await ceraUiRestarts();

		await autoStartStream();
		expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
	});

	test("a tapped Start is refused, because somebody is there to decide", async () => {
		await plug(main(1));

		expect(await start()).toMatchObject(UNAVAILABLE);
		expect(mainOnAir).toEqual([]);
	});
});

describe("a launch nobody tapped, while the engine does not list the second camera", () => {
	/** No list names it in time, and the engine is asked as often as CeraUI does. */
	const listsOnly = (...listed: typeof plugged) => {
		spyOn(capabilities, "defaultFetchEngineDevices").mockResolvedValue({
			devices: listed,
		} as never);
		return spyOn(Bun, "sleep").mockResolvedValue(undefined);
	};
	/** The second camera of each Start the engine gets, all of which it refuses. */
	const refuses = (cause: string, device: string, first = () => {}) => {
		const asked: string[] = [];
		stream.peer.handleStart((params, _answer, refuse) => {
			asked.push(second(params)?.secondary_input_id ?? "none");
			forgetStart(params);
			first();
			refuse(cause, { capture_causes: [{ device, cause }] });
		});
		return asked;
	};
	/** Each up to its launch, which the test then lets go. */
	const LAUNCHES = {
		"an automatic start": async () => {
			await ceraUiRestarts();
			return { before: 0, launch: autoStartStream };
		},
		"a changed profile": async () => {
			expect(await start()).toMatchObject({ success: true });
			return {
				before: 1,
				launch: async () => expect(await switchProfile()).toBe("applied"),
			};
		},
	};

	describe.each(Object.entries(LAUNCHES))("%s", (_how, prepare) => {
		const mains = (before: number) => Array(before + 1).fill("MAIN");
		const firstInset = (before: number) => Array(before).fill("INSET");

		test("has it on air, because it is plugged in", async () => {
			const { before, launch } = await prepare();
			listsOnly(main(1));
			await launch();

			expect([mainOnAir, onAir]).toEqual([
				mains(before),
				[...firstInset(before), "INSET"],
			]);
			mainIsLive();
			expect([...shown.values()]).toEqual([]);
		});

		test("has it on air with a layout that was saved without an identity", async () => {
			delete getConfig().composition?.secondary_stable_id;
			const { before, launch } = await prepare();
			listsOnly(main(1));
			await launch();

			expect(onAir).toEqual([...firstInset(before), "INSET"]);
		});

		test("does not send its number when the kernel has it on another USB port", async () => {
			const { before, launch } = await prepare();
			const cameras = [main(1), other(2)];
			await plugWhileEngineLists([main(1)], cameras);
			listsOnly(main(1));
			// Only the engine's list is left, and that has nothing under this number.
			await sources.refreshEngineDeviceCache();
			await launch();

			expect(sent).toHaveLength(before);
			expect([mainOnAir, onAir]).toEqual([
				mains(before),
				[...firstInset(before), undefined],
			]);
			mainIsLive();
			expect([...shown.values()]).toEqual([LEFT_OUT]);
		});

		test("goes on without it once the engine refuses it, and does not wait again", async () => {
			const { before, launch } = await prepare();
			await plugWhileEngineLists([main(1)], [main(1), inset(2)]);
			const pauses = listsOnly(main(1));
			plugged = [main(1)];
			await launch();

			expect(sent).toHaveLength(before + 1);
			expect([mainOnAir, onAir]).toEqual([
				mains(before),
				[...firstInset(before), undefined],
			]);
			expect(pauses.mock.calls.length).toBeLessThanOrEqual(10);
			expect(startNotices()).toEqual([]);
			mainIsLive();
			expect([...shown.values()]).toEqual([LEFT_OUT]);
		});
	});

	test("an automatic start keeps its layout when the engine refuses the main camera", async () => {
		await ceraUiRestarts();
		const asked = refuses("negotiation_failed", "video1");

		await autoStartStream();
		expect(asked).toEqual(["video2"]);
		expect(startNotices()).toHaveLength(1);
	});

	test("an automatic start gives the second try the whole time of a launch again", async () => {
		await ceraUiRestarts();
		const attemptTimeoutMs = 9_321;
		const retryPolicy = { ...DEFAULT_START_RETRY_POLICY, attemptTimeoutMs };
		Object.assign(streamSessionProductionDeps, { retryPolicy });
		const events: string[] = [];
		const schedule = globalThis.setTimeout;
		using _timers = spyOn(globalThis, "setTimeout").mockImplementation(((
			run: () => void,
			ms = 0,
		) => {
			if (ms > 9_100 && ms <= attemptTimeoutMs) events.push("limit");
			return schedule(run, ms);
		}) as typeof setTimeout);
		refuses("secondary-unavailable", "video2", () => events.push("refused"));

		try {
			await autoStartStream();
		} finally {
			Object.assign(streamSessionProductionDeps, { retryPolicy: undefined });
		}
		expect(events).toEqual(["limit", "refused", "limit", "refused"]);
	});

	test("an automatic start does not go on while the engine is still busy", async () => {
		await ceraUiRestarts();
		const asked = refuses("secondary-unavailable", "video2", () =>
			stream.peer.setFacts({
				state: "streaming",
				stream_id: STREAM_Y,
				vacant: false,
				settled: true,
			}),
		);

		await autoStartStream();
		expect(asked).toEqual(["video2"]);
		// Start stays locked until the engine is replaced.
		stream.peer.setFacts(vacantFacts);
		await reconcileStreamSession();
		await start();
		expect(asked).toHaveLength(1);
		stream.peer.restart(crypto.randomUUID());
	});

	test("a tapped Start that the engine refuses because of it does not lock the next one", async () => {
		// Pulled a moment ago, and CeraUI has not heard.
		plugged = [main(1)];
		expect(await start()).toMatchObject(UNAVAILABLE);
		expect(sent).toHaveLength(1);

		// CeraUI reads the engine once more after a failed Start.
		await reconcileStreamSession();
		await plug(main(1), inset(2));
		expect(await start()).toMatchObject({ success: true });
		expect(onAir).toEqual(["INSET"]);
	});

	test("a Stop while the engine refuses it ends the start", async () => {
		await ceraUiRestarts();
		const stopped = Promise.withResolvers<unknown>();
		const asked = refuses("secondary-unavailable", "video2", () =>
			stopped.resolve(stop()),
		);

		await autoStartStream();
		await stopped.promise;
		expect(asked).toEqual(["video2"]);
		expect(getStreamSessionSnapshot().state).toBe("idle");
	});
});

/** It keeps its number while it is in use, so the first check that misses it counts. */
const card = (name: string, usbPort: string) => (number: number) => ({
	...camera(name, usbPort)(number),
	kind: "mjpeg" as const,
});
const CARDS = {
	"with an identity": (row: ReturnType<typeof main>) => row,
	"without an identity": ({ stable_id: _none, ...row }: (typeof plugged)[0]) =>
		row as ReturnType<typeof main>,
};

describe.each(Object.entries(CARDS))(
	"the chosen capture card %s was away at the first device check of a stream",
	(_which, as) => {
		const first = as(card("FIRST", "5-3")(0));
		const chosen = as(card("CARD", "5-1")(1));
		beforeEach(async () => {
			await plug(first, chosen);
			await save({ composition: null });
			expect(await save({ source: "video1" })).toMatchObject({ success: true });
			expect(await start()).toMatchObject({ success: true });
			const checks = createDeviceRegistry({
				getEngineDevices: async () => plugged.map(fromEngineDevice),
				onDevicesChanged: () => undefined,
				reportActiveVideoSource: () => undefined,
				broadcast: () => undefined,
			});
			await plug(first);
			await checks.rescan();
			expect(getConfig().selected_video_input).toBeUndefined();
			await plug(first, chosen);
			await checks.rescan();
		});

		test("the operator hears that it is away, and it stays the chosen one", async () => {
			expect(stream.raised.get("video-input-reset")).toBe(
				"live.startFailed.source_unavailable",
			);
			expect(await source()).toBe("video1");
		});

		test("a changed profile has it on air", async () => {
			expect(await switchProfile()).toBe("applied");
			expect(mainOnAir).toEqual(["CARD", "CARD"]);
		});

		test("a stream restored after an engine failure has it on air", async () => {
			expect(await engineDies()).toBe("recovered");
			expect(mainOnAir).toEqual(["CARD", "CARD"]);
		});

		test("an automatic start has it on air, also after a tapped one", async () => {
			await stop();
			expect(await start()).toMatchObject({ success: true });
			await stop();
			await ceraUiRestarts();

			await autoStartStream();
			expect(mainOnAir).toEqual(["CARD", "CARD", "CARD"]);
		});

		test("an automatic start does not open another one while it is away", async () => {
			await stop();
			await ceraUiRestarts();
			await plug(first);

			const { ended, giveUp } = await automaticStart();
			giveUp();
			await ended;
			expect(mainOnAir).toEqual(["CARD"]);
		});
	},
);

describe("CeraUI's own device check", () => {
	let engineAnswers: boolean;
	let checks: ReturnType<typeof createDeviceRegistry>;
	beforeEach(() => {
		engineAnswers = true;
		// With the notices of this stream.
		setLifecycleIndicatorDepsForTest({});
		checks = createDeviceRegistry({
			getEngineDevices: async () =>
				engineAnswers ? plugged.map(fromEngineDevice) : null,
			listVideoCards: async () => [],
			onDevicesChanged: () => undefined,
			broadcast: () => undefined,
		});
	});
	afterEach(() => setLifecycleIndicatorDepsForTest(null));
	const warnings = () =>
		stream.notices.flatMap(([name]) =>
			name.startsWith("active-source") ? [name] : [],
		);
	const saysUnavailable = () => stream.raised.has("video-input-reset");
	const chooses = async (...cameras: typeof plugged) => {
		await plug(...cameras);
		await save({ composition: null });
		expect(await save({ source: "video1" })).toMatchObject({ success: true });
	};

	describe.each(Object.entries(CARDS))(
		"the first check of a stream misses the chosen capture card %s",
		(_which, as) => {
			const first = as(card("FIRST", "5-3")(0));
			const chosen = as(card("CARD", "5-1")(1));
			beforeEach(async () => {
				await chooses(first, chosen);
				expect(await start()).toMatchObject({ success: true });
				await plug(first);
				await checks.rescan();
			});

			test("the lasting warning says so until it is back", async () => {
				await checks.rescan();
				expect(warnings()).toEqual(["active-source-lost"]);
				await plug(first, chosen);
				await checks.rescan();
				expect(warnings()).toEqual([
					"active-source-lost",
					"active-source-detected",
				]);
			});

			test("the next stream still has that warning", async () => {
				await plug(first, chosen);
				await checks.rescan();
				await stop();
				await checks.rescan();
				expect(await start()).toMatchObject({ success: true });
				await checks.rescan();
				const before = warnings().length;
				await plug(first);
				await checks.rescan();
				expect(warnings().slice(before)).toEqual(["active-source-lost"]);
			});
		},
	);

	test("does not warn of a source that is no camera", async () => {
		await chooses(main(0), other(1));
		expect(await save({ source: "hdmi" })).toMatchObject({ success: true });
		expect(await start()).toMatchObject({ success: true });
		await checks.rescan();
		await plug(main(0));
		await checks.rescan();
		expect(warnings()).toEqual([]);
	});

	/**
	 * The chosen camera dropped out just after Start, and these are plugged in at the first
	 * check. The restart only stands in for a source list that does not know it yet.
	 */
	const rebootsWith = async (...cameras: typeof plugged) => {
		await ceraUiRestarts();
		plugged = cameras;
		// A camera the engine takes from the kernel has to be missed twice.
		for (const answers of [false, true, false, true]) {
			engineAnswers = answers;
			await checks.rescan();
		}
	};
	test.each([
		["capture card", card("CHOSEN", "5-1")],
		["camera the engine takes from the kernel", camera("CHOSEN", "5-1")],
	])(
		"does not call a %s unavailable that is back under another number",
		async (_which, chosen) => {
			await chooses(other(0), chosen(1));
			await rebootsWith(other(0), chosen(7));
			expect(saysUnavailable()).toBe(false);

			await plug(other(0), chosen(7));
			expect(getConfig()).toMatchObject({
				source: "video7",
				selected_video_input: "video7",
			});
		},
	);

	test("says that it is unavailable when only its twin is back", async () => {
		const twin = camera("CHOSEN", "5-4", "SAME");
		const chosen = camera("CHOSEN", "5-1", "SAME");
		await chooses(other(0), chosen(1), twin(2));
		await rebootsWith(other(0), twin(7));
		expect(saysUnavailable()).toBe(true);
	});

	test("says that it is unavailable when a camera without an identity is there instead", async () => {
		const chosen = CARDS["without an identity"](card("CHOSEN", "5-1")(1));
		await chooses(other(0), chosen);
		await rebootsWith(other(0), { ...chosen, input_id: "video7" });
		expect(saysUnavailable()).toBe(true);
	});
});

test("a number that several cameras had does not become the first camera", async () => {
	const one = card("ONE", "5-1");
	const two = card("TWO", "5-2");
	for (const cameras of [
		[one(1)],
		[one(6)],
		[two(1), one(6)],
		[two(4), one(6)],
	])
		await plug(...cameras);
	// As an older CeraUI saved it.
	const config = getConfig();
	Object.assign(config, { source: "video1", composition: undefined });
	delete config.source_stable_id;
	delete config.selected_video_input;

	await autoStartStream();
	expect(mainOnAir).toEqual([]);
});

test("a source that is no camera is still started without a number", async () => {
	expect(await save({ source: "hdmi" })).toMatchObject({ success: true });
	await save({ composition: null });
	await autoStartStream();

	expect(stream.peer.starts()).toHaveLength(1);
	expect(stream.peer.starts()[0]?.params).not.toHaveProperty("input_id");
});

describe("the cameras change between the decision to start and the launch", () => {
	const meanwhile = async (
		cameras: typeof plugged,
		listed: typeof plugged | undefined = cameras,
	) => {
		const prepared = await preparation.prepareSrtlaIpAddresses("");
		spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementationOnce(
			async () => {
				await plugWhileEngineLists(listed, cameras);
				return prepared;
			},
		);
	};

	test("a tapped Start opens the chosen ones when they trade numbers", async () => {
		await meanwhile([inset(1), main(2)]);

		expect(await start()).toMatchObject({ success: true });
		expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
	});

	test("a tapped Start is refused when another one takes the main one's number", async () => {
		await meanwhile([other(1), inset(2)]);

		expect(await start()).toMatchObject({
			success: false,
			failure: { class: "capture_source_unavailable" },
		});
		expect(mainOnAir).toEqual([]);
		expect(await source()).toBe("video1");
	});

	test("a tapped Start is refused when the second one is pulled", async () => {
		await meanwhile([main(1)]);

		expect(await start()).toMatchObject(UNAVAILABLE);
		expect(mainOnAir).toEqual([]);
	});

	test("a stream that restarts for a new profile has the camera that the engine does not list yet after it was closed", async () => {
		expect(await start()).toMatchObject({ success: true });
		spyOn(capabilities, "defaultFetchEngineDevices").mockResolvedValueOnce({
			devices: [inset(2)],
		} as never);

		expect(await switchProfile()).toBe("applied");
		expect(mainOnAir).toEqual(["MAIN", "MAIN"]);
	});

	test("a stream that restarts for a new profile does not run on the one that took the main one's number", async () => {
		expect(await start()).toMatchObject({ success: true });
		await meanwhile([other(1), inset(2)]);

		expect(await switchProfile()).toBe("unapplied");
		expect(mainOnAir).toEqual(["MAIN"]);
	});

	test("a stream that restarts for a new profile does not run on that one either while the engine does not list it", async () => {
		expect(await start()).toMatchObject({ success: true });
		await meanwhile([other(1), inset(2)], [inset(2)]);
		spyOn(Bun, "sleep").mockResolvedValue(undefined);
		spyOn(capabilities, "defaultFetchEngineDevices").mockResolvedValue({
			devices: [inset(2)],
		} as never);

		expect(await switchProfile()).toBe("unapplied");
		expect(mainOnAir).toEqual(["MAIN"]);
	});

	test("a stream that restarts for a new profile has its camera under the number that got when it closed", async () => {
		const before = [main(1), inset(2)];
		expect(await start()).toMatchObject({ success: true });
		await meanwhile([other(1), inset(2), main(6)], before);

		expect(await switchProfile()).toBe("applied");
		expect([mainOnAir, onAir]).toEqual([
			["MAIN", "MAIN"],
			["INSET", "INSET"],
		]);
	});

	test("a tapped Start does not wait for the engine's camera list", async () => {
		const asked = spyOn(capabilities, "defaultFetchEngineDevices");

		expect(await start()).toMatchObject({ success: true });
		expect(asked).not.toHaveBeenCalled();
	});
});

test("a recovery the engine refuses the second camera of says that the camera is lost", async () => {
	expect(await start()).toMatchObject({ success: true });
	await plug(main(1));

	expect(await engineDies()).toBe("recovered");
	expect(onAir).toEqual(["INSET", undefined]);
	mainIsLive();
	expect([...shown.values()]).toEqual([LEFT_OUT]);
});

// Some models report one serial for every unit, so either can be the saved one.
const twin = camera("TWIN", "5-4", "INSET");

test("a camera with the same serial, plugged in when it was chosen, is never sent in its place", async () => {
	await plug(main(1), inset(2), twin(3));
	expect(
		await save({ composition_patch: { secondary_input_id: "video2" } }),
	).toMatchObject({ success: true });
	await plug(main(1), twin(3));

	expect(await start()).toMatchObject({ success: false });
	expect(onAir).toEqual([]);
	expect((await saved())?.secondary_input_id).toBe("video2");
});

test("a camera with the same serial, plugged in later, does not keep it from being followed", async () => {
	await plug(main(1), twin(3), inset(5));

	expect((await saved())?.secondary_input_id).toBe("video5");
	expect(await start()).toMatchObject({ success: true });
	expect(onAir).toEqual(["INSET"]);
});

/** Runs what follows a confirmed stream, which the harness leaves out, and resolves once it is done. */
function bookkeeping(): Promise<void> {
	const noted = Promise.withResolvers<void>();
	const note = sources.noteStreamedSecondCamera;
	spyOn(sources, "noteStreamedSecondCamera").mockImplementation((...args) => {
		note(...args);
		noted.resolve();
	});
	spyOn(streamSessionProductionDeps, "onStreamCommitted").mockImplementation(
		(...args) => commitStream?.(...args),
	);
	return noted.promise;
}

const SEEN_TOGETHER = {
	"the twin was plugged in later": async () => {
		await plug(main(1), inset(2), twin(3));
		return [main(1), twin(3)];
	},
	"a stream ran while the twin, there when it was chosen, was unplugged":
		async () => {
			await plug(main(1), inset(2), twin(3));
			await save({ composition_patch: { secondary_input_id: "video2" } });
			await plug(main(1), inset(2));
			const noted = bookkeeping();
			expect(await start()).toMatchObject({ success: true });
			await noted;
			await stop();
			onAir = [];
			return [main(1), twin(3)];
		},
	"the twin is the main camera": async () => {
		await plug(main(1), inset(2), twin(3));
		expect(await save({ source: "video3" })).toMatchObject({ success: true });
		return [twin(3)];
	},
} as const;

describe.each(Object.entries(SEEN_TOGETHER))("%s", (_case, prepare) => {
	test("while the chosen camera is away, Start is refused and the twin stays off air", async () => {
		await plug(...(await prepare()));

		expect(await start()).toMatchObject({ success: false });
		expect(onAir).toEqual([]);
		expect((await saved())?.secondary_input_id).toBe("video2");
	});

	test("after a short dropout the layout is still on the chosen camera", async () => {
		const without = await prepare();
		await plug(...without);
		await plug(...without, inset(2));

		expect((await saved())?.secondary_input_id).toBe("video2");
		expect(await start()).toMatchObject({ success: true });
		expect(onAir).toEqual(["INSET"]);
	});

	test("another camera under its number is refused too", async () => {
		await prepare();
		await plug(main(1), twin(3), other(2));
		sent = [];

		expect(await start()).toMatchObject(UNAVAILABLE);
		expect(sent).toEqual([]);
	});
});

const mainTwin = camera("MAIN TWIN", "5-5", "MAIN");
const source = async () => (await Bun.file(getConfigFilePath()).json()).source;
/** The number an idle preview of `id` opens. */
const previewOf = (id: string) =>
	defaultPreviewProxyDeps().resolvePreviewInputId(id);
/** CeraUI starts again and knows what its settings file says. */
async function ceraUiRestarts(): Promise<void> {
	sources.resetEngineDeviceCache();
	const { last_seen_devices, twin_cameras } = runtimeConfigSchema.parse(
		await Bun.file(getConfigFilePath()).json(),
	);
	Object.assign(getConfig(), { last_seen_devices, twin_cameras });
}

test("a twin that has its number after a restart is told apart", async () => {
	await ceraUiRestarts();
	await plug(mainTwin(1), twin(2), main(6), inset(7));

	expect(await start()).toMatchObject({ success: true });
	expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
});

// The same sockets and cables, but the kernel started the USB controllers in
// another order. Recorded on an Orange Pi 5 Plus and a ROCK 5B+.
describe.each([
	["every bus keeps its number", {}],
	["two bus numbers trade places", { 5: 3, 3: 5 }],
	["only the chosen cameras' bus has another number", { 5: 6 }],
	["the chosen cameras' bus has the number of a third one", { 5: 7, 7: 5 }],
] as const)("the device reboots and %s", (_how, buses) => {
	const farTwin = camera("TWIN", "3-1", "INSET");
	const farMainTwin = camera("MAIN TWIN", "3-2", "MAIN");
	const reboot = async () => {
		await ceraUiRestarts();
		sockets.clear();
		rebooted = buses;
	};
	const chosen = [["MAIN"], ["INSET"]];

	const NUMBERS = [
		["with the numbers they had", 1, 2, 3, 4],
		["with the numbers of their twins", 4, 3, 2, 1],
	] as const;

	test.each(NUMBERS)(
		"the chosen cameras go on air, %s",
		async (_which, mainAt, insetAt, twinAt, mainTwinAt) => {
			await plug(main(1), inset(2), farTwin(3), farMainTwin(4));
			await reboot();
			await plug(
				main(mainAt),
				inset(insetAt),
				farTwin(twinAt),
				farMainTwin(mainTwinAt),
			);

			expect(await start()).toMatchObject({ success: true });
			expect([mainOnAir, onAir]).toEqual(chosen);
			expect(await source()).toBe(`video${mainAt}`);
			expect(previewOf(`video${mainAt}`)).toBe(`video${mainAt}`);
		},
	);

	test("they go on air when their twins are long gone", async () => {
		await plug(main(1), inset(2), farTwin(3), farMainTwin(4));
		await plug(main(1), inset(2));
		await reboot();
		await plug(main(1), inset(2));

		expect(await start()).toMatchObject({ success: true });
		expect([mainOnAir, onAir]).toEqual(chosen);
	});

	/** Their twins are first seen now, in the same list as they are. */
	const allPluggedIn = (at: (typeof NUMBERS)[number]) =>
		plug(farMainTwin(at[4]), farTwin(at[3]), main(at[1]), inset(at[2]));

	test.each(NUMBERS)(
		"they go on air after they were pulled during a stream, %s",
		async (...at) => {
			expect(await start()).toMatchObject({ success: true });
			// The engine holds them, and lists them for some seconds after the pull.
			await plugWhileEngineLists([main(1), inset(2)], []);
			await plug();
			await stop();
			[mainOnAir, onAir] = [[], []];
			await reboot();
			await allPluggedIn(at);

			expect(await start()).toMatchObject({ success: true });
			expect([mainOnAir, onAir]).toEqual(chosen);
		},
	);

	test.each(NUMBERS)(
		"they go on air after a scan while the engine was away, %s",
		async (...at) => {
			await plugWhileEngineLists(undefined, [main(1), inset(2)]);
			await reboot();
			await allPluggedIn(at);

			expect(await start()).toMatchObject({ success: true });
			expect([mainOnAir, onAir]).toEqual(chosen);
		},
	);

	test("they go on air when their twins were added while the device was off", async () => {
		await reboot();
		await plug(farMainTwin(3), farTwin(4), main(1), inset(2));

		expect(await start()).toMatchObject({ success: true });
		expect([mainOnAir, onAir]).toEqual(chosen);
	});

	test("their twins do not go on air while they are away", async () => {
		await plug(main(1), inset(2), farTwin(3), farMainTwin(4));
		await reboot();
		await plug(farMainTwin(1), farTwin(2));

		expect(await start()).toMatchObject({ success: false });
		expect(mainOnAir).toEqual([]);
		await plug(farMainTwin(1), farTwin(2), main(6), inset(7));
		expect(await start()).toMatchObject({ success: true });
		expect([mainOnAir, onAir]).toEqual(chosen);
	});
});

test("a twin seen before a restart is still told apart after it", async () => {
	await plug(main(1), inset(2), twin(3), mainTwin(4));
	await ceraUiRestarts();
	await plug(twin(3), mainTwin(4));

	expect(await start()).toMatchObject({ success: false });
	expect(await source()).toBe("video1");
	expect((await saved())?.secondary_input_id).toBe("video2");
	await plug(main(6), inset(7));
	expect(await start()).toMatchObject({ success: true });
	expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
});

describe.each([
	["plugged in later", false],
	["plugged in when it was chosen", true],
] as const)("the main camera has a twin, %s", (_when, chosenAgain) => {
	beforeEach(async () => {
		await plug(main(1), inset(2), mainTwin(3));
		if (chosenAgain)
			expect(await save({ source: "video1" })).toMatchObject({ success: true });
	});

	test("while the chosen camera is away, a Start does not put the twin on air", async () => {
		await plug(inset(2), mainTwin(3));

		const started = await start();
		expect(mainOnAir).toEqual([]);
		expect(started).toMatchObject({ success: false });
		expect(await source()).toBe("video1");
	});

	test("while the chosen camera is away, a preview does not open the twin", async () => {
		await plug(inset(2), mainTwin(3));
		expect(previewOf("video1")).toBe("video1");
		await plug(other(1), inset(2), mainTwin(3));
		expect(previewOf("video1")).toBeNull();
	});

	test("with another camera on its number, Start says so and nothing opens", async () => {
		await plug(other(1), inset(2), mainTwin(3));

		const started = await start();
		expect(mainOnAir).toEqual([]);
		expect(started).toMatchObject({
			success: false,
			error: "source_taken_over",
		});
		expect(await source()).toBe("video1");
	});

	test.each([
		["after a short dropout", [mainTwin(3), main(1)], "video1"],
		["back under a new number", [mainTwin(3), main(6)], "video6"],
		["with its twin under a new number", [mainTwin(8), main(1)], "video1"],
		[
			"back while another camera has its number",
			[other(1), mainTwin(3), main(6)],
			"video6",
		],
	] as const)(
		"%s it is the camera that goes on air",
		async (_how, cameras, id) => {
			await plug(inset(2), mainTwin(3));
			await plug(inset(2), ...cameras);

			expect(await start()).toMatchObject({ success: true });
			expect(mainOnAir).toEqual(["MAIN"]);
			expect(await source()).toBe(id);
			expect(previewOf(id)).toBe(id);
		},
	);

	test("while the engine is away, a preview still opens the chosen camera", async () => {
		await plugWhileEngineLists(undefined, [main(1), inset(2), mainTwin(3)]);
		expect(previewOf("video1")).toBe("video1");
	});

	test("the camera list shows the chosen one as lost beside its twin", async () => {
		const noted = bookkeeping();
		expect(await start()).toMatchObject({ success: true });
		await noted;
		await stop();
		await plug(inset(2), mainTwin(3));

		const rows = sources.getSourcesMessage().sources;
		expect(rows.find((row) => row.id === "video1")).toMatchObject({
			displayName: "MAIN",
			lost: true,
		});
		expect(rows.find((row) => row.id === "video3")).not.toHaveProperty(
			"previousIds",
		);
		expect(await start()).toMatchObject({
			success: false,
			error: "source_lost",
		});
	});

	test("a twin that takes its number is not used, nor followed to another one", async () => {
		await plug(inset(2), mainTwin(1));

		expect(previewOf("video1")).toBeNull();
		expect(await start()).toMatchObject({
			success: false,
			error: "source_taken_over",
		});
		await plug(inset(2), mainTwin(8));
		expect(await start()).toMatchObject({ success: false });
		expect(mainOnAir).toEqual([]);
		expect(await source()).toBe("video1");
	});

	test("a stream brought back after an engine failure stays off the twin", async () => {
		expect(await start()).toMatchObject({ success: true });
		await plug(inset(2), mainTwin(3));
		await engineDies();

		expect(mainOnAir).toEqual(["MAIN"]);
		expect(await source()).toBe("video1");
	});
});

test("a twin that takes the second camera's number is not used", async () => {
	await plug(main(1), inset(2), twin(3));
	await plug(main(1), twin(2));

	expect(await start()).toMatchObject(UNAVAILABLE);
	expect(sent).toEqual([]);
});

test("everything saved about a camera is still about it once its twin shows up", async () => {
	const noted = bookkeeping();
	expect(await start()).toMatchObject({ success: true });
	await noted;
	await stop();
	const config = getConfig();
	const known = config.source_stable_id;
	config.oriented_output = { camera: String(known), stable_id: known };
	await plug(main(1), inset(2), twin(3), mainTwin(4));

	const identity = (id: string) =>
		sources.resolveSelectionAnchor(id, sources.getSourcesMessage().sources);
	const file = await Bun.file(getConfigFilePath()).json();
	const id = identity("video1");
	expect(id).not.toBe(identity("video4"));
	expect(file).toMatchObject({
		source_stable_id: id,
		last_streamed_source_stable_id: id,
		oriented_output: { camera: id, stable_id: id },
		composition: { secondary_stable_id: identity("video2") },
	});
});

describe("a twin of the second camera is first plugged in during the stream", () => {
	beforeEach(async () => {
		expect(await start()).toMatchObject({ success: true });
		await plug(main(1), inset(2), twin(3));
	});

	test("live edits reach the chosen camera, also under a new number", async () => {
		expect(await save(MOVE)).toMatchObject({ success: true });
		await plug(main(1), twin(3), inset(5));
		expect(await save(MOVE)).toMatchObject({ success: true });
		expect(onAir).toEqual(["INSET", "INSET", "INSET"]);
	});

	test("a stream brought back after an engine failure has the chosen camera", async () => {
		await plug(main(1), twin(3), inset(5));
		expect(await engineDies()).toBe("recovered");
		expect(onAir).toEqual(["INSET", "INSET"]);
	});
});

test("a settings file from before CeraUI kept the USB port does not get in the way", async () => {
	for (const seen of getConfig().last_seen_devices ?? []) delete seen.usbPort;
	saveConfig();
	await plug(main(1), mainTwin(4));
	await plug(other(1), mainTwin(4));
	await plug(other(1), mainTwin(4), main(6));

	expect(await source()).toBe("video6");
});

test("without the engine's word on two cameras with one identity, neither is picked", async () => {
	// CeraUI has met both, one at a time, so its own scan knows their identity.
	await plug(mainTwin(3), inset(2));
	await plug(main(6), inset(2));
	await plug(main(1), inset(2));
	expect(await save({ source: "video1" })).toMatchObject({ success: true });
	await plugWhileEngineLists(undefined, [mainTwin(3), inset(2), main(6)]);
	const asked = engineGivesNoList();

	expect(await start()).toMatchObject({ success: false });
	expect(mainOnAir).toEqual([]);
	expect(await source()).toBe("video1");

	asked.mockRestore();
	expect(await start()).toMatchObject({ success: true });
	expect(mainOnAir).toEqual(["MAIN"]);
});

test("cameras seen since do not make CeraUI forget a twin", async () => {
	await plug(main(1), inset(2), twin(3), mainTwin(4));
	// The first two take the numbers of both chosen cameras.
	const others = Array.from({ length: 14 }, (_, i) =>
		camera(`OTHER ${i}`, `6-${i}`)(i < 2 ? i + 1 : i + 10),
	);
	await plug(...others);
	await plug(twin(3), mainTwin(4));
	expect(await source()).toBe("video1");
	expect((await saved())?.secondary_input_id).toBe("video2");

	await plug(main(6), inset(7), twin(3), mainTwin(4));
	expect(await source()).toBe("video6");
	expect((await saved())?.secondary_input_id).toBe("video7");
});

const elsewhere = {
	main: camera("MAIN", "7-1"),
	inset: camera("INSET", "7-2"),
};
const RENUMBERED = {
	main: {
		both: [inset(2), main(1), main(6)],
		after: [inset(2), main(6)],
		moved: [inset(2), elsewhere.main(8)],
	},
	second: {
		both: [main(1), inset(2), inset(6)],
		after: [main(1), inset(6)],
		moved: [main(1), elsewhere.inset(8)],
	},
};

// One refresh can still list a camera under the number it just left.
describe.each([
	["the engine lists both", 3],
	["the engine lists the old one, the system the new one", 2],
] as const)(
	"one camera under two numbers in one refresh: %s",
	(_how, listed) => {
		test.each(Object.entries(RENUMBERED))(
			"the %s camera is still followed, also to another USB port",
			async (_which, { both, after, moved }) => {
				// CeraUI has met the camera under both numbers.
				await plug(...after);
				await plug(main(1), inset(2));
				expect(await save({ source: "video1" })).toMatchObject({
					success: true,
				});
				expect(
					await save({ composition_patch: { secondary_input_id: "video2" } }),
				).toMatchObject({ success: true });
				await plugWhileEngineLists(both.slice(0, listed), after);
				await plug(...after);
				expect(await start()).toMatchObject({ success: true });
				await stop();
				await plug(...moved);

				expect(await start()).toMatchObject({ success: true });
				expect([mainOnAir, onAir]).toEqual([
					["MAIN", "MAIN"],
					["INSET", "INSET"],
				]);
			},
		);
	},
);

test("a camera moved to another USB port is still followed when its old row is listed once more", async () => {
	const cameras = [elsewhere.main(8), elsewhere.inset(9)];
	await plugWhileEngineLists([main(1), inset(2), ...cameras], cameras);
	await plug(...cameras);

	expect(await start()).toMatchObject({ success: true });
	expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
});

describe("a running stream lost its second camera and its twin is there", () => {
	beforeEach(async () => {
		expect(await start()).toMatchObject({ success: true });
		await plug(main(1), inset(2), twin(3));
		await plug(main(1), twin(3));
	});

	test("a live edit is refused", async () => {
		expect(await save(MOVE)).toMatchObject({ success: false });
		expect(onAir).toEqual(["INSET"]);
	});

	test("after an engine failure the main camera runs alone, and the operator is told", async () => {
		expect(await engineDies()).toBe("recovered");
		expect(onAir).toEqual(["INSET", undefined]);
		mainIsLive();
		expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);
	});

	for (const [what, again] of [
		["CeraUI restarts", async () => pinLaunchedAudio(undefined)],
		[
			"the engine fails once more",
			async () => expect(await engineDies()).toBe("recovered"),
		],
	] as const)
		test(`and is told again when ${what}`, async () => {
			expect(await engineDies()).toBe("recovered");
			mainIsLive();
			noteCaptureStatus(undefined, false);
			expect([...shown.keys()]).toEqual([]);
			await again();
			await plug(main(1), twin(3));
			mainIsLive();
			mainIsLive();
			expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);
		});
});

for (const [when, between] of [
	["", () => undefined],
	[", also after a restart of CeraUI", () => pinLaunchedAudio(undefined)],
] as const)
	test(`a second camera saved while the main one runs alone is not lost${when}`, async () => {
		const composition = await saved();
		await save({ composition: null });
		expect(await start()).toMatchObject({ success: true });
		expect(onAir).toEqual([undefined]);
		expect(await save({ composition })).toMatchObject({ success: true });
		expect(await saved()).toMatchObject({ secondary_input_id: "video2" });
		mainIsLive();
		between();
		for (const cameras of [[main(1)], [main(1), inset(2)]]) {
			await plug(...cameras);
			mainIsLive();
			mainIsLive();
			expect([...shown.keys()]).toEqual([]);
		}
	});

for (const [when, between] of [
	["", () => undefined],
	[", also after a restart of CeraUI", () => pinLaunchedAudio(undefined)],
] as const)
	test(`a missing second camera that another one has replaced is not lost when it is saved again${when}`, async () => {
		const composition = await saved();
		expect(await start()).toMatchObject({ success: true });
		await plug(main(1), other(3));
		expect(await engineDies()).toBe("recovered");
		mainIsLive();
		expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);

		expect(
			await save({
				composition_patch: { secondary_input_id: "video3" },
				apply_now: true,
			}),
		).toMatchObject({ success: true, configChange: { result: "applied" } });
		mainIsLive("video1", "video3");
		expect([...shown.keys()]).toEqual([]);
		await plug(main(1), inset(2), other(3));
		expect(await save({ composition })).toMatchObject({ success: true });
		between();
		for (const cameras of [[main(1), other(3)], plugged]) {
			await plug(...cameras);
			mainIsLive("video1", "video3");
			expect([...shown.keys()]).toEqual([]);
		}
	});

test("a second camera is still missing when another one is on air on the number it just had", async () => {
	expect(await start()).toMatchObject({ success: true });
	await plug(main(1), other(3));
	expect(await engineDies()).toBe("recovered");
	mainIsLive("video1", "video3");
	expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);

	await plug(main(1));
	mainIsLive();
	await plug(main(1), inset(3));
	// Pulled again, and the other one is back before the next list.
	mainIsLive("video1", "video3");
	await plug(main(1), other(3));
	mainIsLive("video1", "video3");
	expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);

	noteCaptureStatus(undefined, false);
	expect(await engineDies()).toBe("recovered");
	mainIsLive("video1", "video3");
	expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);
});

test("a stream nobody tapped does not decide which camera an older layout means", async () => {
	expect(await start()).toMatchObject({ success: true });
	delete getConfig().composition?.secondary_stable_id;
	saveConfig();
	await plug(main(1), other(2));
	const noted = bookkeeping();

	expect(await switchProfile()).toBe("applied");
	await noted;
	expect(await saved()).not.toHaveProperty("secondary_stable_id");
});

test("a layout saved by an older CeraUI follows its camera once a stream has shown it", async () => {
	delete getConfig().composition?.secondary_stable_id;
	saveConfig();
	const noted = bookkeeping();

	expect(await start()).toMatchObject({ success: true });
	await noted;
	await plug(main(1), other(2), inset(5));
	expect(await save(MOVE)).toMatchObject({ success: true });
	await stop();
	expect(await start()).toMatchObject({ success: true });
	expect(onAir).toEqual(["INSET", "INSET", "INSET"]);
});

/** The numbers the engine was asked to open as the main camera. */
const opened = () => stream.peer.starts().map(({ params }) => params?.input_id);
const hdmi = (number: number) =>
	engineDevice(
		`video${number}`,
		"hdmi",
		OSMO_MODES,
		"HDMI Input",
		"port:platform:fdee0000.hdmi-controller",
	);
const pocket = camera("Osmo Pocket 3", "5-6", "LEFT");
const otherPocket = camera("Osmo Pocket 3", "5-7", "RIGHT");
/** Some models report one serial for every unit. */
const pocketTwin = camera("Osmo Pocket 3", "5-8", "LEFT");

// CeraUI's own scan sees a number and a name, and can be ahead of the engine.
describe("something else has the main camera's old number and the engine has not said so", () => {
	const INHERITORS = {
		"an HDMI input": hdmi,
		"a camera of the same model": otherPocket,
		"a camera of another model": other,
	};
	const BEFORE: Record<
		string,
		(inheritor: typeof hdmi) => typeof plugged | undefined
	> = {
		"the engine was away": () => undefined,
		"the engine listed nothing yet": () => [],
		"the engine listed the chosen one first": () => [pocket(6)],
		"the engine listed the other one first": (inheritor) => [inheritor(1)],
	};
	beforeEach(async () => {
		await save({ composition: null });
		await plug(pocket(1));
		expect(await save({ source: "video1" })).toMatchObject({ success: true });
	});

	describe.each(Object.entries(INHERITORS))("%s", (_who, inheritor) => {
		test.each(Object.entries(BEFORE))(
			"a tapped Start opens the chosen one under its new number: %s",
			async (_when, listed) => {
				await plugWhileEngineLists(listed(inheritor), [
					inheritor(1),
					pocket(6),
				]);

				expect(await start()).toMatchObject({ success: true });
				expect(opened()).toEqual(["video6"]);
			},
		);

		test("a tapped Start is refused while the chosen one is away", async () => {
			await plugWhileEngineLists(undefined, [inheritor(1)]);

			expect(await start()).toMatchObject({ success: false });
			expect(opened()).toEqual([]);
			expect(await source()).toBe("video1");
		});

		test("a tapped Start is refused when that happens before the launch and the engine lists neither", async () => {
			const prepared = await preparation.prepareSrtlaIpAddresses("");
			spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementationOnce(
				async () => {
					await plugWhileEngineLists([], [inheritor(1)]);
					return prepared;
				},
			);
			spyOn(capabilities, "defaultFetchEngineDevices").mockResolvedValue({
				devices: [],
			} as never);
			spyOn(Bun, "sleep").mockResolvedValue(undefined);

			expect(await start()).toMatchObject({
				success: false,
				failure: { class: "capture_source_unavailable" },
			});
			expect(opened()).toEqual([]);
		});

		test("a tapped Start is refused when that happens before the launch", async () => {
			const prepared = await preparation.prepareSrtlaIpAddresses("");
			spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementationOnce(
				async () => {
					await plugWhileEngineLists(undefined, [inheritor(1)]);
					return prepared;
				},
			);

			expect(await start()).toMatchObject({
				success: false,
				failure: { class: "capture_source_unavailable" },
			});
			expect(opened()).toEqual([]);
		});
	});

	test("nothing is sent while the engine does not say which camera it is, and CeraUI asks again", async () => {
		await plugWhileEngineLists(undefined, [otherPocket(1), pocket(6)]);
		const asked = engineGivesNoList();
		// At the tap and at the launch. Then the retry asks.
		asked.mockRejectedValueOnce(new Error("no answer"));
		asked.mockRejectedValueOnce(new Error("no answer"));
		asked.mockResolvedValue({ devices: plugged } as never);
		const retry = { ...DEFAULT_START_RETRY_POLICY, baseDelayMs: 1 };
		Object.assign(streamSessionProductionDeps, { retryPolicy: retry });

		try {
			expect(await start()).toMatchObject({ success: true });
		} finally {
			Object.assign(streamSessionProductionDeps, { retryPolicy: undefined });
		}
		expect(asked).toHaveBeenCalledTimes(3);
		expect(opened()).toEqual(["video6"]);
	});

	describe.each([
		{
			what: "its twin",
			chosen: pocket,
			inheritor: pocketTwin,
			// Both plugged in once, so CeraUI knows that there are two.
			before: () => plug(pocket(1), pocketTwin(2)),
		},
		{
			what: "another capture stick after a restart of CeraUI",
			chosen: camera("HDMI to U3 capture", "5-6", "LEFT"),
			inheritor: camera("HDMI to U3 capture", "5-7", "RIGHT"),
			before: ceraUiRestarts,
		},
	])(
		"$what of the same model, and the engine does not answer the first question",
		({ chosen, inheritor, before }) => {
			beforeEach(async () => {
				await plug(chosen(1));
				expect(await save({ source: "video1" })).toMatchObject({
					success: true,
				});
				await before();
			});
			const engineMissesOne = () =>
				spyOn(capabilities, "defaultFetchEngineDevices").mockRejectedValueOnce(
					new Error("no answer"),
				);

			test("a tapped Start opens the chosen one", async () => {
				await plugWhileEngineLists(undefined, [inheritor(1), chosen(3)]);
				engineMissesOne();

				expect(await start()).toMatchObject({ success: true });
				expect(opened()).toEqual(["video3"]);
			});

			test("a tapped Start is refused while the chosen one is away", async () => {
				await plugWhileEngineLists(undefined, [inheritor(1)]);
				engineMissesOne();

				expect(await start()).toMatchObject({ success: false });
				expect(opened()).toEqual([]);
				expect(await source()).toBe("video1");
			});

			test("a preview opens the chosen one", async () => {
				await plugWhileEngineLists(undefined, [inheritor(1), chosen(3)]);
				engineMissesOne();
				spyOn(Bun, "sleep").mockResolvedValue(undefined);

				expect(await previewOf("video1")).toBe("video3");
			});

			test("a preview opens nothing while the engine does not say where the chosen one is", async () => {
				await plugWhileEngineLists(undefined, [inheritor(1), chosen(3)]);
				spyOn(Bun, "sleep").mockResolvedValue(undefined);
				const asked = engineGivesNoList();
				expect(await previewOf("video1")).toBeNull();
				asked.mockResolvedValue({ devices: [] } as never);
				expect(await previewOf("video1")).toBeNull();
			});
		},
	);

	test("a preview asks nothing while the chosen one has its own number", async () => {
		await plugWhileEngineLists(undefined, [pocket(1)]);
		const asked = engineGivesNoList();

		expect(previewOf("video1")).toBe("video1");
		expect(asked).not.toHaveBeenCalled();
	});

	test("the chosen one goes on air when it has its own number", async () => {
		await plugWhileEngineLists(undefined, [pocket(1)]);

		expect(await start()).toMatchObject({ success: true });
		expect(opened()).toEqual(["video1"]);
	});

	test("a twin the engine lists first does not become the chosen one", async () => {
		await plugWhileEngineLists([pocketTwin(3)], [pocketTwin(3), pocket(1)]);

		expect(previewOf("video1")).toBe("video1");
		expect(await source()).toBe("video1");
		expect(await start()).toMatchObject({ success: true });
		expect(opened()).toEqual(["video1"]);
		await stop();
		await plug(pocketTwin(3), pocket(1));
		expect(await start()).toMatchObject({ success: true });
		expect(opened()).toEqual(["video1", "video1"]);
	});
});

// A camera that was just closed or plugged in again is in CeraUI's scan before it is
// in the engine's list.
describe("the engine lists the chosen camera a moment later", () => {
	const lists = (...answers: (typeof plugged)[]) => {
		const asked = spyOn(capabilities, "defaultFetchEngineDevices");
		for (const devices of answers)
			asked.mockResolvedValueOnce({ devices } as never);
		return asked;
	};
	/** The time between two questions, which the tests do not wait for. */
	let pauses: { mock: { calls: unknown[][] } };
	beforeEach(async () => {
		await save({ composition: null });
		await plug(pocket(6));
		await plug(pocket(1));
		expect(await save({ source: "video1" })).toMatchObject({ success: true });
		pauses = spyOn(Bun, "sleep").mockResolvedValue(undefined);
	});

	test.each([
		["under its number", 1],
		["under a number it had before", 6],
		["under a new number", 3],
	])("a tapped Start opens it %s", async (_where, number) => {
		await plugWhileEngineLists([], [pocket(number)]);
		lists([], []);

		expect(await start()).toMatchObject({ success: true });
		expect(opened()).toEqual([`video${number}`]);
	});

	test("a tapped Start opens it under a new number while another one has the old one", async () => {
		const early = [otherPocket(1)];
		await plugWhileEngineLists(early, [otherPocket(1), pocket(3)]);
		lists(early, early);

		expect(await start()).toMatchObject({ success: true });
		expect(opened()).toEqual(["video3"]);
	});

	test("an automatic start opens it", async () => {
		await plugWhileEngineLists([], [pocket(1)]);
		lists([], []);

		await autoStartStream();
		expect(opened()).toEqual(["video1"]);
	});

	test.each([
		["a resolution", { resolution: "720p" }],
		["another camera", { source: "video4" }],
	] as const)(
		"%s saved meanwhile is for the next Start",
		async (_what, choice) => {
			await save({ resolution: "1080p" });
			await plugWhileEngineLists([other(4)], [pocket(1), other(4)]);
			lists([other(4)], [other(4)]);
			spyOn(Bun, "sleep").mockImplementationOnce(async () => {
				expect(await save(choice)).toMatchObject({ success: true });
			});

			expect(await start()).toMatchObject({ success: true });
			expect(opened()).toEqual(["video1"]);
			expect(stream.peer.starts()[0]?.params?.resolution).toBe("1920x1080");
			expect(getConfig()).toMatchObject(choice);
		},
	);

	/** What the page sends with a Start: the settings it has. */
	const fromPage = () => {
		const { max_br, srt_latency, bitrate_overlay } = getConfig();
		const { srtla_addr, srtla_port, srt_streamid } = getConfig();
		return {
			...{ max_br, srt_latency, bitrate_overlay },
			...{ srtla_addr, srtla_port, srt_streamid },
		};
	};
	describe.each([
		["a Start from the page", fromPage],
		["a Start that names no settings", () => ({})],
	])("%s leaves for the next one", (_how, input) => {
		test.each([
			["a receiver", { srtla_addr: "127.0.0.2", srtla_port: 6000 }],
			["a stream ID", { srt_streamid: "another-stream" }],
			["the bitrate overlay", { bitrate_overlay: true }],
			["the bitrate limit", { max_br: 4000 }],
			["the latency", { srt_latency: 3000 }],
		])("%s saved meanwhile", async (_what, choice) => {
			await plugWhileEngineLists([], [pocket(1)]);
			lists([], []);
			spyOn(Bun, "sleep").mockImplementationOnce(async () => {
				expect(await save(choice)).toMatchObject({ success: true });
			});
			const receiver = spyOn(srtla, "resolveSrtla");

			expect(
				await call(streamingStartProcedure, input(), context()),
			).toMatchObject({ success: true });
			expect(receiver.mock.lastCall?.[0]).toBe("127.0.0.1");
			expect(getConfig()).toMatchObject(choice);
			expect(await Bun.file(getConfigFilePath()).json()).toMatchObject(choice);
		});
	});

	test("a tapped Start is refused when that does not happen, and nothing opens", async () => {
		await plugWhileEngineLists([], [otherPocket(1)]);
		const asked = spyOn(
			capabilities,
			"defaultFetchEngineDevices",
		).mockResolvedValue({ devices: [] } as never);

		expect(await start()).toMatchObject({ success: false });
		expect(opened()).toEqual([]);
		expect(asked.mock.calls.length).toBeLessThan(20);
	});

	test.each([
		["it is not plugged in", () => []],
		["another one is there", () => [otherPocket(1)]],
	])("a tapped Start does not wait when %s", async (_what, cameras) => {
		await plugWhileEngineLists([], cameras());

		expect(await start()).toMatchObject({ success: false });
		expect(opened()).toEqual([]);
		expect(pauses.mock.calls).toEqual([]);
	});

	test("a tapped Start opens it also when CeraUI's own scan has another name for it", async () => {
		const scanned = camera("Osmo Pocket 3: Osmo Pocket 3", "5-6", "LEFT");
		await plugWhileEngineLists([], [scanned(1)]);
		lists([], []);

		expect(await start()).toMatchObject({ success: true });
		expect(opened()).toEqual(["video1"]);
	});

	test("a tapped Start does not wait for the second device of the chosen camera, which the engine never lists", async () => {
		await plugWhileEngineLists([], [pocket(3), pocket(4)]);
		lists([pocket(3)]);

		expect(await start()).toMatchObject({ success: true });
		expect(opened()).toEqual(["video3"]);
		expect(pauses.mock.calls).toEqual([]);
	});

	test("a tapped Start does not wait for a device that the engine never lists", async () => {
		await plugWhileEngineLists([], [camera("video decoder", "none")(9)]);
		lists([]);

		expect(await start()).toMatchObject({ success: false });
		expect(pauses.mock.calls).toEqual([]);
	});
});

test("a stream that restarts for a new profile has the second camera that the engine does not list yet after it was closed", async () => {
	expect(await start()).toMatchObject({ success: true });
	spyOn(capabilities, "defaultFetchEngineDevices").mockResolvedValueOnce({
		devices: [main(1)],
	} as never);

	expect(await switchProfile()).toBe("applied");
	expect(onAir).toEqual(["INSET", "INSET"]);
	mainIsLive();
	expect([...shown.values()]).toEqual([]);
});

test("a tapped Start has the second camera that the engine lists a moment later under another number", async () => {
	await plug(main(1), inset(5));
	await plug(main(1), inset(2));
	await plugWhileEngineLists([main(1)], [main(1), inset(5)]);
	spyOn(Bun, "sleep").mockResolvedValue(undefined);
	const asked = spyOn(capabilities, "defaultFetchEngineDevices");
	const early = { devices: [main(1)] } as never;
	asked.mockResolvedValueOnce(early).mockResolvedValueOnce(early);

	expect(await start()).toMatchObject({ success: true });
	expect(onAir).toEqual(["INSET"]);
});

test("a tapped Start asks the engine about the second camera too", async () => {
	await plugWhileEngineLists([main(1)], [main(1), hdmi(2), inset(5)]);

	expect(await start()).toMatchObject({ success: true });
	expect(onAir).toEqual(["INSET"]);
});

// The engine opens a camera through libuvc without its number. When it closes the
// cameras of a stream, each gets the first number that is free.
describe("the cameras get other numbers when a stream ends, and CeraUI has not seen it", () => {
	const TRADED = () => [inset(1), main(2)];
	/** The engine lists these before what is plugged in, one list for each question. */
	const lists = (...answers: (typeof plugged)[]) => {
		const asked = spyOn(capabilities, "defaultFetchEngineDevices");
		for (const devices of answers)
			asked.mockResolvedValueOnce({ devices } as never);
		return asked;
	};
	const streamEnds = async () => {
		expect(await start()).toMatchObject({ success: true });
		await stop();
		[mainOnAir, onAir] = [[], []];
	};
	let pauses: { mock: { calls: unknown[][] } };
	beforeEach(() => {
		pauses = spyOn(Bun, "sleep").mockResolvedValue(undefined);
	});

	test.each([
		["the two trade numbers", TRADED],
		["another one gets the main one's", () => [other(1), inset(2), main(6)]],
		["another one gets the second one's", () => [main(1), other(2), inset(5)]],
	])("%s: a tapped Start opens the chosen ones", async (_what, cameras) => {
		await streamEnds();
		plugged = cameras();

		expect(await start()).toMatchObject({ success: true });
		expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
	});

	test("a list from during the stream does not say where they are now", async () => {
		expect(await start()).toMatchObject({ success: true });
		await plug(main(1), inset(2));
		await stop();
		[mainOnAir, onAir] = [[], []];
		plugged = TRADED();

		expect(await start()).toMatchObject({ success: true });
		expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
	});

	test("nor does one that was asked for during the stream and comes after it", async () => {
		expect(await start()).toMatchObject({ success: true });
		const answer = Promise.withResolvers<never>();
		const refreshing = sources.refreshEngineDeviceCache({
			fetchEngineDevices: () => answer.promise,
		});
		await stop();
		[mainOnAir, onAir] = [[], []];
		answer.resolve({ devices: [main(1), inset(2)] } as never);
		await refreshing;
		plugged = TRADED();

		expect(await start()).toMatchObject({ success: true });
		expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
	});

	test("a Start that is tried again after its cameras were opened looks for them again", async () => {
		const retry = { ...DEFAULT_START_RETRY_POLICY, baseDelayMs: 1 };
		Object.assign(streamSessionProductionDeps, { retryPolicy: retry });
		interrupt = () => {
			plugged = TRADED();
		};

		try {
			expect(await start()).toMatchObject({ success: true });
		} finally {
			Object.assign(streamSessionProductionDeps, { retryPolicy: undefined });
		}
		expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
	});

	test("a tapped Start waits for the one that is back last", async () => {
		await streamEnds();
		await plug(inset(1));
		plugged = TRADED();
		lists([inset(1)], [inset(1)]);

		expect(await start()).toMatchObject({ success: true });
		expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
	});

	test("also when CeraUI's own scan takes the other one for it, as both are one model", async () => {
		await save({ composition: null });
		await plug(pocket(1), otherPocket(2));
		await save({ source: "video1" });
		await save({ composition: LAYOUT });
		await streamEnds();
		await plugWhileEngineLists([], [otherPocket(1)]);
		plugged = [otherPocket(1), pocket(2)];
		lists([otherPocket(1)], [otherPocket(1)]);

		expect(await start()).toMatchObject({ success: true });
		expect(stream.peer.starts().at(-1)?.params).toMatchObject({
			input_id: "video2",
			composition: { secondary_input_id: "video1" },
		});
	});

	test("only the first Start waits for one that does not come back", async () => {
		await streamEnds();
		await plug(inset(1));

		expect(await start()).toMatchObject({ success: false });
		expect(pauses.mock.calls.length).toBeGreaterThan(0);
		const waited = pauses.mock.calls.length;
		expect(await start()).toMatchObject({ success: false });
		expect(pauses.mock.calls.length).toBe(waited);
		expect(mainOnAir).toEqual([]);
	});

	test("no Start waits for one that was pulled during the stream", async () => {
		expect(await start()).toMatchObject({ success: true });
		await plug(main(1));
		await stop();

		expect(await start()).toMatchObject({ success: false });
		expect(pauses.mock.calls).toEqual([]);
	});

	test("a tapped Start asks once, and not at all when the engine has listed them since", async () => {
		await streamEnds();
		const asked = lists();
		expect(await start()).toMatchObject({ success: true });
		expect(asked).toHaveBeenCalledTimes(1);

		await stop();
		await plug(main(1), inset(2));
		asked.mockClear();
		expect(await start()).toMatchObject({ success: true });
		expect(asked).not.toHaveBeenCalled();
	});

	describe("because the engine failed: the stream that is brought back", () => {
		const both = [
			["MAIN", "MAIN"],
			["INSET", "INSET"],
		];
		beforeEach(async () => {
			expect(await start()).toMatchObject({ success: true });
			plugged = TRADED();
		});

		test.each([
			["nothing", () => []],
			["only the second one", () => [inset(1)]],
			["only the main one", () => [main(2)]],
		])("has both when the engine lists %s at first", async (_what, early) => {
			lists(early(), early());

			expect(await engineDies()).toBe("recovered");
			expect([mainOnAir, onAir]).toEqual(both);
		});

		test("has its main one when the engine lists only another one with its number at first", async () => {
			plugged = [other(1), inset(2), main(6)];
			lists([other(1), inset(2)], [other(1), inset(2)]);

			expect(await engineDies()).toBe("recovered");
			expect([mainOnAir, onAir]).toEqual(both);
		});

		test("has both when the engine does not answer at first", async () => {
			lists()
				.mockRejectedValueOnce(new Error("no answer"))
				.mockRejectedValueOnce(new Error("no answer"));

			expect(await engineDies()).toBe("recovered");
			expect([mainOnAir, onAir]).toEqual(both);
		});

		// The reconnect takes in the engine's list before the stream is restored.
		test.each([
			["nothing", TRADED, () => []],
			["only the second one", TRADED, () => [inset(1)]],
			["only the main one", TRADED, () => [main(2)]],
			[
				"another one with the main one's number",
				() => [other(1), inset(2), main(6)],
				() => [other(1), inset(2)],
			],
		])(
			"has both when CeraUI's reconnect was told of %s",
			async (_what, cameras, early) => {
				plugged = cameras();
				lists(early(), early());
				const reconnect = async () =>
					void (await sources.refreshEngineDeviceCache({
						fetchEngineDevices: async () => ({ devices: early() }) as never,
					}));

				expect(await engineDies(reconnect)).toBe("recovered");
				expect([mainOnAir, onAir]).toEqual(both);
			},
		);

		test("has both when CeraUI has started again as well", async () => {
			lists([], []);

			expect(await engineDies(ceraUiRestarts)).toBe("recovered");
			expect([mainOnAir, onAir]).toEqual(both);
		});

		test("goes on without one that does not come back, and does not wait for it again", async () => {
			plugged = [other(1), inset(2)];
			const asked = lists();

			expect(await engineDies()).toBe("recovered");
			expect(mainOnAir).toEqual(["MAIN", "OTHER"]);
			expect(pauses.mock.calls.length).toBeGreaterThan(0);
			expect(asked.mock.calls.length).toBeLessThan(20);
			const waited = pauses.mock.calls.length;
			expect(await engineDies()).toBe("recovered");
			expect(pauses.mock.calls.length).toBe(waited);
		});

		test("does not wait for one that was pulled during the stream", async () => {
			await plug(other(1), inset(2));

			expect(await engineDies()).toBe("recovered");
			expect(mainOnAir).toEqual(["MAIN", "OTHER"]);
			expect(pauses.mock.calls).toEqual([]);
		});

		test("goes on after 2 s, also when the engine is slow to answer", async () => {
			plugged = [other(1), inset(2)];
			const now = performance.now.bind(performance);
			let slow = 0;
			spyOn(performance, "now").mockImplementation(() => now() + slow);
			const asked = lists().mockImplementation(async () => {
				slow += 900;
				return { devices: plugged } as never;
			});

			expect(await engineDies()).toBe("recovered");
			expect(mainOnAir).toEqual(["MAIN", "OTHER"]);
			expect(asked.mock.calls.length).toBeLessThan(5);
		});

		test("goes on after 2 s when the engine never answers, and a late answer changes nothing", async () => {
			const answer = Promise.withResolvers<never>();
			const asked = lists().mockImplementationOnce(() => answer.promise);
			const now = performance.now.bind(performance);
			let passed = 0;
			spyOn(performance, "now").mockImplementation(() => now() + passed);
			const schedule = globalThis.setTimeout;
			using _timers = spyOn(globalThis, "setTimeout").mockImplementation(((
				run: () => void,
				ms = 0,
			) => {
				if (ms <= 1500 || ms > 2000) return schedule(run, ms);
				return schedule(() => {
					passed += ms;
					run();
				}, 0);
			}) as typeof setTimeout);

			expect(await engineDies()).toBe("recovered");
			expect(mainOnAir).toHaveLength(2);
			expect(asked).toHaveBeenCalledTimes(1);
			await stop();
			answer.reject(new Error("no answer"));
			await Bun.sleep(0);
			expect(getStreamSessionSnapshot().state).toBe("idle");
		});

		test("does not start when the operator taps Stop while it waits", async () => {
			lists([], []);
			let stopping: unknown;
			spyOn(Bun, "sleep").mockImplementationOnce(async () => {
				stopping = stop();
			});

			expect(await engineDies()).toBe("blocked");
			expect(await stopping).toMatchObject({ success: true });
			expect(mainOnAir).toEqual(["MAIN"]);
		});
	});
});

/** As cerastream #421 lists a camera whose number is another one's name already. */
const named = (row: ReturnType<typeof main>) => ({
	...row,
	input_id: String(row.stable_id),
});

// CeraUI looks again shortly after a camera has its node back, and the engine takes it
// back a moment later. Until then a camera it has just closed is missing from the list of
// cerastream v2026.12.0. From cerastream #421 on it is listed under the number it had, and
// another camera on that number by its identity.
describe("CeraUI's last list is from just before the engine had its cameras back", () => {
	const PLACES = [
		{
			what: "another one has the main one's number",
			held: () => [main(1), named(other(1)), inset(2)],
			missing: () => [other(1), inset(2)],
			now: () => [other(1), inset(2), main(4)],
		},
		{
			what: "another one has the second one's number",
			held: () => [main(1), inset(2), named(other(2))],
			missing: () => [main(1), other(2)],
			now: () => [main(1), other(2), inset(4)],
		},
		{
			what: "the two have traded numbers",
			held: () => [main(1), inset(2)],
			missing: () => [],
			now: () => [inset(1), main(2)],
		},
		{
			what: "the main one has a new number and nobody has the old one",
			held: () => [main(1), inset(2)],
			missing: () => [inset(2)],
			now: () => [inset(2), main(4)],
		},
	];
	const [TAKEN] = PLACES as [(typeof PLACES)[number]];
	const ENGINES = [
		["cerastream v2026.12.0", "missing"],
		["cerastream #421", "held"],
	] as const;
	const both = [["MAIN"], ["INSET"]];
	const streamEnds = async () => {
		expect(await start()).toMatchObject({ success: true });
		await stop();
		[mainOnAir, onAir] = [[], []];
	};
	let pauses: { mock: { calls: unknown[][] } };
	beforeEach(() => {
		pauses = spyOn(Bun, "sleep").mockResolvedValue(undefined);
	});

	describe.each(ENGINES)("%s", (_engine, listed) => {
		test.each(PLACES)("after a Stop, $what", async (place) => {
			await streamEnds();
			await plugWhileEngineLists(place[listed](), place.now());

			expect(await start()).toMatchObject({ success: true });
			expect([mainOnAir, onAir]).toEqual(both);
		});

		test.each(PLACES)("after a preview, $what", async (place) => {
			await plugWhileEngineLists(place[listed](), place.now());

			expect(await start()).toMatchObject({ success: true });
			expect([mainOnAir, onAir]).toEqual(both);
		});

		test.each(PLACES)("a Start waits for the engine, $what", async (place) => {
			await streamEnds();
			await plugWhileEngineLists(place[listed](), place.now());
			spyOn(capabilities, "defaultFetchEngineDevices")
				.mockResolvedValueOnce({ devices: place[listed]() } as never)
				.mockResolvedValueOnce({ devices: place[listed]() } as never);

			expect(await start()).toMatchObject({ success: true });
			expect([mainOnAir, onAir]).toEqual(both);
			expect(pauses.mock.calls).toHaveLength(2);
		});
	});

	test.each(PLACES)("a preview opens the chosen one, $what", async (place) => {
		await plugWhileEngineLists(place.held(), place.now());

		const id = String(await previewOf("video1"));
		expect(nameOf(id)).toBe("MAIN");
	});

	test("a preview waits for the engine", async () => {
		await plugWhileEngineLists(TAKEN.held(), TAKEN.now());
		spyOn(capabilities, "defaultFetchEngineDevices")
			.mockResolvedValueOnce({ devices: TAKEN.held() } as never)
			.mockResolvedValueOnce({ devices: TAKEN.held() } as never);

		expect(await previewOf("video1")).toBe("video4");
		expect(pauses.mock.calls).toHaveLength(2);
	});

	test("a preview opens nothing when the engine's list stays the same for 2 s", async () => {
		await plugWhileEngineLists(TAKEN.held(), TAKEN.now());
		const asked = spyOn(
			capabilities,
			"defaultFetchEngineDevices",
		).mockResolvedValue({ devices: TAKEN.held() } as never);

		expect(await previewOf("video1")).toBeNull();
		expect(asked.mock.calls.length).toBeLessThan(15);
	});

	test("a preview still knows its camera when CeraUI saves the new number meanwhile", async () => {
		await plugWhileEngineLists(TAKEN.held(), TAKEN.now());
		spyOn(capabilities, "defaultFetchEngineDevices").mockImplementationOnce(
			async () => {
				await sources.refreshEngineDeviceCache();
				sources.broadcastSources();
				return { devices: TAKEN.held() } as never;
			},
		);

		expect(await previewOf("video1")).toBe("video4");
		expect(await source()).toBe("video4");
	});

	test("a preview and a Start at the same moment both open the chosen one", async () => {
		await plugWhileEngineLists(TAKEN.held(), TAKEN.now());
		// The pause between two questions is what keeps them from overtaking each other.
		spyOn(Bun, "sleep").mockRestore();

		const [preview, started] = await Promise.all([
			previewOf("video1"),
			start(),
		]);
		expect(preview).toBe("video4");
		expect(started).toMatchObject({ success: true });
		expect([mainOnAir, onAir]).toEqual(both);
	});

	test("a preview asks nothing while nobody else has the number", async () => {
		await plugWhileEngineLists(TAKEN.held(), TAKEN.held());
		kernelHas([inset(2)], [main(1)]);
		const asked = spyOn(capabilities, "defaultFetchEngineDevices");

		expect(previewOf("video1")).toBe("video1");
		expect(asked).not.toHaveBeenCalled();
	});

	/** The engine has the chosen ones open or has just closed them, so Linux has no number. */
	const engineHolds = async () => {
		await plugWhileEngineLists(TAKEN.held(), TAKEN.held());
		kernelHas([other(1)], [main(1), inset(2)]);
	};

	test("a Start asks nothing while the engine has the camera open for a preview", async () => {
		await engineHolds();
		kernelHas([], [main(1), inset(2)]);
		const asked = spyOn(capabilities, "defaultFetchEngineDevices");

		expect(await start()).toMatchObject({ success: true });
		expect([mainOnAir, onAir]).toEqual(both);
		expect(asked).not.toHaveBeenCalled();
	});

	test("a Start asks once at the tap and once at the launch while another one has the number of the open camera", async () => {
		await engineHolds();
		const asked = spyOn(
			capabilities,
			"defaultFetchEngineDevices",
		).mockResolvedValue({ devices: TAKEN.held() } as never);

		expect(await start()).toMatchObject({ success: true });
		expect([mainOnAir, onAir]).toEqual(both);
		expect(asked).toHaveBeenCalledTimes(2);
	});

	test("a Start does not open the one that has its number when the chosen one is pulled", async () => {
		await engineHolds();
		plugged = TAKEN.missing();
		kernelHas(plugged);

		expect(await start()).toMatchObject({
			success: false,
			error: "source_taken_over",
		});
		expect(stream.peer.starts()).toEqual([]);
	});

	test("a Start goes by the engine's list when that stays the same for 2 s", async () => {
		await engineHolds();
		kernelHas(TAKEN.now());
		const asked = spyOn(
			capabilities,
			"defaultFetchEngineDevices",
		).mockResolvedValue({ devices: TAKEN.held() } as never);

		expect(await start()).toMatchObject({ success: true });
		expect([mainOnAir, onAir]).toEqual(both);
		expect(asked.mock.calls.length).toBeLessThan(30);
	});

	test("a Start asks nothing because of the other input of a USB device", async () => {
		const input = { ...main(5), stable_id: "usb:2ca3:0023:MAIN-IR" };
		await plugWhileEngineLists([main(1), inset(2), input], [inset(2), input]);
		kernelHas([inset(2), input], [main(1)]);
		plugged = [main(1), inset(2), input];
		const asked = spyOn(capabilities, "defaultFetchEngineDevices");

		expect(await start()).toMatchObject({ success: true });
		expect([mainOnAir, onAir]).toEqual(both);
		expect(asked).not.toHaveBeenCalled();
	});

	test("nothing is sent when the engine does not say where the camera is", async () => {
		await plugWhileEngineLists(TAKEN.held(), TAKEN.now());
		engineGivesNoList();
		const retry = { ...DEFAULT_START_RETRY_POLICY, maxAttempts: 1 };
		Object.assign(streamSessionProductionDeps, { retryPolicy: retry });

		try {
			expect(await start()).toMatchObject({
				success: false,
				failure: { class: "engine_unavailable" },
			});
		} finally {
			Object.assign(streamSessionProductionDeps, { retryPolicy: undefined });
		}
		expect(stream.peer.starts()).toEqual([]);
	});

	describe("the engine has them back between the launch's look and its Start", () => {
		beforeEach(() => {
			const retryPolicy = { ...DEFAULT_START_RETRY_POLICY, baseDelayMs: 1 };
			Object.assign(streamSessionProductionDeps, { retryPolicy });
		});
		afterEach(() => {
			Object.assign(streamSessionProductionDeps, { retryPolicy: undefined });
		});
		const changesAtLaunch = (place: (typeof PLACES)[number]) =>
			spyOn(bindMapSpawn, "resolveBindMapArgs").mockImplementationOnce(
				async () => {
					plugged = place.now();
					kernelHas(plugged);
					return [];
				},
			);

		test.each(PLACES)("a tapped Start looks again, $what", async (place) => {
			await plugWhileEngineLists(place.held(), place.held());
			kernelHas([], [main(1), inset(2)]);
			changesAtLaunch(place);

			expect(await start()).toMatchObject({ success: true });
			expect([mainOnAir, onAir]).toEqual(both);
		});

		test.each([
			["restored after an engine failure", engineDies, "recovered"],
			["restarted for a new profile", switchProfile, "applied"],
		] as const)("a stream %s looks again", async (_why, relaunch, done) => {
			expect(await start()).toMatchObject({ success: true });
			await engineHolds();
			changesAtLaunch(TAKEN);

			expect(await relaunch()).toBe(done);
			expect([mainOnAir, onAir]).toEqual([
				["MAIN", "MAIN"],
				["INSET", "INSET"],
			]);
		});
	});
});

// The engine opens a camera without its number, and the kernel gives that number to the
// next camera plugged in. cerastream v2026.12.0 then lists the new one and not the one it
// has open. From #421 on it lists both while it has the camera open, and for 3 s after.
describe("another camera gets a chosen one's number, and that one has none", () => {
	const PLACES = [
		{
			which: "the main one",
			before: () => [main(1), inset(2)],
			open: () => main(1),
			taken: () => [other(1), inset(2)],
			both: () => [main(1), named(other(1)), inset(2)],
			back: () => [other(1), inset(2), main(4)],
			refused: { success: false, error: "source_taken_over" },
		},
		{
			which: "the second one",
			before: () => [main(1), inset(2)],
			open: () => inset(2),
			taken: () => [main(1), other(2)],
			both: () => [main(1), inset(2), named(other(2))],
			back: () => [main(1), other(2), inset(4)],
			refused: {
				success: false,
				failure: {
					class: "capture_source_unavailable",
					captureCause: "secondary-unavailable",
				},
			},
		},
	];
	const [MAIN_TAKEN] = PLACES as [(typeof PLACES)[number]];
	/** What the engine answers from now on, and opens by. The kernel is not touched. */
	const engineSays = (
		...answers: [typeof plugged, ...(typeof plugged)[]]
	): { mock: { calls: unknown[][] } } => {
		plugged = answers.at(-1) ?? plugged;
		return spyOn(capabilities, "defaultFetchEngineDevices").mockImplementation(
			async () =>
				({
					devices: answers.length > 1 ? answers.shift() : answers[0],
				}) as never,
		);
	};
	/** The new one is plugged in after CeraUI read `list`. */
	const pluggedIn = async (
		{ taken, open }: (typeof PLACES)[number],
		list: typeof plugged,
	) => {
		await plugWhileEngineLists(list, list);
		kernelHas(taken(), [open()]);
	};
	beforeEach(() => {
		spyOn(Bun, "sleep").mockResolvedValue(undefined);
	});

	test.each(PLACES)(
		"cerastream v2026.12.0, during a preview: a Start does not open the new one, $which",
		async (place) => {
			await pluggedIn(place, place.before());
			engineSays(place.taken());

			expect(await start()).toMatchObject(place.refused);
			expect(stream.peer.starts()).toEqual([]);
			expect(await source()).toBe("video1");
		},
	);

	test.each(PLACES)(
		"cerastream v2026.12.0, right after a preview: a Start opens the chosen one, $which",
		async (place) => {
			await pluggedIn(place, place.before());
			plugged = place.back();
			spyOn(capabilities, "defaultFetchEngineDevices").mockImplementation(
				async () => {
					kernelHas(plugged);
					return { devices: plugged } as never;
				},
			);

			expect(await start()).toMatchObject({ success: true });
			expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
		},
	);

	test.each(PLACES)(
		"cerastream #421, during a preview: a Start opens the chosen one, $which",
		async (place) => {
			await pluggedIn(place, place.before());
			engineSays(place.both());

			expect(await start()).toMatchObject({ success: true });
			expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
		},
	);

	test.each(PLACES)(
		"cerastream #421, no number for more than 3 s: a Start does not open the new one, $which",
		async (place) => {
			await pluggedIn(place, place.both());
			engineSays(place.taken());

			expect(await start()).toMatchObject(place.refused);
			expect(stream.peer.starts()).toEqual([]);
		},
	);

	test.each([
		["a tapped Start", async () => void (await start())],
		["an automatic start", async () => (await automaticStart()).ended],
	] as const)(
		"%s asks again when the engine has not noticed the new one either",
		async (_what, launch) => {
			await pluggedIn(MAIN_TAKEN, MAIN_TAKEN.before());
			const asked = engineSays(
				MAIN_TAKEN.before(),
				MAIN_TAKEN.before(),
				MAIN_TAKEN.taken(),
			);

			await launch();
			expect(stream.peer.starts()).toEqual([]);
			expect(asked.mock.calls.length).toBeGreaterThanOrEqual(3);
		},
	);

	test("a Start goes by the engine's list when that never has the new one", async () => {
		await pluggedIn(MAIN_TAKEN, MAIN_TAKEN.before());
		const asked = engineSays(MAIN_TAKEN.before());

		expect(await start()).toMatchObject({ success: true });
		expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
		expect(asked.mock.calls.length).toBeLessThan(30);
	});

	test.each(PLACES)(
		"a Start looks again when the new one comes between the launch's look and its Start, $which",
		async (place) => {
			await plugWhileEngineLists(place.before(), place.before());
			kernelHas([], [main(1), inset(2)]);
			const retryPolicy = { ...DEFAULT_START_RETRY_POLICY, baseDelayMs: 1 };
			Object.assign(streamSessionProductionDeps, { retryPolicy });
			spyOn(bindMapSpawn, "resolveBindMapArgs").mockImplementationOnce(
				async () => {
					kernelHas(place.taken(), [place.open()]);
					engineSays(place.taken());
					return [];
				},
			);

			try {
				expect(await start()).toMatchObject({ success: false });
			} finally {
				Object.assign(streamSessionProductionDeps, { retryPolicy: undefined });
			}
			expect(stream.peer.starts()).toEqual([]);
		},
	);

	test("a Start asks again when the new one is only listed where it was before", async () => {
		const list = [main(1), inset(2), other(5)];
		await pluggedIn(MAIN_TAKEN, list);
		engineSays(list, list, MAIN_TAKEN.taken());

		expect(await start()).toMatchObject(MAIN_TAKEN.refused);
		expect(stream.peer.starts()).toEqual([]);
	});

	test("nothing waits when the new one is listed and only its second node has the number", async () => {
		const list = [main(1), inset(2), other(5)];
		await plugWhileEngineLists(list, list);
		kernelHas([inset(2), other(5), other(1)], [main(1)]);
		engineSays(list);

		expect(await previewOf("video1")).toBe("video1");
		expect(await start()).toMatchObject({ success: true });
		expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
		expect(Bun.sleep).not.toHaveBeenCalled();
	});

	describe("a preview of the main one", () => {
		test("does not open the new one that the engine lists instead", async () => {
			await pluggedIn(MAIN_TAKEN, MAIN_TAKEN.before());
			engineSays(MAIN_TAKEN.taken());

			expect(await previewOf("video1")).toBeNull();
		});

		test("does not open the new one when the engine has given up the main one", async () => {
			await pluggedIn(MAIN_TAKEN, MAIN_TAKEN.both());
			engineSays(MAIN_TAKEN.taken());

			expect(await previewOf("video1")).toBeNull();
		});

		test("opens it again while the engine still has it open and lists both", async () => {
			await pluggedIn(MAIN_TAKEN, MAIN_TAKEN.both());
			engineSays(MAIN_TAKEN.both());

			expect(await previewOf("video1")).toBe("video1");
		});

		test("opens it when the engine never lists the device that has its number", async () => {
			await pluggedIn(MAIN_TAKEN, MAIN_TAKEN.before());
			const asked = engineSays(MAIN_TAKEN.before());

			expect(await previewOf("video1")).toBe("video1");
			expect(asked.mock.calls.length).toBeGreaterThan(5);
		});

		test("opens nothing when the engine leaves a question about that device unanswered", async () => {
			await pluggedIn(MAIN_TAKEN, MAIN_TAKEN.before());
			engineSays(MAIN_TAKEN.before());
			spyOn(capabilities, "defaultFetchEngineDevices").mockRejectedValueOnce(
				new Error("no answer"),
			);

			expect(await previewOf("video1")).toBeNull();
		});

		test("opens nothing when the engine does not say where it is", async () => {
			await pluggedIn(MAIN_TAKEN, MAIN_TAKEN.before());
			engineGivesNoList();

			expect(await previewOf("video1")).toBeNull();
		});
	});
});

// For the rest of a stream the engine calls a camera by the number it had first. When it
// comes back under another one, only its path has that.
describe("the main one comes back during a stream, on the number of the open second one", () => {
	const returned = (number: number) => ({
		...main(number),
		input_id: "video1",
	});
	const listed = () => [returned(2), inset(2)];
	const engineSays = (...devices: typeof plugged) => {
		plugged = devices;
		return spyOn(capabilities, "defaultFetchEngineDevices").mockResolvedValue({
			devices,
		} as never);
	};
	beforeEach(async () => {
		spyOn(Bun, "sleep").mockResolvedValue(undefined);
		expect(await start()).toMatchObject({ success: true });
		await plugWhileEngineLists(listed(), [main(2)], [inset(2)]);
		engineSays(...listed());
	});

	test("a preview opens, and again after the page was out of sight for 30 s", async () => {
		expect(await previewOf("video1")).toBe("video1");
		await sources.refreshEngineDeviceCache();
		expect(await previewOf("video1")).toBe("video1");
	});

	test.each([
		["is still the one from before", () => main(1), () => main(2)],
		[
			"has no path for it",
			() => ({ ...main(1), device_path: "video1" }),
			() => main(2),
		],
		[
			"is from before it was plugged in once more",
			() => returned(2),
			() => main(4),
		],
	])(
		"a preview does not open it while the engine's list %s",
		async (_what, row, now) => {
			await plugWhileEngineLists([row(), inset(2)], [now()], [inset(2)]);
			engineSays(row(), inset(2));
			expect(await previewOf("video1")).toBeNull();
		},
	);

	test("after the stream, a preview and a Start ask what it is called now", async () => {
		await stop();
		[mainOnAir, onAir] = [[], []];
		engineSays(named(main(2)), inset(2));

		expect(await previewOf("video1")).toBe(String(main(2).stable_id));
		expect(await start()).toMatchObject({ success: true });
		expect([mainOnAir, onAir]).toEqual([["MAIN"], ["INSET"]]);
	});
});

describe("the engine lists a camera without an identity on the main one's old number", () => {
	const nameless = (row: ReturnType<typeof main>) => {
		const { stable_id: _none, ...rest } = row;
		return rest as typeof row;
	};
	const portless = (row: ReturnType<typeof main>) => {
		const { physical_group_id: _none, ...rest } = row;
		return rest as typeof row;
	};
	const starts = {
		"a tapped Start": async () => void (await start()),
		"an automatic start": async () => {
			const { ended, giveUp } = await automaticStart();
			giveUp();
			await ended;
		},
	};
	beforeEach(async () => {
		await save({ composition: null });
		await plug(pocket(1));
		expect(await save({ source: "video1" })).toMatchObject({ success: true });
	});

	describe.each(Object.entries(starts))("%s", (_how, begin) => {
		test("opens the chosen one where it is", async () => {
			await plug(nameless(other(1)), pocket(6));
			await begin();
			expect(opened()).toEqual(["video6"]);
		});

		test.each([
			["another model", () => [nameless(other(1))]],
			[
				"another model on the same USB port",
				() => [nameless(camera("OTHER", "5-6")(1))],
			],
			["the same model on another USB port", () => [nameless(otherPocket(1))]],
		])("does not open %s", async (_what, cameras) => {
			await plug(...cameras());
			await begin();
			expect(opened()).toEqual([]);
		});

		test("opens the chosen one that lost its identity", async () => {
			await plug(nameless(pocket(1)));
			await begin();
			expect(opened()).toEqual(["video1"]);
		});

		test("opens it also when the engine numbers two of one model", async () => {
			const numbered = camera("Osmo Pocket 3 #1", "5-6", "LEFT");
			await plug(nameless(numbered(1)), otherPocket(3));
			await begin();
			expect(opened()).toEqual(["video1"]);
		});

		test("does not open one of two with one serial whose USB port is not known", async () => {
			await plug(pocket(1), pocketTwin(3));
			await plug(portless(pocketTwin(1)));
			await begin();
			expect(opened()).toEqual([]);
		});

		test("opens the chosen one beside such a twin", async () => {
			await plug(pocket(1), pocketTwin(3));
			await plug(portless(pocketTwin(1)), pocket(6));
			await begin();
			expect(opened()).toEqual(["video6"]);
		});
	});
});

describe("a camera goes on air before the engine's list names it", () => {
	const chosen = camera("OSMO", "5-3", "SAME");
	const twin = camera("OSMO", "5-4", "SAME");
	const LATE_LAYOUT = { ...LAYOUT, secondary_input_id: "video3" };
	/** CeraUI knows the two apart. One is back, and the engine has not listed it yet. */
	const comesBack = async () => {
		await plug(main(1), inset(2), chosen(3), twin(4));
		await plug(main(1), inset(2));
		await plugWhileEngineLists(
			[main(1), inset(2)],
			[main(1), inset(2), chosen(3)],
		);
	};
	/** Its list comes in the last step of a launch before the stream's record is made. */
	const listedDuringLaunch = (
		andThen = async () => {},
		before = async () => {},
	) => {
		spyOn(bindMapSpawn, "resolveBindMapArgs").mockImplementationOnce(
			async () => {
				await before();
				await plug(main(1), inset(2), chosen(3));
				await andThen();
				return [];
			},
		);
	};
	const live = { configChange: { result: "applied" } };
	const WAYS = {
		"as the main one of a Start": async () => {
			await comesBack();
			await save({ source: "video3", composition: null });
			expect(getConfig().source_stable_id).toBeUndefined();
			expect(await start()).toMatchObject({ success: true });
		},
		"as the main one of a running stream": async () => {
			await save({ composition: null });
			expect(await start()).toMatchObject({ success: true });
			await comesBack();
			const switched = { success: true, active_input: "video3", gap_ms: 1 };
			applySwitchInputFollow("video3", switched);
			expect(getConfig().source_stable_id).toBeUndefined();
		},
		"as the main one of a Start that waits for the second one": async () => {
			await plug(main(1), inset(2), chosen(3), twin(4));
			await plug(main(1));
			await plugWhileEngineLists([main(1)], [main(1), inset(2), chosen(3)]);
			await save({ source: "video3" });
			expect(getConfig().source_stable_id).toBeUndefined();
			expect(await start()).toMatchObject({ success: true });
			expect(getConfig().source_stable_id).toBeDefined();
		},
		"as the main one of a Start that the engine answers after it": async () => {
			await comesBack();
			await save({ source: "video3", composition: null });
			let listed = false;
			stream.peer.handleStart(async (_params, answer) => {
				if (!listed) await plug(main(1), inset(2), chosen(3));
				listed = true;
				answer();
			});
			expect(await start()).toMatchObject({ success: true });
		},
		"as the main one of a Start that is still launching when it comes":
			async () => {
				await comesBack();
				await save({ source: "video3", composition: null });
				listedDuringLaunch();
				expect(await start()).toMatchObject({ success: true });
			},
		"as the main one of a new profile's launch that is under way when it comes":
			async () => {
				expect(await start()).toMatchObject({ success: true });
				await comesBack();
				await save({ source: "video3", composition: null });
				listedDuringLaunch();
				expect(await switchProfile()).toBe("applied");
			},
		"as the second one of a Start that is still launching when it comes":
			async () => {
				await comesBack();
				await save({ composition: LATE_LAYOUT });
				listedDuringLaunch();
				expect(await start()).toMatchObject({ success: true });
			},
		"as the second one of a Start": async () => {
			await comesBack();
			await save({ composition: LATE_LAYOUT });
			expect(getConfig().composition?.secondary_stable_id).toBeUndefined();
			expect(await start()).toMatchObject({ success: true });
		},
		"as the second one of a running stream": async () => {
			expect(await start()).toMatchObject({ success: true });
			await comesBack();
			const change = await save({ composition: LATE_LAYOUT, apply_now: true });
			expect(change).toMatchObject(live);
			expect(getConfig().composition?.secondary_stable_id).toBeUndefined();
		},
	};

	test.each(Object.entries(WAYS))(
		"%s: a restored stream has it, not the twin on its number",
		async (_way, goesOnAir) => {
			await goesOnAir();
			await plug(main(1), inset(2), chosen(3));

			await plug(main(1), inset(2), twin(3), chosen(5));
			expect(await engineDies()).toBe("recovered");
			const restored = stream.peer.starts().at(-1)?.params;
			expect([
				restored?.input_id,
				second(restored)?.secondary_input_id,
			]).toContain("video5");
		},
	);

	test.each([
		["main", { source: "video3", composition: null }, { source: "video1" }],
		["second", { composition: LATE_LAYOUT }, { composition: LAYOUT }],
	] as const)(
		"when another one is picked during the launch, a restored stream keeps its own %s camera",
		async (_which, pick, other) => {
			await comesBack();
			await save(pick);
			listedDuringLaunch(async () => {
				expect(await save(other)).toMatchObject({ success: true });
			});
			expect(await start()).toMatchObject({ success: true });

			expect(await engineDies()).toBe("recovered");
			const restored = stream.peer.starts().at(-1)?.params;
			expect([
				restored?.input_id,
				second(restored)?.secondary_input_id,
			]).toContain("video3");
		},
	);

	test.each([
		["it has been picked with its name", "before"],
		["its name comes during the launch", "launch"],
		["its name comes during the stream", "stream"],
	] as const)(
		"the camera list shows it as lost after the stream, beside its twin on its number: %s",
		async (_when, listed) => {
			const all = () => plug(main(1), inset(2), chosen(3));
			await comesBack();
			if (listed === "before") await all();
			await save({ source: "video3", composition: null });
			if (listed === "launch") listedDuringLaunch();
			const noted = bookkeeping();
			expect(await start()).toMatchObject({ success: true });
			await noted;
			if (listed === "stream") await all();
			await stop();
			await plug(main(1), inset(2), twin(3));

			const rows = sources.getSourcesMessage().sources;
			expect(
				rows.flatMap((row) => (row.lost ? [row.displayName] : [])),
			).toEqual(["OSMO"]);
		},
	);

	test.each([
		["main", { source: "video3", composition: null }, { source: "video1" }],
		["second", { composition: LATE_LAYOUT }, { composition: LAYOUT }],
		["second", { composition: LATE_LAYOUT }, { composition: null }],
	] as const)(
		"when the next stream gets another choice during the launch before the list comes, a restored one has its own %s camera: %p, then %p",
		async (_which, pick, next) => {
			await comesBack();
			await save(pick);
			listedDuringLaunch(undefined, async () => {
				expect(await save(next)).toMatchObject({ success: true });
			});
			expect(await start()).toMatchObject({ success: true });

			await plug(main(1), inset(2), twin(3), chosen(5));
			expect(await engineDies()).toBe("recovered");
			const restored = stream.peer.starts().at(-1)?.params;
			expect([
				restored?.input_id,
				second(restored)?.secondary_input_id,
			]).toContain("video5");
		},
	);

	test.each([
		["main", { source: "video3", composition: null }],
		["second", { composition: LATE_LAYOUT }],
	] as const)(
		"when it is picked again during the launch and not listed then, a restored stream still has it as the %s one",
		async (_which, pick) => {
			await plug(main(1), inset(2), chosen(3), twin(4));
			await save(pick);
			listedDuringLaunch(async () => {
				await comesBack();
				await save(pick);
			});
			expect(await start()).toMatchObject({ success: true });
			await plug(main(1), inset(2));

			await plug(main(1), inset(2), twin(3), chosen(5));
			expect(await engineDies()).toBe("recovered");
			const restored = stream.peer.starts().at(-1)?.params;
			expect([
				restored?.input_id,
				second(restored)?.secondary_input_id,
			]).toContain("video5");
		},
	);

	test.each([
		["main", { source: "video3", composition: null }],
		["second", { composition: LATE_LAYOUT }],
	] as const)(
		"when it is picked for the next stream, a restored one keeps its own %s camera",
		async (_which, pick) => {
			await plug(main(1), inset(2), chosen(3), twin(4));
			await save(pick);
			expect(await start()).toMatchObject({ success: true });
			await plug(main(1), inset(2));
			await plugWhileEngineLists(
				[main(1), inset(2)],
				[main(1), inset(2), twin(3)],
			);
			await save(pick);
			await plug(main(1), inset(2), twin(3));

			await plug(main(1), inset(2), twin(3), chosen(5));
			expect(await engineDies()).toBe("recovered");
			const restored = stream.peer.starts().at(-1)?.params;
			expect([
				restored?.input_id,
				second(restored)?.secondary_input_id,
			]).toContain("video5");
		},
	);

	describe.each([
		{
			which: "main",
			pick: { source: "video3", composition: null },
			ran: () => mainOnAir,
		},
		{ which: "second", pick: { composition: LATE_LAYOUT }, ran: () => onAir },
	] as const)(
		"another one gets its number before that, and it is picked as the $which one",
		({ which, pick, ran }) => {
			const others = [main(1), inset(2)];
			const taker = camera("TAKER", "5-7");
			/** Its preview takes its number from the kernel, and the engine misses that question. */
			const previewUnanswered = async () => {
				await comesBack();
				expect(await save(pick)).toMatchObject({ success: true });
				await plugWhileEngineLists(undefined, others, [chosen(3)]);
			};
			const refused = async () => {
				const before = opened().length;
				expect(await start()).toMatchObject({ success: false });
				expect(opened()).toHaveLength(before);
			};
			beforeEach(() => {
				spyOn(Bun, "sleep").mockResolvedValue(undefined);
			});

			test.each([
				["its twin", twin],
				["another model", taker],
			] as const)(
				"a Start opens it under its new number: %s",
				async (_who, inheritor) => {
					await previewUnanswered();
					// The engine lists only the new one while it has the picked one open.
					const listed = [...others, inheritor(3)];
					await plugWhileEngineLists(listed, listed, [chosen(3)]);
					await plug(...listed, chosen(5));

					expect(await start()).toMatchObject({ success: true });
					expect(ran()).toEqual(["OSMO"]);
					const sentNow = stream.peer.starts().at(-1)?.params;
					expect(
						which === "main"
							? sentNow?.input_id
							: second(sentNow)?.secondary_input_id,
					).toBe("video5");
				},
			);

			test("a Start asks the engine for it when no list has it yet", async () => {
				await previewUnanswered();
				const listed = [...others, taker(3)];
				await plugWhileEngineLists(listed, [...listed, chosen(5)]);

				expect(await start()).toMatchObject({ success: true });
				expect(ran()).toEqual(["OSMO"]);
			});

			test.each([
				["does not list it", () => ({ devices: [...others, taker(3)] })],
				["does not answer", undefined],
			] as const)(
				"a Start is refused while the engine %s",
				async (_what, answer) => {
					await previewUnanswered();
					const listed = [...others, taker(3)];
					await plugWhileEngineLists(listed, [...listed, chosen(5)]);
					const asked = spyOn(capabilities, "defaultFetchEngineDevices");
					if (answer) asked.mockResolvedValue(answer() as never);
					else asked.mockRejectedValue(new Error("no answer"));

					await refused();
				},
			);

			test("a Start waits for the engine to list it", async () => {
				await previewUnanswered();
				const listed = [...others, taker(3)];
				await plugWhileEngineLists(listed, [...listed, chosen(5)]);
				spyOn(capabilities, "defaultFetchEngineDevices")
					.mockResolvedValueOnce({ devices: listed } as never)
					.mockResolvedValueOnce({ devices: listed } as never);

				expect(await start()).toMatchObject({ success: true });
				expect(ran()).toEqual(["OSMO"]);
			});

			test("a Start never has the other one when the number changes hands before the launch", async () => {
				await comesBack();
				await save(pick);
				const listed = [...others, taker(3)];
				const prepared = await preparation.prepareSrtlaIpAddresses("");
				spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementationOnce(
					async () => {
						await plugWhileEngineLists(listed, [...listed, chosen(5)]);
						return prepared;
					},
				);
				spyOn(capabilities, "defaultFetchEngineDevices").mockResolvedValue({
					devices: listed,
				} as never);

				await start();
				expect(ran()).not.toContain("TAKER");
			});

			test.each([
				["has listed it", true],
				["has not listed it yet", false],
			] as const)(
				"a new profile's launch opens it too when the engine %s",
				async (_when, isListed) => {
					await save({ source: "video1", composition: null });
					expect(await start()).toMatchObject({ success: true });
					await previewUnanswered();
					const now = [...others, taker(3), chosen(5)];
					await plugWhileEngineLists(isListed ? now : now.slice(0, -1), now);

					expect(await switchProfile()).toBe("applied");
					expect(ran().at(-1)).toBe("OSMO");
				},
			);

			test.each([
				["says so", () => [...others, twin(3), chosen(5)]],
				["does not answer", () => undefined],
			] as const)(
				"a Start opens it when the number changes hands during the launch and the engine %s",
				async (_what, listed) => {
					await comesBack();
					await save(pick);
					spyOn(bindMapSpawn, "resolveBindMapArgs").mockImplementationOnce(
						async () => {
							await plugWhileEngineLists(listed(), [
								...others,
								twin(3),
								chosen(5),
							]);
							return [];
						},
					);
					const retry = { ...DEFAULT_START_RETRY_POLICY, baseDelayMs: 1 };
					Object.assign(streamSessionProductionDeps, { retryPolicy: retry });
					try {
						expect(await start()).toMatchObject({ success: true });
					} finally {
						Object.assign(streamSessionProductionDeps, {
							retryPolicy: undefined,
						});
					}
					const sentNow = stream.peer.starts().at(-1)?.params;
					expect(
						which === "main"
							? sentNow?.input_id
							: second(sentNow)?.secondary_input_id,
					).toBe("video5");
				},
			);

			test("the camera that was in its USB port before it is not taken for it", async () => {
				const before = camera("BEFORE", "5-3");
				await comesBack();
				await save(pick);
				// The engine still lists the one that was pulled there.
				await plugWhileEngineLists(
					[...others, before(7)],
					[...others, chosen(3)],
				);
				await plug(...others, chosen(3));

				expect(await start()).toMatchObject({ success: true });
				expect(ran()).toEqual(["OSMO"]);
			});

			test("one of its model that had its new number before is not taken for it", async () => {
				const sameModel = camera("OSMO", "5-8", "OTHER SERIAL");
				await plug(...others, chosen(3), twin(4), sameModel(5));
				await previewUnanswered();
				// The engine does not answer, and CeraUI remembers that model under this number.
				await plugWhileEngineLists(undefined, [...others, taker(3), chosen(5)]);
				await plug(...others, taker(3), chosen(5), sameModel(6));

				expect(await start()).toMatchObject({ success: true });
				const sentNow = stream.peer.starts().at(-1)?.params;
				expect(
					which === "main"
						? sentNow?.input_id
						: second(sentNow)?.secondary_input_id,
				).toBe("video5");
			});

			test("once it is unplugged, the next one in its USB port is not taken for it", async () => {
				const next = camera("NEXT", "5-3");
				await previewUnanswered();
				await plugWhileEngineLists(
					[...others, taker(3)],
					[...others, taker(3)],
					[chosen(3)],
				);
				await plug(...others, taker(3));
				await plug(...others, taker(3), next(5));

				await start();
				expect(ran()).not.toContain("NEXT");
			});

			/** The new one, which has the picked one's number, is a choice that can be made. */
			const canPickTheNewOne = async () => {
				const { source_stable_id, composition } = getConfig();
				const { sources: rows } = sources.getSourcesMessage();
				const row = rows.find(({ id }) => id === "video3");
				const known = row?.origin === "capture" ? row.stableId : undefined;
				const chosenNow =
					which === "main"
						? source_stable_id
						: composition?.secondary_stable_id;
				expect(known).toBeDefined();
				expect(chosenNow).toBeDefined();
				expect(chosenNow).not.toBe(known);

				await reconcileStreamSession();
				expect(await save(pick)).toMatchObject({ success: true });
				expect(await start()).toMatchObject({ success: true });
				expect(ran()).toEqual(["TAKER"]);
			};

			test("once it is unplugged, a Start is refused until the new one is picked", async () => {
				await previewUnanswered();
				const now = [...others, taker(3)];
				await plugWhileEngineLists(now, now, [chosen(3)]);
				kernelHas(now);
				await refused();

				await plug(...now);
				await canPickTheNewOne();
			});

			test.each([
				["answers", () => [...others, taker(3)]],
				["does not answer", () => undefined],
			] as const)(
				"once CeraUI sees it unplugged and the engine %s, no Start has the new one before it is picked",
				async (_what, listed) => {
					await comesBack();
					await save(pick);
					const now = [...others, taker(3)];
					await plugWhileEngineLists(listed(), now);
					await refused();
					await reconcileStreamSession();

					await ceraUiRestarts();
					await plug(...now);
					await refused();
					await canPickTheNewOne();
				},
			);

			test("a Start never has the new one when it is unplugged during the launch", async () => {
				await comesBack();
				await save(pick);
				const now = [...others, taker(3)];
				const prepared = await preparation.prepareSrtlaIpAddresses("");
				spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementationOnce(
					async () => {
						await plug(...now);
						return prepared;
					},
				);

				await start();
				expect(ran()).not.toContain("TAKER");
			});

			test("a newer scan can overtake the one that saw it unplugged: the next one in its USB port is not taken for it", async () => {
				const next = camera("NEXT", "5-3");
				await comesBack();
				await save(pick);
				kernelHas(others);
				const asked = Promise.withResolvers<void>();
				const answer = Promise.withResolvers<never>();
				const overtaken = sources.refreshSourcesForHotplug([], {
					fetchEngineDevices: () => {
						asked.resolve();
						return answer.promise;
					},
				});
				await asked.promise;
				await plugWhileEngineLists(undefined, [...others, next(3)]);
				answer.resolve({ devices: others } as never);
				await overtaken;
				await plug(...others, next(3));

				await refused();
			});

			test("one that the engine lists without an identity still goes by its number", async () => {
				await plug(...others, chosen(3), twin(4));
				await plug(...others, { ...taker(3), stable_id: undefined } as never);
				expect(await save(pick)).toMatchObject({ success: true });
				const now = [...others, other(3)];
				await plug(...now);

				expect(await start()).toMatchObject({ success: true });
				expect(ran()).toEqual(["OTHER"]);
			});

			test("a stream still says that it is lost when it is unplugged on air", async () => {
				const { live, lost } = {
					main: { live: ["video3"], lost: ["video3"] },
					second: { live: ["video1", "video3"], lost: ["video3"] },
				}[which];
				const frame = (on: readonly string[], off: readonly string[]) =>
					noteCaptureStatus(
						captureStatusSchema.parse({
							state: "live",
							live_inputs: on,
							degraded_inputs: off.map((input_id) => ({
								input_id,
								cause: "device_gone",
							})),
							failover_rate_policy: "retime",
						}),
						true,
						on[0],
					);
				await comesBack();
				await save(pick);
				spyOn(capabilities, "defaultFetchEngineDevices").mockResolvedValue({
					devices: others,
				} as never);
				expect(await start()).toMatchObject({ success: true });
				frame(live, []);

				await plug(...others);
				frame(["video1"], lost);
				expect([...shown.values()]).toEqual([
					"Camera OSMO lost \u2014 streaming continues on MAIN",
				]);
			});

			test("once it is unplugged, it has to be picked again itself", async () => {
				await comesBack();
				await save(pick);
				await plug(...others);
				await plug(...others, chosen(3));
				await refused();
				await reconcileStreamSession();

				expect(await save(pick)).toMatchObject({ success: true });
				expect(await start()).toMatchObject({ success: true });
				expect(ran()).toEqual(["OSMO"]);
			});
		},
	);

	test("a pick that another choice replaced does not refuse a camera that gets its number", async () => {
		await comesBack();
		await save({ source: "video3", composition: null });
		await save({ source: "video1" });
		await plugWhileEngineLists(undefined, [main(1)], [chosen(3)]);
		await plugWhileEngineLists([main(3)], [main(3)], [chosen(4)]);
		expect(await source()).toBe("video3");

		expect(previewOf("video3")).toBe("video3");
		expect(await start()).toMatchObject({ success: true });
		expect(mainOnAir).toEqual(["MAIN"]);
	});

	test("a preview of a picked one does not show another that has its number by now", async () => {
		await comesBack();
		await save({ source: "video3", composition: null });
		const others = [main(1), inset(2)];
		await plugWhileEngineLists(undefined, others, [chosen(3)]);
		const listed = [...others, twin(3)];
		await plugWhileEngineLists(listed, [...listed, chosen(5)]);
		expect(await previewOf("video3")).toBeNull();

		await plug(...listed, chosen(5));
		expect(await source()).toBe("video5");
		expect(await previewOf("video5")).toBe("video5");
	});
});

describe("another camera with one serial for both is plugged in alone, on another USB port", () => {
	const chosen = camera("Osmo Pocket 3", "5-2", "SAME");
	const twin = camera("Osmo Pocket 3", "5-4", "SAME");
	const start2 = () => second(stream.peer.starts().at(-1)?.params);
	const cameras = async (...now: typeof plugged) => {
		await plug(...now);
		await plug(...now);
	};
	const PICKED = {
		main: {
			save: () => save({ source: "video2", composition: null }),
			sent: () => opened().at(-1),
		},
		second: {
			save: (id = "video2") =>
				save({ composition_patch: { secondary_input_id: id } }),
			sent: () => start2()?.secondary_input_id,
		},
	};

	describe.each(Object.entries(PICKED))("the %s camera", (_which, picked) => {
		beforeEach(async () => {
			await plug(main(1), chosen(2));
			expect(await picked.save()).toMatchObject({ success: true });
			await plug(main(1));
		});

		test.each([
			["", async () => {}],
			[", also after a restart of CeraUI", () => ceraUiRestarts()],
		] as const)(
			"the choice does not move to it when both are plugged in%s",
			async (_when, between) => {
				await cameras(main(1), twin(3));
				await between();
				await cameras(main(1), twin(3), chosen(5));

				expect(await start()).toMatchObject({ success: true });
				expect(picked.sent()).toBe("video5");
			},
		);

		test("the choice does not move to it either when it changes its port meanwhile", async () => {
			await cameras(main(1), twin(3));
			await cameras(main(1), camera("Osmo Pocket 3", "5-8", "SAME")(3));
			await cameras(main(1), twin(3), chosen(5));

			expect(await start()).toMatchObject({ success: true });
			expect(picked.sent()).toBe("video5");
		});

		test("it is the chosen one once the operator picks it", async () => {
			await cameras(main(1), twin(2));
			expect(await picked.save()).toMatchObject({ success: true });
			await cameras(main(1), twin(2), chosen(5));

			expect(await start()).toMatchObject({ success: true });
			expect(picked.sent()).toBe("video2");
		});

		test("it is the chosen one when the operator picks it before the engine lists it", async () => {
			await plugWhileEngineLists([main(1)], [main(1), twin(2)]);
			expect(await picked.save()).toMatchObject({ success: true });
			await cameras(main(1), twin(2));
			await cameras(main(1), twin(2), chosen(5));

			expect(await start()).toMatchObject({ success: true });
			expect(picked.sent()).toBe("video2");
		});

		test("it is the chosen one once it was on air for it, and nobody is called lost", async () => {
			await cameras(main(1), twin(2));
			expect(await start()).toMatchObject({ success: true });
			const live = ["video1", "video2"].filter(
				(id) => id === opened().at(-1) || id === start2()?.secondary_input_id,
			);
			const [first = "", ...others] = live;
			mainIsLive(first, ...others);
			await cameras(main(1), twin(2));
			mainIsLive(first, ...others);
			await cameras(main(1), twin(2), chosen(5));
			mainIsLive(first, ...others);
			mainIsLive(first, ...others);

			expect([...shown.values()]).toEqual([]);
			await stop();
			expect(await start()).toMatchObject({ success: true });
			expect(picked.sent()).toBe("video2");
		});
	});

	test("it is the chosen second one when it was picked under a number that CeraUI did not know yet", async () => {
		await plug(main(1), chosen(2));
		await plug(main(1));
		await plugWhileEngineLists([main(1)], [main(1), twin(3)]);
		expect(await PICKED.second.save("video3")).toMatchObject({ success: true });
		expect(getConfig().composition?.secondary_stable_id).toBeUndefined();
		await cameras(main(1), twin(3));
		await cameras(main(1), twin(3), chosen(5));

		expect(await start()).toMatchObject({ success: true });
		expect(start2()?.secondary_input_id).toBe("video3");
	});

	test("the choice does not move to it when the chosen one is back on air before a list has that", async () => {
		await plug(main(1), chosen(2));
		await PICKED.second.save();
		expect(await start()).toMatchObject({ success: true });
		mainIsLive("video1", "video2");
		await plug(main(1));
		mainIsLive();
		await cameras(main(1), twin(2));
		mainIsLive();
		mainIsLive("video1", "video2");
		await cameras(main(1), chosen(2), twin(5));

		await stop();
		expect(await start()).toMatchObject({ success: true });
		expect(start2()?.secondary_input_id).toBe("video2");
	});

	describe("a stream started by itself without its second camera", () => {
		const standby = () =>
			noteCaptureStatus(
				captureStatusSchema.parse({
					state: "standby",
					live_inputs: [],
					degraded_inputs: [{ input_id: "video1", cause: "device_gone" }],
					failover_rate_policy: "retime",
				}),
				true,
			);
		beforeEach(async () => {
			await plug(main(1), chosen(2));
			await PICKED.second.save();
			await plug(main(1));
			await ceraUiRestarts();
			plugged = [main(1)];
			await autoStartStream();
			mainIsLive();
			expect([...shown.values()]).toEqual([
				"Camera Osmo Pocket 3 lost \u2014 streaming continues on MAIN",
			]);
			await cameras(main(1), twin(2));
			mainIsLive();
			await cameras(twin(2));
			standby();
		});
		const goesOnAir = async (...now: typeof plugged) => {
			for (let i = 0; i < 3; i++) {
				await plug(...now);
				mainIsLive();
			}
		};

		test("the second camera is not called lost while it is on air in the main one's place", async () => {
			await goesOnAir(twin(2), chosen(1));

			expect([...shown.values()]).toEqual([]);
			await stop();
			await cameras(main(1), twin(2), chosen(3));
			expect(await start()).toMatchObject({ success: true });
			expect(start2()?.secondary_input_id).toBe("video3");
		});

		test("the choice does not move to the other one when that is on air in the main one's place", async () => {
			await cameras();
			standby();
			await goesOnAir(twin(1));
			await goesOnAir(twin(1), chosen(2));

			await stop();
			await cameras(main(1), twin(3), chosen(2));
			expect(await start()).toMatchObject({ success: true });
			expect(start2()?.secondary_input_id).toBe("video2");
		});
	});
});

describe("the engine lists the chosen camera under a new number, and its old one is a device that the engine never lists", () => {
	const now = () => [other(5), pocket(3)];
	beforeEach(async () => {
		spyOn(Bun, "sleep").mockResolvedValue(undefined);
		await save({ composition: null });
		await plug(pocket(1));
		await save({ source: "video1" });
	});

	test("a preview opens it at the first answer", async () => {
		await ceraUiRestarts();
		await plugWhileEngineLists(undefined, now());
		kernelHas([...now(), other(1)]);
		const asked = spyOn(
			capabilities,
			"defaultFetchEngineDevices",
		).mockResolvedValue({ devices: now() } as never);

		expect(await previewOf("video1")).toBe("video3");
		expect(asked).toHaveBeenCalledTimes(1);
		expect(await previewOf("video1")).toBe("video3");
		expect(asked).toHaveBeenCalledTimes(1);
	});

	test("a preview after a stream opens it", async () => {
		await ceraUiRestarts();
		await plugWhileEngineLists(undefined, now());
		spyOn(capabilities, "defaultFetchEngineDevices").mockResolvedValue({
			devices: now(),
		} as never);
		expect(await start()).toMatchObject({ success: true });
		expect(opened()).toEqual(["video3"]);
		await stop();
		kernelHas([...now(), other(1)]);

		expect(await previewOf("video1")).toBe("video3");
	});
});

test.each([
	["is turned off", { composition: null }, []],
	[
		"gets another second camera",
		{ composition_patch: { secondary_input_id: "video3" } },
		["video3"],
	],
] as const)(
	"no camera is reported lost when the layout %s during a stream",
	async (_how, change, others) => {
		await plug(main(1), inset(2), other(3));
		expect(await start()).toMatchObject({ success: true });
		mainIsLive("video1", "video2");
		await plug(main(1), inset(2), other(3));
		const lost = spyOn(shown, "set");
		stream.peer.handleChange(async (_params, reply) => {
			// The engine reports the new stream before it answers the change.
			mainIsLive("video1", ...others);
			await plug(main(1), inset(2), other(3));
			mainIsLive("video1", ...others);
			reply("applied");
		});

		expect(await save({ ...change, apply_now: true })).toMatchObject({
			success: true,
			configChange: { result: "applied" },
		});
		mainIsLive("video1", ...others);
		expect(lost).not.toHaveBeenCalled();
	},
);

describe("a stream started by itself without its second camera, which CeraUI saw only before it met another one with that serial", () => {
	const chosen = camera("Osmo Pocket 3", "5-2", "SAME");
	const twin = camera("Osmo Pocket 3", "5-4", "SAME");
	const third = camera("Osmo Pocket 3", "5-8", "SAME");
	const LOST = "Camera Osmo Pocket 3 lost \u2014 streaming continues on MAIN";
	const startsAlone = async (...now: typeof plugged) => {
		await ceraUiRestarts();
		plugged = now;
		await autoStartStream();
		mainIsLive();
		expect(second(stream.peer.starts().at(-1)?.params)).toBeUndefined();
	};
	beforeEach(async () => {
		await plug(main(1), chosen(2));
		await save({ composition_patch: { secondary_input_id: "video2" } });
		await plug(main(1));
	});

	test("it is back on a third USB port: the operator is told", async () => {
		await plug(main(1), twin(3));
		await plug(main(1), twin(3), third(5));

		await startsAlone(main(1), twin(3), third(5));
		expect([...shown.values()]).toEqual([LOST]);

		// Until the operator picks it there.
		expect(
			await save({ composition_patch: { secondary_input_id: "video5" } }),
		).toMatchObject({ success: true });
		mainIsLive("video1", "video5");
		await plug(main(1), twin(3), third(5));
		mainIsLive("video1", "video5");
		expect([...shown.values()]).toEqual([]);
	});

	test("it is away and two others were seen together: the operator is told", async () => {
		await plug(main(1), twin(3), third(5));

		await startsAlone(main(1), twin(3), third(5));
		expect([...shown.values()]).toEqual([LOST]);
	});

	test("the operator is told also when CeraUI has seen many other cameras since", async () => {
		await plug(main(1), twin(3));
		// The engine numbers cameras of one name while they are plugged in together.
		const numbered = { ...twin(3), display_name: "Osmo Pocket 3 #2" };
		const now = [main(1), numbered, third(5)];
		const more = Array.from({ length: 10 }, (_, i) =>
			camera(`CAMERA ${i}`, `6-${i + 1}`)(i + 10),
		);
		await plug(...now, ...more);
		expect(
			getConfig().last_seen_devices?.some(({ stableId }) =>
				stableId?.endsWith(":SAME"),
			),
		).toBe(false);

		await startsAlone(...now);
		expect([...shown.values()]).toEqual([LOST]);
	});
});

test("a stream started by itself tells that its second camera is missing when no list ever named that one", async () => {
	const early = camera("OSMO", "5-6");
	await plugWhileEngineLists([main(1)], [main(1), early(3)]);
	expect(
		await save({ composition_patch: { secondary_input_id: "video3" } }),
	).toMatchObject({ success: true });
	await plug(main(1), other(3));
	await ceraUiRestarts();
	plugged = [main(1), other(3)];

	await autoStartStream();
	mainIsLive();
	expect(second(stream.peer.starts().at(-1)?.params)).toBeUndefined();
	expect([...shown.values()]).toEqual([
		"Camera video3 lost \u2014 streaming continues on MAIN",
	]);
});

describe("another camera has the chosen one's number, and cannot do its sizes", () => {
	type Format = [kind: "uvc_h264" | "uvc_h265" | "mjpeg", media: string];
	const sized =
		(name: string, usbPort: string, ...formats: [Format, number[]][]) =>
		(number: number) => {
			const { physical_group_id } = camera(name, usbPort)(number);
			const modes = formats.map(([[pipeline_kind, media_type], heights]) => ({
				media_type,
				pipeline_kind,
				caps: heights.map((height) =>
					cap((height * 16) / 9, height, "30/1", media_type),
				),
			}));
			return {
				...engineDevice(
					`video${number}`,
					"uvc_h264",
					modes,
					name,
					`usb:2ca3:0023:${name}`,
				),
				physical_group_id,
			};
		};
	const large = sized(
		"LARGE",
		"5-6",
		[
			["uvc_h264", H264],
			[1080, 720],
		],
		[
			["mjpeg", MJPEG],
			[2160, 1080, 720],
		],
	);
	const spare = sized(
		"SPARE",
		"5-8",
		[["uvc_h264", H264], [1080]],
		[["mjpeg", MJPEG], [2160]],
	);
	const small = sized(
		"SMALL",
		"5-7",
		[["uvc_h264", H264], [720]],
		[["uvc_h265", "video/x-h265"], [720]],
	);
	const FORMATS = [
		["with its format saved", "mjpeg", "2160p"],
		["with no format saved", undefined, "1080p"],
	] as const;
	const choose = async (
		input_mode: "mjpeg" | undefined,
		resolution: "2160p" | "1080p",
	) => {
		await save({ composition: null });
		await plug(main(1), large(3));
		await save({ source: "video3" });
		if (input_mode) await save({ input_mode });
		expect(await save({ resolution, framerate: 30 })).toMatchObject({
			success: true,
		});
		await plug(main(1));
	};

	describe.each(FORMATS)("%s", (_case, input_mode, resolution) => {
		beforeEach(async () => {
			await choose(input_mode, resolution);
			await plug(main(1), small(3));
		});

		test("every size can be saved, as while no camera has the number", async () => {
			for (const size of ["720p", resolution] as const) {
				expect(await save({ resolution: size })).toMatchObject({
					success: true,
				});
				expect(getConfig()).toMatchObject({ resolution: size });
			}
			expect(await save({ framerate: 30 })).toMatchObject({ success: true });
			expect(getConfig().input_mode).toBe(input_mode);
		});

		test.each([
			["", async () => {}],
			[", also after a restart of CeraUI", () => ceraUiRestarts()],
		] as const)(
			"the saved size stays until the chosen one is back%s",
			async (_when, between) => {
				await between();
				await plug(main(1), small(3));
				expect(getConfig()).toMatchObject({ resolution, framerate: 30 });

				await plug(main(1), small(3), large(5));
				expect(getConfig()).toMatchObject({ source: "video5", resolution });
			},
		);

		test("the new one can be picked, and the size fits it at once", async () => {
			expect(await save({ source: "video3" })).toMatchObject({ success: true });
			expect(getConfig()).toMatchObject({ resolution: "720p", framerate: 30 });
			expect(getConfig().input_mode).toBeUndefined();
			expect(await save({ resolution })).toMatchObject({ success: false });

			expect(await start()).toMatchObject({ success: true });
			expect(stream.peer.starts().at(-1)?.params).toMatchObject({
				input_id: "video3",
				resolution: "1280x720",
			});
		});
	});

	test.each(FORMATS)(
		"a smaller one on a number of its own can be picked, %s, and the size fits it at once",
		async (_case, input_mode, resolution) => {
			await choose(input_mode, resolution);
			await plug(main(1), large(3), small(4));
			expect(getConfig()).toMatchObject({ resolution });

			expect(await save({ source: "video4" })).toMatchObject({ success: true });
			expect(getConfig()).toMatchObject({
				source: "video4",
				resolution: "720p",
			});
		},
	);

	test("the operator is told at every pick that lowers the size", async () => {
		const told = () =>
			stream.notices.filter(
				([, key]) => key === "notifications.encoderModeClamped",
			).length;
		await choose("mjpeg", "2160p");
		await plug(main(1), large(3), small(4));
		expect(told()).toBe(0);

		for (const times of [1, 2]) {
			expect(await save({ source: "video4" })).toMatchObject({ success: true });
			expect(told()).toBe(times);
			await save({
				source: "video3",
				input_mode: "mjpeg",
				resolution: "2160p",
			});
			expect(getConfig()).toMatchObject({ resolution: "2160p" });
		}
	});

	describe("a switch during a stream", () => {
		const medium = sized("MEDIUM", "5-8", [
			["uvc_h264", H264],
			[1080, 720],
		]);
		const switchTo = (id: string) =>
			applySwitchInputFollow(id, { success: true, active_input: id });
		const isTold = () => stream.raised.has(CLAMPED_MODE_NOTIFICATION);
		beforeEach(() => {
			spyOn(notifications, "notificationRemove").mockImplementation(
				(name) => stream.raised.delete(name) as never,
			);
		});
		const startsAgainWith = async (input_id: string, resolution: string) => {
			await stop();
			expect(await start()).toMatchObject({ success: true });
			expect(stream.peer.starts().at(-1)?.params).toMatchObject({
				input_id,
				resolution,
			});
		};
		const goLive = async (...format: Parameters<typeof choose>) => {
			await choose(...format);
			await plug(main(1), large(3), small(4), medium(5));
			expect(await start()).toMatchObject({ success: true });
		};

		test.each(FORMATS)(
			"to a smaller one fits the size, %s, and the next Start asks for it",
			async (_case, ...format) => {
				await goLive(...format);

				switchTo("video4");
				expect(getConfig()).toMatchObject({
					source: "video4",
					resolution: "720p",
				});
				expect(isTold()).toBe(true);
				await startsAgainWith("video4", "1280x720");
			},
		);

		test("to a smaller one that took the number of the one on air fits it too", async () => {
			await goLive("mjpeg", "2160p");
			await plug(main(1));
			await plug(main(1), small(3));
			expect(getConfig()).toMatchObject({ resolution: "2160p" });

			switchTo("video3");
			await startsAgainWith("video3", "1280x720");
		});

		test("and back has the size from before again, without the notice", async () => {
			await goLive(undefined, "1080p");
			switchTo("video4");

			switchTo("video3");
			const size = { resolution: "1080p", framerate: 30 };
			expect(getConfig()).toMatchObject(size);
			expect(await Bun.file(getConfigFilePath()).json()).toMatchObject(size);
			expect(isTold()).toBe(false);
			await startsAgainWith("video3", "1920x1080");
		});

		test("and on to a larger one has the closest size to the one from before", async () => {
			await goLive("mjpeg", "2160p");
			switchTo("video4");

			switchTo("video5");
			expect(getConfig()).toMatchObject({ resolution: "1080p" });
			expect(isTold()).toBe(true);
		});

		test("and back keeps a size that was saved in between", async () => {
			await goLive("mjpeg", "2160p");
			switchTo("video5");
			await save({ resolution: "720p" });

			switchTo("video3");
			expect(getConfig()).toMatchObject({ resolution: "720p" });
		});

		describe("and back has the format from before again", () => {
			const MJPEG_4K = { input_mode: "mjpeg", resolution: "2160p" } as const;
			const startsAgainIn4K = async (input_id: string) => {
				expect(getConfig()).toMatchObject({
					...MJPEG_4K,
					pipeline: "usb_mjpeg",
				});
				expect(isTold()).toBe(false);
				await startsAgainWith(input_id, "3840x2160");
				expect(stream.peer.starts().at(-1)?.params).toMatchObject({
					pipeline: "usb_mjpeg",
					input_mode: "mjpeg",
				});
			};
			beforeEach(() => goLive("mjpeg", "2160p"));

			test("and the other camera never gets it", async () => {
				switchTo("video5");
				expect(getConfig().input_mode).toBeUndefined();

				switchTo("video3");
				await startsAgainIn4K("video3");
			});

			test("over a third one", async () => {
				for (const id of ["video4", "video5", "video3"]) switchTo(id);
				await startsAgainIn4K("video3");
			});

			test("also under a new number", async () => {
				switchTo("video4");
				await plug(main(1), small(4), medium(5), large(6));
				switchTo("video6");
				await startsAgainIn4K("video6");
			});

			test("also with a second one of its serial, which does not get it", async () => {
				const twin = sized(
					"LARGE",
					"5-9",
					[["uvc_h264", H264], [1080]],
					[["mjpeg", MJPEG], [2160]],
				);
				switchTo("video4");
				await plug(main(1), large(3), small(4), twin(6));
				switchTo("video6");
				expect(getConfig().input_mode).toBeUndefined();

				switchTo("video3");
				expect(getConfig()).toMatchObject(MJPEG_4K);
				await save({ input_mode: "uvc_h264", resolution: "1080p" });
				switchTo("video4");
				switchTo("video3");
				expect(getConfig()).toMatchObject({ input_mode: "uvc_h264" });
			});

			test("but not one without an identity, which its number does not tell apart", async () => {
				const nameless = (row: ReturnType<typeof large>) =>
					({ ...row, stable_id: undefined }) as typeof row;
				await stop();
				await plug(main(1), nameless(large(3)), small(4));
				await save({ source: "video3" });
				await save(MJPEG_4K);
				expect(await start()).toMatchObject({ success: true });
				switchTo("video4");
				await plug(main(1), nameless(medium(3)), small(4));

				switchTo("video3");
				expect(getConfig().input_mode).toBeUndefined();
				await startsAgainWith("video3", "1920x1080");
			});

			test("each camera its own", async () => {
				switchTo("video4");
				await save({ input_mode: "uvc_h265" });
				switchTo("video3");
				expect(getConfig()).toMatchObject(MJPEG_4K);

				switchTo("video4");
				expect(getConfig()).toMatchObject({ input_mode: "uvc_h265" });
			});

			test("but not one that a pick has dropped since", async () => {
				switchTo("video4");
				await save({ source: "video3" });
				switchTo("video4");

				switchTo("video3");
				expect(getConfig().input_mode).toBeUndefined();
			});

			test("but not in the next stream", async () => {
				switchTo("video4");
				await startsAgainWith("video4", "1280x720");

				switchTo("video3");
				expect(getConfig().input_mode).toBeUndefined();
			});
		});

		test("and back in the next stream keeps the size of that stream", async () => {
			await goLive(undefined, "1080p");
			switchTo("video4");
			await startsAgainWith("video4", "1280x720");

			switchTo("video3");
			expect(getConfig()).toMatchObject({ resolution: "720p" });
		});

		test("is in the marker of the stream before it is in the settings file", async () => {
			await goLive(undefined, "1080p");
			const marked: (string | undefined)[] = [];
			using _saves = spyOn(
				configSaves,
				"announceConfigSave",
			).mockImplementation(() => {
				marked.push(readArmedStreamMarker()?.config.source);
			});

			switchTo("video4");
			expect(new Set(marked)).toEqual(new Set(["video4"]));
		});
	});

	test("a pick changes no size that the new one can do", async () => {
		await choose("mjpeg", "2160p");
		await plug(main(1), large(3), small(4));
		await save({ resolution: "720p" });

		expect(await save({ source: "video4" })).toMatchObject({ success: true });
		expect(getConfig()).toMatchObject({ resolution: "720p", framerate: 30 });
	});

	test("every size can be saved while the list has not named the chosen one yet", async () => {
		const twin = sized("LARGE", "5-8", [
			["uvc_h264", H264],
			[1080, 720],
		]);
		await save({ composition: null });
		await plug(main(1), large(3), twin(4));
		await plug(main(1));
		await plugWhileEngineLists([main(1)], [main(1), large(3)]);
		await save({ source: "video3" });
		expect(getConfig().source_stable_id).toBeUndefined();
		await plugWhileEngineLists(
			[main(1), small(3)],
			[main(1), small(3), large(5)],
		);

		expect(await save({ resolution: "1080p" })).toMatchObject({
			success: true,
		});
		await plugWhileEngineLists(
			[main(1), small(3)],
			[main(1), small(3), large(5)],
		);
		expect(getConfig().source_stable_id).toBeUndefined();
		expect(getConfig()).toMatchObject({ resolution: "1080p" });
	});

	test("a choice saved without an identity goes by its number", async () => {
		await choose(undefined, "1080p");
		delete getConfig().source_stable_id;
		await plug(main(1), small(3));

		expect(await save({ resolution: "1080p" })).toMatchObject({
			success: false,
			error: "device_mode_unsupported",
		});
	});

	describe("a stream restored after an engine failure asks its camera only for what it can do", () => {
		const hdmiInput = (number: number) =>
			engineDevice(
				`video${number}`,
				"hdmi",
				[
					{
						media_type: "video/x-raw",
						pipeline_kind: "hdmi",
						caps: [cap(1920, 1080, "30/1", "video/x-raw")],
					},
				],
				"HDMI",
				"port:platform:fdee0000.hdmi-controller",
			);
		const KINDS: Record<string, string> = {
			libuvch264: "uvc_h264",
			usb_mjpeg: "mjpeg",
			hdmi: "hdmi",
		};
		const canDo = (params: Record<string, unknown> | undefined) => {
			const { input_id, input_mode, pipeline, resolution } = params ?? {};
			const kind = input_mode ?? KINDS[String(pipeline)];
			return plugged
				.find((row) => row.input_id === input_id)
				?.modes?.find((mode) => mode.pipeline_kind === kind)
				?.caps.some((row) => `${row.width}x${row.height}` === resolution);
		};
		const onAirWith = async (
			input_mode: "mjpeg" | undefined,
			resolution: "2160p" | "1080p",
		) => {
			await choose(input_mode, resolution);
			await plug(main(1), large(3), small(4), hdmiInput(7));
			// As the real engine: a Start is refused when its camera cannot do what it asks for.
			stream.peer.handleStart((params, answer, refused) => {
				if (canDo(params)) return answer();
				forgetStart(params);
				refused("capture_source_unavailable", {
					capture_causes: [
						{ device: String(params?.input_id), cause: "negotiation-failed" },
					],
				});
			});
			expect(await start()).toMatchObject({ success: true });
		};
		const switchTo = (id: string) =>
			applySwitchInputFollow(id, {
				success: true,
				active_input: id,
				gap_ms: 1,
			});
		const asked = () => {
			const { input_id, input_mode, pipeline, resolution } =
				stream.peer.starts().at(-1)?.params ?? {};
			return [input_id, pipeline, input_mode, resolution];
		};
		const withoutMjpeg = sized("LARGE", "5-6", [
			["uvc_h264", H264],
			[1080, 720],
		]);
		const AS_LAUNCHED = ["usb_mjpeg", "mjpeg", "3840x2160"];
		const H264_1080 = ["libuvch264", undefined, "1920x1080"];
		const SMALL = ["libuvch264", undefined, "1280x720"];
		const HDMI = ["hdmi", undefined, "1920x1080"];

		test.each([
			["with another format", "mjpeg", "2160p", "video4", SMALL],
			["with smaller sizes only", undefined, "1080p", "video4", SMALL],
			["that is an HDMI input", undefined, "1080p", "video7", HDMI],
		] as const)(
			"after a switch to one %s",
			async (_which, input_mode, resolution, id, own) => {
				await onAirWith(input_mode, resolution);
				switchTo(id);

				expect(await engineDies()).toBe("recovered");
				expect(asked()).toEqual([id, ...own]);
				expect(await engineDies()).toBe("recovered");
				expect(asked()).toEqual([id, ...own]);
			},
		);

		test("after a switch, also under a new number", async () => {
			await onAirWith("mjpeg", "2160p");
			switchTo("video4");
			await plug(main(1), large(3), small(5));

			expect(await engineDies()).toBe("recovered");
			expect(asked()).toEqual(["video5", ...SMALL]);
		});

		test("after a switch there and back, also when it has a new number meanwhile", async () => {
			await onAirWith("mjpeg", "2160p");
			switchTo("video4");
			await plug(main(1), large(5), small(4));
			switchTo("video5");

			expect(await engineDies()).toBe("recovered");
			expect(asked()).toEqual(["video5", ...AS_LAUNCHED]);
		});

		test("after a switch, whatever format is saved for the next Start", async () => {
			await onAirWith("mjpeg", "2160p");
			switchTo("video4");
			expect(
				await save({ input_mode: "uvc_h265", resolution: "720p" }),
			).toMatchObject({
				success: true,
			});

			expect(await engineDies()).toBe("recovered");
			expect(asked()).toEqual(["video4", ...SMALL]);
		});

		test.each([
			["", ["video3"]],
			[", over a third one", ["video7", "video3"]],
		])(
			"after a switch there and back%s, as it was launched",
			async (_way, ids) => {
				await onAirWith("mjpeg", "2160p");
				for (const id of ["video4", ...ids]) switchTo(id);

				expect(await engineDies()).toBe("recovered");
				expect(asked()).toEqual(["video3", ...AS_LAUNCHED]);
			},
		);

		test.each([
			["a size", { resolution: "720p" }, SMALL],
			[
				"a format",
				{ input_mode: "uvc_h265", resolution: "720p" },
				["usb_mjpeg", "uvc_h265", "1280x720"],
			],
		] as const)(
			"after a switch and an Apply of %s",
			async (_what, change, own) => {
				await onAirWith("mjpeg", "2160p");
				switchTo("video4");
				stream.peer.handleChange((_params, reply) => reply("applied"));
				expect(await save({ ...change, apply_now: true })).toMatchObject({
					configChange: { result: "applied" },
				});

				expect(await engineDies()).toBe("recovered");
				expect(asked()).toEqual(["video4", ...own]);
			},
		);

		test.each([
			["size", { resolution: "2160p" }],
			["frame rate", { framerate: 60 }],
		] as const)(
			"after a switch there, an Apply of a %s that only the other one has, and back",
			async (_what, change) => {
				const more = (number: number) => {
					const row = sized("MORE", "5-9", [
						["uvc_h264", H264],
						[2160, 1080],
					])(number);
					const caps = [
						...(row.modes?.[0]?.caps ?? []),
						cap(1920, 1080, "60/1", H264),
					];
					return {
						...row,
						caps,
						modes: [{ media_type: H264, pipeline_kind: "uvc_h264", caps }],
					} as typeof row;
				};
				await onAirWith(undefined, "1080p");
				await plug(main(1), large(3), more(8));
				switchTo("video8");
				stream.peer.handleChange((_params, reply) => reply("applied"));
				expect(await save({ ...change, apply_now: true })).toMatchObject({
					configChange: { result: "applied" },
				});
				switchTo("video3");

				await engineDies();
				expect(stream.peer.starts().at(-1)?.params).toMatchObject({
					input_id: "video3",
					resolution: "1920x1080",
					framerate: 30,
				});
			},
		);

		test.each([
			[
				"2160p",
				"has a portrait size",
				[
					[1920, 1080],
					[1080, 1920],
				],
			],
			["720p", "has one size", [[1920, 1080]]],
		] as const)(
			"after a switch there, an Apply of %s, and back to one that %s",
			async (resolution, _which, sizes) => {
				const own = (number: number) => {
					const caps = sizes.map(([width, height]) =>
						cap(width, height, "30/1", H264),
					);
					return {
						...large(number),
						caps,
						modes: [{ media_type: H264, pipeline_kind: "uvc_h264", caps }],
					} as ReturnType<typeof large>;
				};
				const other = sized("OTHER", "5-9", [
					["uvc_h264", H264],
					[2160, 1080, 720],
				]);
				await onAirWith(undefined, "1080p");
				await plug(main(1), own(3), other(8));
				switchTo("video8");
				stream.peer.handleChange((_params, reply) => reply("applied"));
				expect(await save({ resolution, apply_now: true })).toMatchObject({
					configChange: { result: "applied" },
				});
				switchTo("video3");
				expect(getConfig()).toMatchObject({ resolution: "1080p" });

				expect(await engineDies()).toBe("recovered");
				expect(asked()).toEqual(["video3", ...H264_1080]);
			},
		);

		test("but HDMI for the size it had, whatever signal it has now", async () => {
			await onAirWith(undefined, "1080p");
			await stop();
			await save({ source: "video7" });
			await save({ resolution: "1080p", framerate: 30 });
			expect(await start()).toMatchObject({ success: true });
			// The real engine opens HDMI in its signal and takes every size.
			stream.peer.handleStart((_params, answer) => answer());
			const low = hdmiInput(7);
			const caps = [cap(1280, 720, "30/1", "video/x-raw")];
			await plug(main(1), large(3), {
				...low,
				caps,
				modes: [{ media_type: "video/x-raw", pipeline_kind: "hdmi", caps }],
			} as typeof low);

			expect(await engineDies()).toBe("recovered");
			expect(asked()).toEqual(["video7", ...HDMI]);
		});

		test("after a switch there and back, when it has lost its format meanwhile", async () => {
			await onAirWith("mjpeg", "2160p");
			switchTo("video4");
			await plug(main(1), small(4));
			await plug(main(1), withoutMjpeg(3), small(4));
			switchTo("video3");

			expect(await engineDies()).toBe("recovered");
			expect(asked()).toEqual(["video3", ...H264_1080]);
		});

		test.each([
			["a Start", () => start()],
			["an automatic Start", () => autoStartStream()],
		] as const)(
			"and %s does too, when it has lost its format meanwhile",
			async (_which, again) => {
				await onAirWith("mjpeg", "2160p");
				switchTo("video4");
				await plug(main(1), small(4));
				await plug(main(1), withoutMjpeg(3), small(4));
				switchTo("video3");
				await stop();

				await again();
				expect(asked()).toEqual(["video3", ...H264_1080]);
				expect(getIsStreaming()).toBe(true);
			},
		);

		test("in its own format, when it lists another one first", async () => {
			const h265First = sized(
				"LARGE",
				"5-6",
				[
					["uvc_h265", "video/x-h265"],
					[2160, 1080],
				],
				[["uvc_h264", H264], [1080]],
			);
			const huge = sized("HUGE", "5-9", [["uvc_h264", H264], [2160]]);
			await onAirWith(undefined, "1080p");
			await plug(main(1), h265First(3), huge(8));
			switchTo("video8");
			stream.peer.handleChange((_params, reply) => reply("applied"));
			expect(
				await save({ resolution: "2160p", apply_now: true }),
			).toMatchObject({ configChange: { result: "applied" } });
			switchTo("video3");

			expect(await engineDies()).toBe("recovered");
			expect(asked()).toEqual(["video3", ...H264_1080]);
		});

		test("as it was launched, when the engine lists its sizes without their formats", async () => {
			await onAirWith("mjpeg", "2160p");
			const { modes: _byFormat, ...flat } = large(3);
			await plug(main(1), flat as (typeof plugged)[number]);
			stream.peer.handleStart((_params, answer) => answer());

			expect(await engineDies()).toBe("recovered");
			expect(asked()).toEqual(["video3", ...AS_LAUNCHED]);
		});

		test("in the default format it has now, when it has lost the one of its launch", async () => {
			const mjpegOnly = (number: number) => {
				const row = sized("LARGE", "5-6", [
					["mjpeg", MJPEG],
					[2160, 1080],
				])(number);
				return { ...row, kind: "mjpeg" } as typeof row;
			};
			await onAirWith(undefined, "1080p");
			await plug(main(1), mjpegOnly(3));
			expect(await engineDies()).toBe("recovered");
			expect(asked()).toEqual(["video3", "usb_mjpeg", undefined, "1920x1080"]);

			const both = sized(
				"LARGE",
				"5-6",
				[["uvc_h264", H264], [720]],
				[["mjpeg", MJPEG], [1080]],
			);
			await plug(main(1), both(3));
			expect(await engineDies()).toBe("recovered");
			expect(asked()).toEqual(["video3", "usb_mjpeg", undefined, "1920x1080"]);
		});

		test("after a switch and an Apply of a camera", async () => {
			const both = sized(
				"BOTH",
				"5-9",
				[["uvc_h264", H264], [1080]],
				[["mjpeg", MJPEG], [1080]],
			);
			await onAirWith(undefined, "1080p");
			await plug(main(1), large(3), small(4), both(8));
			switchTo("video4");
			for (const next of [
				{ source: "video8" },
				{ input_mode: "mjpeg", resolution: "1080p" },
			] as const)
				expect(await save(next)).toMatchObject({ success: true });
			stream.peer.handleChange((_params, reply) => reply("applied"));
			expect(await save({ source: "video8", apply_now: true })).toMatchObject({
				configChange: { result: "applied" },
			});

			expect(await engineDies()).toBe("recovered");
			expect(asked()).toEqual(["video8", "usb_mjpeg", undefined, "1920x1080"]);
		});

		describe("with cameras that have no identity", () => {
			const nameless = (row: (typeof plugged)[number]) =>
				({ ...row, stable_id: undefined }) as typeof row;

			test.each([
				["there", ["video4"], ["video4", ...SMALL]],
				["there and back", ["video4", "video3"], undefined],
			] as const)("after a switch %s", async (_way, ids, own) => {
				await onAirWith("mjpeg", "2160p");
				await stop();
				await plug(main(1), nameless(large(3)), nameless(small(4)));
				await save({ source: "video3" });
				await save({ input_mode: "mjpeg", resolution: "2160p" });
				expect(await start()).toMatchObject({ success: true });
				const launched = asked();
				for (const id of ids) switchTo(id);

				expect(await engineDies()).toBe("recovered");
				expect(asked()).toEqual(own ? [...own] : launched);
			});
		});

		test("after a switch there and back, with a second one of its serial plugged in between", async () => {
			const twin = sized("LARGE", "5-8", [["uvc_h264", H264], [1080]]);
			await onAirWith("mjpeg", "2160p");
			switchTo("video4");
			await plug(main(1), large(3), small(4), twin(5));
			switchTo("video3");

			expect(await engineDies()).toBe("recovered");
			expect(asked()).toEqual(["video3", ...AS_LAUNCHED]);
		});

		test("after a switch to one whose formats the engine does not say, as it was launched", async () => {
			await onAirWith("mjpeg", "2160p");
			switchTo("video4");
			await plug(main(1), large(3), { ...small(4), modes: [], caps: [] });

			await engineDies();
			expect(asked()).toEqual(["video4", ...AS_LAUNCHED]);
		});

		test.each([
			["format", "video4", "uvc_h265", "720p"],
			["size", "video3", "uvc_h264", "1080p"],
		] as const)(
			"when one without the %s of the lost one has its number",
			async (_what, source, input_mode, resolution) => {
				const plain = sized("PLAIN", "5-8", [["uvc_h264", H264], [720]]);
				await onAirWith(undefined, "1080p");
				await stop();
				await save({ source });
				await save({ input_mode, resolution });
				expect(await start()).toMatchObject({ success: true });
				await plug(main(1), plain(source === "video3" ? 3 : 4));

				expect(await engineDies()).toBe("recovered");
				expect(asked()).toEqual([source, ...SMALL]);
			},
		);

		test("when one that can do the same has the number of the lost one, as it was launched", async () => {
			await onAirWith("mjpeg", "2160p");
			await plug(main(1), spare(3));

			expect(await engineDies()).toBe("recovered");
			expect(asked()).toEqual(["video3", ...AS_LAUNCHED]);
		});

		test("when another one has the number of the lost one, and again when that is back", async () => {
			await onAirWith("mjpeg", "2160p");
			await plug(main(1), hdmiInput(3));

			expect(await engineDies()).toBe("recovered");
			expect(asked()).toEqual(["video3", ...HDMI]);

			await plug(main(1), hdmiInput(3), large(5));
			expect(await engineDies()).toBe("recovered");
			expect(asked()).toEqual(["video5", "libuvch264", undefined, "1920x1080"]);
		});
	});
});

describe("another main camera in a layout, its first one alone on air", () => {
	const press = (input_id: string) =>
		call(switchInputProcedure, { input_id }, context());
	type Pair = Pick<
		ReturnType<typeof getConfig>,
		"source" | "source_stable_id" | "composition"
	>;
	const identities = ({ source_stable_id, composition }: Pair) => [
		source_stable_id,
		composition?.secondary_stable_id,
	];
	/** The saved pair by identity, the same in memory and on disk. */
	const savedPair = async () => {
		const pair = identities(getConfig());
		expect(identities(await Bun.file(getConfigFilePath()).json())).toEqual(
			pair,
		);
		return pair;
	};
	const running = () => {
		const record = readArmedStreamMarker()?.config;
		if (record === undefined) throw new Error("the stream has no record");
		return record;
	};
	const [MAIN, INSET, OTHER] = [main(1), inset(2), other(3)].map(
		({ stable_id }) => stable_id,
	);
	const NAMES = new Map([
		[MAIN, "MAIN"],
		[INSET, "INSET"],
		[OTHER, "OTHER"],
	]);
	beforeEach(async () => {
		expect(await start()).toMatchObject({ success: true });
		await plug(main(1));
		setMockActiveEncodeProvider(() => ({
			codec: "h264",
			resolution: "1920x1080",
			framerate: 30,
			active_input: "video1",
		}));
	});
	afterEach(() => setMockActiveEncodeProvider(null));

	test.each<[string, number, string[], (string | undefined)[]]>([
		["to the second one", 2, ["video2"], [INSET, MAIN]],
		["to it under a new number", 5, ["video5"], [INSET, MAIN]],
		["to it, twice", 2, ["video2", "video2"], [INSET, MAIN]],
		["to it and back", 2, ["video2", "video1"], [MAIN, INSET]],
		["to the main one", 2, ["video1"], [MAIN, INSET]],
		["to a third one", 2, ["video3"], [OTHER, INSET]],
		["to a third one, then it", 2, ["video3", "video2"], [INSET, OTHER]],
		["to it, then a third one", 2, ["video2", "video3"], [OTHER, MAIN]],
	])(
		"Switch %s: saves two cameras, and the next Start has both",
		async (_case, number, presses, pair) => {
			await plug(main(1), inset(number), other(3));
			for (const id of presses) {
				expect(await press(id)).toMatchObject({ success: true });
				const now = await savedPair();
				expect(new Set(now).size).toBe(2);
				expect(identities(running())).toEqual(now);
			}
			expect(await savedPair()).toEqual(pair);

			await stop();
			expect(await start()).toMatchObject({ success: true });
			expect([mainOnAir.at(-1), onAir.at(-1)]).toEqual(
				pair.map((id) => NAMES.get(id)),
			);
		},
	);

	test("a Switch that arrives after a Stop and a new pick changes nothing", async () => {
		// Without a stream the registry only looks whether the camera is there.
		const registry = spyOn(deviceRegistry, "switchInput").mockImplementation(
			async (active_input) => ({ success: true, active_input, gap_ms: 1 }),
		);
		try {
			await plug(inset(2), other(3));
			const link = Promise.withResolvers<void>();
			const late = link.promise.then(() => press("video2"));

			await stop();
			expect(await save({ source: "video3" })).toMatchObject({ success: true });
			expect(await savedPair()).toEqual([OTHER, INSET]);
			const settings = async () => ({
				memory: structuredClone(getConfig()),
				disk: await Bun.file(getConfigFilePath()).text(),
			});
			const before = await settings();

			link.resolve();
			const answer = await late;
			expect(await settings()).toEqual(before);
			expect(answer).toEqual({ success: false, error: "NOT_STREAMING" });
			expect(registry).not.toHaveBeenCalled();
			expect(getPendingAudioFollowAsrc()).toBeNull();

			expect(await start()).toMatchObject({ success: true });
			expect([mainOnAir.at(-1), onAir.at(-1)]).toEqual(["OTHER", "INSET"]);
		} finally {
			registry.mockRestore();
		}
	});

	test("a stream restored after an engine failure has both too", async () => {
		await plug(main(1), inset(2));
		expect(await press("video2")).toMatchObject({ success: true });

		expect(await engineDies()).toBe("recovered");
		expect([mainOnAir.at(-1), onAir.at(-1)]).toEqual(["INSET", "MAIN"]);
	});

	/** The engine lists it without an identity, as before it has read one. */
	const nameless = (row: ReturnType<typeof main>) =>
		({ ...row, stable_id: undefined }) as typeof row;

	test("Switch to a third one before a list names it: it is saved, and named by the next list", async () => {
		await plug(main(1), nameless(other(3)));
		expect(await press("video3")).toMatchObject({ success: true });
		expect(getConfig().source).toBe("video3");
		expect(await savedPair()).toEqual([undefined, INSET]);

		await plug(main(1), inset(2), other(3));
		expect(await savedPair()).toEqual([OTHER, INSET]);
		expect(running().source_stable_id).toBe(OTHER);
	});

	// The limit: nothing tells at the press that it is the second one.
	test("Switch to the second one under a new number before a list names it: the next Start is refused", async () => {
		await plug(main(1), nameless(inset(3)));
		expect(await press("video3")).toMatchObject({ success: true });
		await plug(main(1), inset(3));
		await stop();
		const starts = mainOnAir.length;
		expect(await start()).toMatchObject(UNAVAILABLE);
		expect(mainOnAir).toHaveLength(starts);
	});

	test("a stream restored after that has the camera that was on air", async () => {
		await plug(main(1), nameless(inset(3)));
		expect(await press("video3")).toMatchObject({ success: true });
		await plug(main(1), inset(3));

		expect(await engineDies()).toBe("recovered");
		// Alone, as it was: that switch had ended the layout.
		expect([mainOnAir.at(-1), onAir.at(-1)]).toEqual(["INSET", undefined]);
	});

	test.each([
		["for the next Start", false],
		["applied to the stream", true],
	])(
		"the second one picked as the main one, %s: they change places",
		async (_case, apply_now) => {
			await plug(main(1), inset(2));
			const picked = await save({
				source: "video2",
				input_mode: "uvc_h264",
				apply_now,
			});
			expect(picked).toMatchObject({ success: true });
			expect(await savedPair()).toEqual([INSET, MAIN]);
			if (apply_now) expect(identities(running())).toEqual([INSET, MAIN]);

			await stop();
			expect(await start()).toMatchObject({ success: true });
			expect([mainOnAir.at(-1), onAir.at(-1)]).toEqual(["INSET", "MAIN"]);
		},
	);

	test.each<[string, (saved: Pair) => void]>([
		[
			"the second one was saved without an identity",
			({ composition }) => delete composition?.secondary_stable_id,
		],
		[
			"the second one was unplugged before a list named it",
			({ composition }) => {
				if (composition) composition.secondary_stable_id = "unplugged:video2";
			},
		],
		[
			"the main one was saved without an identity",
			(saved) => delete saved.source_stable_id,
		],
	])(
		"Switch to the second one, when %s: they change places",
		async (_case, forget) => {
			await plug(main(1), inset(5));
			forget(getConfig());
			saveConfig();
			const { source, source_stable_id } = getConfig();

			expect(await press("video5")).toMatchObject({ success: true });
			expect(await savedPair()).toEqual([INSET, source_stable_id]);
			expect(getConfig().composition?.secondary_input_id).toBe(source);
		},
	);

	test("a twin of the second one is another camera", async () => {
		await plug(main(1), inset(2), twin(4));
		expect(await press("video4")).toMatchObject({ success: true });
		const [twinId, second] = await savedPair();
		expect(twinId).not.toBe(second);
		expect(getConfig().composition?.secondary_input_id).toBe("video2");

		expect(await press("video2")).toMatchObject({ success: true });
		expect(await savedPair()).toEqual([second, twinId]);
	});

	describe("the pair that is written", () => {
		const LETTERS = new Map([
			[MAIN, "A"],
			[INSET, "B"],
			[OTHER, "C"],
		]);
		const PLACES = {
			"each on its number": () => [main(1), inset(2), other(3)],
			"B on a new number": () => [main(1), inset(5), other(3)],
			"C on B's old number": () => [main(1), inset(5), other(2)],
			"B on A's old number, A away": () => [inset(1), other(3)],
		};
		type Place = keyof typeof PLACES;
		/**
		 * The pair after a pick of B and of C. Without an identity the layout has the camera at
		 * its number, as at a Start. "-" is when no camera has that number, or its camera was
		 * unplugged: nothing tells which one it was, so the pick replaces A, and the second
		 * place stays. "kept" is when the pick is B, and A's entry cannot take its place.
		 */
		const OUTCOMES: Record<string, Record<Place, [string, string]>> = {
			known: {
				"each on its number": ["B/A", "C/B"],
				"B on a new number": ["B/A", "C/B"],
				"C on B's old number": ["B/A", "C/B"],
				"B on A's old number, A away": ["B/A", "C/B"],
			},
			missing: {
				"each on its number": ["B/A", "C/B"],
				"B on a new number": ["B/-", "C/-"],
				"C on B's old number": ["B/C", "C/A"],
				"B on A's old number, A away": ["B/-", "C/-"],
			},
			"unplugged before it had one": {
				"each on its number": ["B/A", "C/-"],
				"B on a new number": ["B/-", "C/-"],
				"C on B's old number": ["B/-", "C/A"],
				"B on A's old number, A away": ["B/-", "C/-"],
			},
		};
		const ROUTES = {
			"picked for the next Start": (source: string) => save({ source }),
			"applied to the stream": (source: string) =>
				save({ source, input_mode: "uvc_h264", apply_now: true }),
			"switched to": press,
		};
		const rows = Object.entries(OUTCOMES).flatMap(([second, places]) =>
			Object.entries(places).flatMap(([place, outcomes]) =>
				["known", "missing"].flatMap((first) =>
					(["B", "C"] as const).flatMap((pick, index) =>
						Object.keys(ROUTES).map((route) => {
							// The number of A is B's by now, and nothing else is saved of A.
							const isNobody =
								first === "missing" &&
								second === "known" &&
								pick === "B" &&
								place.includes("A away");
							const outcome = isNobody ? "kept" : (outcomes[index] ?? "");
							return [pick, route, place, first, second, outcome] as const;
						}),
					),
				),
			),
		);

		const entries = ({
			source,
			source_stable_id,
			composition,
		}: ReturnType<typeof getConfig>) => [
			{ number: source, id: source_stable_id },
			{
				number: composition?.secondary_input_id,
				id: composition?.secondary_stable_id,
			},
		];
		const letter = ({ number, id }: ReturnType<typeof entries>[number]) =>
			LETTERS.get(
				id ?? plugged.find(({ input_id }) => input_id === number)?.stable_id,
			) ?? "-";

		test.each(rows)(
			"%s %s, %s, identity of A %s and of B %s: %s",
			async (pick, route, place, first, second, outcome) => {
				if (route.startsWith("picked")) await stop();
				await plug(...PLACES[place as Place]());
				const config = getConfig();
				if (config.composition === undefined) throw new Error("no layout");
				if (first === "missing")
					Object.assign(config, {
						source: "video1",
						source_stable_id: undefined,
					});
				if (second !== "known")
					Object.assign(config.composition, {
						secondary_input_id: "video2",
						secondary_stable_id:
							second === "missing" ? undefined : "unplugged:video2",
					});
				saveConfig();
				const before = await Bun.file(getConfigFilePath()).text();
				const entryBefore = entries(config)[1] ?? {};
				const secondBefore = letter(entryBefore);

				const picked = plugged.find(
					({ stable_id }) => LETTERS.get(stable_id) === pick,
				);
				const answer = await ROUTES[route as keyof typeof ROUTES](
					String(picked?.input_id),
				);
				const now = await Bun.file(getConfigFilePath()).text();
				expect(JSON.parse(now)).toMatchObject(
					JSON.parse(
						JSON.stringify({
							source: config.source,
							composition: config.composition,
						}),
					),
				);
				if (outcome === "kept") {
					expect(now).toBe(before);
					// The picture is another one after a Switch, and that is all it says.
					const isSwitch = route === "switched to";
					expect(answer).toMatchObject(
						isSwitch
							? { success: true, source_saved: false }
							: { success: false },
					);
					return;
				}
				expect(answer).not.toHaveProperty("source_saved");
				expect(answer).toMatchObject({ success: true });
				const [mainEntry, secondEntry] = entries(config);
				expect(secondEntry).not.toEqual(mainEntry);
				expect(config.composition).toMatchObject({
					layout: LAYOUT.layout,
					alpha: LAYOUT.alpha,
				});
				const pair = [mainEntry, secondEntry].map((entry) =>
					letter(entry ?? {}),
				);
				expect(pair.join("/")).toBe(outcome);
				expect(new Set(pair).size).toBe(2);
				// A is gone only for a camera that is not known to have the second place.
				if (!pair.includes("A")) {
					expect(pick).not.toBe(secondBefore as typeof pick);
					expect(secondEntry).toEqual(entryBefore);
				}

				if (place.includes("A away")) return;
				await stop();
				// Without its second camera a layout does not start, whatever was picked.
				if (outcome.includes("-"))
					return expect(await start()).toMatchObject(UNAVAILABLE);
				expect(await start()).toMatchObject({ success: true });
				const names = new Map([
					["MAIN", "A"],
					["INSET", "B"],
					["OTHER", "C"],
				]);
				expect(
					[mainOnAir.at(-1), onAir.at(-1)].map((name) =>
						names.get(String(name)),
					),
				).toEqual(pair);
			},
		);

		test("the main one, picked again when nothing tells which the second one is", async () => {
			await stop();
			await plug(main(1), inset(5));
			Object.assign(getConfig().composition ?? {}, {
				secondary_input_id: "video2",
				secondary_stable_id: undefined,
			});
			saveConfig();
			expect(await save({ source: "video1" })).toMatchObject({ success: true });
			expect(await savedPair()).toEqual([MAIN, undefined]);
		});

		test("the main one, picked again on the number of a second one without an identity", async () => {
			await stop();
			await plug(main(1), inset(5));
			Object.assign(getConfig().composition ?? {}, {
				secondary_input_id: "video2",
				secondary_stable_id: undefined,
			});
			saveConfig();
			await plug(main(2), inset(5));
			expect(await save({ source: "video2" })).toMatchObject({ success: true });
			expect(await savedPair()).toEqual([MAIN, undefined]);
		});

		test("a source that is no camera does not get the second place", async () => {
			await stop();
			await plug(main(1), inset(2), other(3));
			expect(await save({ source: "hdmi" })).toMatchObject({ success: true });
			const before = await Bun.file(getConfigFilePath()).text();
			expect(await save({ source: "video2" })).toMatchObject({
				success: false,
			});
			expect(await Bun.file(getConfigFilePath()).text()).toBe(before);
			expect(await save({ source: "video3" })).toMatchObject({ success: true });
			expect(await savedPair()).toEqual([OTHER, INSET]);
		});
	});

	describe("a source and a layout in one save", () => {
		const SAME_CAMERA = {
			success: false,
			error: "composition_same_camera",
			applied: {},
		};
		const layoutWith = (secondary_input_id: string) => ({
			"as a change": { composition_patch: { secondary_input_id } },
			"as a whole": { composition: { ...LAYOUT, secondary_input_id } },
		});
		const WAYS = (["as a change", "as a whole"] as const).flatMap((way) => [
			[way, "for the next Start", {}] as const,
			[
				way,
				"applied to the stream",
				{ input_mode: "uvc_h264", apply_now: true },
			] as const,
		]);
		/** All that CeraUI has saved. */
		const everything = async () => ({
			memory: structuredClone(getConfig()),
			disk: await Bun.file(getConfigFilePath()).text(),
		});
		const startsWith = async (...pair: string[]) => {
			await stop();
			expect(await start()).toMatchObject({ success: true });
			expect([mainOnAir.at(-1), onAir.at(-1)]).toEqual(pair);
		};
		beforeEach(() => plug(main(1), inset(2), other(3)));

		test.each(WAYS)(
			"one camera for both, layout %s, %s: refused, and nothing is saved or sent",
			async (way, _when, how) => {
				expect(await save({ source: "hdmi" })).toMatchObject({ success: true });
				expect(await save(layoutWith("video3")[way])).toMatchObject({
					success: true,
				});
				const before = await everything();
				const changes = onAir.length;
				const both = { source: "video2", ...layoutWith("video2")[way] };
				expect(await save({ ...both, ...how })).toEqual(SAME_CAMERA);
				expect(await everything()).toEqual(before);
				expect(onAir).toHaveLength(changes);

				// And nothing is held back for later.
				expect(await save({ source: "video1" })).toMatchObject({
					success: true,
				});
				expect(await savedPair()).toEqual([MAIN, OTHER]);
			},
		);

		test.each(WAYS)(
			"the second one picked beside a new second one, layout %s, %s: saved",
			async (way, _when, how) => {
				expect(await save({ source: "hdmi" })).toMatchObject({ success: true });
				const saving = { source: "video2", ...layoutWith("video3")[way] };
				expect(await save({ ...saving, ...how })).toMatchObject({
					success: true,
					applied: {
						source: "video2",
						composition: { secondary_input_id: "video3" },
					},
				});
				expect(await savedPair()).toEqual([INSET, OTHER]);
				await startsWith("INSET", "OTHER");
			},
		);

		test.each(
			WAYS.flatMap(([way, when, how]) => [
				["the main one", way, when, "video1", how] as const,
				["the second one", way, when, "video2", how] as const,
				["a third one", way, when, "video3", how] as const,
			]),
		)(
			"%s for both, layout %s, %s: refused, and nothing is saved or sent",
			async (_which, way, _when, id, how) => {
				const before = await everything();
				const changes = onAir.length;
				expect(
					await save({ source: id, ...layoutWith(id)[way], ...how }),
				).toEqual(SAME_CAMERA);
				expect(await everything()).toEqual(before);
				expect(onAir).toHaveLength(changes);
			},
		);

		describe("a layout alone, with the main camera as its second one", () => {
			const namesTheMain = async (
				layout: Parameters<typeof save>[0],
				how = {},
			): Promise<void> => {
				const before = await everything();
				const changes = onAir.length;
				expect(await save({ ...layout, ...how })).toEqual(SAME_CAMERA);
				expect(await everything()).toEqual(before);
				expect(onAir).toHaveLength(changes);
			};
			const noIdentity = (row: ReturnType<typeof main>) => ({
				...row,
				stable_id: undefined,
			});
			const savedByNumber = () => {
				Object.assign(getConfig(), { source_stable_id: undefined });
				saveConfig();
			};

			test.each(WAYS)(
				"layout %s, %s: refused, and nothing is saved or sent",
				async (way, _when, how) => {
					await namesTheMain(layoutWith("video1")[way], how);
					// Its layout is as before, and takes another second one.
					expect(await save(layoutWith("video3")[way])).toMatchObject({
						success: true,
					});
					expect(await savedPair()).toEqual([MAIN, OTHER]);
				},
			);

			test("under a new number: refused", async () => {
				await plug(main(5), inset(2));
				await namesTheMain(layoutWith("video5")["as a change"]);
			});

			test("both known by one number alone: refused", async () => {
				await plug(noIdentity(main(1)), inset(2));
				savedByNumber();
				await namesTheMain(layoutWith("video1")["as a change"]);
			});

			test.each([
				["the main one was saved by its number alone", main(1), MAIN],
				["the camera on its number has none", noIdentity(other(1)), undefined],
			] as const)(
				"an identity is missing, %s: nothing tells, and it is saved",
				async (_what, camera, identity) => {
					await plug(camera, inset(2));
					if (identity !== undefined) savedByNumber();
					const main = getConfig().source_stable_id;
					expect(await save(layoutWith("video1")["as a change"])).toMatchObject(
						{ success: true },
					);
					expect(getConfig().source_stable_id).toBe(main);
					expect(getConfig().composition).toMatchObject({
						secondary_input_id: "video1",
					});
				},
			);

			test("saved so before: its opacity can change, and it can be turned off", async () => {
				Object.assign(getConfig().composition ?? {}, {
					secondary_input_id: "video1",
					secondary_stable_id: MAIN,
				});
				saveConfig();
				expect(await save({ composition_patch: { alpha: 0.5 } })).toMatchObject(
					{ success: true },
				);
				expect(await save({ composition: null })).toMatchObject({
					success: true,
				});
				expect(await savedPair()).toEqual([MAIN, undefined]);
			});
		});

		// The engine lets a pick alone change the places, and refuses a layout with it twice.
		test("the second one picked, and another opacity with it: they change places, and the stream does not take it", async () => {
			const both = { source: "video2", composition_patch: { alpha: 0.5 } };
			const before = await everything();
			const changes = onAir.length;
			expect(
				await save({ ...both, input_mode: "uvc_h264", apply_now: true }),
			).toEqual(SAME_CAMERA);
			expect(await everything()).toEqual(before);
			expect(onAir).toHaveLength(changes);

			expect(await save(both)).toMatchObject({
				success: true,
				applied: {
					source: "video2",
					composition: { secondary_input_id: "video1", alpha: 0.5 },
				},
			});
			expect(await savedPair()).toEqual([INSET, MAIN]);
			await startsWith("INSET", "MAIN");
		});

		test("the saved cameras are others by the time a change is applied: they stay, and it is not answered as saved", async () => {
			const reached = Promise.withResolvers<() => void>();
			stream.peer.handleChange((_params, reply) =>
				reached.resolve(() => reply("applied")),
			);
			const applying = save({
				source: "video2",
				input_mode: "uvc_h264",
				apply_now: true,
			});
			const reply = await reached.promise;
			// No save gets through meanwhile. This is the file edited by hand.
			Object.assign(getConfig(), {
				source: "hdmi",
				source_stable_id: undefined,
			});
			saveConfig();
			const before = await everything();
			reply();
			expect(await applying).toEqual({
				success: false,
				error: "composition_stale",
				applied: {},
			});
			expect(await everything()).toEqual(before);
			expect(running().source).toBe("video2");

			expect(await save({ source: "video3" })).toMatchObject({ success: true });
			expect(await savedPair()).toEqual([OTHER, INSET]);
		});
	});

	const engineHasNoLayouts = () => {
		const { features: _none, ...caps } = CAPS;
		return capabilities.getCapabilities({
			fetchEngineCapabilities: async () => ({
				caps,
				schemaVersion: SCHEMA_VERSION,
			}),
			fetchEngineDevices: async () => ({ devices: plugged }),
		});
	};
	test.each([
		["picked", () => save({ source: "video2" })],
		["switched to", () => press("video2")],
	] as const)(
		"on an engine without layouts a saved one is no reason to refuse its second camera, %s",
		async (_how, choose) => {
			await plug(main(1), inset(2));
			expect(await save({ source: "hdmi" })).toMatchObject({ success: true });
			await engineHasNoLayouts();
			const answer = await choose();
			expect(answer).toMatchObject({ success: true });
			expect(answer).not.toHaveProperty("source_saved");
			expect(await savedPair()).toEqual([INSET, undefined]);
			expect(getConfig().composition).toBeUndefined();
		},
	);

	describe("the only camera, at the first Start", () => {
		beforeEach(async () => {
			await stop();
			await plug(inset(2));
			Object.assign(getConfig(), {
				source: undefined,
				source_stable_id: undefined,
				pipeline: undefined,
				selected_video_input: undefined,
			});
			saveConfig();
		});

		test("is the second one of the layout: refused before the engine is asked, and not saved", async () => {
			const starts = mainOnAir.length;
			const asked = sent.length;
			expect(await start()).toMatchObject(UNAVAILABLE);
			expect(await savedPair()).toEqual([undefined, INSET]);
			expect(getConfig().pipeline).toBeUndefined();
			expect(mainOnAir).toHaveLength(starts);
			expect(sent).toHaveLength(asked);
		});

		test("on an engine without layouts: it starts alone, and is saved", async () => {
			await engineHasNoLayouts();
			expect(await start()).toMatchObject({ success: true });
			expect([mainOnAir.at(-1), onAir.at(-1)]).toEqual(["INSET", undefined]);
			expect(await savedPair()).toEqual([INSET, undefined]);
		});
	});

	test("a source that is no camera is saved as ever", async () => {
		await plug();
		await stop();
		applySwitchInputFollow("hdmi", { success: true, active_input: "hdmi" });
		expect(getConfig().source).toBe("hdmi");
		expect(getConfig().composition?.secondary_stable_id).toBe(INSET);
	});
});
