import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from "bun:test";

import { logger } from "../helpers/logger.ts";
import { getConfig } from "../modules/config.ts";
import { pinLaunchedAudio } from "../modules/streaming/armed-stream-marker.ts";
import {
	noteSecondCameraLeftOut,
	setCaptureResilienceDepsForTest,
} from "../modules/streaming/capture-resilience.ts";
import { cerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import {
	buildDeviceList,
	createDeviceRegistry,
	type DeviceRegistryDeps,
	deriveKind,
	fromEngineDevice,
} from "../modules/streaming/devices.ts";
import { setLifecycleIndicatorDepsForTest } from "../modules/streaming/lifecycle-indicators.ts";
import { useScratchWorkingDirectory } from "./helpers/scratch-working-directory.ts";
import { usbSockets } from "./helpers/usb-sockets.ts";

useScratchWorkingDirectory();

function makeDeps(
	overrides: Partial<DeviceRegistryDeps> = {},
): Partial<DeviceRegistryDeps> {
	return {
		listVideoCards: async () => ["video0", "video1", "video63"],
		readCardName: async (card) =>
			({
				video0: "RØDE HDMI to USB-C: RØDE HDMI",
				video1: "RØDE HDMI to USB-C: RØDE HDMI",
				video63: "QA-Cam",
			})[card],
		getAudioSources: () => ({
			"No audio": "No audio",
			"Pipeline default": "Pipeline default",
			"USB audio": "usbaudio",
		}),
		getEngine: () => "cerastream",
		isStreaming: () => false,
		engineSwitch: async () => undefined,
		// Force the v4l2 fallback path for these scans (engine unreachable).
		getEngineDevices: async () => null,
		getSelectedVideoInput: () => undefined,
		clearSelectedVideoInput: () => undefined,
		getRememberedDeviceKind: () => undefined,
		notify: () => undefined,
		broadcast: () => undefined,
		onDevicesChanged: () => undefined,
		now: () => 0,
		logger: { debug: () => logger, warn: () => logger, error: () => logger },
		...overrides,
	};
}

describe("deriveKind", () => {
	test("groups by display name keywords", () => {
		expect(deriveKind("RØDE HDMI")).toBe("hdmi");
		expect(deriveKind("SRT Ingest")).toBe("network");
		expect(deriveKind("Test Pattern")).toBe("test");
		expect(deriveKind("USB Webcam")).toBe("usb");
		expect(deriveKind("QA-Cam")).toBe("usb");
		expect(deriveKind("Mystery")).toBe("other");
	});
});

describe("fromEngineDevice — signal verdict", () => {
	// The live Rock 5B+ pair: cerastream OMITS `caps` for the severed-link
	// HDMI-RX node and carries a full list for the UVC device beside it.
	const HDMI_RX = {
		input_id: "/dev/video0",
		device_path: "/dev/video0",
		display_name: "rk_hdmirx",
		media_class: "video" as const,
		kind: "hdmi" as const,
		stable_id: "port:fdee0000.hdmirx-controller",
	};

	test("reports `absent` when the engine listed the device but projected no caps", () => {
		expect(fromEngineDevice(HDMI_RX).signal).toBe("absent");
	});

	test("reports `absent` for an explicitly empty caps array too", () => {
		expect(fromEngineDevice({ ...HDMI_RX, caps: [] }).signal).toBe("absent");
	});

	test("reports `present` for a device that enumerated at least one cap", () => {
		const signal = fromEngineDevice({
			...HDMI_RX,
			caps: [{ width: 1920, height: 1080, framerate: "60/1" }],
		}).signal;
		expect(signal).toBe("present");
	});

	test("leaves the verdict UNSET on the v4l2 fallback scan, so an engine outage never fakes a no-signal state", () => {
		const list = buildDeviceList([{ card: "video0", name: "QA-Cam" }], {});
		expect(list[0]?.signal).toBeUndefined();
	});
});

describe("buildDeviceList", () => {
	test("preserves same-named nodes for the engine metadata join", () => {
		const list = buildDeviceList(
			[
				{ card: "video0", name: "RØDE HDMI" },
				{ card: "video1", name: "RØDE HDMI" },
				{ card: "video63", name: "QA-Cam" },
			],
			{},
		);
		const video = list.filter((d) => d.media_class === "video");
		expect(video.map((d) => d.display_name)).toEqual([
			"RØDE HDMI",
			"RØDE HDMI",
			"QA-Cam",
		]);
		expect(video[0]?.input_id).toBe("/dev/video0");
	});

	test("includes audio sources but skips pipeline pseudo-sources", () => {
		const list = buildDeviceList([], {
			"No audio": "No audio",
			"Pipeline default": "Pipeline default",
			"USB audio": "usbaudio",
		});
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({
			media_class: "audio",
			kind: "audio",
			input_id: "audio:usbaudio",
			display_name: "USB audio",
		});
	});
});

describe("device registry", () => {
	test("scan surfaces every v4l2 node plus audio devices", async () => {
		const registry = createDeviceRegistry(makeDeps());
		const devices = await registry.scan();
		const names = devices.map((d) => d.display_name);
		expect(names).toContain("QA-Cam");
		expect(names).toContain("USB audio");
		expect(names.filter((n) => n.includes("RØDE"))).toHaveLength(2);
	});

	test("rescan broadcasts only when the list changes", async () => {
		const broadcast = mock(() => undefined);
		let cards = ["video63"];
		const registry = createDeviceRegistry(
			makeDeps({
				broadcast,
				getAudioSources: () => ({}),
				listVideoCards: async () => cards,
				readCardName: async () => "QA-Cam",
			}),
		);
		await registry.rescan();
		expect(broadcast).toHaveBeenCalledTimes(1);
		await registry.rescan();
		expect(broadcast).toHaveBeenCalledTimes(1); // unchanged → no rebroadcast
		cards = [];
		await registry.rescan();
		expect(broadcast).toHaveBeenCalledTimes(2); // device removed → rebroadcast
	});

	test("fires onDevicesChanged on a hotplug set change, not on the boot seed, an unchanged rescan, or an input switch", async () => {
		const onDevicesChanged = mock(() => undefined);
		let cards = ["video63"];
		const registry = createDeviceRegistry(
			makeDeps({
				onDevicesChanged,
				getAudioSources: () => ({}),
				listVideoCards: async () => cards,
				readCardName: async (card) =>
					card === "video64" ? "Second-Cam" : "QA-Cam",
			}),
		);
		await registry.rescan(); // boot seed — NOT a hotplug
		expect(onDevicesChanged).toHaveBeenCalledTimes(0);
		await registry.rescan(); // unchanged
		expect(onDevicesChanged).toHaveBeenCalledTimes(0);
		cards = ["video63", "video64"];
		await registry.rescan(); // device added → hotplug
		expect(onDevicesChanged).toHaveBeenCalledTimes(1);
		// A live input switch does not change the SET, so it must not re-probe.
		await registry.switchInput("/dev/video63");
		expect(onDevicesChanged).toHaveBeenCalledTimes(1);
		cards = ["video63"];
		await registry.rescan(); // device removed → hotplug
		expect(onDevicesChanged).toHaveBeenCalledTimes(2);
	});

	test("hands onDevicesChanged the list this scan observed, so a removal never depends on a second engine round-trip", async () => {
		const observed: string[][] = [];
		let cards = ["video63", "video64"];
		const registry = createDeviceRegistry(
			makeDeps({
				onDevicesChanged: (devices) =>
					observed.push(devices.map((d) => d.input_id)),
				getAudioSources: () => ({}),
				listVideoCards: async () => cards,
				readCardName: async (card) =>
					card === "video64" ? "Second-Cam" : "QA-Cam",
			}),
		);
		await registry.rescan(); // boot seed
		cards = ["video63"];
		await registry.rescan(); // video64 unplugged

		expect(observed).toEqual([["/dev/video63"]]);
	});

	test("switchInput returns a sub-frame gap_ms and sets the active input", async () => {
		let clock = 0;
		const registry = createDeviceRegistry(
			makeDeps({
				getAudioSources: () => ({}),
				listVideoCards: async () => ["video63"],
				readCardName: async () => "QA-Cam",
				now: () => {
					const t = clock;
					clock += 12;
					return t;
				},
			}),
		);
		const result = await registry.switchInput("/dev/video63");
		expect(result.success).toBe(true);
		expect(result.active_input).toBe("/dev/video63");
		expect(result.gap_ms).toBeGreaterThanOrEqual(0);
		expect(result.gap_ms).toBeLessThanOrEqual(67);
		expect(registry.getActiveInput()).toBe("/dev/video63");
	});

	test("switchInput to a missing device returns SOURCE_LOST", async () => {
		const registry = createDeviceRegistry(
			makeDeps({
				getAudioSources: () => ({}),
				listVideoCards: async () => [],
				readCardName: async () => undefined,
			}),
		);
		const result = await registry.switchInput("video63");
		expect(result.success).toBe(false);
		expect(result.error).toBe("SOURCE_LOST");
	});

	test("delegates to the engine only while streaming on cerastream", async () => {
		const engineSwitch = mock(async () => undefined);
		const registry = createDeviceRegistry(
			makeDeps({
				engineSwitch,
				getAudioSources: () => ({}),
				getEngine: () => "cerastream",
				isStreaming: () => true,
				listVideoCards: async () => ["video63"],
				readCardName: async () => "QA-Cam",
			}),
		);
		await registry.switchInput("/dev/video63");
		expect(engineSwitch).toHaveBeenCalledTimes(1);
	});

	test("reports the applied video source to the lifecycle indicator on every scan", async () => {
		const reportActiveVideoSource = mock(() => undefined);
		const registry = createDeviceRegistry(
			makeDeps({
				reportActiveVideoSource,
				getAudioSources: () => ({}),
				isStreaming: () => true,
				getSelectedVideoInput: () => "/dev/video63",
				listVideoCards: async () => ["video0"],
				readCardName: async () => "RØDE HDMI",
			}),
		);
		await registry.rescan();
		expect(reportActiveVideoSource).toHaveBeenCalledWith({
			isStreaming: true,
			activeSourceId: "/dev/video63",
			presentSourceIds: ["/dev/video0"],
			engineListed: false,
		});
	});
});

describe("the live warning for the main camera goes by the camera, not its number", () => {
	const FIELDS = [
		"source",
		"source_stable_id",
		"selected_video_input",
		"composition",
		"last_seen_devices",
		"twin_cameras",
	] as const;
	const camera = (number: number, serial: string, port: string) =>
		fromEngineDevice({
			input_id: `/dev/video${number}`,
			device_path: `/dev/video${number}`,
			display_name: serial,
			media_class: "video",
			kind: "uvc_h264",
			stable_id: `usb:${serial}`,
			physical_group_id: `usb:${port}`,
		});
	const main = (number: number) => camera(number, "MAIN", "5-1");
	const second = (number: number) => camera(number, "SECOND", "5-2");
	let saved: object;
	let ports: ReturnType<typeof usbSockets>;
	let listed: ReturnType<typeof camera>[] | null;
	let nodes: string[];
	let registry: ReturnType<typeof createDeviceRegistry>;
	const shown: string[] = [];
	const scan = async (...cameras: ReturnType<typeof camera>[]) => {
		listed = cameras;
		await registry.rescan();
	};

	beforeEach(async () => {
		ports = usbSockets();
		const config = getConfig();
		saved = Object.fromEntries(FIELDS.map((field) => [field, config[field]]));
		Object.assign(config, {
			source: "/dev/video1",
			source_stable_id: "usb:MAIN",
			selected_video_input: "/dev/video1",
			twin_cameras: undefined,
		});
		nodes = ["video1"];
		shown.length = 0;
		setLifecycleIndicatorDepsForTest({
			notify: (name) => shown.push(name),
			removeNotification: () => ({ remove: [] }),
			emitEvent: (code) => shown.push(code),
		});
		spyOn(cerastreamBackend, "listDevicesIfActive").mockImplementation(
			async () => (listed === null ? null : ({ devices: listed } as never)),
		);
		const {
			getSelectedVideoInput: _selected,
			getEngineDevices: _listed,
			getRememberedDeviceKind: _kind,
			...deps
		} = makeDeps({
			isStreaming: () => true,
			getAudioSources: () => ({}),
			listVideoCards: async () => ["video7", ...nodes],
			readCardName: async () => "SECOND",
		});
		registry = createDeviceRegistry(deps);
		await scan(main(1), second(2));
		expect(shown).toEqual([]);
	});
	afterEach(() => {
		mock.restore();
		ports.close();
		setLifecycleIndicatorDepsForTest(null);
		Object.assign(getConfig(), saved);
	});
	const LOST = ["active-source-lost", "capture_source_lost"];
	const DETECTED = ["active-source-detected", "capture_source_detected"];

	test("the second camera on its number is not the main one detected again", async () => {
		await scan(second(2));
		expect(shown).toEqual(LOST);
		await scan(second(1));
		await scan(second(1));
		expect(shown).toEqual(LOST);
		await scan(second(1), main(6));
		expect(shown).toEqual([...LOST, ...DETECTED]);
	});

	test("the second camera that has its number at once does not hide the loss", async () => {
		await scan(second(1));
		expect(shown).toEqual(LOST);
	});

	test("its microphone being there does not hide the loss", async () => {
		await scan(second(2), {
			...main(1),
			input_id: "hw:1,0",
			media_class: "audio",
			kind: "audio",
		});
		expect(shown).toEqual(LOST);
	});

	test("its twin on its number is not the main one detected again", async () => {
		getConfig().twin_cameras = { "usb:MAIN": "fc880000.usb-1" };
		ports.plug([
			"platform/fc880000.usb/usb5/5-1",
			"platform/fc880000.usb/usb5/5-4",
		]);
		const twin = (number: number) => camera(number, "MAIN", "5-4");
		await scan(twin(3));
		await scan(twin(1));
		expect(shown).toEqual(LOST);
		await scan(twin(1), main(6));
		expect(shown).toEqual([...LOST, ...DETECTED]);
	});

	describe("in another USB port, which is part of its identity", () => {
		const model = "usb:534d:2109";
		const twins = `${model}:0001`;
		const inPort = (port: number) => `usb-fc880000.usb-${port}`;
		const stick = (number: number, port: number) => ({
			...camera(number, "USB Video", `5-${port}`),
			stable_id: `${model}@${inPort(port)}`,
		});
		const twin = (number: number, port: number) => ({
			...camera(number, "Cam Link 4K", `5-${port}`),
			stable_id: twins,
		});
		const remembered = (id: string, ...pluggedInWith: string[]) => ({
			id,
			stableId: id,
			displayName: "USB Video",
			kind: "mjpeg" as const,
			pipelineId: "mjpeg",
			devicePath: id,
			...(pluggedInWith.length > 0 && { pluggedInWith }),
		});
		const start = async (main: ReturnType<typeof camera>, id: string) => {
			getConfig().source_stable_id = id;
			await scan(main, second(2));
			await scan(second(2));
			expect(shown).toEqual(LOST);
		};
		beforeEach(() => {
			getConfig().last_seen_devices = [];
			ports.plug([1, 2, 3, 4].map((n) => `platform/fc880000.usb/usb5/5-${n}`));
		});

		test("one without a serial is detected again, and lost again from there", async () => {
			await start(stick(1, 1), `${model}@${inPort(1)}`);
			await scan(second(2), stick(1, 4));
			await scan(second(2), stick(1, 4));
			expect(shown).toEqual([...LOST, ...DETECTED]);
			await scan(second(2));
			expect(shown).toEqual([...LOST, ...DETECTED, ...LOST]);
		});

		test("also in a port it had before", async () => {
			getConfig().last_seen_devices = [
				remembered(`${model}@${inPort(1)}`),
				remembered(`${model}@${inPort(4)}`),
			];
			await start(stick(1, 1), `${model}@${inPort(1)}`);
			await scan(second(2), stick(1, 4));
			expect(shown).toEqual([...LOST, ...DETECTED]);
		});

		test("so is one with a twin", async () => {
			getConfig().twin_cameras = { [twins]: "fc880000.usb-1" };
			const [first, other] = [1, 3].map((n) => `${twins}@fc880000.usb-${n}`);
			getConfig().last_seen_devices = [
				remembered(first ?? "", other ?? ""),
				remembered(other ?? "", first ?? ""),
			];
			await start(twin(1, 1), twins);
			await scan(second(2), twin(1, 4));
			expect(shown).toEqual([...LOST, ...DETECTED]);
		});

		describe("one with a twin, under another number", () => {
			beforeEach(async () => {
				getConfig().twin_cameras = { [twins]: "fc880000.usb-1" };
				const [first, other] = [1, 3].map((n) => `${twins}@fc880000.usb-${n}`);
				getConfig().last_seen_devices = [
					remembered(first ?? "", other ?? ""),
					remembered(other ?? "", first ?? ""),
				];
				await start(twin(1, 1), twins);
			});

			test("is detected again, and lost again from there", async () => {
				await scan(second(1), twin(9, 4));
				await scan(second(1), twin(9, 4));
				expect(shown).toEqual([...LOST, ...DETECTED]);
				await scan(second(1));
				expect(shown).toEqual([...LOST, ...DETECTED, ...LOST]);
			});

			test("but its twin is not the main one", async () => {
				await scan(second(1), twin(9, 3));
				expect(shown).toEqual(LOST);
			});

			test("still has to be chosen again there", async () => {
				const clearSelectedVideoInput = mock(() => undefined);
				const { getEngineDevices: _listed, ...deps } = makeDeps({
					getSelectedVideoInput: () => "/dev/video1",
					clearSelectedVideoInput,
				});
				const restarted = createDeviceRegistry(deps);
				listed = null;
				await restarted.rescan();
				listed = [second(2), twin(9, 4)];
				await restarted.rescan();
				expect(clearSelectedVideoInput).toHaveBeenCalledTimes(1);
			});

			describe("with that twin as the second camera of the layout", () => {
				const layout = (port: number) => ({
					layout: "pip-top-right" as const,
					secondary_input_id: "/dev/video2",
					secondary_stable_id: `${twins}@fc880000.usb-${port}`,
				});
				beforeEach(() => {
					getConfig().composition = layout(3);
				});
				afterEach(() => setCaptureResilienceDepsForTest(null));

				for (const [where, other] of [
					["and another camera has the main one's number", second(1)],
					["and nothing has the main one's number", second(5)],
				] as const)
					test(`the second one in a new port is not the main one too, ${where}`, async () => {
						await scan(other, twin(2, 4));
						await scan(other, twin(2, 4));
						expect(shown).toEqual(LOST);
						await scan(other, twin(2, 4), twin(9, 1));
						expect(shown).toEqual([...LOST, ...DETECTED]);
					});

				test("nor while the engine still lists it in its old port", async () => {
					await scan(second(1), twin(2, 3));
					ports.plug(["platform/fc880000.usb/usb5/5-4"]);
					await scan(second(1), twin(2, 3), twin(6, 4));
					expect(shown).toEqual(LOST);
				});

				for (const [what, port] of [
					["the main one in a new port is detected", 3],
					["both in new ports are detected", 2],
				] as const)
					test(what, async () => {
						await scan(second(1), twin(9, 4), twin(2, port));
						expect(shown).toEqual([...LOST, ...DETECTED]);
					});

				test("the main one is detected when the stream started without the second one", async () => {
					noteSecondCameraLeftOut(layout(3), "/dev/video1");
					await scan(second(1), twin(9, 4));
					expect(shown).toEqual([...LOST, ...DETECTED]);
				});

				test("so it is when the second one is saved for the next stream only", async () => {
					pinLaunchedAudio({ ...getConfig(), composition: undefined });
					await scan(second(1), twin(9, 4));
					pinLaunchedAudio(undefined);
					expect(shown).toEqual([...LOST, ...DETECTED]);
				});

				test("one that the operator has switched to is the main one", async () => {
					getConfig().composition = layout(1);
					await scan(second(1), twin(9, 4));
					expect(shown).toEqual([...LOST, ...DETECTED]);
				});
			});
		});

		test("another one that was plugged in with it is not", async () => {
			getConfig().last_seen_devices = [
				remembered(`${model}@${inPort(4)}`, `${model}@${inPort(1)}`),
			];
			await start(stick(1, 1), `${model}@${inPort(1)}`);
			await scan(second(2), stick(1, 4));
			expect(shown).toEqual(LOST);
		});

		test("nor is it under another number, where the engine does not take it back", async () => {
			await start(stick(1, 1), `${model}@${inPort(1)}`);
			await scan(second(1), stick(9, 4));
			expect(shown).toEqual(LOST);
		});
	});

	test("while the engine is away, its number alone neither loses it nor brings it back", async () => {
		listed = null;
		await registry.rescan();
		expect(shown).toEqual([]);

		await scan(second(2));
		listed = null;
		await registry.rescan();
		expect(shown).toEqual(LOST);

		await scan(second(2), main(1));
		expect(shown).toEqual([...LOST, ...DETECTED]);
	});

	test("while the engine is away, a camera it holds is not lost for having no video node", async () => {
		nodes = [];
		getConfig().last_seen_devices = [
			{
				id: "/dev/video1",
				displayName: "MAIN",
				kind: "uvc_h264",
				pipelineId: "libuvch264",
				devicePath: "/dev/video1",
			},
		];
		listed = null;
		await registry.rescan();
		expect(shown).toEqual([]);
		await scan(second(2));
		expect(shown).toEqual(LOST);
	});

	const remembered = (
		id: string,
		displayName: string,
		kind: "uvc_h264" | "mjpeg",
		more: { stableId?: string; previousIds?: string[] } = {},
	) => ({
		id,
		displayName,
		kind,
		pipelineId: kind === "mjpeg" ? "v4l_mjpeg" : "libuvch264",
		devicePath: "/dev/video1",
		...more,
	});
	const HAD_IT = { previousIds: ["/dev/video1"] };
	const MAIN = { stableId: "usb:MAIN" };
	for (const [when, saved, seen] of [
		[
			"when an MJPEG camera had its number before",
			"usb:MAIN",
			[
				remembered("/dev/video7", "SECOND", "mjpeg", HAD_IT),
				remembered("/dev/video1", "MAIN", "uvc_h264", MAIN),
			],
		],
		[
			"when an MJPEG camera had its number before and the choice has no identity",
			undefined,
			[
				remembered("/dev/video7", "SECOND", "mjpeg", HAD_IT),
				remembered("/dev/video1", "MAIN", "uvc_h264"),
			],
		],
		[
			// The kernel gives away the number of a camera that the engine holds.
			"when an MJPEG camera had its number since",
			"usb:MAIN",
			[
				remembered("/dev/video1", "SECOND", "mjpeg"),
				remembered("usb:MAIN", "MAIN", "uvc_h264", { ...MAIN, ...HAD_IT }),
			],
		],
		[
			"when it was seen on another number since",
			undefined,
			[remembered("/dev/video6", "MAIN", "uvc_h264", HAD_IT)],
		],
	] as const)
		test(`while the engine is away, a camera it holds is not lost ${when}`, async () => {
			nodes = [];
			Object.assign(getConfig(), {
				source_stable_id: saved,
				last_seen_devices: seen,
			});
			listed = null;
			await registry.rescan();
			expect(shown).toEqual([]);
			await scan(main(1), second(7));
			expect(shown).toEqual([]);
		});

	test("a camera the engine lists without an identity on its number is not its return", async () => {
		await scan(second(2));
		const { stable_id: _none, ...nameless } = third(1);
		await scan(second(2), nameless);
		expect(shown).toEqual(LOST);
		await scan(second(2), nameless, main(6));
		expect(shown).toEqual([...LOST, ...DETECTED]);
	});

	// What a save, a live switch or a renumber leaves in the settings.
	const choose = (chosen: ReturnType<typeof camera>) =>
		Object.assign(getConfig(), {
			source: chosen.input_id,
			source_stable_id: chosen.stable_id,
			selected_video_input: chosen.input_id,
		});
	const third = (number: number) => camera(number, "THIRD", "5-3");

	describe("after the operator switched away from the lost one", () => {
		const BACK = "capture_source_detected";
		beforeEach(async () => {
			await scan(main(1), second(2), third(3));
			await scan(second(2), third(3));
			choose(third(3));
			await scan(second(2), third(3));
			expect(shown).toEqual(LOST);
		});

		test("another camera on its number is not the lost one detected again", async () => {
			await scan(third(3));
			await scan(second(1), third(3));
			expect(shown).toEqual(LOST);
			await scan(second(1), third(3), main(6));
			expect(shown).toEqual([...LOST, BACK]);
		});

		test("the lost one is detected again under a new number, once", async () => {
			await scan(second(2), third(3), main(6));
			expect(shown).toEqual([...LOST, BACK]);
			await scan(second(1), third(3), main(6));
			expect(shown).toEqual([...LOST, BACK]);
		});
	});

	test("choosing the camera that took its number is not its return", async () => {
		await scan(second(2));
		await scan(second(2), third(1));
		choose(third(1));
		await scan(second(2), third(1));
		expect(shown).toEqual(LOST);
	});

	test("its return is reported when the settings have its new number first", async () => {
		await scan(second(2));
		choose(main(6));
		await scan(second(2), main(6));
		expect(shown).toEqual([...LOST, ...DETECTED]);
		await scan(second(1), main(6));
		expect(shown).toEqual([...LOST, ...DETECTED]);
	});

	describe("when its twin is met", () => {
		// What the camera list saves then.
		const meetTwin = (number: number) => {
			getConfig().twin_cameras = { "usb:MAIN": "fc880000.usb-1" };
			ports.plug([
				"platform/fc880000.usb/usb5/5-1",
				"platform/fc880000.usb/usb5/5-4",
			]);
			choose({ ...main(number), stable_id: "usb:MAIN@fc880000.usb-1" });
		};

		test("its return in the same moment is reported", async () => {
			await scan(second(2));
			meetTwin(6);
			await scan(second(2), camera(1, "MAIN", "5-4"), main(6));
			expect(shown).toEqual([...LOST, ...DETECTED]);
		});

		test("its loss right after is reported, also when no camera is left", async () => {
			meetTwin(1);
			await scan();
			expect(shown).toEqual(LOST);
		});
	});

	test("a live switch on an older engine does not pin the warning to a number", async () => {
		expect(await registry.switchInput("/dev/video1")).toMatchObject({
			success: true,
		});
		choose(main(6));
		await scan(second(2), main(6));
		await scan(second(1), main(6));
		expect(shown).toEqual([]);
	});
});

describe("reconcileSelectedInput — the libuvc release gap is not a disconnect", () => {
	const OSMO = {
		input_id: "/dev/video1",
		device_path: "/dev/video1",
		display_name: "DJIPocket3: OsmoPocket3",
		kind: "uvc_h264",
		media_class: "video",
	} as const;

	// The engine answers `null` (unreachable) and then a list, reproducing the
	// unreachable→reachable edge every stream start/stop crosses when the
	// session's control socket closes.
	function engineSequence(lists: (readonly unknown[] | null)[]) {
		let i = 0;
		return async () => {
			const next = lists[Math.min(i, lists.length - 1)];
			i += 1;
			return next as never;
		};
	}

	test("a uvc_h264 selection absent for ONE observation is NOT cleared", async () => {
		const clearSelectedVideoInput = mock(() => undefined);
		const notify = mock(() => undefined);
		const registry = createDeviceRegistry(
			makeDeps({
				getEngineDevices: engineSequence([null, []]),
				getSelectedVideoInput: () => "/dev/video1",
				getRememberedDeviceKind: () => "uvc_h264",
				clearSelectedVideoInput,
				notify,
			}),
		);

		await registry.rescan(); // engine unreachable
		await registry.rescan(); // reachable, camera still in its release gap

		expect(clearSelectedVideoInput).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});

	test("nor when an MJPEG camera had its number before", async () => {
		const config = getConfig();
		const { source, source_stable_id, last_seen_devices } = config;
		const seen = {
			displayName: "Cam Link",
			pipelineId: "v4l_mjpeg",
			devicePath: "/dev/video5",
		};
		Object.assign(config, {
			source: "/dev/video1",
			source_stable_id: "usb:OSMO",
			last_seen_devices: [
				{
					...seen,
					id: "/dev/video5",
					kind: "mjpeg",
					previousIds: ["/dev/video1"],
				},
				{ ...seen, id: "/dev/video1", kind: "uvc_h264", stableId: "usb:OSMO" },
			],
		});
		try {
			const clearSelectedVideoInput = mock(() => undefined);
			const { getRememberedDeviceKind: _kind, ...deps } = makeDeps({
				getEngineDevices: engineSequence([null, []]),
				getSelectedVideoInput: () => "/dev/video1",
				clearSelectedVideoInput,
			});
			const registry = createDeviceRegistry(deps);
			await registry.rescan();
			await registry.rescan();
			expect(clearSelectedVideoInput).not.toHaveBeenCalled();
		} finally {
			Object.assign(config, { source, source_stable_id, last_seen_devices });
		}
	});

	test("a uvc_h264 selection that comes BACK clears the pending absence", async () => {
		const clearSelectedVideoInput = mock(() => undefined);
		const registry = createDeviceRegistry(
			makeDeps({
				getEngineDevices: engineSequence([null, [], null, [OSMO], null, []]),
				getSelectedVideoInput: () => "/dev/video1",
				getRememberedDeviceKind: () => "uvc_h264",
				clearSelectedVideoInput,
			}),
		);

		for (let i = 0; i < 6; i += 1) await registry.rescan();

		expect(clearSelectedVideoInput).not.toHaveBeenCalled();
	});

	test("a uvc_h264 selection absent across TWO consecutive edges is cleared", async () => {
		const clearSelectedVideoInput = mock(() => undefined);
		const notify = mock(() => undefined);
		const registry = createDeviceRegistry(
			makeDeps({
				getEngineDevices: engineSequence([null, [], null, []]),
				getSelectedVideoInput: () => "/dev/video1",
				getRememberedDeviceKind: () => "uvc_h264",
				clearSelectedVideoInput,
				notify,
			}),
		);

		for (let i = 0; i < 4; i += 1) await registry.rescan();

		expect(clearSelectedVideoInput).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledTimes(1);
	});

	test("a v4l2-driven kind still clears on the FIRST absence (control)", async () => {
		const clearSelectedVideoInput = mock(() => undefined);
		const registry = createDeviceRegistry(
			makeDeps({
				getEngineDevices: engineSequence([null, []]),
				getSelectedVideoInput: () => "/dev/video0",
				getRememberedDeviceKind: () => "hdmi",
				clearSelectedVideoInput,
			}),
		);

		await registry.rescan();
		await registry.rescan();

		expect(clearSelectedVideoInput).toHaveBeenCalledTimes(1);
	});
});
