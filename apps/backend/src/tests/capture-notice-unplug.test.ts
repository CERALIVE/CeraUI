import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { captureStatusSchema, SCHEMA_VERSION } from "@ceraui/cerastream";
import type { CaptureDevice } from "@ceraui/rpc/schemas";
import { getConfig } from "../modules/config.ts";
import {
	clearArmedStreamMarker,
	followLiveVideo,
	pinLaunchedAudio,
} from "../modules/streaming/armed-stream-marker.ts";
import {
	clearCapabilitiesCache,
	getCapabilities,
} from "../modules/streaming/capabilities.ts";
import {
	noteCaptureStatus,
	noteSecondCameraLeftOut,
	setCaptureResilienceDepsForTest,
} from "../modules/streaming/capture-resilience.ts";
import {
	applyObservedEngineDevices,
	getSourcesMessage,
	recheckSourceSignals,
	refreshSourcesForHotplug,
	resetEngineDeviceCache,
} from "../modules/streaming/sources.ts";
import { armStreamRestoration } from "../modules/streaming/stream-restoration.ts";
import { useScratchWorkingDirectory } from "./helpers/scratch-working-directory.ts";
import { usbSockets } from "./helpers/usb-sockets.ts";

useScratchWorkingDirectory();

/** The real source list, which drops the row of an unplugged USB camera. */

const usb = (
	input_id: string,
	display_name: string,
	usbPort = "5-1",
): CaptureDevice => ({
	input_id,
	device_path: input_id,
	display_name,
	media_class: "video",
	kind: "uvc_h264",
	stable_id: `usb:${display_name}`,
	physical_group_id: `usb:${usbPort}`,
});
const EMPTY_HDMI: CaptureDevice = {
	input_id: "/dev/video0",
	device_path: "/dev/video0",
	display_name: "HDMI Input",
	media_class: "video",
	kind: "hdmi",
};
const POCKET = usb("/dev/video3", "Pocket 3");
const RODE = usb("/dev/video6", "RODE HDMI");

const listed = () =>
	getSourcesMessage()
		.sources.filter((row) => row.origin === "capture")
		.map((row) => row.id)
		.sort();

function status(live: readonly CaptureDevice[], lost: CaptureDevice[] = []) {
	noteCaptureStatus(
		captureStatusSchema.parse({
			state: "degraded",
			live_inputs: live.map((device) => device.input_id),
			degraded_inputs: [EMPTY_HDMI, ...lost].map((device) => ({
				input_id: device.input_id,
				cause: "no_signal",
			})),
			failover_rate_policy: "retime",
		}),
		true,
		live[0]?.input_id,
	);
}

/** The numbers a listed camera had before, by the one it has now. */
let formerly: Record<string, string[]>;
const shown = new Map<string, unknown>();
/** Every warning put on screen, also one that replaces the same text. */
const raised: unknown[] = [];
const recorded: unknown[] = [];
const lostNotice = (name: string) => [
	["capture-input-lost:/dev/video6", { name, activeCamera: "Pocket 3" }],
];
const lostEvent = (name: string) => [
	["capture_input_lost", { name, activeCamera: false }],
];

const FIELDS = [
	"source",
	"source_stable_id",
	"selected_video_input",
	"composition",
	"last_seen_devices",
	"last_streamed_source",
	"last_streamed_source_stable_id",
	"twin_cameras",
] as const;
let saved: Record<string, unknown>;
let ports: ReturnType<typeof usbSockets>;
const POCKET_PORT = "platform/fc880000.usb/usb5/5-1";
const TWIN_PORT = "platform/fc880000.usb/usb5/5-4";

beforeEach(async () => {
	ports = usbSockets();
	ports.plug([POCKET_PORT, TWIN_PORT]);
	const config = getConfig();
	saved = Object.fromEntries(FIELDS.map((field) => [field, config[field]]));
	for (const field of FIELDS) delete config[field];
	config.last_seen_devices = [];
	resetEngineDeviceCache();
	clearCapabilitiesCache();
	await getCapabilities({
		fetchEngineCapabilities: async () => ({
			caps: {
				platform: {
					supports_h265: true,
					hardware_accelerated: true,
					max_resolution: "1080p",
				},
				encoder: {
					codecs: ["h264"],
					bitrate_range: { min: 500, max: 20000, unit: "kbps" },
				},
				sources: ["hdmi", "libuvch264"].map((id) => ({
					id,
					supports_audio: false,
					supports_resolution_override: true,
					supports_framerate_override: true,
					default_resolution: "1080p",
					default_framerate: 30,
				})),
			},
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});
	Object.assign(config, {
		source: POCKET.input_id,
		source_stable_id: POCKET.stable_id,
		last_streamed_source: POCKET.input_id,
		last_streamed_source_stable_id: POCKET.stable_id,
	});
	applyObservedEngineDevices([EMPTY_HDMI, POCKET, RODE]);
	formerly = {};
	shown.clear();
	raised.length = 0;
	recorded.length = 0;
	setCaptureResilienceDepsForTest({
		sources: () =>
			getSourcesMessage().sources.map((row) => {
				const previousIds = formerly[row.id];
				return row.origin === "capture" && previousIds
					? { ...row, previousIds }
					: row;
			}),
		networkInput: () => false,
		notify: (name, _type, _msg, _s, _p, _d, _a, _key, params) => {
			shown.set(name, params);
			raised.push(params);
		},
		removeNotification: (name) => {
			shown.delete(name);
		},
		emitEvent: (code, params) => {
			recorded.push([code, params]);
		},
		now: () => 10_000,
		setTimer: () => 1,
		clearTimer: () => undefined,
	});
});

afterEach(() => {
	ports.close();
	setCaptureResilienceDepsForTest(null);
	resetEngineDeviceCache();
	clearCapabilitiesCache();
	Object.assign(getConfig(), saved);
});

/** The engine answers with a list that CeraUI asked for now. */
const recheck = (...devices: CaptureDevice[]) =>
	recheckSourceSignals(devices, {
		fetchEngineDevices: async () => ({ devices }),
	});

/** CeraUI starts again during the stream. */
const restart = () => {
	noteCaptureStatus(undefined, false);
	resetEngineDeviceCache();
	shown.clear();
	recorded.length = 0;
};

const unplugFromList = () => applyObservedEngineDevices([EMPTY_HDMI, POCKET]);
const pictureInPicture = () => {
	getConfig().composition = {
		layout: "pip-top-right",
		secondary_input_id: RODE.input_id,
	};
};

for (const [role, setUp] of [
	["backup", () => undefined],
	["second camera of picture-in-picture", pictureInPicture],
] as const) {
	test(`an unplugged ${role} keeps its warning when the engine reports it before the list drops it`, () => {
		setUp();
		status([POCKET, RODE]);
		expect([...shown]).toEqual([]);
		status([POCKET], [RODE]);
		expect([...shown]).toEqual(lostNotice("RODE HDMI"));
		unplugFromList();
		expect(listed()).toEqual(["/dev/video0", "/dev/video3"]);
		status([POCKET], [RODE]);
		status([POCKET], [RODE]);
		expect([...shown]).toEqual(lostNotice("RODE HDMI"));
		expect(recorded).toEqual(lostEvent("RODE HDMI"));
	});

	test(`an unplugged ${role} warns when the list drops it before the engine reports it`, () => {
		setUp();
		status([POCKET, RODE]);
		unplugFromList();
		expect(listed()).toEqual(["/dev/video0", "/dev/video3"]);
		// The engine still counts it as live here.
		status([POCKET, RODE]);
		expect([...shown]).toEqual([]);
		status([POCKET], [RODE]);
		status([POCKET], [RODE]);
		expect([...shown]).toEqual(lostNotice("RODE HDMI"));
		expect(recorded).toEqual(lostEvent("RODE HDMI"));
		noteCaptureStatus(undefined, false);
		expect([...shown]).toEqual([]);
	});
}

test("a second camera without a picture from the start keeps its warning once unplugged", () => {
	pictureInPicture();
	status([POCKET], [RODE]);
	expect([...shown]).toEqual(lostNotice("RODE HDMI"));
	unplugFromList();
	status([POCKET], [RODE]);
	expect([...shown]).toEqual(lostNotice("RODE HDMI"));
	expect(recorded).toEqual(lostEvent("RODE HDMI"));
});

test("a warning keeps the lost camera's name when another one takes its device path", () => {
	status([POCKET, RODE]);
	applyObservedEngineDevices([
		EMPTY_HDMI,
		POCKET,
		usb(RODE.input_id, "Logitech BRIO"),
	]);
	status([POCKET], [RODE]);
	expect([...shown]).toEqual(lostNotice("RODE HDMI"));
});

test("a warning stays while the camera carrying the stream is missing from the list", () => {
	getConfig().last_streamed_source = undefined;
	getConfig().last_streamed_source_stable_id = undefined;
	status([POCKET, RODE]);
	status([POCKET], [RODE]);
	applyObservedEngineDevices([EMPTY_HDMI]);
	expect(listed()).toEqual(["/dev/video0"]);
	status([POCKET], [RODE]);
	expect([...shown]).toEqual(lostNotice("RODE HDMI"));
});

test("a pulled camera is not reported as returned when its twin gets its number, also when the engine still listed it", () => {
	const twin = usb("/dev/video7", "Pocket 3", "5-4");
	applyObservedEngineDevices([EMPTY_HDMI, POCKET, RODE, twin]);
	applyObservedEngineDevices([EMPTY_HDMI, POCKET, RODE]);
	status([RODE, POCKET]);
	ports.plug([]);
	applyObservedEngineDevices([EMPTY_HDMI, POCKET, RODE]);
	status([RODE, POCKET]);
	applyObservedEngineDevices([EMPTY_HDMI, RODE]);
	status([RODE], [POCKET]);
	expect(recorded).toEqual(lostEvent("Pocket 3"));

	ports.plug([TWIN_PORT]);
	const twinInstead = usb(POCKET.input_id, "Pocket 3", "5-4");
	applyObservedEngineDevices([EMPTY_HDMI, RODE, twinInstead]);
	status([RODE, twinInstead]);
	expect(recorded).toEqual(lostEvent("Pocket 3"));

	ports.plug([TWIN_PORT, POCKET_PORT]);
	const back = usb("/dev/video8", "Pocket 3");
	applyObservedEngineDevices([EMPTY_HDMI, RODE, twinInstead, back]);
	status([RODE, twinInstead, back]);
	expect(recorded).toEqual([
		...lostEvent("Pocket 3"),
		["capture_input_returned", { name: "Pocket 3", activeCamera: false }],
	]);
});

describe("the list drops the pulled main camera before the engine reports it lost", () => {
	const BRIO = usb(POCKET.input_id, "Logitech BRIO");
	const POCKET_LOST = lostEvent("Pocket 3")[0];
	const POCKET_BACK = [
		"capture_input_returned",
		{ name: "Pocket 3", activeCamera: false },
	];
	/** Reported lost now. Then another camera gets its number, and it comes back itself. */
	const onlyItsOwnReturnCounts = (other: CaptureDevice) => {
		status([RODE], [POCKET]);
		expect(recorded).toEqual([POCKET_LOST]);
		applyObservedEngineDevices([EMPTY_HDMI, RODE, other]);
		status([RODE, other]);
		status([RODE, other]);
		expect(recorded).toEqual([POCKET_LOST]);

		const back = usb("/dev/video11", "Pocket 3");
		applyObservedEngineDevices([EMPTY_HDMI, RODE, other, back]);
		status([RODE, other, back]);
		status([RODE, other, back]);
		expect(recorded).toEqual([POCKET_LOST, POCKET_BACK]);
	};

	test("another camera on its number is not its return when one more status counted it as live", () => {
		status([POCKET, RODE]);
		applyObservedEngineDevices([EMPTY_HDMI, RODE]);
		status([POCKET, RODE]);
		onlyItsOwnReturnCounts(BRIO);
	});

	test("nor when CeraUI hears of the stream only then, after a restart of its own", () => {
		applyObservedEngineDevices([EMPTY_HDMI, RODE]);
		onlyItsOwnReturnCounts(BRIO);
	});

	test("nor its twin after a list that the engine left unanswered", () => {
		const twin = usb("/dev/video7", "Pocket 3", "5-4");
		applyObservedEngineDevices([EMPTY_HDMI, POCKET, RODE, twin]);
		applyObservedEngineDevices([EMPTY_HDMI, POCKET, RODE]);
		status([POCKET, RODE]);
		// CeraUI's own scan knows the number and the name, not the USB port.
		const { physical_group_id: _port, ...scanned } = POCKET;
		applyObservedEngineDevices([EMPTY_HDMI, scanned, RODE]);
		status([POCKET, RODE]);
		onlyItsOwnReturnCounts(usb(POCKET.input_id, "Pocket 3", "5-4"));
	});

	test("a camera of another name on its number is itself, also without an identity", () => {
		status([POCKET, RODE]);
		status([RODE], [POCKET]);
		const { stable_id: _none, ...nameless } = BRIO;
		applyObservedEngineDevices([EMPTY_HDMI, RODE, nameless]);
		status([RODE, nameless]);
		applyObservedEngineDevices([EMPTY_HDMI, RODE]);
		status([RODE], [nameless]);
		expect(recorded).toEqual([POCKET_LOST, lostEvent("Logitech BRIO")[0]]);
	});
});

describe("a camera the operator chose is away when CeraUI restarts during the stream", () => {
	// A new one every time: meeting a twin changes the saved one in place.
	const savedLayout = () => ({
		layout: "pip-top-right" as const,
		secondary_input_id: RODE.input_id,
		secondary_stable_id: RODE.stable_id,
	});
	const BRIO = usb(RODE.input_id, "Logitech BRIO");
	const rodeBack = usb("/dev/video11", "RODE HDMI");
	const RODE_LOST = lostEvent("RODE HDMI");
	const rodeReturned = [
		...RODE_LOST,
		["capture_input_returned", { name: "RODE HDMI", activeCamera: false }],
	];
	/** The list CeraUI reads first after its restart. */
	const restart = (...cameras: CaptureDevice[]) => {
		noteCaptureStatus(undefined, false);
		resetEngineDeviceCache();
		applyObservedEngineDevices([EMPTY_HDMI, ...cameras]);
	};
	const newCameraGoesLive = () => {
		applyObservedEngineDevices([EMPTY_HDMI, POCKET, BRIO]);
		status([POCKET], [RODE]);
		expect([...shown]).toEqual(lostNotice("RODE HDMI"));
		status([POCKET, BRIO]);
		status([POCKET, BRIO]);
		expect([...shown]).toEqual(lostNotice("RODE HDMI"));
		expect(recorded).toEqual(RODE_LOST);

		applyObservedEngineDevices([EMPTY_HDMI, POCKET, BRIO, rodeBack]);
		status([POCKET, BRIO, rodeBack]);
		expect([...shown]).toEqual([]);
		expect(recorded).toEqual(rodeReturned);
	};
	beforeEach(() => {
		getConfig().composition = savedLayout();
	});

	test("the second one is named, not a new camera that gets its number", () => {
		restart(POCKET);
		status([POCKET], [RODE]);
		expect([...shown]).toEqual(lostNotice("RODE HDMI"));
		newCameraGoesLive();
	});

	test("also when the new camera has the number before CeraUI hears of the stream", () => {
		restart(POCKET, BRIO);
		newCameraGoesLive();
	});

	test("the same goes for the main one", () => {
		const other = usb(POCKET.input_id, "Logitech BRIO");
		restart(RODE, other);
		status([RODE], [POCKET]);
		status([RODE, other]);
		expect(recorded).toEqual(lostEvent("Pocket 3"));
	});

	test("the second one is told from its twin, also by the identity it had before that was met", () => {
		const twin = usb("/dev/video7", "RODE HDMI", "5-4");
		applyObservedEngineDevices([EMPTY_HDMI, POCKET, RODE, twin]);
		getConfig().composition = savedLayout();
		const twinInstead = usb(RODE.input_id, "RODE HDMI", "5-4");
		restart(POCKET, twinInstead);
		const config = getConfig();
		config.composition = savedLayout();
		config.last_seen_devices = config.last_seen_devices?.filter(
			({ stableId }) => stableId !== RODE.stable_id,
		);
		status([POCKET], [RODE]);
		status([POCKET, twinInstead]);
		expect(recorded).toEqual(RODE_LOST);
	});

	test("nobody is lost when the second one is live under another number", () => {
		restart(POCKET, rodeBack, BRIO);
		getConfig().composition = savedLayout();
		status([POCKET, rodeBack], [BRIO]);
		expect([...shown]).toEqual([]);
		expect(recorded).toEqual([]);
	});

	test("no other camera is named when CeraUI does not remember the second one", () => {
		getConfig().last_seen_devices = [];
		restart(POCKET, BRIO);
		status([POCKET], [RODE]);
		expect([...shown]).toEqual([]);
		expect(recorded).toEqual([]);
	});

	test("also when it was pulled before CeraUI had its first list", () => {
		noteCaptureStatus(undefined, false);
		resetEngineDeviceCache();
		status([POCKET, RODE]);
		newCameraGoesLive();
	});

	test("the camera on air is named by the list only", () => {
		noteCaptureStatus(undefined, false);
		resetEngineDeviceCache();
		status([BRIO], [POCKET]);
		// Until then the notice names nobody.
		expect([...shown.keys()]).toEqual(["capture-input-lost:unnamed"]);
		applyObservedEngineDevices([EMPTY_HDMI, BRIO]);
		status([BRIO], [POCKET]);
		expect([...shown.values()]).toEqual([
			{ name: "Pocket 3", activeCamera: "Logitech BRIO" },
		]);
	});

	test("a stream that started without the second one tells that once", () => {
		applyObservedEngineDevices([EMPTY_HDMI, POCKET, BRIO]);
		noteSecondCameraLeftOut(savedLayout(), POCKET.input_id);
		// The engine lists what it could not open at Start.
		status([POCKET], [BRIO]);
		expect([...shown]).toEqual([
			[
				"capture-input-lost:second-camera",
				{ name: "RODE HDMI", activeCamera: "Pocket 3" },
			],
		]);
		expect(recorded).toEqual([]);
	});

	for (const [where, back] of [
		["", RODE],
		[" under another number", rodeBack],
	] as const)
		test(`and no more once the second one is on air${where}`, () => {
			applyObservedEngineDevices([EMPTY_HDMI, POCKET]);
			noteSecondCameraLeftOut(savedLayout(), POCKET.input_id);
			status([POCKET]);
			const LEFT_OUT = ["capture-input-lost:second-camera"];
			expect([...shown.keys()]).toEqual(LEFT_OUT);
			// Plugged in, and not in the picture yet.
			applyObservedEngineDevices([EMPTY_HDMI, POCKET, back]);
			status([POCKET]);
			expect([...shown.keys()]).toEqual(LEFT_OUT);

			getConfig().composition = {
				...savedLayout(),
				secondary_input_id: back.input_id,
			};
			status([POCKET, back]);
			status([POCKET, back]);
			expect([...shown]).toEqual([]);

			applyObservedEngineDevices([EMPTY_HDMI, POCKET]);
			status([POCKET], [back]);
			status([POCKET], [back]);
			expect([...shown.values()]).toEqual([
				{ name: "RODE HDMI", activeCamera: "Pocket 3" },
			]);
			expect(recorded).toEqual(RODE_LOST);
		});

	test("and still while another camera is on air on its number", () => {
		applyObservedEngineDevices([EMPTY_HDMI, POCKET]);
		noteSecondCameraLeftOut(savedLayout(), POCKET.input_id);
		applyObservedEngineDevices([EMPTY_HDMI, POCKET, BRIO]);
		status([POCKET, BRIO]);
		expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);
	});

	test("a second one that CeraUI does not know goes by its number", () => {
		getConfig().last_seen_devices = [];
		const { secondary_stable_id: _none, ...byNumber } = savedLayout();
		applyObservedEngineDevices([EMPTY_HDMI, POCKET]);
		noteSecondCameraLeftOut(byNumber, POCKET.input_id);
		status([POCKET]);
		expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);
		status([POCKET, RODE]);
		expect([...shown]).toEqual([]);
	});

	for (const [what, choose] of [
		[
			"takes another camera for the layout",
			(other: CaptureDevice) => ({
				...savedLayout(),
				secondary_input_id: other.input_id,
				secondary_stable_id: other.stable_id,
			}),
		],
		["turns the layout off", () => undefined],
	] as const)
		for (const [where, other] of [
			["", BRIO],
			[" under another number", usb("/dev/video9", "Logitech BRIO")],
		] as const)
			test(`nor once the operator ${what}, with that camera on air${where}`, () => {
				applyObservedEngineDevices([EMPTY_HDMI, POCKET, other]);
				noteSecondCameraLeftOut(savedLayout(), POCKET.input_id);
				status([POCKET, other]);
				expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);
				getConfig().composition = choose(other);
				status([POCKET, other]);
				expect([...shown]).toEqual([]);
				expect(recorded).toEqual([]);

				// Wanted again, and still away.
				getConfig().composition = savedLayout();
				status([POCKET, other]);
				expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);
			});

	test("a layout without an identity means another camera under another number", () => {
		const { secondary_stable_id: _none, ...byNumber } = savedLayout();
		getConfig().composition = byNumber;
		applyObservedEngineDevices([EMPTY_HDMI, POCKET]);
		noteSecondCameraLeftOut(byNumber, POCKET.input_id);
		status([POCKET]);
		expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);
		getConfig().composition = {
			...byNumber,
			secondary_input_id: "/dev/video9",
		};
		status([POCKET]);
		expect([...shown]).toEqual([]);
	});

	test("but a camera on its number that the operator picks instead is reported without a picture", () => {
		applyObservedEngineDevices([EMPTY_HDMI, POCKET]);
		noteSecondCameraLeftOut(savedLayout(), POCKET.input_id);
		status([POCKET]);
		expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);

		applyObservedEngineDevices([EMPTY_HDMI, POCKET, BRIO]);
		status([POCKET]);
		expect(recorded).toEqual([]);

		getConfig().composition = {
			...savedLayout(),
			secondary_stable_id: BRIO.stable_id,
		};
		status([POCKET], [BRIO]);
		expect(shown.get("capture-input-lost:/dev/video6")).toEqual({
			name: "Logitech BRIO",
			activeCamera: "Pocket 3",
		});
		expect(recorded).toEqual(lostEvent("Logitech BRIO"));
	});
});

describe("another camera goes on air on the number of an unplugged one", () => {
	const layoutWith = ({ input_id, stable_id }: CaptureDevice) => {
		getConfig().composition = {
			layout: "pip-top-right",
			secondary_input_id: input_id,
			secondary_stable_id: stable_id,
		};
	};
	const BRIO = usb(RODE.input_id, "Logitech BRIO");
	const rodeBack = usb("/dev/video11", "RODE HDMI");
	const pocketInstead = usb(RODE.input_id, "Pocket 3");
	const plugged = (...cameras: CaptureDevice[]) =>
		applyObservedEngineDevices([EMPTY_HDMI, ...cameras]);
	const names = () =>
		[...shown.values()].map((params) => (params as { name: string }).name);
	const unplugged = () => {
		status([POCKET, RODE]);
		plugged(POCKET);
		status([POCKET], [RODE]);
		expect([...shown]).toEqual(lostNotice("RODE HDMI"));
	};
	/** The engine gives the place to a new camera, and forgets the one that had it. */
	const newCameraOnAir = () => {
		unplugged();
		plugged(POCKET, BRIO);
		status([POCKET, BRIO]);
		status([POCKET, BRIO]);
	};
	beforeEach(() => layoutWith(RODE));

	test("the second camera of the layout keeps its warning until it is on air itself", () => {
		newCameraOnAir();
		expect([...shown]).toEqual(lostNotice("RODE HDMI"));
		expect(raised).toHaveLength(1);

		// Plugged in, but the engine has no place for it.
		plugged(POCKET, BRIO, rodeBack);
		status([POCKET, BRIO]);
		expect([...shown]).toEqual(lostNotice("RODE HDMI"));
		status([POCKET, rodeBack]);
		expect([...shown]).toEqual([]);
	});

	test("also before the list says which camera that is", () => {
		unplugged();
		status([POCKET, BRIO]);
		expect([...shown]).toEqual(lostNotice("RODE HDMI"));
		plugged(POCKET, BRIO);
		status([POCKET, BRIO]);
		expect([...shown]).toEqual(lostNotice("RODE HDMI"));
		expect(raised).toHaveLength(1);
	});

	const { stable_id: _none, ...nameless } = BRIO;
	for (const [which, other] of [
		["the new one", BRIO],
		["a new one without an identity", nameless],
	] as const)
		test(`each has its own warning when ${which} is pulled as well`, () => {
			unplugged();
			plugged(POCKET, other);
			status([POCKET, other]);
			plugged(POCKET);
			status([POCKET], [other]);
			status([POCKET], [other]);
			expect(names().sort()).toEqual(["Logitech BRIO", "RODE HDMI"]);
			expect(raised).toHaveLength(2);

			plugged(POCKET, other);
			status([POCKET, other]);
			expect(names()).toEqual(["RODE HDMI"]);
			expect(raised).toHaveLength(2);
		});

	test("two that were lost under one number have a warning each once the engine waits for both", () => {
		status([POCKET, RODE]);
		status([RODE], [POCKET]);
		status([], [POCKET, RODE]);
		const rodeInstead = usb(POCKET.input_id, "RODE HDMI");
		const third = usb("/dev/video9", "Cam Link 4K");
		plugged(rodeInstead, third);
		status([third, rodeInstead], [RODE]);
		plugged(third);
		status([third], [rodeInstead]);
		const pocketWaits = { ...POCKET, input_id: "usb:Pocket 3" };
		status([third], [rodeInstead, pocketWaits]);
		status([third], [rodeInstead, pocketWaits]);
		expect(names().sort()).toEqual(["Pocket 3", "RODE HDMI"]);
	});

	test("the second camera keeps its warning when its twin goes on air on its number", () => {
		const twin = usb("/dev/video7", "RODE HDMI", "5-4");
		plugged(POCKET, RODE, twin);
		plugged(POCKET, RODE);
		unplugged();
		plugged(POCKET, usb(RODE.input_id, "RODE HDMI", "5-4"));
		// A layout from before the twin was met.
		layoutWith(RODE);
		status([POCKET, RODE]);
		expect([...shown]).toEqual(lostNotice("RODE HDMI"));
	});

	test("also when its twin is met only after the loss", () => {
		const twin = usb("/dev/video7", "RODE HDMI", "5-4");
		status([POCKET, RODE]);
		status([POCKET], [RODE]);
		plugged(POCKET, RODE, twin);
		plugged(POCKET, BRIO, twin);
		status([POCKET, BRIO]);
		expect([...shown]).toEqual(lostNotice("RODE HDMI"));
	});

	test("the warning ends when the operator takes the new camera for the layout", () => {
		newCameraOnAir();
		layoutWith(BRIO);
		status([POCKET, BRIO]);
		expect([...shown]).toEqual([]);
	});

	test("a camera picked in place of one that was missing at the start keeps its warning too", () => {
		plugged(POCKET, BRIO);
		noteSecondCameraLeftOut(
			{
				layout: "pip-top-right",
				secondary_input_id: RODE.input_id,
				secondary_stable_id: RODE.stable_id,
			},
			POCKET.input_id,
		);
		layoutWith(BRIO);
		status([POCKET, BRIO]);
		plugged(POCKET);
		status([POCKET], [BRIO]);
		const next = usb(RODE.input_id, "Cam Link 4K");
		plugged(POCKET, next);
		status([POCKET, next]);
		expect(names()).toContain("Logitech BRIO");
	});

	test("the warning ends with the picture, not only with the next list", () => {
		status([POCKET, RODE]);
		status([POCKET], [RODE]);
		expect([...shown]).toEqual(lostNotice("RODE HDMI"));
		status([POCKET, RODE]);
		expect([...shown]).toEqual([]);
	});

	for (const [role, choose] of [
		["the second camera", () => layoutWith(RODE)],
		["a backup", () => delete getConfig().composition],
	] as const)
		test(`${role} keeps its warning while the engine waits for it by its identity`, () => {
			choose();
			unplugged();
			status([], [POCKET, RODE]);
			// The main one is back on its number.
			plugged(pocketInstead);
			const waiting = { ...RODE, input_id: "usb:RODE HDMI" };
			status([pocketInstead], [waiting]);
			status([pocketInstead], [waiting]);
			expect([...shown]).toEqual(lostNotice("RODE HDMI"));
		});

	test("a backup that the engine has forgotten has no warning", () => {
		delete getConfig().composition;
		newCameraOnAir();
		expect([...shown]).toEqual([]);
	});
});

describe("another camera has the number of the second one before its loss was reported", () => {
	const BRIO = usb(RODE.input_id, "Logitech BRIO");
	const rodeBack = usb("/dev/video11", "RODE HDMI");
	const pocketInstead = usb(RODE.input_id, "Pocket 3");
	const rodeWaits = { ...RODE, input_id: "usb:RODE HDMI" };
	const names = () =>
		[...shown.values()].map((params) => (params as { name: string }).name);
	const aboutRode = () =>
		recorded.filter((event) => JSON.stringify(event).includes("RODE HDMI"));
	const RODE_LOST = lostEvent("RODE HDMI");
	const report = async (
		live: readonly CaptureDevice[],
		lost: CaptureDevice[] = [],
	) => {
		for (let i = 0; i < 3; i++) {
			await recheck(EMPTY_HDMI, ...live);
			status(live, lost);
		}
	};
	beforeEach(() => {
		getConfig().composition = {
			layout: "pip-top-right",
			secondary_input_id: RODE.input_id,
			secondary_stable_id: RODE.stable_id,
		};
		status([POCKET, RODE]);
	});

	for (const [what, isStandby, ...then] of [
		["only the main one is back", true, [[pocketInstead], [rodeWaits]]],
		["a new camera is there first", true, [[BRIO], [POCKET]], [[POCKET, BRIO]]],
		["a new camera is there with the main one", true, [[POCKET, BRIO]]],
		["it was swapped between two reports", false, [[POCKET, BRIO]]],
	] as [string, boolean, ...[CaptureDevice[], CaptureDevice[]?][]][])
		for (const [when, between] of [
			["", () => undefined],
			[", also when CeraUI restarts in between", restart],
		] as const)
			test(`it is lost: ${what}${when}`, async () => {
				if (isStandby) {
					await recheck(EMPTY_HDMI);
					status([], [POCKET, RODE]);
				}
				between();
				for (const [live, lost] of then) await report(live, lost);
				expect(names()).toEqual(["RODE HDMI"]);
				expect(aboutRode()).toEqual(RODE_LOST);

				const [live] = then.at(-1) ?? [[]];
				restart();
				await report(live);
				expect(names()).toEqual(["RODE HDMI"]);
				expect(aboutRode()).toEqual(RODE_LOST);

				await report([...live, rodeBack]);
				expect(names()).toEqual([]);
				expect(aboutRode()).toEqual([
					...RODE_LOST,
					[
						"capture_input_returned",
						{ name: "RODE HDMI", activeCamera: false },
					],
				]);
			});

	test("it is not lost when it traded numbers with the main one", async () => {
		await report([usb(POCKET.input_id, "RODE HDMI"), pocketInstead]);
		expect(names()).toEqual([]);
		expect(recorded).toEqual([]);
	});

	test("nor when it is on air under a number that the list does not have yet", async () => {
		await recheck(EMPTY_HDMI, POCKET);
		status([POCKET, rodeBack]);
		await recheck(EMPTY_HDMI, POCKET);
		status([POCKET, rodeBack]);
		expect(recorded).toEqual([]);
		await report([POCKET, rodeBack]);
		expect(recorded).toEqual([]);
	});

	test("nor when the engine's list has a camera without an identity on its number", async () => {
		const { stable_id: _none, ...nameless } = RODE;
		await report([POCKET, nameless]);
		expect(recorded).toEqual([]);
	});

	test("nor when it is back in a standby and the list still has another camera there", async () => {
		await recheck(EMPTY_HDMI);
		status([], [POCKET, RODE]);
		await recheck(EMPTY_HDMI, BRIO);
		status([RODE], [POCKET]);
		await report([RODE], [POCKET]);
		expect(aboutRode()).toEqual([]);
	});

	test("one that is plugged in and only saved for the next stream is not lost", async () => {
		await recheck(EMPTY_HDMI, POCKET, RODE, rodeBack);
		const next = usb("/dev/video9", "Cam Link 4K");
		await recheck(EMPTY_HDMI, POCKET, RODE, next);
		getConfig().composition = {
			layout: "pip-top-right",
			secondary_input_id: next.input_id,
			secondary_stable_id: next.stable_id,
		};
		for (let i = 0; i < 3; i++) {
			await recheck(EMPTY_HDMI, POCKET, RODE, next);
			status([POCKET, RODE]);
		}
		expect(recorded).toEqual([]);
	});

	test("a backup that is not in the layout is not lost", async () => {
		delete getConfig().composition;
		await report([POCKET, BRIO]);
		expect(names()).toEqual([]);
		expect(recorded).toEqual([]);
	});

	test("one that the stream started without has its one warning, and no loss", async () => {
		restart();
		const { composition } = getConfig();
		await recheck(EMPTY_HDMI, POCKET);
		if (composition) noteSecondCameraLeftOut(composition, POCKET.input_id);
		await report([POCKET, BRIO]);
		expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);
		expect(recorded).toEqual([]);
	});
});

describe("the saved layout is not the one that runs", () => {
	const LINK = usb("/dev/video9", "Cam Link 4K");
	const BRIO = usb(RODE.input_id, "Logitech BRIO");
	const layout = ({ input_id, stable_id }: CaptureDevice) => ({
		layout: "pip-top-right" as const,
		secondary_input_id: input_id,
		secondary_stable_id: stable_id,
	});
	const names = () =>
		[...shown.values()].map((params) => (params as { name: string }).name);
	const report = async (
		live: readonly CaptureDevice[],
		...plugged: CaptureDevice[]
	) => {
		for (let i = 0; i < 3; i++) {
			await recheck(EMPTY_HDMI, ...live, ...plugged);
			status(live);
		}
	};
	/** A Start that went on air with this layout. */
	const launch = (composition = getConfig().composition) => {
		pinLaunchedAudio({ ...getConfig(), composition });
		armStreamRestoration();
	};
	/** The new process has no launch of its own, only the marker of the stream. */
	const restartCeraUi = () => {
		pinLaunchedAudio(undefined);
		restart();
	};
	afterEach(() => {
		pinLaunchedAudio(undefined);
		clearArmedStreamMarker();
	});

	for (const [when, between] of [
		["", () => undefined],
		[", also when CeraUI restarts in between", restartCeraUi],
	] as const) {
		test(`a camera saved during a stream of one camera is not lost${when}`, async () => {
			launch();
			await report([POCKET], LINK);
			getConfig().composition = layout(LINK);
			await report([POCKET], LINK);
			between();
			await report([POCKET]);
			expect([...shown]).toEqual([]);
			await report([POCKET], LINK);
			expect([...shown]).toEqual([]);
			expect(recorded).toEqual([]);
		});

		for (const [what, next] of [
			["another second camera", layout(LINK)],
			["no layout", undefined],
		] as const)
			test(`with ${what} saved, the second one that runs is lost and no other${when}`, async () => {
				getConfig().composition = layout(RODE);
				launch();
				await report([POCKET, RODE], LINK);
				getConfig().composition = next;
				await report([POCKET, RODE], LINK);
				between();
				await report([POCKET, RODE]);
				expect([...shown]).toEqual([]);
				await report([POCKET, BRIO]);
				expect(names()).toEqual(["RODE HDMI"]);
				expect(recorded).toEqual(lostEvent("RODE HDMI"));
			});

		test(`the second one that runs is lost while the engine has given its place away, also when it is plugged in again${when}`, async () => {
			const rodeBack = usb("/dev/video11", "RODE HDMI");
			getConfig().composition = layout(RODE);
			launch();
			await report([POCKET, RODE]);
			between();
			await report([POCKET, BRIO], rodeBack);
			expect(names()).toEqual(["RODE HDMI"]);
			expect(recorded).toEqual(lostEvent("RODE HDMI"));

			await report([POCKET, BRIO, rodeBack]);
			expect([...shown]).toEqual([]);
			expect(recorded).toEqual([
				...lostEvent("RODE HDMI"),
				["capture_input_returned", { name: "RODE HDMI", activeCamera: false }],
			]);
		});

		test(`a second one that went on air during the stream is lost${when}`, async () => {
			launch();
			await report([POCKET], RODE);
			getConfig().composition = layout(RODE);
			followLiveVideo({ composition: layout(RODE) });
			await report([POCKET, RODE]);
			between();
			await report([POCKET, BRIO]);
			expect(names()).toEqual(["RODE HDMI"]);
			expect(recorded).toEqual(lostEvent("RODE HDMI"));
		});

		test(`one that the stream started without has its one warning, and no loss${when}`, async () => {
			getConfig().composition = layout(RODE);
			await recheck(EMPTY_HDMI, POCKET);
			pinLaunchedAudio({ ...getConfig(), composition: undefined });
			noteSecondCameraLeftOut(layout(RODE), POCKET.input_id);
			armStreamRestoration();
			await report([POCKET]);
			between();
			await report([POCKET]);
			expect(names()).toEqual(["RODE HDMI"]);
			expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);
			await report([POCKET, RODE]);
			expect([...shown]).toEqual([]);
			expect(recorded).toEqual([]);
			await recheck(EMPTY_HDMI, POCKET);
			status([POCKET], [RODE]);
			expect(names()).toEqual(["RODE HDMI"]);
			expect(recorded).toEqual(lostEvent("RODE HDMI"));
		});
	}

	for (const [when, restartAt] of [
		["", undefined],
		[", also when CeraUI restarts before that one is on air", "applied"],
		[", also when CeraUI restarts once that one is on air", "on air"],
		[", also when CeraUI restarts after the save", "saved"],
	] as const)
		test(`a missing one that another one has replaced is not lost when it is saved again${when}`, async () => {
			const reached = (moment: typeof restartAt) => {
				if (moment === restartAt) restartCeraUi();
			};
			getConfig().composition = layout(RODE);
			await recheck(EMPTY_HDMI, POCKET);
			pinLaunchedAudio({ ...getConfig(), composition: undefined });
			noteSecondCameraLeftOut(layout(RODE), POCKET.input_id);
			armStreamRestoration();
			await report([POCKET], LINK);
			expect(names()).toEqual(["RODE HDMI"]);

			getConfig().composition = layout(LINK);
			followLiveVideo({ composition: layout(LINK) });
			reached("applied");
			await report([POCKET, LINK]);
			reached("on air");
			getConfig().composition = layout(RODE);
			await report([POCKET, LINK]);
			expect([...shown]).toEqual([]);
			reached("saved");
			await report([POCKET, LINK]);
			expect([...shown]).toEqual([]);
			expect(recorded).toEqual([]);

			await report([POCKET]);
			expect(names()).toEqual(["Cam Link 4K"]);
			expect(recorded).toEqual(lostEvent("Cam Link 4K"));
		});

	const startWithoutRode = async () => {
		getConfig().composition = layout(RODE);
		await recheck(EMPTY_HDMI, POCKET);
		pinLaunchedAudio({ ...getConfig(), composition: undefined });
		noteSecondCameraLeftOut(layout(RODE), POCKET.input_id);
		armStreamRestoration();
	};

	for (const [what, isListed] of [
		["is on air between two lists is still the missing one", false],
		["is on air in a later list is a camera like any other", true],
	] as const)
		test(`one that ${what} when another one gets its place`, async () => {
			await startWithoutRode();
			await recheck(EMPTY_HDMI, POCKET, RODE);
			status([POCKET]);
			expect(names()).toEqual(["RODE HDMI"]);
			status([POCKET, RODE]);
			if (isListed) await report([POCKET, RODE]);
			expect([...shown]).toEqual([]);
			await recheck(EMPTY_HDMI, POCKET);
			status([POCKET], [RODE]);
			expect(names()).toEqual(["RODE HDMI"]);
			// The engine does not wait for it any more.
			await recheck(EMPTY_HDMI, POCKET, BRIO);
			status([POCKET, BRIO]);
			expect(names()).toEqual(isListed ? [] : ["RODE HDMI"]);
		});

	for (const [who, other, others] of [
		["a backup camera", LINK, [POCKET]],
		["the main one, after a black picture,", POCKET, []],
	] as const)
		for (const [when, between] of [
			["", () => undefined],
			[", also when CeraUI restarts after that", restartCeraUi],
		] as const)
			test(`one is still missing when ${who} is on air on the number it just had${when}`, async () => {
				const rode = usb(other.input_id, "RODE HDMI");
				await startWithoutRode();
				await report([...others, other]);
				expect(names()).toEqual(["RODE HDMI"]);

				// Plugged in while the other one is away, and pulled again.
				await recheck(EMPTY_HDMI, ...others, rode);
				status(others, [other]);
				status([...others, other]);
				// The list still has it on that number.
				expect([...shown]).toEqual([]);
				await report([...others, other]);
				expect(names()).toEqual(["RODE HDMI"]);
				between();
				await report([...others, other]);
				expect(names()).toEqual(["RODE HDMI"]);
				expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);
			});

	test("the second one is named under a number it got during the stream when CeraUI restarts", async () => {
		const moved = usb("/dev/video11", "RODE HDMI");
		getConfig().composition = layout(RODE);
		launch();
		await report([POCKET, RODE]);
		await report([POCKET, moved]);
		restartCeraUi();
		applyObservedEngineDevices([
			EMPTY_HDMI,
			POCKET,
			usb(moved.input_id, "Logitech BRIO"),
		]);
		status([POCKET], [moved]);
		expect(names()).toEqual(["RODE HDMI"]);
		expect(recorded).toEqual(lostEvent("RODE HDMI"));
	});
});

describe("the USB port is part of the identity of a camera without a serial", () => {
	const stick = (number: number, port: number, serial = ""): CaptureDevice => ({
		...usb(`/dev/video${number}`, "USB Video", `5-${port}`),
		stable_id: serial
			? `usb:534d:2109:${serial}`
			: `usb:534d:2109@usb-fc880000.usb-${port}`,
	});
	const list = (...cameras: CaptureDevice[]) =>
		applyObservedEngineDevices([EMPTY_HDMI, POCKET, ...cameras]);
	const identity = (id: string) =>
		getSourcesMessage().sources.flatMap((row) =>
			row.origin === "capture" && row.id === id ? [row.stableId] : [],
		)[0];
	const chooseSecond = (id: string) => {
		getConfig().composition = {
			layout: "pip-top-right",
			secondary_input_id: id,
			secondary_stable_id: identity(id),
		};
	};
	const names = () =>
		[...shown.values()].map((params) => (params as { name: string }).name);
	const LOST = lostEvent("USB Video");
	const BACK = [
		...LOST,
		["capture_input_returned", { name: "USB Video", activeCamera: false }],
	];
	/** On air as the second camera, then unplugged. Other cameras stay plugged in. */
	const loseSecond = (camera: CaptureDevice, ...others: CaptureDevice[]) => {
		list(camera, ...others);
		chooseSecond(camera.input_id);
		status([POCKET, camera]);
		list(...others);
		status([POCKET], [camera]);
		expect([...shown]).toEqual(lostNotice("USB Video"));
		expect(recorded).toEqual(LOST);
	};
	const onAir = (camera: CaptureDevice, ...others: CaptureDevice[]) => {
		list(camera, ...others);
		status([POCKET, camera]);
		list(camera, ...others);
		status([POCKET, camera]);
	};
	/** Three reports of the engine, each after a list that CeraUI asked for then. */
	const report = async (
		live: CaptureDevice[],
		lost: CaptureDevice[] = [],
		...plugged: CaptureDevice[]
	) => {
		for (let i = 0; i < 3; i++) {
			await recheck(EMPTY_HDMI, ...live, ...plugged);
			status(live, lost);
		}
	};
	beforeEach(() =>
		ports.plug([1, 2, 3, 4].map((n) => `platform/fc880000.usb/usb5/5-${n}`)),
	);

	test("a lost one of the same model has its own warning beside the missing second one", () => {
		const [second, backup] = [stick(6, 2), stick(9, 3)];
		list(second);
		chooseSecond(second.input_id);
		list();
		const { composition } = getConfig();
		if (composition) noteSecondCameraLeftOut(composition, POCKET.input_id);
		onAir(backup);
		expect(names()).toEqual(["USB Video"]);
		list();
		status([POCKET], [backup]);
		expect(names()).toEqual(["USB Video", "USB Video"]);
	});

	test("the second camera is back on air in another port", async () => {
		loseSecond(stick(6, 2));
		onAir(stick(6, 3));
		await recheck(POCKET, stick(6, 3));
		status([POCKET, stick(6, 3)]);
		expect([...shown]).toEqual([]);
		expect(recorded).toEqual(BACK);
	});

	test("also in a port it had before", async () => {
		list(stick(6, 4));
		loseSecond(stick(6, 2));
		onAir(stick(6, 4));
		await recheck(POCKET, stick(6, 4));
		status([POCKET, stick(6, 4)]);
		expect([...shown]).toEqual([]);
		expect(recorded).toEqual(BACK);
	});

	test("also with a serial that another camera has too", async () => {
		const twin = stick(7, 1, "0001");
		list(twin, stick(6, 2, "0001"));
		loseSecond(stick(6, 2, "0001"), twin);
		onAir(stick(6, 3, "0001"), twin);
		await recheck(POCKET, stick(6, 3, "0001"), twin);
		status([POCKET, stick(6, 3, "0001")]);
		expect([...shown]).toEqual([]);
		expect(recorded).toEqual(BACK);
	});

	test("in the place of another lost camera, while the engine still waits under its number", async () => {
		const BRIO = usb("/dev/video7", "Logitech BRIO");
		list(stick(6, 2), BRIO);
		chooseSecond("/dev/video6");
		status([POCKET, stick(6, 2), BRIO]);
		list();
		status([POCKET], [stick(6, 2), BRIO]);
		expect(names()).toEqual(["USB Video", "Logitech BRIO"]);
		for (let i = 0; i < 3; i++) {
			list(stick(7, 3));
			status([POCKET, stick(7, 3)], [stick(6, 2)]);
			await recheck(POCKET, stick(7, 3));
			expect([...shown]).toEqual([]);
		}
		status([POCKET, stick(7, 3)], [stick(6, 2)]);
		expect(raised).toHaveLength(2);
		expect(recorded.slice(2)).toEqual(BACK.slice(1));
	});

	test("also after a standby in which all cameras were away", () => {
		list(stick(6, 2));
		chooseSecond("/dev/video6");
		status([POCKET, stick(6, 2)]);
		applyObservedEngineDevices([EMPTY_HDMI]);
		status([], [POCKET, stick(6, 2)]);
		// In the place of the main camera, which is still away.
		applyObservedEngineDevices([EMPTY_HDMI, stick(3, 3)]);
		status([stick(3, 3)], [stick(6, 2)]);
		expect([...shown]).toEqual([]);
		expect(recorded).toEqual([]);
	});

	test("also when CeraUI has only started in that standby", () => {
		list(stick(6, 2));
		chooseSecond("/dev/video6");
		applyObservedEngineDevices([EMPTY_HDMI]);
		status([], [POCKET, stick(6, 2)]);
		applyObservedEngineDevices([EMPTY_HDMI, stick(3, 3)]);
		status([stick(3, 3)], [stick(6, 2)]);
		expect([...shown]).toEqual([]);
		expect(recorded).toEqual([]);
	});

	test("also when it has moved twice while the engine waits under its first number", async () => {
		loseSecond(stick(6, 2));
		for (const port of [3, 4]) {
			applyObservedEngineDevices([EMPTY_HDMI]);
			status([], [POCKET, stick(6, 2)]);
			// In the place of the main camera, which is still away.
			applyObservedEngineDevices([EMPTY_HDMI, stick(3, port)]);
			status([stick(3, port)], [stick(6, 2)]);
			await recheck(stick(3, port));
			status([stick(3, port)], [stick(6, 2)]);
			expect([...shown]).toEqual([]);
		}
	});

	test("chosen in its new port, while another camera is on air on its old number", async () => {
		loseSecond(stick(6, 2));
		const BRIO = usb("/dev/video6", "Logitech BRIO");
		onAir(BRIO);
		expect(names()).toEqual(["USB Video"]);
		list(BRIO, stick(7, 3));
		chooseSecond("/dev/video7");
		status([POCKET, stick(7, 3)]);
		await recheck(POCKET, BRIO, stick(7, 3));
		status([POCKET, stick(7, 3)]);
		expect([...shown]).toEqual([]);
		expect(recorded).toEqual(BACK);
	});

	test("two of one model are two on air, also when the kernel does not tell their ports", () => {
		ports.plug([]);
		const both = [stick(6, 2), stick(7, 3)];
		list(...both);
		for (let i = 0; i < 3; i++) status([POCKET, ...both]);
		list(stick(6, 2));
		status([POCKET, stick(6, 2)], [stick(7, 3)]);
		expect(names()).toEqual(["USB Video"]);
		expect(recorded).toEqual(LOST);
	});

	test("nor is it the one whose number it gets, when it is known itself", async () => {
		ports.plug([]);
		list(stick(6, 2), stick(7, 3));
		status([POCKET, stick(6, 2), stick(7, 3)]);
		list();
		status([POCKET], [stick(6, 2), stick(7, 3)]);
		list(stick(6, 3));
		status([POCKET, stick(6, 3)]);
		await recheck(POCKET, stick(6, 3));
		status([POCKET, stick(6, 3)]);
		expect(recorded).toEqual([...LOST, ...BACK]);
		// The other one is still lost, so it returns too.
		list(stick(6, 3), stick(7, 2));
		status([POCKET, stick(6, 3), stick(7, 2)]);
		await recheck(POCKET, stick(6, 3), stick(7, 2));
		status([POCKET, stick(6, 3), stick(7, 2)]);
		expect(recorded).toEqual([...LOST, ...BACK, ...BACK.slice(1)]);
	});

	test("also when the engine still listed it in its old port for a moment", async () => {
		loseSecond(stick(6, 2));
		ports.plug([1, 3].map((n) => `platform/fc880000.usb/usb5/5-${n}`));
		list(stick(6, 2), stick(9, 3));
		onAir(stick(6, 3));
		await recheck(POCKET, stick(6, 3));
		status([POCKET, stick(6, 3)]);
		expect([...shown]).toEqual([]);
		expect(recorded).toEqual(BACK);
	});

	test("so is the main camera", async () => {
		const choose = (id: string) =>
			Object.assign(getConfig(), {
				source: id,
				source_stable_id: identity(id),
			});
		const seen = (...cameras: CaptureDevice[]) =>
			applyObservedEngineDevices([EMPTY_HDMI, RODE, ...cameras]);
		seen(stick(3, 1));
		choose("/dev/video3");
		status([stick(3, 1), RODE]);
		seen();
		status([RODE], [stick(3, 1)]);
		seen(stick(9, 3));
		choose("/dev/video9");
		await recheck(RODE, stick(9, 3));
		status([RODE, stick(9, 3)]);
		expect([...shown]).toEqual([]);
		expect(recorded).toEqual(BACK);
	});

	test("and has a warning again when it is unplugged there and another camera has its number", async () => {
		loseSecond(stick(6, 2));
		onAir(stick(6, 3));
		await recheck(POCKET, stick(6, 3));
		status([POCKET, stick(6, 3)]);
		list();
		status([POCKET], [stick(6, 3)]);
		expect(recorded).toEqual([...BACK, ...LOST]);
		onAir(usb(RODE.input_id, "Logitech BRIO"));
		expect([...shown]).toEqual(lostNotice("USB Video"));
	});

	for (const [when, restart] of [
		["", () => undefined],
		[
			", also after a restart of CeraUI",
			() => {
				noteCaptureStatus(undefined, false);
				resetEngineDeviceCache();
				shown.clear();
				recorded.length = 0;
				list();
				status([POCKET], [stick(6, 2)]);
			},
		],
	] as const)
		test(`another one that was plugged in with it is not the lost one${when}`, async () => {
			const other = stick(7, 3);
			list(stick(6, 2), other);
			loseSecond(stick(6, 2));
			restart();
			onAir(stick(6, 3));
			await recheck(POCKET, stick(6, 3));
			status([POCKET, stick(6, 3)]);
			expect([...shown]).toEqual(lostNotice("USB Video"));
			expect(recorded).toEqual(LOST);
		});

	test("chosen in its new port, it is not lost again although the engine still waits under its old number", async () => {
		loseSecond(stick(6, 2));
		list(stick(9, 3));
		chooseSecond("/dev/video9");
		for (let i = 0; i < 3; i++) {
			await recheck(POCKET, stick(9, 3));
			status([POCKET, stick(9, 3)], [stick(6, 2)]);
		}
		expect([...shown]).toEqual([]);
		expect(raised).toHaveLength(1);
		expect(recorded).toEqual(BACK);
	});

	test("the main camera is not the lost second one, also when CeraUI has not seen both at once", async () => {
		const main = stick(3, 1);
		const seen = (...cameras: CaptureDevice[]) =>
			applyObservedEngineDevices([EMPTY_HDMI, ...cameras]);
		seen(stick(6, 2));
		chooseSecond("/dev/video6");
		seen(main);
		getConfig().source_stable_id = main.stable_id;
		status([main], [stick(6, 2)]);
		await recheck(main);
		status([main], [stick(6, 2)]);
		expect([...shown.keys()]).toEqual(["capture-input-lost:/dev/video6"]);
		expect(recorded).toEqual(LOST);
	});

	test("one that was missing at the start is on air once the layout has it in its new port", () => {
		list(stick(6, 2));
		chooseSecond("/dev/video6");
		const { composition } = getConfig();
		list(stick(6, 3));
		if (composition) noteSecondCameraLeftOut(composition, POCKET.input_id);
		// A spare only: the stream runs without the layout.
		status([POCKET, stick(6, 3)]);
		expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);
		chooseSecond("/dev/video6");
		status([POCKET, stick(6, 3)]);
		expect([...shown]).toEqual([]);
	});

	test("one that has moved is not lost again by CeraUI's own scan", async () => {
		const second = (number: number, port: number) =>
			stick(number, port, "0001");
		list(second(6, 2), second(7, 3));
		loseSecond(second(6, 2));
		// Its number is not that of the layout any more.
		for (let i = 0; i < 2; i++) {
			await recheck(POCKET, second(9, 4));
			status([POCKET, second(9, 4)]);
		}
		expect(recorded).toEqual(BACK);
		const nameless = [POCKET, second(9, 4)].map(
			({ stable_id: _none, ...row }) => row,
		);
		await refreshSourcesForHotplug(nameless, {
			fetchEngineDevices: async () => null,
		});
		status([POCKET, second(9, 4)]);
		expect(recorded).toEqual(BACK);
	});

	test("one that has moved is reported lost and returned when another camera got its place", async () => {
		const BRIO = usb(RODE.input_id, "Logitech BRIO");
		const report = async (...live: CaptureDevice[]) => {
			for (let i = 0; i < 3; i++) {
				await recheck(POCKET, ...live);
				status([POCKET, ...live]);
			}
		};
		list(stick(6, 2));
		chooseSecond("/dev/video6");
		for (const camera of [stick(6, 2), stick(6, 3), stick(7, 3), stick(6, 3)])
			await report(camera);
		recorded.length = 0;
		await report(BRIO);
		expect(names()).toEqual(["USB Video"]);
		expect(recorded).toEqual(LOST);
		await report(BRIO, stick(9, 3));
		expect(names()).toEqual([]);
		expect(recorded).toEqual(BACK);
	});

	test("it is lost once when the main one has had both numbers and other ports by then", async () => {
		const main = (number: number, port: number): CaptureDevice => ({
			...usb(`/dev/video${number}`, "Main", `5-${port}`),
			stable_id: `usb:1111:0001@usb-fc880000.usb-${port}`,
		});
		const report = async (live: CaptureDevice[], lost: CaptureDevice[]) => {
			await recheck(EMPTY_HDMI, ...live);
			status(live, lost);
			await recheck(EMPTY_HDMI, ...live);
			status(live, lost);
		};
		await recheck(EMPTY_HDMI, main(3, 1), stick(6, 2));
		getConfig().source_stable_id = main(3, 1).stable_id;
		chooseSecond("/dev/video6");
		status([main(3, 1), stick(6, 2)]);
		await report([], [main(3, 1), stick(6, 2)]);
		await report([stick(3, 3)], [stick(6, 2)]);
		await report([main(6, 4), stick(3, 3)], []);
		recorded.length = 0;
		await report([main(6, 4)], [stick(3, 3)]);
		await report([], [stick(3, 3), main(6, 4)]);
		await report([main(3, 1)], [main(6, 4)]);
		expect(names()).toEqual(["USB Video"]);
		expect(recorded.filter((event) => `${event}`.includes("lost"))).toEqual(
			LOST,
		);
	});

	test("one that was missing at the start is still missing when the layout has it in a new port", () => {
		list(stick(6, 2));
		chooseSecond("/dev/video6");
		const { composition } = getConfig();
		list(stick(9, 3));
		if (composition) noteSecondCameraLeftOut(composition, POCKET.input_id);
		chooseSecond("/dev/video9");
		status([POCKET]);
		expect([...shown.keys()]).toEqual(["capture-input-lost:second-camera"]);
	});

	describe("both of the layout have one serial and drop out", () => {
		const twin = (number: number, port: number) => stick(number, port, "0001");
		const BRIO = (number: number) =>
			usb(`/dev/video${number}`, "Logitech BRIO");
		beforeEach(async () => {
			await recheck(EMPTY_HDMI, twin(3, 1), twin(6, 2));
			getConfig().source_stable_id = identity("/dev/video3");
			chooseSecond("/dev/video6");
			status([twin(3, 1), twin(6, 2)]);
			await recheck(EMPTY_HDMI);
			status([], [twin(3, 1), twin(6, 2)]);
		});

		test("one is back in a new port on the main one's number: the second one is lost", async () => {
			await report([twin(3, 3), BRIO(6)]);
			expect(names()).toEqual(["USB Video"]);
			expect(recorded).toEqual(LOST);
			await report([twin(3, 3), BRIO(6), twin(9, 4)]);
			expect(names()).toEqual([]);
			expect(recorded).toEqual(BACK);
		});

		for (const [what, live] of [
			["one is back in a new port on its number", [BRIO(3), twin(6, 3)]],
			["both are back in new ports", [twin(3, 3), twin(6, 4)]],
		] as const)
			test(`the second one is not lost: ${what}`, async () => {
				await report([...live]);
				expect(names()).toEqual([]);
				expect(recorded).toEqual([]);
			});

		test("the second one is not lost when a warning says already that the main one is", async () => {
			await report([twin(3, 3), twin(6, 2)]);
			// CeraUI does not see the second one in its new port together with the main one in
			// the port that it was chosen in.
			await report([twin(6, 4)], [twin(3, 3)]);
			await report([twin(9, 3), twin(6, 4)]);
			await recheck(EMPTY_HDMI);
			status([], [twin(9, 3), twin(6, 4)]);
			recorded.length = 0;
			await report([twin(3, 4)], [twin(9, 3)]);
			expect(names()).toEqual(["USB Video"]);
			expect(recorded).toEqual(LOST);
		});

		test("but it is when the warning about the main one ended without its return", async () => {
			const [main, second] = [twin(3, 1), twin(6, 2)];
			await report([second], [main]);
			status([], [main, second]);
			// On the main one's number, which the engine then does not name any more.
			await report([twin(3, 2)], [second]);
			await recheck(EMPTY_HDMI);
			status([], [second, twin(3, 2)]);
			await report([twin(3, 4)], [second]);
			expect(names()).toEqual(["USB Video"]);
		});

		describe("while the engine waits for the other one by that serial", () => {
			const waits = { ...twin(6, 2), input_id: "usb:534d:2109:0001" };

			test("the second one is lost without a picture, also when it is plugged in", async () => {
				await report([twin(6, 1)], [waits], twin(9, 2));
				expect(names()).toEqual(["USB Video"]);
				expect(recorded).toEqual(LOST);
			});

			test("the second one is not lost when it is the one on air", async () => {
				await report([twin(3, 2)], [waits]);
				expect(recorded).toEqual([]);
			});
		});
	});

	describe("the second one is plugged in elsewhere before its loss was reported", () => {
		const pocketInstead = usb("/dev/video6", "Pocket 3");
		const waits = (port: number) => ({
			...stick(6, port),
			input_id: stick(6, port).stable_id ?? "",
		});
		beforeEach(async () => {
			await recheck(EMPTY_HDMI, POCKET, stick(6, 2));
			chooseSecond("/dev/video6");
			await report([POCKET, stick(6, 2)]);
		});

		for (const [when, between] of [
			["", () => undefined],
			[", also when CeraUI restarts in between", restart],
		] as const) {
			test(`it is lost while the engine waits for it${when}`, async () => {
				await recheck(EMPTY_HDMI);
				status([], [POCKET, stick(6, 2)]);
				between();
				await report([pocketInstead], [waits(2)], stick(9, 3));
				expect(names()).toEqual(["USB Video"]);
				expect(recorded).toEqual(LOST);
				await report([pocketInstead, stick(9, 2)]);
				expect(names()).toEqual([]);
				expect(recorded).toEqual(BACK);
			});

			test(`also when it was on air in another port before${when}`, async () => {
				await report([POCKET, stick(6, 3)]);
				await recheck(EMPTY_HDMI);
				status([], [POCKET, stick(6, 3)]);
				recorded.length = 0;
				between();
				await report([pocketInstead], [waits(3)], stick(9, 4));
				expect(names()).toEqual(["USB Video"]);
				expect(recorded).toEqual(LOST);
			});
		}

		test("it is not lost when the engine does not wait for it: it can be for the next stream only", async () => {
			restart();
			await report([POCKET], [], stick(9, 3));
			expect(recorded).toEqual([]);
		});
	});

	test("of two lost ones, the one that had its number is back", async () => {
		const backup = stick(7, 1);
		list(stick(6, 2), backup);
		chooseSecond("/dev/video6");
		status([POCKET, stick(6, 2), backup]);
		list();
		status([POCKET], [backup, stick(6, 2)]);
		onAir(stick(6, 3));
		await recheck(POCKET, stick(6, 3));
		status([POCKET, stick(6, 3)], [backup]);
		expect([...shown.keys()]).toEqual(["capture-input-lost:/dev/video7"]);
		expect(recorded).toHaveLength(3);
	});
});

describe("a camera of the layout comes back under another number", () => {
	const pocketLost = lostEvent("Pocket 3")[0];
	const rodeLost = lostEvent("RODE HDMI")[0];
	const returned = (name: string, activeCamera: boolean) => [
		"capture_input_returned",
		{ name, activeCamera },
	];
	const BRIO = usb("/dev/video9", "Logitech BRIO");
	// Both dropped, and the second one got the first one's number.
	const rodeInstead = usb(POCKET.input_id, "RODE HDMI");
	const pocketInstead = usb(RODE.input_id, "Pocket 3");
	beforeEach(() => {
		pictureInPicture();
		status([POCKET, RODE]);
		status([RODE], [POCKET]);
		expect(recorded).toEqual([pocketLost]);
		status([], [POCKET, RODE]);
	});

	test("the second one on the first one's number is not reported as the first", () => {
		applyObservedEngineDevices([EMPTY_HDMI, rodeInstead]);
		status([rodeInstead]);
		status([rodeInstead]);
		expect(recorded).toEqual([pocketLost]);

		applyObservedEngineDevices([EMPTY_HDMI, rodeInstead, pocketInstead]);
		status([rodeInstead, pocketInstead]);
		status([rodeInstead, pocketInstead]);
		expect(recorded).toEqual([pocketLost, returned("Pocket 3", false)]);
	});

	test("nothing is reported before the camera list says which one it is", () => {
		applyObservedEngineDevices([EMPTY_HDMI]);
		status([rodeInstead]);
		expect(recorded).toEqual([pocketLost]);

		applyObservedEngineDevices([EMPTY_HDMI, POCKET]);
		status([POCKET]);
		expect(recorded).toEqual([pocketLost, returned("Pocket 3", true)]);
	});

	test("the second one is reported lost again although the first one still is", () => {
		applyObservedEngineDevices([EMPTY_HDMI, rodeInstead, BRIO]);
		status([BRIO, rodeInstead]);
		status([BRIO], [rodeInstead]);
		expect(recorded).toEqual([pocketLost, rodeLost]);
		expect([...shown]).toEqual([
			[
				"capture-input-lost:/dev/video3",
				{ name: "RODE HDMI", activeCamera: "Logitech BRIO" },
			],
		]);
	});

	test("the first one on a free number is reported as returned", () => {
		const elsewhere = usb("/dev/video11", "Pocket 3");
		applyObservedEngineDevices([EMPTY_HDMI, elsewhere]);
		status([elsewhere]);
		expect(recorded).toEqual([pocketLost, returned("Pocket 3", true)]);

		status([RODE], [elsewhere]);
		expect(recorded).toEqual([
			pocketLost,
			returned("Pocket 3", true),
			pocketLost,
		]);
	});

	/** The engine's answer to a question asked now, or once `asked` is resolved. */
	const nextList = (devices: CaptureDevice[], asked?: Promise<void>) =>
		recheckSourceSignals(devices, {
			fetchEngineDevices: async () => {
				await asked;
				return { devices };
			},
		});

	test("the second one live on the first one's number before the next list is not the first", async () => {
		status([rodeInstead]);
		expect(recorded).toEqual([pocketLost]);

		await nextList([EMPTY_HDMI, rodeInstead]);
		status([rodeInstead]);
		expect(recorded).toEqual([pocketLost]);

		await nextList([EMPTY_HDMI, rodeInstead, pocketInstead]);
		status([rodeInstead, pocketInstead]);
		expect(recorded).toEqual([pocketLost, returned("Pocket 3", false)]);
	});

	test("a list that still has the pulled one does not make another camera the first", async () => {
		// The engine lists a pulled camera for some seconds.
		await nextList([EMPTY_HDMI, POCKET, RODE]);
		status([], [POCKET, RODE]);
		status([rodeInstead]);
		expect(recorded).toEqual([pocketLost]);
	});

	test("a list asked for before the number went live does not say who has it", async () => {
		const { promise: asked, resolve: answer } = Promise.withResolvers<void>();
		const list = nextList([EMPTY_HDMI, POCKET, RODE], asked);
		status([rodeInstead]);
		answer();
		await list;
		status([rodeInstead]);
		expect(recorded).toEqual([pocketLost]);
	});

	test("the first one back on its own number is reported once the next list has it", async () => {
		status([POCKET], [RODE]);
		expect(recorded).toEqual([pocketLost, rodeLost]);
		await nextList([EMPTY_HDMI, POCKET]);
		status([POCKET], [RODE]);
		status([POCKET], [RODE]);
		expect(recorded).toEqual([
			pocketLost,
			rodeLost,
			returned("Pocket 3", true),
		]);
	});

	test("the first one plugged in and pulled again is not back while the engine counts it as lost", () => {
		applyObservedEngineDevices([EMPTY_HDMI]);
		status([], [POCKET, RODE]);
		applyObservedEngineDevices([EMPTY_HDMI, POCKET]);
		// Another camera has its number, so the engine names it by its identity.
		status([rodeInstead], [{ ...POCKET, input_id: "usb:Pocket 3" }]);
		expect(recorded).toEqual([pocketLost]);
	});

	test("the first one plugged in elsewhere and pulled again is not back while the engine counts it as lost", () => {
		applyObservedEngineDevices([EMPTY_HDMI]);
		status([], [POCKET, RODE]);
		applyObservedEngineDevices([EMPTY_HDMI, usb("/dev/video11", "Pocket 3")]);
		status([usb("/dev/video11", "RODE HDMI")], [POCKET]);
		expect(recorded).toEqual([pocketLost]);
	});

	for (const [when, others] of [
		["", []],
		[
			", also when its twin is met then",
			[usb("/dev/video7", "Pocket 3", "5-4")],
		],
	] as const)
		test(`the first one is not lost again on its old number while it is live on another${when}`, async () => {
			const elsewhere = usb("/dev/video11", "Pocket 3");
			for (let i = 0; i < 3; i++) {
				await nextList([EMPTY_HDMI, RODE, elsewhere, ...others]);
				status([RODE, elsewhere], [POCKET]);
			}
			expect(recorded).toEqual([pocketLost, returned("Pocket 3", false)]);
		});

	test("nor is it the one lost when the second one was live there before the next list", async () => {
		const elsewhere = usb("/dev/video11", "Pocket 3");
		status([rodeInstead, elsewhere]);
		await nextList([EMPTY_HDMI, rodeInstead, elsewhere]);
		status([elsewhere], [rodeInstead]);
		for (let i = 0; i < 2; i++) {
			await nextList([EMPTY_HDMI, elsewhere]);
			status([elsewhere], [rodeInstead]);
		}
		expect(recorded).toEqual([
			pocketLost,
			returned("Pocket 3", true),
			rodeLost,
		]);
		expect([...shown.values()]).toEqual([
			{ name: "RODE HDMI", activeCamera: "Pocket 3" },
		]);
	});

	test("the first one plugged into its old number again is reported at once", () => {
		applyObservedEngineDevices([EMPTY_HDMI, RODE]);
		status([RODE], [POCKET]);
		applyObservedEngineDevices([EMPTY_HDMI, RODE, POCKET]);
		status([RODE, POCKET]);
		applyObservedEngineDevices([EMPTY_HDMI, RODE]);
		status([RODE], [POCKET]);
		applyObservedEngineDevices([EMPTY_HDMI, RODE, POCKET]);
		status([RODE, POCKET]);
		expect(recorded).toEqual([
			pocketLost,
			returned("Pocket 3", false),
			pocketLost,
			returned("Pocket 3", false),
		]);
	});

	test("another camera on a number the first one had before is not the first one", () => {
		const elsewhere = usb("/dev/video11", "Pocket 3");
		formerly = { [elsewhere.input_id]: [POCKET.input_id] };
		applyObservedEngineDevices([EMPTY_HDMI, elsewhere]);
		status([rodeInstead], [elsewhere]);
		expect(recorded).toEqual([pocketLost]);
		status([rodeInstead, elsewhere]);
		expect(recorded).toEqual([pocketLost, returned("Pocket 3", false)]);
	});

	test("the first one is back when an engine goes on using its number from before", async () => {
		const elsewhere = usb("/dev/video11", "Pocket 3");
		formerly = { [elsewhere.input_id]: [POCKET.input_id] };
		status([POCKET]);
		await nextList([EMPTY_HDMI, elsewhere]);
		status([POCKET]);
		expect(recorded).toEqual([pocketLost, returned("Pocket 3", true)]);
	});

	test("its twin on its number is not reported as the first one", () => {
		// Two cameras of one model with one serial, seen together during the loss.
		const twin = usb("/dev/video7", "Pocket 3", "5-4");
		applyObservedEngineDevices([
			EMPTY_HDMI,
			usb("/dev/video8", "Pocket 3"),
			twin,
		]);
		const twinInstead = usb(POCKET.input_id, "Pocket 3", "5-4");
		applyObservedEngineDevices([EMPTY_HDMI, twinInstead]);
		status([twinInstead]);
		expect(recorded).toEqual([pocketLost]);

		const back = usb("/dev/video8", "Pocket 3");
		applyObservedEngineDevices([EMPTY_HDMI, twinInstead, back]);
		status([twinInstead, back]);
		expect(recorded).toEqual([pocketLost, returned("Pocket 3", false)]);
	});
});
