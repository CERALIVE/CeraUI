import { expect, spyOn, test } from "bun:test";
import { statusResponseSchema, wifiStatusSchema } from "@ceraui/rpc/schemas";
import type { Status } from "../modules/remote-control/protocol.ts";
import {
	getControlChannel,
	setControlChannel,
} from "../modules/remote-control/status-relay.ts";
import {
	broadcastWifiState,
	wifiBuildLegacyRemoteMsg,
	wifiBuildMsg,
} from "../modules/wifi/wifi.ts";
import { wifiUpdateDevices } from "../modules/wifi/wifi-interfaces.ts";
import {
	radioIdentityReaders,
	wifiRadioIdentity,
} from "../modules/wifi/wifi-radio-identity.ts";
import { addClient, removeClient } from "../rpc/events.ts";
import { statusClient } from "./helpers/status-client.ts";
import { wifiFrameFixture } from "./helpers/wifi-frame-fixture.ts";
import { mockWifiNameEvidence } from "./helpers/wifi-name-evidence.ts";
import { radioEquivalenceTranscript } from "./helpers/wifi-radio-equivalence.ts";

test.each([
	{ properties: "E:ID_BUS=usb", path: undefined, usb: true },
	{
		properties: "E:ID_BUS=pci",
		path: "pci-0000:00:14.0-usb-0:2:1.0",
		usb: true,
	},
	{
		properties: "E:ID_PATH=platform-xhci-usb-0:2:1.0",
		path: undefined,
		usb: true,
	},
	{ properties: "E:ID_BUS=pci", path: undefined, usb: false },
	{ properties: undefined, path: undefined, usb: undefined },
])(
	"a Wi-Fi frame carries only the suffix and USB evidence from the owning sample: %j",
	async ({ properties, path, usb }) => {
		const fixture = await wifiFrameFixture(false, false, "mlan0");
		try {
			spyOn(radioIdentityReaders, "readUdevProperties").mockImplementation(
				(ifindex) => (ifindex === 10 ? properties : undefined),
			);
			spyOn(radioIdentityReaders, "readDevicePath").mockResolvedValue(path);
			await wifiRadioIdentity.discover([
				{ ifname: fixture.row.ifname, row: fixture.row },
			]);
			const frame = wifiStatusSchema.parse(wifiBuildMsg());

			expect(frame["0"]).toMatchObject({
				ifname: "mlan0",
				hw: "Frame test radio",
				addressSuffix: "bbc0",
			});
			expect(frame["0"]?.usb).toBe(usb);
			const legacy = wifiBuildLegacyRemoteMsg()["0"];
			expect(legacy?.ifname).toBe("mlan0");
			expect(legacy).not.toHaveProperty("addressSuffix");
			expect(legacy).not.toHaveProperty("usb");
		} finally {
			await fixture.restore();
		}
	},
);

const alternateRadio = {
	ifname: "mlan0",
	operational: "dc:a6:32:11:22:33",
	permanent: "dc:a6:32:aa:a3:f2",
	ifindex: 10,
	phy: 1,
	state: "disconnected",
};

function captureLocalWifi() {
	const nameEvidence = mockWifiNameEvidence({
		[alternateRadio.ifname]: {
			assignment: "1",
			ifindex: alternateRadio.ifindex,
			phy: alternateRadio.phy,
		},
	});
	const frames: ReturnType<typeof wifiStatusSchema.parse>[] = [];
	const client = statusClient((raw) => {
		const message: { status?: unknown } = JSON.parse(raw);
		if (!message.status) return;
		const { wifi } = statusResponseSchema.parse(message.status);
		if (wifi) frames.push(wifi);
	});
	addClient(client);
	return {
		frames,
		close: () => {
			removeClient(client);
			for (const reader of Object.values(nameEvidence)) reader.mockRestore();
		},
	};
}

test.each([
	{
		source: "NetworkManager device path",
		path: "platform-xhci-usb-0:2:1.0",
		properties: undefined,
	},
	{ source: "udev only", path: undefined, properties: "E:ID_BUS=usb" },
])(
	"the first local production discovery frame identifies USB from $source",
	async ({ path, properties }) => {
		const local = captureLocalWifi();
		try {
			await radioEquivalenceTranscript({
				name: "first published alternate-name radio",
				admitted: true,
				frames: [[alternateRadio]],
				duringDiscovery: async (discovery) => {
					const pathRead = spyOn(
						radioIdentityReaders,
						"readDevicePath",
					).mockResolvedValue(path);
					const udevRead = spyOn(
						radioIdentityReaders,
						"readUdevProperties",
					).mockImplementation((ifindex) =>
						ifindex === alternateRadio.ifindex ? properties : undefined,
					);
					try {
						await discovery;
						expect(local.frames[0]?.[0]).toMatchObject({
							ifname: "mlan0",
							hw: "Fixture Radio",
							incarnation: expect.any(String),
							usb: true,
							addressSuffix: "a3f2",
						});
					} finally {
						pathRead.mockRestore();
						udevRead.mockRestore();
					}
				},
			});
		} finally {
			local.close();
		}
	},
);

test("late USB evidence pushes exactly one local frame without advancing legacy relay status", async () => {
	const local = captureLocalWifi();
	const channel = getControlChannel();
	const relay: string[] = [];
	setControlChannel({
		isConnected: () => true,
		sendFrame: (frame) => relay.push(JSON.stringify(frame)),
	});
	const wifiRelay = () =>
		relay
			.map((bytes): Status => JSON.parse(bytes))
			.filter((frame) => frame.type === "status" && frame.payload?.wifi);
	try {
		await radioEquivalenceTranscript({
			name: "late USB display evidence for an associated radio",
			admitted: true,
			frames: [[alternateRadio]],
			duringDiscovery: async (discovery) => {
				await discovery;
				const before = local.frames.at(-1);
				const radio = before?.[0];
				if (!radio) throw new Error("Missing local Wi-Fi status");
				expect(radio.incarnation).toEqual(expect.any(String));
				expect(radio).not.toHaveProperty("usb");
				const legacyBefore = JSON.stringify(wifiBuildLegacyRemoteMsg());
				const relayBefore = [...relay];
				const anchor = wifiRelay().at(-1);
				if (!anchor) throw new Error("Missing legacy relay status");
				const localBefore = local.frames.length;
				const udevRead = spyOn(
					radioIdentityReaders,
					"readUdevProperties",
				).mockImplementation((ifindex) =>
					ifindex === alternateRadio.ifindex ? "E:ID_BUS=usb" : undefined,
				);
				try {
					expect(await wifiUpdateDevices()).toBe(false);
					expect(await wifiUpdateDevices()).toBe(false);
					expect(relay).toEqual(relayBefore);
					expect(JSON.stringify(wifiBuildLegacyRemoteMsg())).toBe(legacyBefore);
					broadcastWifiState();
					const next = wifiRelay().at(-1);
					expect(next?.seq).toBe(anchor.seq + 1);
					expect(JSON.stringify(next?.payload)).toBe(
						JSON.stringify(anchor.payload),
					);
					expect(local.frames.slice(localBefore, -1)).toEqual([
						{ ...before, 0: { ...radio, usb: true } },
					]);
				} finally {
					udevRead.mockRestore();
				}
			},
		});
	} finally {
		setControlChannel(channel);
		local.close();
	}
});
