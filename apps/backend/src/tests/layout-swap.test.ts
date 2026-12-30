import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
	type ActiveEncode,
	type GetCapabilitiesResult,
	SCHEMA_VERSION,
} from "@ceraui/cerastream";
import { call } from "@orpc/server";
import { getConfig, getConfigFilePath } from "../modules/config.ts";
import {
	clearArmedStreamMarker,
	defaultArmedStreamMarkerDeps,
	pinLaunchedAudio,
	pinnedLaunchedAudio,
	writeArmedStreamMarker,
} from "../modules/streaming/armed-stream-marker.ts";
import {
	clearCapabilitiesCache,
	getCapabilities,
} from "../modules/streaming/capabilities.ts";
import { cerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import {
	applyObservedEngineDevices,
	broadcastSources,
	resetEngineDeviceCache,
} from "../modules/streaming/sources.ts";
import { updateStatus } from "../modules/streaming/streaming.ts";
import { resolveLaunchComposition } from "../modules/streaming/streamloop/launch-config.ts";
import { buildInitialStatus } from "../rpc/procedures/status.procedure.ts";
import { switchInputProcedure } from "../rpc/procedures/streaming.procedure.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";
import { useConfigClient } from "./helpers/config-client.ts";
import { engineDevice, OSMO_MODES } from "./helpers/dual-mode-camera.ts";
import { useScratchWorkingDirectory } from "./helpers/scratch-working-directory.ts";

/**
 * A layout of Front and Rear waits for Front, its main camera, and shows Rear alone.
 * The stubbed engine keeps cerastream's rule: Switch to the second camera of a waiting
 * layout swaps the pair, and Switch to any other camera ends the layout.
 */
useScratchWorkingDirectory();
useConfigClient();

const camera = (id: string, name: string) =>
	engineDevice(id, "uvc_h264", OSMO_MODES, name, `usb:${name}`);
const front = (id = "video1") => camera(id, "Front");
const rear = camera("video2", "Rear");
const side = camera("video3", "Side");
const look = { layout: "pip-bottom-left", alpha: 0.5 } as const;
const pair = {
	...look,
	secondary_input_id: "video2",
	secondary_stable_id: "usb:Rear",
};
const swapped = {
	...look,
	secondary_input_id: "video1",
	secondary_stable_id: "usb:Front",
};
const picks = {
	source: "video1",
	source_stable_id: "usb:Front",
	selected_video_input: "video1",
	pipeline: "libuvch264",
	composition: pair,
};
const previousLaunch = pinnedLaunchedAudio();

let caps: GetCapabilitiesResult;
let onAir: string;
let live: string[];
let layout: { main: string; second: string } | undefined;
let proven: boolean;
let report: Partial<ActiveEncode>;
let sent: string[];
/** What happens after the engine has switched and before CeraUI hears of it. */
let beforeAnswer: () => void;
let stubs: { mockRestore(): void }[];

function encode(): ActiveEncode {
	const waits = layout !== undefined && onAir !== layout.main;
	return {
		codec: "h264",
		resolution: "1920x1080",
		framerate: 30,
		passthrough: false,
		pipeline_playing: true,
		active_input: onAir,
		switch_targets: live.map((input_id) => ({ input_id, kind: "capture" })),
		capture: {
			state: "degraded",
			live_inputs: live,
			degraded_inputs: ["video1", "video2"]
				.filter((input_id) => !live.includes(input_id))
				.map((input_id) => ({ input_id, cause: "no_signal" })),
			failover_rate_policy: "retime",
			...(waits && {
				suspension: {
					kind: "composition_primary_absent",
					since_ms: 1,
					resume_attempts: 0,
				},
			}),
		},
		...report,
	};
}

function launched(change: object = {}) {
	pinLaunchedAudio({
		...picks,
		asrc: undefined,
		audio_inputs: undefined,
		acodec: undefined,
		audio_backend: undefined,
		delay: undefined,
		...change,
	});
}

/** What the next Start and a restart after a crash read. */
const records = async (): Promise<unknown[]> => [
	getConfig(),
	JSON.parse(await Bun.file(getConfigFilePath()).text()),
	pinnedLaunchedAudio(),
];
const offer = (): unknown =>
	Reflect.get(buildInitialStatus().status, "layout_swap_input");
const press = (input_id: string) =>
	call(switchInputProcedure, { input_id }, { context: makeRpcContext() });

beforeEach(async () => {
	caps = {
		features: ["composition", "live-program-output"],
		platform: {
			supports_h265: true,
			hardware_accelerated: true,
			max_resolution: "2160p",
		},
		encoder: {
			codecs: ["h264"],
			bitrate_range: { min: 500, max: 50000, unit: "kbps" },
		},
		sources: ["usb_mjpeg", "libuvch264"].map((id) => ({
			id,
			supports_audio: true,
			supports_resolution_override: true,
			supports_framerate_override: true,
			default_resolution: "1080p",
			default_framerate: 30,
		})),
	};
	onAir = "video2";
	live = ["video2"];
	layout = { main: "video1", second: "video2" };
	proven = true;
	report = {};
	sent = [];
	beforeAnswer = () => undefined;
	clearCapabilitiesCache();
	await getCapabilities({
		fetchEngineCapabilities: async () => ({
			caps,
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
	applyObservedEngineDevices([front(), rear, side]);
	Object.assign(getConfig(), structuredClone(picks));
	launched();
	updateStatus(true);
	applyObservedEngineDevices([rear, side]);
	stubs = [
		spyOn(cerastreamBackend, "liveProgram").mockImplementation(() => ({
			caps,
			encode: proven ? encode() : undefined,
			...(proven &&
				caps.features?.includes("live-program-output") && {
					sessionId: "running-stream",
				}),
		})),
		spyOn(cerastreamBackend, "getTelemetry").mockImplementation(
			() =>
				({ active_encode: encode() }) as ReturnType<
					typeof cerastreamBackend.getTelemetry
				>,
		),
		spyOn(cerastreamBackend, "listSwitchTargets").mockImplementation(
			async () => ({
				active_input: onAir,
				switch_targets: live.map((input_id) => ({ input_id, kind: "capture" })),
			}),
		),
		spyOn(cerastreamBackend, "switchInput").mockImplementation(
			async ({ input_id }) => {
				sent.push(input_id);
				layout =
					layout !== undefined && input_id === layout.second
						? { main: input_id, second: layout.main }
						: undefined;
				onAir = input_id;
				beforeAnswer();
				return { active_input: input_id, mode: "manual" };
			},
		),
	];
});

afterEach(() => {
	for (const stub of stubs) stub.mockRestore();
	updateStatus(false);
	pinLaunchedAudio(previousLaunch);
	clearArmedStreamMarker();
	resetEngineDeviceCache();
	clearCapabilitiesCache();
});

test("the status names the covering camera until the pair is swapped", async () => {
	expect(offer()).toBe("video2");
	await press("video2");
	expect(offer()).toBeNull();
});

test("Switch on the covering camera swaps the pair on air, in the settings and in the stream's record", async () => {
	expect(await press("video2")).toMatchObject({
		success: true,
		active_input: "video2",
	});
	expect(sent).toEqual(["video2"]);
	expect(layout).toEqual({ main: "video2", second: "video1" });
	const disk = JSON.parse(await Bun.file(getConfigFilePath()).text());
	for (const record of [getConfig(), disk, pinnedLaunchedAudio()])
		expect(record).toMatchObject({
			source: "video2",
			source_stable_id: "usb:Rear",
			composition: swapped,
		});
});

test("a later press, also from another tab, keeps the swapped layout", async () => {
	await press("video2");
	expect(await press("video2")).toMatchObject({
		success: true,
		active_input: "video2",
	});
	expect(layout).toEqual({ main: "video2", second: "video1" });
	expect(getConfig().composition).toEqual(swapped);
});

test("two tabs that press at the same time swap the pair once", async () => {
	const answers = await Promise.all([press("video2"), press("video2")]);
	expect(answers.filter(({ success }) => success)).toHaveLength(1);
	expect(layout).toEqual({ main: "video2", second: "video1" });
	expect(getConfig()).toMatchObject({ source: "video2", composition: swapped });
});

test("without a proven program the press changes nothing", async () => {
	proven = false;
	expect(offer()).toBeNull();
	expect(await press("video2")).toEqual({
		success: false,
		error: "SWITCH_FAILED",
	});
	expect(sent).toEqual([]);
	expect(getConfig()).toMatchObject({ source: "video1", composition: pair });
});

const withheld: [string, () => void][] = [
	[
		"an engine that would end the layout",
		() => {
			caps.features = ["composition"];
		},
	],
	[
		"a passthrough stream, which cannot switch",
		() => {
			report = { passthrough: true, switch_targets: [] };
		},
	],
	[
		"a picture that is changing by itself",
		() => {
			const { capture } = encode();
			if (capture)
				report = {
					capture: { ...capture, transition: { kind: "resume", since_ms: 2 } },
				};
		},
	],
	[
		"a third camera that covers for both",
		() => {
			onAir = "video3";
			live = ["video3"];
		},
	],
	[
		"a black picture",
		() => {
			onAir = "standby";
			live = [];
		},
	],
	[
		"a main source that is not a camera",
		() =>
			launched({
				source: "rtmp",
				source_stable_id: undefined,
				selected_video_input: undefined,
			}),
	],
	["a stream whose pair nobody knows", () => pinLaunchedAudio(undefined)],
	[
		"a camera that the list does not have yet",
		() => applyObservedEngineDevices([side]),
	],
	[
		"another camera on the second one's number",
		() => applyObservedEngineDevices([camera("video2", "Other"), side]),
	],
	[
		"a layout that waits for its second camera",
		() => {
			onAir = "video1";
			live = ["video1"];
		},
	],
];
test.each(withheld)("the status offers no swap for %s", (_, arrange) => {
	arrange();
	expect(offer()).toBeNull();
});

test("the swap is offered as soon as the list has the camera, and refused before", async () => {
	applyObservedEngineDevices([side]);
	expect((await press("video2")).success).toBe(false);
	expect(sent).toEqual([]);
	expect(getConfig()).toMatchObject({ source: "video1", composition: pair });

	applyObservedEngineDevices([rear, side]);
	expect(offer()).toBe("video2");
	expect((await press("video2")).success).toBe(true);
	expect(getConfig()).toMatchObject({ source: "video2", composition: swapped });
});

test.each([
	["loses the camera", [side]],
	["has another one on its number", [camera("video2", "Other"), side]],
])("the swap is saved when the list %s meanwhile", async (_, listed) => {
	beforeAnswer = () => applyObservedEngineDevices(listed);
	expect((await press("video2")).success).toBe(true);
	for (const record of await records())
		expect(record).toMatchObject({
			source: "video2",
			source_stable_id: "usb:Rear",
			composition: swapped,
		});

	expect((await press("video2")).success).toBe(true);
	expect(sent).toEqual(["video2"]);
	expect(layout).toEqual({ main: "video2", second: "video1" });
});

test("a second press after an answer that never came does not end the layout", async () => {
	beforeAnswer = () => {
		throw new Error("The connection to the engine is lost.");
	};
	expect((await press("video2")).success).toBe(false);
	expect((await press("video2")).success).toBe(false);
	expect(sent).toEqual(["video2"]);
	expect(layout).toEqual({ main: "video2", second: "video1" });
});

test("a press on the camera on air is refused when nobody knows what the stream runs", async () => {
	pinLaunchedAudio(undefined);
	expect((await press("video2")).success).toBe(false);
	expect(sent).toEqual([]);
	expect(layout).toEqual({ main: "video1", second: "video2" });
});

test("a second press after a restart of CeraUI keeps the swapped layout", async () => {
	const bootId = defaultArmedStreamMarkerDeps.readBootId();
	if (bootId === undefined) throw new Error("Missing test boot ID");
	writeArmedStreamMarker({ armedAt: 1, bootId, config: picks });
	await press("video2");
	pinLaunchedAudio(undefined);

	expect((await press("video2")).success).toBe(true);
	expect(sent).toEqual(["video2"]);
	expect(layout).toEqual({ main: "video2", second: "video1" });
});

test("a press on a third camera that is on air ends the layout, as it does off air", async () => {
	onAir = "video3";
	live = ["video3"];
	expect((await press("video3")).success).toBe(true);
	expect(sent).toEqual(["video3"]);
	expect(getConfig()).toMatchObject({ source: "video3", composition: pair });
});

test("Switch to the second camera while a third one covers saves both cameras of the pair", async () => {
	onAir = "video3";
	live = ["video3", "video2"];
	expect((await press("video2")).success).toBe(true);
	expect(layout).toEqual({ main: "video2", second: "video1" });
	expect(getConfig()).toMatchObject({ source: "video2", composition: swapped });
});

test("Switch to a second camera that the list does not have yet saves the pair, and its identity once a list has it", async () => {
	onAir = "video3";
	live = ["video3", "video2"];
	applyObservedEngineDevices([side]);
	expect((await press("video2")).success).toBe(true);
	for (const record of await records())
		expect(record).toMatchObject({ source: "video2", composition: swapped });

	applyObservedEngineDevices([rear, side]);
	for (const record of await records())
		expect(record).toMatchObject({
			source: "video2",
			source_stable_id: "usb:Rear",
			composition: swapped,
		});
	expect((await press("video2")).success).toBe(true);
	expect(sent).toEqual(["video2"]);
	expect(layout).toEqual({ main: "video2", second: "video1" });
});

test("an identity that comes late is not for a stream that has started since", async () => {
	onAir = "video3";
	live = ["video3", "video2"];
	applyObservedEngineDevices([side]);
	await press("video2");
	updateStatus(false);
	const next = {
		source: "video3",
		source_stable_id: "usb:Side",
		selected_video_input: "video3",
		composition: undefined,
	};
	launched(next);
	updateStatus(true);

	applyObservedEngineDevices([rear, side]);
	expect(pinnedLaunchedAudio()).toMatchObject(next);
	expect(getConfig()).toMatchObject({
		source: "video2",
		source_stable_id: "usb:Rear",
	});
});

test("Switch to a camera outside the pair leaves the saved second camera alone", async () => {
	live = ["video2", "video3"];
	expect((await press("video3")).success).toBe(true);
	expect(getConfig()).toMatchObject({ source: "video3", composition: pair });
});

test("the next Start runs the swapped pair, also when the missing camera is back under another number", async () => {
	await press("video2");
	applyObservedEngineDevices([rear, side, front("video4")]);
	broadcastSources();
	const back = { ...swapped, secondary_input_id: "video4" };
	expect(getConfig()).toMatchObject({ source: "video2", composition: back });

	updateStatus(false);
	pinLaunchedAudio(undefined);
	const { composition, source } = getConfig();
	if (composition === undefined) throw new Error("The layout is not saved");
	expect(resolveLaunchComposition(composition, source)).toEqual(back);
	expect(source).toBe("video2");
});
