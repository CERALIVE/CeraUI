import type { BoardProfile } from "@ceraui/rpc/boards";

// Synthetic only. Not evidence of physical positions.
export default {
	compatible: "ceralive-orangepi5-plus",
	title: "Synthetic Orange",
	ports: [
		{
			id: "internal",
			place: "built-in",
			paths: [{ controller: "fc400000.usb", port: "1" }],
		},
		{
			id: "slot",
			place: "built-in",
			paths: [{ controller: "fc400000.usb", port: "1.1" }],
		},
		{
			id: "camera",
			place: "socket",
			paths: [{ controller: "fc400000.usb", port: "1.3" }],
		},
		{
			id: "modem",
			place: "socket",
			paths: [{ controller: "fc400000.usb", port: "1.4" }],
		},
		{
			id: "a",
			place: "socket",
			paths: [
				{ controller: "fc800000.usb", port: "1" },
				{ controller: "fc840000.usb", port: "1" },
			],
		},
		{
			id: "b",
			place: "socket",
			paths: [
				{ controller: "fc880000.usb", port: "1" },
				{ controller: "fc8c0000.usb", port: "1" },
			],
		},
		{
			id: "c",
			place: "socket",
			paths: [{ controller: "fc000000.usb", port: "1" }],
		},
	],
} satisfies BoardProfile;
