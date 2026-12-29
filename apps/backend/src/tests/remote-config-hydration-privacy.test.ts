import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import WebSocket from "ws";
import { getConfig } from "../modules/config.ts";
import {
	clearUsbDevicesWire,
	deliverUsbDevicesWire,
	getUsbDevicesWire,
	mockUsbDevicesWire,
	replayAuthenticatedUsbDevices,
} from "../modules/devices/usb-devices-wire.ts";
import * as modemStatus from "../modules/modems/modem-status.ts";
import { sendInitialStatus } from "../modules/ui/status.ts";
import {
	APN_PASSWORD,
	AUTH_KEY,
	expectedBytes,
	expectNoPairingSecret,
	modem,
	secrets,
} from "./helpers/remote-privacy-cases.ts";
import { usePrivacyConfig } from "./helpers/remote-privacy-config.ts";
import {
	authenticateRemote,
	useRemotePrivacySocket,
} from "./helpers/remote-privacy-socket.ts";
import { StubRemoteSocket } from "./helpers/status-client.ts";

usePrivacyConfig();
useRemotePrivacySocket();

// A local walk already finished before any provider fixture runs.
const priorTree = { ...mockUsbDevicesWire(), board: "prior-board" };
let originalTree: ReturnType<typeof getUsbDevicesWire>;
beforeEach(() => {
	originalTree = getUsbDevicesWire();
	deliverUsbDevicesWire(structuredClone(priorTree), () => {});
});
afterEach(() => {
	const replay = replayAuthenticatedUsbDevices({});
	if (originalTree === undefined) clearUsbDevicesWire();
	else deliverUsbDevicesWire(originalTree, () => {});
	expect(replay).toStrictEqual({ usb_devices: priorTree });
});

function localUsb(frames: readonly string[]): unknown {
	const status = frames.find((bytes) => "status" in JSON.parse(bytes));
	if (!status) throw new Error("missing initial status");
	return JSON.parse(status).status.usb_devices;
}

/** The USB tree is local only: the remote copy of a status frame drops it. */
function withoutLocalUsb(
	frame: Record<string, unknown>,
): Record<string, unknown> {
	if (typeof frame.status !== "object" || frame.status === null) return frame;
	const { usb_devices: _tree, ...status } = frame.status as Record<
		string,
		unknown
	>;
	return { ...frame, status };
}
beforeEach(() => {
	spyOn(modemStatus, "buildModemsWireMessage").mockReturnValue({ lte: modem });
});

for (const provider of ["ceralive", "belabox", "custom"] as const) {
	test(`${provider} initial config and modem status omit pairing seed only while local hydration is byte-identical`, async () => {
		const savedTree = getUsbDevicesWire();
		try {
			deliverUsbDevicesWire(mockUsbDevicesWire(), () => {});
			await checkProviderHydration();
		} finally {
			if (savedTree === undefined) clearUsbDevicesWire();
			else deliverUsbDevicesWire(savedTree, () => {});
		}
	});

	async function checkProviderHydration() {
		getConfig().remote_provider = provider;
		getConfig().custom_provider = {
			name: "Private provider",
			host: "remote.example",
			path: "/ws/remote",
			secure: true,
		};
		const local = new WebSocket("ws://localhost:12345");
		if (!(local instanceof StubRemoteSocket)) throw new Error("missing local");
		sendInitialStatus(local);
		const before = [...local.sent];
		const config = getConfig();
		const sourceBytes = JSON.stringify(config);

		const remote = await authenticateRemote();

		expect(remote.sent).toEqual(
			before.map((bytes) => {
				const frame = JSON.parse(bytes);
				return expectedBytes(withoutLocalUsb(frame), frame.config);
			}),
		);
		expectNoPairingSecret(remote.sent.join("\n"));
		expect(remote.sent.join("\n")).toContain(AUTH_KEY);
		expect(before.join("\n")).toContain(secrets.ssh_pass);
		expect(before.join("\n")).toContain(APN_PASSWORD);
		expect(before.join("\n")).toContain("usb_devices");
		expect(localUsb(before)).toStrictEqual(mockUsbDevicesWire());
		expect(remote.sent.join("\n")).not.toContain("usb_devices");
		local.sent.length = 0;
		sendInitialStatus(local);
		expect(local.sent).toEqual(before);
		expect(JSON.stringify(config)).toBe(sourceBytes);
	}
}

test("legacy encoder authentication fields remain byte-identical", async () => {
	const remote = await authenticateRemote();
	expect(remote.sent.join("\n")).not.toContain("usb_devices");
	const frame =
		'{ "remote": { "auth/encoder": { "key": "P2S_REMOTE_AUTH_KEEP_72ba", "version": 16 } } }\n';
	remote.sent.length = 0;

	remote.send(frame);

	expect(remote.sent).toEqual([frame]);
	const local = new WebSocket("ws://localhost:12345");
	if (!(local instanceof StubRemoteSocket)) throw new Error("missing local");
	sendInitialStatus(local);
	expect(localUsb(local.sent)).toStrictEqual(priorTree);
});
