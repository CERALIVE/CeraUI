import type { BoardProfile } from "@ceraui/rpc/boards";

// Synthetic only. Not evidence of physical positions.
export default {
	compatible: "ceralive-rock-5b-plus",
	title: "Synthetic ROCK",
	ports: [
		{
			id: "A3-top",
			place: "socket",
			paths: [
				{ controller: "fc880000.usb", port: "1" },
				{ controller: "fc8c0000.usb", port: "1" },
			],
			nameKey: "network.unclaimedAdapters.bus.usb",
		},
		{
			id: "SS",
			place: "socket",
			paths: [{ controller: "fcd00000.usb", port: "1" }],
		},
		{
			id: "A3-bot",
			place: "socket",
			paths: [{ controller: "fc400000.usb", port: "1" }],
			nameKey: "network.devices.detail.port",
		},
		{
			id: "C",
			place: "socket",
			paths: [{ controller: "fc000000.usb", port: "1" }],
			nameKey: "network.devices.cardTitle",
		},
		{
			id: "internal",
			place: "built-in",
			paths: [{ controller: "fc800000.usb", port: "1" }],
		},
		{
			id: "A2-bot",
			place: "socket",
			paths: [{ controller: "fc800000.usb", port: "1.1" }],
			nameKey: "network.view.wifi",
		},
		{
			id: "A2-top",
			place: "socket",
			paths: [{ controller: "fc800000.usb", port: "1.2" }],
			nameKey: "network.devices.kind.hub",
		},
		{
			id: "BT",
			place: "built-in",
			paths: [{ controller: "fc800000.usb", port: "1.3" }],
			nameKey: "network.bluetooth.title",
		},
		{
			id: "M2B",
			place: "socket",
			paths: [{ controller: "fc800000.usb", port: "1.4" }],
			nameKey: "network.devices.kind.modem",
		},
	],
} satisfies BoardProfile;
