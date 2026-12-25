/*
 * A saved picture shape and a saved camera orientation against every engine a
 * device can meet, through the paths nobody presses anything for: autostart, a
 * live Apply and the idle preview. An engine on a real socket shows what each of
 * them sends; the saved file and the notices are read after every case.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
	type CaptureMode,
	type GetCapabilitiesResult,
	PICTURE_SHAPE_FEATURE,
	SOURCE_ORIENTATION_FEATURE,
	SOURCE_ORIENTATION_UNAVAILABLE,
} from "@ceraui/cerastream";
import {
	fromEngineResolution,
	offersBothOrientations,
	resolveOrientedCapture,
} from "@ceraui/rpc";
import type { StreamingSetConfigInput } from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";
import type { RuntimeConfig } from "../helpers/config-schemas.ts";
import { getConfigFilePath, loadConfig } from "../modules/config.ts";
import { groupDeviceCaps } from "../modules/streaming/capabilities.ts";
import {
	applyObservedDevicesAndBroadcast,
	applyObservedEngineDevices,
	getSourcesMessage,
	resetEngineDeviceCache,
} from "../modules/streaming/sources.ts";
import { autoStartStream } from "../modules/streaming/streamloop/autostart.ts";
import { previewStartCapture } from "../modules/ui/preview-proxy.ts";
import {
	setConfigProcedure,
	streamingStartProcedure,
	streamingStopProcedure,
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
	OSMO_STABLE,
} from "./helpers/dual-mode-camera.ts";
import { engineReads } from "./helpers/preview-pipe.ts";
import { productionStream } from "./helpers/production-stream.ts";

const BOTH = [PICTURE_SHAPE_FEATURE, SOURCE_ORIENTATION_FEATURE];
/** `cached` is what the capability cache was last told; the engine's own answer decides. */
const ENGINES = {
	old: { schema: "0.33.0", features: [], cached: [] },
	capable: { schema: undefined, features: BOTH, cached: BOTH },
	unavailable: { schema: undefined, features: [], cached: BOTH },
} as const;
type EngineName = keyof typeof ENGINES;
const ENGINE_NAMES = Object.keys(ENGINES) as EngineName[];

const caps = (features: readonly string[]): GetCapabilitiesResult => ({
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "3840x2160",
	},
	encoder: {
		codecs: ["h264", "h265"],
		bitrate_range: { min: 500, max: 50000, unit: "kbps" },
	},
	sources: ["libuvch264", "usb_mjpeg"].map((id) => ({
		id,
		supports_audio: true,
		supports_resolution_override: true,
		supports_framerate_override: true,
		default_resolution: "1920x1080",
		default_framerate: 30,
	})),
	features: [...features],
});

type Tuple = readonly [width: number, height: number, fps: number];
const camera = (...tuples: Tuple[]) =>
	engineDevice(
		"video1",
		"uvc_h264",
		[
			{
				media_type: H264,
				pipeline_kind: "uvc_h264",
				caps: tuples.map(([width, height, fps]) =>
					cap(width, height, fps === 23.98 ? "24000/1001" : `${fps}/1`, H264),
				),
			},
		] satisfies CaptureMode[],
		"DJIPocket3: OsmoPocket3",
		OSMO_STABLE,
	);
const POCKET3 = camera(
	[3840, 2160, 30],
	[1920, 1080, 30],
	[1280, 720, 30],
	[1080, 1920, 30],
);

let stream: Awaited<ReturnType<typeof productionStream>>;
let starts: Record<string, unknown>[];
let engineCamera: typeof POCKET3;

async function engine(
	name: EngineName,
	config: Partial<RuntimeConfig>,
	listed = POCKET3,
): Promise<void> {
	const { schema, features, cached } = ENGINES[name];
	starts = [];
	engineCamera = listed;
	stream = await productionStream({
		name: "picture-choices",
		caps: caps(cached),
		peer: {
			receipts: true,
			features,
			...(schema === undefined ? {} : { schema }),
			devices: () => [engineCamera],
		},
		config: {
			pipeline: "libuvch264",
			source: "video1",
			selected_video_input: "video1",
			framerate: 30,
			...config,
		},
	});
	applyObservedEngineDevices([listed]);
	stream.peer.handleStart((params, answer) => {
		starts.push(params);
		answer();
	});
	stream.peer.handleStop((params, reply) => {
		stream.peer.setFacts({
			...vacantFacts,
			last_end: releasedEnd(String(params?.attempt_id)),
		});
		stream.peer.useNextStream(STREAM_Y);
		reply("released");
	});
}

afterEach(async () => {
	await call(streamingStopProcedure, undefined, context());
	await stream.close();
	resetEngineDeviceCache();
});

const context = () => ({ context: makeRpcContext() });
const savedFile = async (): Promise<Record<string, unknown>> =>
	Bun.file(getConfigFilePath()).json();
/** The notices about a saved choice, whatever else a start reports. */
const choiceNotices = () =>
	stream.notices.filter(([name]) => name.endsWith("-unsupported"));

const CHOICES = {
	picture_shape: {
		saved: "vertical",
		absentOnCapable: "widescreen",
		notice: [
			"picture-shape-unsupported",
			"notifications.pictureShapeUnsupported",
		],
	},
	source_orientation: {
		saved: "portrait",
		absentOnCapable: undefined,
		notice: [
			"source-orientation-unsupported",
			"notifications.sourceOrientationUnsupported",
		],
	},
} as const;

describe("autostart", () => {
	const cases = ENGINE_NAMES.flatMap((name) =>
		(["picture_shape", "source_orientation"] as const).flatMap((field) =>
			[CHOICES[field].saved, undefined].map(
				(saved) => [name, field, saved] as const,
			),
		),
	);
	test.each(cases)(
		"on the %s engine with %s saved as %p",
		async (name, field, saved) => {
			const choice = CHOICES[field];
			await engine(name, { [field]: saved });
			const before = await savedFile();

			await autoStartStream();

			expect(starts).toHaveLength(1);
			expect(starts[0]).toMatchObject({
				resolution: "1920x1080",
				framerate: 30,
				input_id: "video1",
			});
			expect(starts[0]?.[field]).toBe(
				name === "capable" ? (saved ?? choice.absentOnCapable) : undefined,
			);
			expect(starts[0]).not.toHaveProperty("locked_size");
			expect(await savedFile()).toEqual(before);
			expect(before[field]).toBe(saved);
			expect(choiceNotices()).toEqual(
				name === "capable" || saved === undefined ? [] : [[...choice.notice]],
			);
		},
	);
});

describe("a live Apply of the shape", () => {
	const APPLIES = {
		"shape-only": { picture_shape: "vertical" },
		mixed: { picture_shape: "vertical", resolution: "720p" },
	} as const satisfies Record<string, StreamingSetConfigInput>;
	test.each(
		ENGINE_NAMES.flatMap((name) =>
			(["shape-only", "mixed"] as const).map((kind) => [name, kind] as const),
		),
	)("on the %s engine, %s", async (name, kind) => {
		await engine(name, {});
		await autoStartStream();
		expect(starts).toHaveLength(1);
		const before = await savedFile();
		stream.peer.handleChange((_params, reply) =>
			reply("applied", undefined, undefined, "1080x1920"),
		);

		const answer = await call(
			setConfigProcedure,
			{ ...APPLIES[kind], apply_now: true },
			context(),
		);

		const sent = stream.peer.changes().map(({ params }) => ({
			picture_shape: params?.picture_shape,
			resolution: params?.resolution,
		}));
		if (name === "capable") {
			expect(answer).toMatchObject({
				success: true,
				configChange: { result: "applied" },
			});
			expect(sent).toEqual([
				{
					picture_shape: "vertical",
					resolution: kind === "mixed" ? "1280x720" : undefined,
				},
			]);
			expect(await savedFile()).toEqual({ ...before, ...APPLIES[kind] });
		} else {
			expect(answer).toMatchObject({
				success: false,
				error: "picture_shape_unsupported",
			});
			expect(sent).toEqual([]);
			expect(await savedFile()).toEqual(before);
		}
		expect(choiceNotices()).toEqual([]);
	});
});

describe("the idle preview", () => {
	const START = { action: "start", tier: "webcodecs", input_id: "video1" };
	test.each(
		ENGINE_NAMES.flatMap((name) =>
			(["portrait", undefined] as const).map((saved) => [name, saved] as const),
		),
	)(
		"on the %s engine with the orientation saved as %p",
		async (name, saved) => {
			await engine(name, { source_orientation: saved });
			const before = await savedFile();

			const [frame] = await engineReads(previewStartCapture, [[START]]);

			expect(frame).toEqual(
				name === "capable" && saved !== undefined
					? {
							...START,
							source_orientation: saved,
							input_mode: "uvc_h264",
							resolution: "1920x1080",
							framerate: 30,
						}
					: START,
			);
			expect(await savedFile()).toEqual(before);
			expect(before.source_orientation).toBe(saved);
			expect(choiceNotices()).toEqual(
				name === "capable" || saved === undefined
					? []
					: [[...CHOICES.source_orientation.notice]],
			);
		},
	);
});

describe("the camera's mode never changes the saved output", () => {
	/** The engine opens the mode it ranks first of its own camera, or refuses. */
	function openRankedMode() {
		const opened: unknown[] = [];
		stream.peer.handleStart((params, answer, refuse) => {
			starts.push(params);
			const orientation = params.source_orientation;
			if (orientation !== "portrait" && orientation !== "landscape")
				return answer();
			const mode = resolveOrientedCapture(
				groupDeviceCaps(engineCamera.caps ?? []),
				orientation,
				{
					resolution: fromEngineResolution(String(params.resolution)),
					framerate: Number(params.framerate),
				},
			);
			if (mode === undefined) return refuse(SOURCE_ORIENTATION_UNAVAILABLE);
			opened.push(mode);
			answer();
		});
		return opened;
	}
	const start = () => call(streamingStartProcedure, {}, context());
	const output = async () => {
		const { resolution, framerate } = await savedFile();
		return { resolution, framerate };
	};

	const asymmetric = camera(
		[1920, 1080, 60],
		[1280, 720, 30],
		[1080, 1920, 30],
	);

	const dualFormat = engineDevice(
		"video1",
		"uvc_h264",
		[
			{
				media_type: H264,
				pipeline_kind: "uvc_h264",
				caps: [cap(1920, 1080, "60/1", H264), cap(1280, 720, "30/1", H264)],
			},
			{
				media_type: MJPEG,
				pipeline_kind: "mjpeg",
				caps: [
					cap(1920, 1080, "60/1", MJPEG),
					cap(1280, 720, "30/1", MJPEG),
					cap(1080, 1920, "30/1", MJPEG),
				],
			},
		],
		"Dual format camera",
		OSMO_STABLE,
	);
	test("an explicit oriented MJPEG pick on a legacy selection survives discovery and Start", async () => {
		await engine("capable", {}, dualFormat);
		await loadConfig();
		expect(await savedFile()).not.toHaveProperty("source_stable_id");
		const pick = {
			input_mode: "mjpeg",
			source_orientation: "landscape",
			resolution: "1080p",
			framerate: 30,
		} as const;
		expect(
			await call(setConfigProcedure, { ...pick }, context()),
		).toMatchObject({ success: true });
		applyObservedDevicesAndBroadcast([dualFormat]);
		await loadConfig();
		const disk = await savedFile();
		const row = getSourcesMessage().sources.find(({ id }) => id === "video1");
		expect(await start()).toMatchObject({ success: true });
		expect(disk).toMatchObject({
			...pick,
			pipeline: "usb_mjpeg",
			source_stable_id: OSMO_STABLE,
		});
		expect(row).toMatchObject({ selectedInputMode: "mjpeg" });
		expect(starts[0]).toMatchObject({
			...pick,
			resolution: "1920x1080",
			pipeline: "usb_mjpeg",
		});
	});

	for (const [identity, anchor, live] of [
		["replacement", OSMO_STABLE, "usb:replacement"],
		["missing live identity", OSMO_STABLE, undefined],
		["unconfirmed legacy format", undefined, OSMO_STABLE],
	] as const) {
		test(`${identity} cannot change the selected camera's oriented output`, async () => {
			await engine(
				"capable",
				{
					source_stable_id: anchor,
					input_mode: "mjpeg",
					pipeline: "usb_mjpeg",
					source_orientation: "landscape",
				},
				dualFormat,
			);
			applyObservedDevicesAndBroadcast([{ ...dualFormat, stable_id: live }]);
			const row = getSourcesMessage().sources.find(({ id }) => id === "video1");
			expect(row).toMatchObject({ selectedInputMode: "uvc_h264" });
			expect((await savedFile()).source_stable_id).toBe(anchor);
			expect(await output()).toEqual({ resolution: "1080p", framerate: 30 });
		});
	}

	for (const [resolution, framerate, pixels] of [
		["4k", 30, "3840x2160"],
		["1080p", 23.98, "1920x1080"],
		["1080p", 24, "1920x1080"],
	] as const) {
		test(`a resolution-only save preserves oriented ${resolution} at ${framerate} through Start`, async () => {
			await engine(
				"capable",
				{ resolution: "720p", framerate, source_orientation: "landscape" },
				camera([1920, 1080, framerate], [1080, 1920, framerate]),
			);
			await loadConfig();
			expect(
				await call(setConfigProcedure, { resolution }, context()),
			).toMatchObject({ success: true });
			applyObservedDevicesAndBroadcast([engineCamera]);
			await loadConfig();
			expect(await output()).toEqual({ resolution, framerate });
			expect(await start()).toMatchObject({ success: true });
			expect(starts[0]).toMatchObject({
				resolution: pixels,
				framerate,
				source_orientation: "landscape",
			});
		});
	}

	for (const [name, listed, remaining] of [
		["capable", camera([3840, 2160, 30], [1920, 1080, 30]), undefined],
		["old", POCKET3, "portrait"],
	] as const) {
		test(`discovery on the ${name} engine preserves 2160p60 through reload and rescan when Portrait cannot be sent`, async () => {
			const target = { resolution: "2160p", framerate: 60 } as const;
			await engine(name, {
				...target,
				source_stable_id: OSMO_STABLE,
				source_orientation: "portrait",
			});
			applyObservedDevicesAndBroadcast([listed]);
			const first = await savedFile();
			await loadConfig();
			applyObservedDevicesAndBroadcast([listed]);
			const second = await savedFile();
			for (const saved of [first, second]) {
				expect(saved.source_orientation).toBe(remaining);
				expect(saved).toMatchObject(target);
			}

			expect(
				await call(setConfigProcedure, { source_orientation: null }, context()),
			).toMatchObject({ success: true });
			applyObservedDevicesAndBroadcast([listed]);
			expect(await output()).toEqual({ resolution: "2160p", framerate: 30 });
		});
	}

	test("after Portrait disappears, an unanchored camera keeps 2160p60 across renumbering but a replacement does not inherit it", async () => {
		const target = { resolution: "2160p", framerate: 60 } as const;
		await engine("capable", target);
		expect(
			await call(
				setConfigProcedure,
				{ source_orientation: "portrait" },
				context(),
			),
		).toMatchObject({ success: true });
		expect(await savedFile()).not.toHaveProperty("source_stable_id");
		const reduced = camera([3840, 2160, 30], [1920, 1080, 30]);
		applyObservedDevicesAndBroadcast([reduced]);
		expect(await savedFile()).not.toHaveProperty("source_orientation");
		expect(await output()).toEqual(target);

		await loadConfig();
		const moved = {
			...reduced,
			input_id: "video2",
			device_path: "/dev/video2",
		};
		applyObservedDevicesAndBroadcast([moved]);
		expect((await savedFile()).source).toBe("video2");
		expect(await output()).toEqual(target);
		await loadConfig();
		applyObservedDevicesAndBroadcast([moved]);
		expect(await output()).toEqual(target);

		applyObservedDevicesAndBroadcast([{ ...moved, stable_id: undefined }]);
		expect(await output()).toEqual(target);
		applyObservedDevicesAndBroadcast([
			{ ...moved, stable_id: "usb:replacement" },
		]);
		expect(await output()).toEqual({ resolution: "2160p", framerate: 30 });
	});

	test("discovery preserves oriented output but still clamps an omitted orientation", async () => {
		await engine("capable", { source_orientation: "landscape" }, asymmetric);
		applyObservedDevicesAndBroadcast([engineCamera]);
		expect(await output()).toEqual({ resolution: "1080p", framerate: 30 });
		expect(
			await call(setConfigProcedure, { source_orientation: null }, context()),
		).toMatchObject({ success: true });
		applyObservedDevicesAndBroadcast([engineCamera]);
		expect(await output()).toEqual({ resolution: "1080p", framerate: 60 });
	});

	test("1080p30 stays saved when the camera steps down to 720p30", async () => {
		await engine(
			"capable",
			{
				resolution: "720p",
				framerate: 30,
				source_orientation: "landscape",
			},
			asymmetric,
		);
		// Load normal runtime defaults before the first save, as on boot.
		await loadConfig();
		expect(
			await call(
				setConfigProcedure,
				{ resolution: "1080p", framerate: 30 },
				context(),
			),
		).toMatchObject({ success: true });
		expect(await output()).toEqual({ resolution: "1080p", framerate: 30 });
		applyObservedDevicesAndBroadcast([engineCamera]);
		await loadConfig();
		const opened = openRankedMode();
		const before = await savedFile();

		expect(await start()).toMatchObject({ success: true });

		expect(opened).toEqual([{ width: 1280, height: 720, framerate: 30 }]);
		expect(starts[0]).toMatchObject({ resolution: "1920x1080", framerate: 30 });
		expect(await output()).toEqual({ resolution: "1080p", framerate: 30 });
		expect(await savedFile()).toEqual(before);
	});

	describe("a size below every mode of the saved orientation", () => {
		beforeEach(() =>
			engine(
				"capable",
				{
					resolution: "720p",
					framerate: 25,
					source_orientation: "portrait",
				},
				camera([1280, 720, 25], [1080, 1920, 30]),
			),
		);

		test("is the closest one that fits, when nobody tapped Start", async () => {
			const opened = openRankedMode();
			await autoStartStream();
			expect(opened).toEqual([{ width: 1080, height: 1920, framerate: 30 }]);
			expect(starts[0]).toMatchObject({
				source_orientation: "portrait",
				resolution: "1920x1080",
				framerate: 30,
			});
		});

		test("is adjusted once the camera is listed", async () => {
			applyObservedDevicesAndBroadcast([engineCamera]);
			expect(await output()).toEqual({ resolution: "1080p", framerate: 30 });
			expect((await savedFile()).source_orientation).toBe("portrait");
		});
	});

	describe.each([
		["30 and 24", [30, 24]],
		["30, 24, 20, 15 and 10", [30, 24, 20, 15, 10]],
	] as const)("a turned camera with %s fps, but no 25", (_rates, rates) => {
		// The engine takes any listed rate at or below the one asked for, here 24.
		test.each(["portrait", "landscape"] as const)(
			"keeps 25 fps in %s, and an automatic Start asks for it",
			async (source_orientation) => {
				const want = { resolution: "1080p", framerate: 25 } as const;
				await engine(
					"capable",
					{ ...want, source_orientation },
					camera(
						...rates.flatMap((rate): Tuple[] => [
							[1920, 1080, rate],
							[1080, 1920, rate],
						]),
					),
				);
				for (const framerate of [29.97, 25] as const)
					expect(
						await call(setConfigProcedure, { ...want, framerate }, context()),
					).toMatchObject({ success: true });
				applyObservedDevicesAndBroadcast([engineCamera]);
				expect(await output()).toEqual(want);

				await autoStartStream();
				expect(starts[0]).toMatchObject({
					source_orientation,
					resolution: "1920x1080",
					framerate: 25,
				});
			},
		);
	});

	describe("a format picked before CeraUI saved which camera it is for", () => {
		const picked = (modes: [number, number][], jpeg: [number, number][]) =>
			engineDevice(
				"video1",
				"uvc_h264",
				[
					{
						media_type: H264,
						pipeline_kind: "uvc_h264",
						caps: modes.map(([w, h]) => cap(w, h, "30/1", H264)),
					},
					{
						media_type: MJPEG,
						pipeline_kind: "mjpeg",
						caps: jpeg.map(([w, h]) => cap(w, h, "30/1", MJPEG)),
					},
				],
				"Dual format camera",
				OSMO_STABLE,
			);

		test("a size that this format has stays when Portrait is picked", async () => {
			await engine(
				"capable",
				{ pipeline: "usb_mjpeg", input_mode: "mjpeg", resolution: "720p" },
				picked(
					[
						[1920, 1080],
						[1080, 1920],
					],
					[
						[1280, 720],
						[720, 1280],
					],
				),
			);
			expect(
				await call(
					setConfigProcedure,
					{ source_orientation: "portrait" },
					context(),
				),
			).toMatchObject({ success: true });
			expect(await output()).toEqual({ resolution: "720p", framerate: 30 });
			applyObservedDevicesAndBroadcast([engineCamera]);
			expect(await output()).toEqual({ resolution: "720p", framerate: 30 });
		});

		test("so does one without an orientation", async () => {
			await engine(
				"capable",
				{ pipeline: "usb_mjpeg", input_mode: "mjpeg", resolution: "2160p" },
				picked([[1920, 1080]], [[3840, 2160]]),
			);
			applyObservedDevicesAndBroadcast([engineCamera]);
			expect(await output()).toEqual({ resolution: "2160p", framerate: 30 });
			expect(await start()).toMatchObject({ success: true });
			expect(starts[0]).toMatchObject({
				input_mode: "mjpeg",
				resolution: "3840x2160",
			});
		});
	});

	test("720p25 stays saved when a camera left with only Portrait 1080p30 is refused, and no picker is offered for it", async () => {
		await engine(
			"capable",
			{
				resolution: "720p",
				framerate: 25,
				source_orientation: "portrait",
			},
			camera([1280, 720, 25], [1080, 1920, 30]),
		);
		openRankedMode();
		const before = await savedFile();
		engineCamera = camera([1080, 1920, 30]);

		expect(await start()).toMatchObject({
			success: false,
			failure: {
				class: "start_invalid",
				code: "source_orientation_unavailable",
				retriable: false,
			},
		});

		expect(starts[0]).toMatchObject({
			source_orientation: "portrait",
			resolution: "1280x720",
			framerate: 25,
		});
		expect(await output()).toEqual({ resolution: "720p", framerate: 25 });
		expect(await savedFile()).toEqual(before);

		applyObservedEngineDevices([engineCamera]);
		const listed = getSourcesMessage().sources.find(
			({ id }) => id === "video1",
		);
		expect(listed).toHaveProperty("inputModes");
		expect(offersBothOrientations(listed)).toBe(false);
		expect(await output()).toEqual({ resolution: "720p", framerate: 25 });
	});
});
