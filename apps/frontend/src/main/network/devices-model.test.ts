import type { UsbDevicesWire, UsbDeviceWireNode } from "@ceraui/rpc/schemas";
import { describe, expect, it } from "vitest";

import { devicesPageModel, isBoardInternal } from "./devices-model";

function node(
	overrides: Partial<UsbDeviceWireNode> &
		Pick<UsbDeviceWireNode, "key" | "socketKey" | "basicName" | "kind">,
): UsbDeviceWireNode {
	return {
		parentKey: null,
		path:
			overrides.portPath === null || overrides.presence === "nothing-detected"
				? null
				: `platform-${overrides.controller ?? "fc400000.usb"}-usb-0:${overrides.portPath ?? "1"}`,
		side: null,
		rootSpeedClass: "unknown",
		controller: "fc400000.usb",
		portPath: "1",
		speedClass: "usb2",
		scope: "socket",
		nameKey: null,
		product: null,
		vendorId: null,
		productId: null,
		presence: "present",
		superspeedCapable: false,
		...overrides,
	};
}

function wire(nodes: UsbDeviceWireNode[]): UsbDevicesWire {
	return { status: "ok", board: "Synthetic board", nodes };
}

describe("devices page model", () => {
	it("reads an empty socket from presence, not from kind other", () => {
		const page = devicesPageModel(
			wire([
				node({
					key: "c",
					socketKey: "C",
					basicName: "USB 0-1 (fc000000.usb)",
					nameKey: "network.devices.detail.port",
					kind: "other",
					presence: "nothing-detected",
					controller: "fc000000.usb",
					speedClass: "unknown",
				}),
			]),
		);
		expect(page.status).toBe("ok");
		if (page.status !== "ok") return;
		expect(page.groups[0]?.rows[0]).toMatchObject({
			state: "empty",
			kind: null,
			product: null,
		});
	});

	it("shows a present unclassified device as on, not unused", () => {
		const page = devicesPageModel(
			wire([
				node({
					key: "disk",
					socketKey: "A2-bot",
					basicName: "USB 0-1.1 (fc800000.usb)",
					nameKey: "network.devices.detail.port",
					kind: "other",
				}),
			]),
		);
		if (page.status !== "ok") throw new Error("expected a tree");
		expect(page.groups[0]?.rows[0]?.state).toBe("on");
		expect(page.groups[0]?.rows[0]?.kind).toBe("other");
	});

	it("does not invent an unused state for a present device without a product", () => {
		const page = devicesPageModel(
			wire([
				node({
					key: "disk",
					socketKey: "A2-bot",
					basicName: "USB 0-1.1 (fc800000.usb)",
					kind: "other",
					product: null,
				}),
			]),
		);
		if (page.status !== "ok") throw new Error("expected a tree");
		expect(page.groups[0]?.rows[0]).toMatchObject({
			state: "on",
			kind: "other",
			product: null,
			hint: null,
		});
	});

	it("does not invent an RM520 speed claim from the product and the link class", () => {
		const page = devicesPageModel(
			wire([
				node({
					key: "modem",
					socketKey: "A3-bot",
					basicName: "USB 0-1 (fc400000.usb)",
					kind: "modem",
					product: "RM520N-GL",
					speedClass: "usb2",
				}),
				node({
					key: "fast",
					socketKey: "A3-top",
					basicName: "USB 0-1 (fc880000.usb)",
					nameKey: "network.devices.detail.port",
					kind: "capture",
					speedClass: "usb3",

					superspeedCapable: true,
				}),
			]),
		);
		if (page.status !== "ok") throw new Error("expected a tree");
		const rows = page.groups.flatMap((group) => group.rows);
		expect(rows.find((row) => row.key === "modem")?.hint).toBeNull();
		expect(rows.find((row) => row.key === "modem")).not.toHaveProperty(
			"linkId",
		);
		expect(rows.find((row) => row.key === "fast")?.hint).toBeNull();
	});

	it("warns only for a capable capture card at USB 2, not for modems", () => {
		const page = devicesPageModel(
			wire([
				node({
					key: "modem",
					socketKey: "A3-bot>hub.1",
					basicName: "USB 0-1.1 (fc400000.usb)",
					scope: "hub-port",
					nameKey: null,
					kind: "modem",
					product: "RM520N-GL",
					speedClass: "usb2",
				}),
				node({
					key: "slot",
					socketKey: "M2B",
					basicName: "USB 0-1.4 (fc800000.usb)",
					nameKey: "network.devices.detail.port",
					kind: "modem",
					product: "RM520N-GL",
					speedClass: "usb2",
				}),
				node({
					key: "cam",
					socketKey: "A3-top",
					basicName: "USB 0-1 (fc880000.usb)",
					nameKey: "network.devices.detail.port",
					kind: "capture",
					product: "USB capture",
					speedClass: "usb2",
					superspeedCapable: true,
				}),
				node({
					key: "usb2cam",
					socketKey: "A2-top",
					basicName: "USB 0-1.2 (fc800000.usb)",
					nameKey: "network.devices.detail.port",
					kind: "capture",
					product: "USB2 camera",
					speedClass: "usb2",
					superspeedCapable: false,
				}),
			]),
		);
		if (page.status !== "ok") throw new Error("expected a tree");
		const rows = page.groups.flatMap((group) => group.rows);
		expect(rows.find((row) => row.key === "modem")?.hint).toBeNull();
		expect(rows.find((row) => row.key === "slot")?.hint).toBeNull();
		expect(rows.find((row) => row.key === "cam")?.hint).toBe("capture-usb2");
		expect(rows.find((row) => row.key === "usb2cam")?.hint).toBeNull();
	});

	it("keeps a mapped socket behind the onboard hub out of Built in", () => {
		const page = devicesPageModel(
			wire([
				node({
					key: "hub",
					socketKey: "fc800000.usb:1",
					basicName: "USB 0-1 (fc800000.usb)",
					nameKey: null,
					scope: "built-in",
					portPath: "1",
					kind: "hub",
					controller: "fc800000.usb",
				}),
				node({
					key: "a2",
					parentKey: "hub",
					socketKey: "A2-top",
					basicName: "USB 0-1.2 (fc800000.usb)",
					nameKey: "network.devices.detail.port",
					scope: "socket",
					portPath: "1.2",
					kind: "modem",
					controller: "fc800000.usb",
				}),
				node({
					key: "m2",
					parentKey: "hub",
					socketKey: "M2B",
					basicName: "USB 0-1.4 (fc800000.usb)",
					nameKey: "network.devices.detail.port",
					scope: "socket",
					portPath: "1.4",
					kind: "modem",
					controller: "fc800000.usb",
				}),
				node({
					key: "bt",
					parentKey: "hub",
					socketKey: "BT",
					basicName: "USB 0-1.3 (fc800000.usb)",
					nameKey: "network.devices.detail.port",
					scope: "built-in",
					portPath: "1.3",
					kind: "other",
					controller: "fc800000.usb",
				}),
			]),
		);
		if (page.status !== "ok") throw new Error("expected a tree");
		expect(page.groups.find((group) => group.id === "A2-top")).toMatchObject({
			builtIn: false,
			basicName: "USB 0-1.2 (fc800000.usb)",
		});
		expect(page.groups.find((group) => group.id === "M2B")).toMatchObject({
			builtIn: false,
			basicName: "USB 0-1.4 (fc800000.usb)",
		});
		const builtIn = page.groups.find((group) => group.builtIn);
		expect(builtIn?.rows.map((row) => row.key)).toEqual(["bt"]);
		expect(builtIn?.internals.map((row) => row.key)).toEqual(["hub"]);
		expect(builtIn?.side).toBeNull();
	});

	it("folds root hubs into Built in and leaves a port hub where it is plugged in", () => {
		const page = devicesPageModel(
			wire([
				node({
					key: "root-usb3",
					socketKey: "fc000000.usb:root",
					basicName: "USB root hub",
					nameKey: null,
					scope: "root",
					kind: "hub",
					portPath: null,
					product: "xHCI Host Controller",
					controller: "fc000000.usb",
				}),
				node({
					key: "root-usb2",
					socketKey: "fc000000.usb:root",
					basicName: "USB root hub",
					nameKey: null,
					scope: "root",
					kind: "hub",
					portPath: null,
					product: "xHCI Host Controller",
					controller: "fc000000.usb",
					speedClass: "usb2",
				}),
				node({
					key: "ehci",
					socketKey: "fc880000.usb:root",
					basicName: "USB root hub",
					nameKey: null,
					scope: "root",
					kind: "hub",
					portPath: null,
					product: "EHCI Host Controller",
					controller: "fc880000.usb",
				}),
				node({
					key: "ohci",
					socketKey: "fc840000.usb:root",
					basicName: "USB root hub",
					nameKey: null,
					scope: "root",
					kind: "hub",
					portPath: null,
					product: "Generic Platform OHCI controller",
					controller: "fc840000.usb",
					speedClass: "full",
				}),
				node({
					key: "onboard",
					socketKey: "fc800000.usb:1",
					basicName: "USB 0-1 (fc800000.usb)",
					nameKey: null,
					scope: "built-in",
					kind: "hub",
					portPath: "1",
					product: "USB 2.0 Hub",
					controller: "fc800000.usb",
				}),
				node({
					key: "bt",
					parentKey: "onboard",
					socketKey: "BT",
					basicName: "USB 0-1.3 (fc800000.usb)",
					nameKey: "network.devices.detail.port",
					scope: "built-in",
					kind: "other",
					portPath: "1.3",
					product: "Bluetooth Radio",
					controller: "fc800000.usb",
				}),
				node({
					key: "ext",
					socketKey: "A3-bot",
					basicName: "USB 0-1 (fc400000.usb)",
					nameKey: "network.devices.detail.port",
					kind: "hub",
					product: "USB2.0 HUB",
				}),
				node({
					key: "stick",
					parentKey: "ext",
					socketKey: "A3-bot>hub.2",
					basicName: "USB 0-1.2 (fc400000.usb)",
					nameKey: null,
					scope: "hub-port",
					kind: "wifi",
					portPath: "1.2",
				}),
			]),
		);
		if (page.status !== "ok") throw new Error("expected a tree");
		expect(page.groups.map((group) => group.basicName)).toEqual([
			"USB 0-1 (fc400000.usb)",
			"",
		]);
		expect(
			page.groups.some((group) => group.basicName === "USB root hub"),
		).toBe(false);
		const builtIn = page.groups.find((group) => group.builtIn);
		expect(builtIn?.rows.map((row) => row.key)).toEqual(["bt"]);
		expect(builtIn?.rows[0]).toMatchObject({
			product: "Bluetooth Radio",
			place: "USB 0-1.3",
		});
		expect(builtIn?.internals.map((row) => row.key)).toEqual([
			"root-usb2",
			"root-usb3",
			"onboard",
			"ohci",
			"ehci",
		]);
		const blue = page.groups.find((group) => group.id === "A3-bot");
		expect(blue?.rows.map((row) => row.key)).toEqual(["ext", "stick"]);
		expect(page.summary).toMatchObject({ devices: 1, hubs: 1, ports: 1 });
	});

	it("counts a root hub and the onboard hub as internal, and a port device as not", () => {
		expect(isBoardInternal({ scope: "root", kind: "hub" })).toBe(true);
		expect(isBoardInternal({ scope: "built-in", kind: "hub" })).toBe(true);
		expect(isBoardInternal({ scope: "built-in", kind: "other" })).toBe(false);
		expect(isBoardInternal({ scope: "built-in", kind: "wifi" })).toBe(false);
		expect(isBoardInternal({ scope: "socket", kind: "hub" })).toBe(false);
		expect(isBoardInternal({ scope: "socket", kind: "modem" })).toBe(false);
		expect(isBoardInternal({ scope: "hub-port", kind: "wifi" })).toBe(false);
		expect(isBoardInternal({ scope: "generic", kind: "hub" })).toBe(false);
	});

	it("keeps a generic hub and its child on one socket", () => {
		const page = devicesPageModel(
			wire([
				node({
					key: "hub",
					socketKey: "0000:00:14.0:1",
					basicName: "USB 0-1 (0000:00:14.0)",
					nameKey: null,
					controller: "0000:00:14.0",
					portPath: "1",
					kind: "hub",
					scope: "generic",
				}),
				node({
					key: "child",
					parentKey: "hub",
					socketKey: "0000:00:14.0:1.2",
					basicName: "USB 0-1.2 (0000:00:14.0)",
					nameKey: null,
					controller: "0000:00:14.0",
					portPath: "1.2",
					kind: "wifi",
					scope: "generic",
				}),
			]),
		);
		if (page.status !== "ok") throw new Error("expected a tree");
		expect(page.groups).toHaveLength(1);
		expect(page.groups[0]?.id).toBe("0000:00:14.0:1");
		expect(page.groups[0]?.basicName).toBe("USB 0-1 (0000:00:14.0)");
		expect(page.groups[0]?.rows.map((row) => row.key)).toEqual([
			"hub",
			"child",
		]);
	});

	it("lists a hub's children under it in tree order, with their tree lines", () => {
		const generic = (
			key: string,
			portPath: string,
			parentKey: string | null,
			kind: UsbDeviceWireNode["kind"],
		) =>
			node({
				key,
				parentKey,
				socketKey: `0000:00:14.0:${portPath}`,
				basicName: `USB 0-${portPath} (0000:00:14.0)`,
				nameKey: null,
				controller: "0000:00:14.0",
				portPath,
				kind,
				scope: "generic",
			});
		const page = devicesPageModel(
			wire([
				// Deliberately out of order: the inner hub's child before its siblings.
				generic("inner-child", "1.1.2", "inner", "modem"),
				generic("hub", "1", null, "hub"),
				generic("second", "1.2", "hub", "wifi"),
				generic("inner", "1.1", "hub", "hub"),
			]),
		);
		if (page.status !== "ok") throw new Error("expected a tree");
		const rows = page.groups[0]?.rows ?? [];
		expect(
			rows.map((row) => [row.key, row.depth, row.lastChild, row.hasChildren]),
		).toEqual([
			["hub", 0, false, true],
			["inner", 1, false, true],
			["inner-child", 2, true, false],
			["second", 1, true, false],
		]);
		// The hub's line passes the inner hub's child on its way to "second".
		expect(rows.map((row) => row.guides)).toEqual([[], [], [true], []]);
	});

	it("keeps both branches when root speed evidence is unknown", () => {
		const page = devicesPageModel(
			wire([
				node({
					key: "root2",
					socketKey: "fc400000.usb:root",
					basicName: "USB root hub",
					nameKey: null,
					portPath: null,
					kind: "hub",
					scope: "root",
				}),
				node({
					key: "root3",
					socketKey: "fcd00000.usb:root",
					basicName: "USB root hub",
					nameKey: null,
					controller: "fcd00000.usb",
					portPath: null,
					speedClass: "usb3",
					kind: "hub",
					scope: "root",
				}),
				node({
					key: "hub2",
					parentKey: "root2",
					socketKey: "A3-bot",
					basicName: "USB 0-1 (fc400000.usb)",
					kind: "hub",
				}),
				node({
					key: "hub3",
					parentKey: "root3",
					socketKey: "A3-bot",
					basicName: "USB 0-1 (fc400000.usb)",
					controller: "fcd00000.usb",
					speedClass: "usb3",
					kind: "hub",
				}),
				node({
					key: "modem",
					parentKey: "hub2",
					socketKey: "A3-bot>hub.1",
					basicName: "USB 0-1.1 (fc400000.usb)",
					nameKey: null,
					scope: "hub-port",
					portPath: "1.1",
					kind: "modem",
				}),
				node({
					key: "capture",
					parentKey: "hub3",
					socketKey: "A3-bot>hub.2",
					basicName: "USB 0-1.2 (fc400000.usb)",
					nameKey: null,
					scope: "hub-port",
					controller: "fcd00000.usb",
					portPath: "1.2",
					speedClass: "usb3",
					kind: "capture",
				}),
			]),
		);
		if (page.status !== "ok") throw new Error("expected a tree");
		const port = page.groups.find((group) => group.id === "A3-bot");
		expect(
			port?.rows.map((row) => [row.key, row.depth, row.lastChild, row.guides]),
		).toEqual([
			["hub2", 0, false, []],
			["modem", 1, true, []],
			["hub3", 0, false, []],
			["capture", 1, true, []],
		]);
	});

	it("never infers a pair from generic keys, missing roots, same speeds or non-hubs", () => {
		const base = {
			socketKey: "shared",
			basicName: "USB 0-1",
			kind: "hub",
		} as const;
		const roots = (["usb2", "usb3"] as const).map((speedClass) =>
			node({
				...base,
				key: speedClass,
				scope: "root",
				portPath: null,
				speedClass,
				rootSpeedClass: speedClass,
			}),
		);
		const slow = node({
			...base,
			key: "slow",
			parentKey: "usb2",
			rootSpeedClass: "usb2",
		});
		const fast = node({
			...base,
			key: "fast",
			parentKey: "usb3",
			rootSpeedClass: "usb3",
			speedClass: "usb3",
		});
		for (const nodes of [
			[
				...roots,
				{ ...slow, scope: "generic" as const },
				{ ...fast, scope: "generic" as const },
			],
			[slow, fast],
			[roots[0], slow, fast],
			[...roots, slow, { ...slow, key: "another" }],
			[...roots, slow, { ...fast, kind: "capture" as const }],
			[...roots, { ...slow, kind: "other" as const }, fast],
		]) {
			const page = devicesPageModel(wire(nodes.filter((n) => n !== undefined)));
			if (page.status !== "ok") throw new Error("expected a tree");
			expect(
				page.groups
					.flatMap((g) => g.rows)
					.map((r) => r.key)
					.sort(),
			).toEqual(
				nodes
					.filter((n) => n && n.scope !== "root")
					.map((n) => n?.key)
					.sort(),
			);
		}
	});

	it("counts a hub and child without treating an empty socket as a device", () => {
		const page = devicesPageModel(
			wire([
				node({
					key: "hub",
					socketKey: "A3-bot",
					basicName: "USB 0-1 (fc400000.usb)",
					nameKey: "network.devices.detail.port",
					kind: "hub",
				}),
				node({
					key: "bad",
					parentKey: "hub",
					socketKey: "A3-bot>hub.2",
					basicName: "USB 0-1.2 (fc400000.usb)",
					nameKey: null,
					scope: "hub-port",
					kind: "modem",
				}),
				node({
					key: "gone",
					socketKey: "A2-bot",
					basicName: "USB 0-1.1 (fc800000.usb)",
					nameKey: "network.devices.detail.port",
					kind: "wifi",
					presence: "nothing-detected",
				}),
			]),
		);
		if (page.status !== "ok") throw new Error("expected a tree");
		expect(page.summary).toMatchObject({
			devices: 1,
			hubs: 1,
			ports: 1,
		});
		const rooted = devicesPageModel(
			wire([
				node({
					key: "root",
					socketKey: "fc400000.usb:1",
					basicName: "USB root",
					nameKey: null,
					scope: "root",
					kind: "hub",
					portPath: null,
				}),
			]),
		);
		if (rooted.status !== "ok") throw new Error("expected a tree");
		expect(rooted.summary).toMatchObject({ devices: 0, hubs: 0, ports: 0 });
		expect(rooted.groups.map((group) => group.id)).toEqual(["built-in"]);
		expect(rooted.groups[0]?.internals.map((row) => row.key)).toEqual(["root"]);
		expect(rooted.groups[0]?.rows).toEqual([]);
		expect(
			page.groups.find((group) => group.id === "A2-bot")?.rows[0]?.state,
		).toBe("empty");
	});

	it("says checking before the reader answers, and unavailable when it failed", () => {
		expect(devicesPageModel(undefined).status).toBe("checking");
		expect(
			devicesPageModel({ status: "unavailable", board: null, nodes: [] })
				.status,
		).toBe("unavailable");
	});
});
