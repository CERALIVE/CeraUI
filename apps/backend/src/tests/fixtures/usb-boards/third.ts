import type { BoardProfile } from "@ceraui/rpc/boards";

// Synthetic only. Not evidence of physical positions.
export default {
	compatible: "test-third",
	title: "Synthetic third",
	ports: [
		{
			id: "test",
			place: "socket",
			paths: [
				{ controller: "aaaa0000.usb", port: "4" },
				{ controller: "bbbb0000.usb", port: "7" },
			],
			nameKey: "network.devices.detail.port",
		},
	],
} satisfies BoardProfile;
