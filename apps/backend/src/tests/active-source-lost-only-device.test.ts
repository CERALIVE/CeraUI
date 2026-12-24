import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
	createDeviceRegistry,
	fromEngineDevice,
} from "../modules/streaming/devices.ts";
import { setLifecycleIndicatorDepsForTest } from "../modules/streaming/lifecycle-indicators.ts";
import {
	preserveStreamLifecycleForTest,
	updateStreamLifecycleState,
} from "../modules/streaming/stream-lifecycle-status.ts";

const CAMERA = "/dev/video1";

const cameraListed = () => [
	fromEngineDevice({
		input_id: CAMERA,
		device_path: CAMERA,
		display_name: "USB Camera",
		media_class: "video",
	}),
];
const engineListsNothing = () => [];
const engineUnavailable = () => null;
const streamStopped = "stream-stopped";

type Poll =
	| typeof cameraListed
	| typeof engineListsNothing
	| typeof engineUnavailable
	| typeof streamStopped;

let notified: string[] = [];

beforeEach(() => {
	notified = [];
	setLifecycleIndicatorDepsForTest({
		notify: (name) => {
			notified.push(name);
		},
		removeNotification: () => {},
		emitEvent: () => {},
	});
});

afterEach(() => setLifecycleIndicatorDepsForTest(null));

async function poll(...polls: Poll[]): Promise<void> {
	let current: Poll = engineUnavailable;
	const registry = createDeviceRegistry({
		getEngineDevices: async () =>
			current === streamStopped ? engineListsNothing() : current(),
		listVideoCards: async () => [],
		getAudioSources: () => ({}),
		getEngine: () => "cerastream",
		isStreaming: () => current !== streamStopped,
		getSelectedVideoInput: () => CAMERA,
		clearSelectedVideoInput: () => {},
		getRememberedDeviceKind: () => "usb",
		notify: () => {},
		broadcast: () => {},
		onDevicesChanged: () => {},
	});
	for (const next of polls) {
		current = next;
		await registry.rescan();
	}
}

describe("losing the only listed device while streaming", () => {
	test("warns on the first empty engine answer", async () => {
		await poll(cameraListed, engineListsNothing);
		expect(notified).toEqual(["active-source-lost"]);
	});

	test("warns once, then reports the camera as detected again", async () => {
		await poll(
			cameraListed,
			engineListsNothing,
			engineListsNothing,
			cameraListed,
		);
		expect(notified).toEqual(["active-source-lost", "active-source-detected"]);
	});

	test("stays quiet when the engine has not listed the camera yet", async () => {
		await poll(engineListsNothing, engineListsNothing);
		expect(notified).toEqual([]);
	});

	test("stays quiet while the engine is unavailable", async () => {
		await poll(cameraListed, engineUnavailable, engineUnavailable);
		expect(notified).toEqual([]);
	});

	test("stays quiet on an empty first answer after reconnecting", async () => {
		await poll(cameraListed, engineUnavailable, engineListsNothing);
		expect(notified).toEqual([]);
	});

	test("does not carry a sighting from one stream into the next", async () => {
		await poll(cameraListed, streamStopped, engineListsNothing);
		expect(notified).toEqual([]);
	});
});

describe("device checks during Stop", () => {
	const otherDeviceListed = () => [
		fromEngineDevice({
			input_id: "/dev/video0",
			device_path: "/dev/video0",
			display_name: "HDMI input",
			media_class: "video",
		}),
	];

	test.each([
		["nothing", engineListsNothing],
		["only other devices", otherDeviceListed],
	])("reports no loss when the engine lists %s", async (_, answer) => {
		using _lifecycle = preserveStreamLifecycleForTest();
		let current: () => ReturnType<typeof cameraListed> = cameraListed;
		const registry = createDeviceRegistry({
			getEngineDevices: async () => current(),
			getEngine: () => "cerastream",
			isStreaming: () => true,
			getSelectedVideoInput: () => CAMERA,
			clearSelectedVideoInput: () => {},
			getRememberedDeviceKind: () => "usb",
			notify: () => {},
			broadcast: () => {},
			onDevicesChanged: () => {},
		});
		updateStreamLifecycleState("streaming");
		await registry.rescan();

		updateStreamLifecycleState("stopping");
		current = answer;
		await registry.rescan();

		expect(notified).toEqual([]);
	});
});
