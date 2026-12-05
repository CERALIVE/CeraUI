import { beforeEach, expect, spyOn, test } from "bun:test";
import WebSocket from "ws";
import { getConfig } from "../modules/config.ts";
import {
	deliverUsbDevicesWire,
	mockUsbDevicesWire,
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

/** The USB tree is local only: the remote copy of a status frame drops it. */
function withoutLocalUsb(
	frame: Record<string, unknown>,
): Record<string, unknown> {
	if (typeof frame.status !== "object" || frame.status === null) return frame;
	const {
		usb_devices: _tree,
		usb_events: _events,
		...status
	} = frame.status as Record<string, unknown>;
	return { ...frame, status };
}
beforeEach(() => {
	spyOn(modemStatus, "buildModemsWireMessage").mockReturnValue({ lte: modem });
	// A finished walk, so local hydration carries a tree for the remote copy to drop.
	deliverUsbDevicesWire(mockUsbDevicesWire(), () => {});
});

for (const provider of ["ceralive", "belabox", "custom"] as const) {
	test(`${provider} initial config and modem status omit pairing seed only while local hydration is byte-identical`, async () => {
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
		expect(remote.sent.join("\n")).not.toContain("usb_devices");
		local.sent.length = 0;
		sendInitialStatus(local);
		expect(local.sent).toEqual(before);
		expect(JSON.stringify(config)).toBe(sourceBytes);
	});
}

test("legacy encoder authentication fields remain byte-identical", async () => {
	const remote = await authenticateRemote();
	const frame =
		'{ "remote": { "auth/encoder": { "key": "P2S_REMOTE_AUTH_KEEP_72ba", "version": 16 } } }\n';
	remote.sent.length = 0;

	remote.send(frame);

	expect(remote.sent).toEqual([frame]);
});
