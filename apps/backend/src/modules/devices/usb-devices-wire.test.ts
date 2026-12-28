import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { usbDevicesWireSchema } from "@ceraui/rpc/schemas";
import { buildMsg } from "../../rpc/compat.ts";
import { mintLinkId } from "../modems/physical-identity.ts";
import { projectRemoteStatus } from "../remote/remote-status.ts";
import {
	relayStatusToGateway,
	resetStatusRelay,
	setControlChannel,
} from "../remote-control/status-relay.ts";
import {
	mockUsbDevicesWire,
	projectUsbDevices,
	usbLinkRefFromIdPath,
	usbLinkRefFromIdPathResolved,
} from "./usb-devices-wire.ts";
import { readUsbTree, type UsbTree, type UsbTreeNode } from "./usb-tree.ts";

// Snapshot deduplication is module-local. Never share a previous test's publication.
function freshWire(
	scenario: string,
): Promise<typeof import("./usb-devices-wire.ts")> {
	return import(`./usb-devices-wire.ts?${scenario}`);
}

const MAC = "aa:bb:cc:dd:ee:ff";
const IMEI = "490154203237518";
const ICCID = "89014103211118510720";
const SERIAL = "SECRET-SERIAL-9f3a";
const WLX = "wlx001122334455";

function node(overrides: Partial<UsbTreeNode> = {}): UsbTreeNode {
	return {
		key: "fc400000.usb:usb2:1",
		parentKey: null,
		kernelName: "1-1",
		controller: "fc400000.usb",
		portPath: "1",
		rootSpeedClass: "usb2",
		speedMbps: 480,
		speedClass: "usb2",
		usbVersion: "2.00",
		superspeedCapable: null,
		vendorId: "1111",
		productId: "2222",
		product: "Cam Link 4K 2C1MX4A01234 111222333444555",
		deviceClass: 0,
		configurationCount: 1,
		maxPorts: null,
		kind: "wifi",
		drivers: ["rtl88x2bu"],
		netNames: ["net0", WLX],
		videoNames: [],
		path: "platform-fc400000.usb-usb-0:1",
		port: {
			basicName: "USB 0-1 (fc400000.usb)",
			nameKey: "network.devices.detail.port",
			scope: "socket",
			side: null,
		},
		socketKey: "A3-bot",
		presence: "present",
		children: [],
		...overrides,
	};
}

const readerFields = [
	"basicName",
	"controller",
	"key",
	"kind",
	"linkId",
	"nameKey",
	"parentKey",
	"path",
	"portPath",
	"presence",
	"product",
	"productId",
	"rootSpeedClass",
	"scope",
	"side",
	"socketKey",
	"speedClass",
	"superspeedCapable",
	"vendorId",
];

describe("usb device status payload", () => {
	it("makes no board or position claims in the default mock", () => {
		const wire = mockUsbDevicesWire();
		expect(wire.board).toBeNull();
		const roots = wire.nodes.filter((n) => n.scope === "root");
		expect(roots.map((n) => [n.controller, n.path])).toEqual([
			["fc400000.usb", null],
			["fc800000.usb", null],
			["fcd00000.usb", null],
		]);
		const devices = wire.nodes.filter((n) => n.scope !== "root");
		expect(devices.map((item) => item.path)).toEqual([
			"platform-xhci-hcd.0.auto-usb-0:1",
			"platform-xhci-hcd.0.auto-usb-0:1.1",
			"platform-xhci-hcd.0.auto-usb-0:1.2",
			"platform-fc800000.usb-usb-0:1",
			"platform-fc800000.usb-usb-0:1.2",
			"platform-fc800000.usb-usb-0:1.4",
			"platform-xhci-hcd.5.auto-usb-0:1",
		]);
		for (const item of devices) {
			expect(item.rootSpeedClass).toBe(
				roots.find((root) => root.controller === item.controller)?.speedClass ??
					"unknown",
			);
		}
		expect(
			wire.nodes.every((n) => n.nameKey === null && n.presence === "present"),
		).toBe(true);
		expect(
			wire.nodes.some((n) => n.scope === "socket" || n.scope === "built-in"),
		).toBe(false);
	});

	it("sends the link id and never a planted identifier or a net placeholder", () => {
		const tree: UsbTree = {
			status: "ok",
			board: "Synthetic board",
			roots: [node()],
		};
		const wire = projectUsbDevices(tree, [
			{
				controller: "fc400000.usb",
				portPath: "1",
				linkId: "link-3",
			},
			{
				controller: "fc400000.usb",
				portPath: "1",
				linkId: "001122334455",
			},
		]);
		const encoded = JSON.stringify(usbDevicesWireSchema.parse(wire));
		expect(encoded).not.toContain(MAC);
		expect(encoded).not.toContain(IMEI);
		expect(encoded).not.toContain(ICCID);
		expect(encoded).not.toContain(SERIAL);
		expect(encoded).not.toContain(WLX);
		expect(encoded).not.toContain("net0");
		expect(encoded).toContain("2C1MX4A01234");
		expect(encoded).not.toContain("001122334455");
		expect(wire.nodes[0]?.product).toBe(
			"Cam Link 4K 2C1MX4A01234 111222333444555",
		);
		expect(wire.nodes[0]?.linkId).toBe("link-3");
		expect(Object.keys(wire.nodes[0] ?? {})).not.toContain("netNames");
	});

	it("joins a published path to the controller and port", () => {
		expect(
			usbLinkRefFromIdPath("platform-fc800000.usb-usb-0:1.2:1.0", "link-4"),
		).toEqual({
			controller: "fc800000.usb",
			portPath: "1.2",
			linkId: "link-4",
		});
		expect(
			usbLinkRefFromIdPath("platform-fc800000.usb-usb-0:1.2:1.0", SERIAL),
		).toBeNull();
	});

	it("rejects a payload that tries to add an interface name", () => {
		const wire = projectUsbDevices(
			{ status: "ok", board: null, roots: [node({ product: "C920" })] },
			[],
		);
		expect(
			usbDevicesWireSchema.safeParse({
				...wire,
				nodes: [{ ...wire.nodes[0], netNames: [WLX] }],
			}).success,
		).toBe(false);
		expect(wire.nodes[0]?.product).toBe("C920");
		for (const field of ["portClass", "name", "label"])
			expect(
				usbDevicesWireSchema.safeParse({
					...wire,
					nodes: [{ ...wire.nodes[0], [field]: "obsolete" }],
				}).success,
			).toBe(false);
	});

	it("accepts a minted link id and the real port paths", () => {
		const linkId = mintLinkId("j11");
		expect(linkId).toMatch(/^lnk_[0-9a-f]{16}$/);
		const map = {
			"xhci-hcd.10.auto": "fc000000.usb",
			"xhci-hcd.0.auto": "fc400000.usb",
			"xhci-hcd.5.auto": "fcd00000.usb",
		};
		expect(
			usbLinkRefFromIdPath(
				"platform-xhci-hcd.10.auto-usb-0:1:1.0",
				linkId,
				map,
			),
		).toEqual({ controller: "fc000000.usb", portPath: "1", linkId });
		expect(
			usbLinkRefFromIdPath(
				"platform-xhci-hcd.0.auto-usb-0:1.2:1.0",
				linkId,
				map,
			),
		).toEqual({ controller: "fc400000.usb", portPath: "1.2", linkId });
		expect(
			usbLinkRefFromIdPath("platform-xhci-hcd.5.auto-usb-0:1:1.0", linkId, map)
				?.controller,
		).toBe("fcd00000.usb");
		expect(
			usbLinkRefFromIdPath("platform-xhci-hcd.0.auto-usb-0:1.4.1", linkId, map)
				?.portPath,
		).toBe("1.4.1");
		expect(
			usbLinkRefFromIdPath("platform-xhci-hcd.9.auto-usb-0:1.4.4:1.3", linkId, {
				"xhci-hcd.9.auto": "fcd00000.usb",
			})?.portPath,
		).toBe("1.4.4");
		expect(
			usbLinkRefFromIdPath("pci-0000:00:14.0-usb-0:3:1.0", linkId),
		).toEqual({ controller: "0000:00:14.0", portPath: "3", linkId });
		expect(
			usbLinkRefFromIdPath("platform-fc880000.usb-usb-0:1:1.0", linkId)
				?.controller,
		).toBe("fc880000.usb");
	});

	it("resolves an xhci name through the platform device", async () => {
		const root = await mkdtemp(join(tmpdir(), "ceraui-xhci-"));
		try {
			const target = join(
				root,
				"sys/devices/platform/fc400000.usb/xhci-hcd.0.auto",
			);
			const link = join(root, "sys/bus/platform/devices/xhci-hcd.0.auto");
			await mkdir(target, { recursive: true });
			await mkdir(join(root, "sys/bus/platform/devices"), {
				recursive: true,
			});
			await symlink(target, link);
			expect(
				await usbLinkRefFromIdPathResolved(
					"platform-xhci-hcd.0.auto-usb-0:1:1.0",
					mintLinkId("a3-bot"),
					{},
					root,
				),
			).toMatchObject({ controller: "fc400000.usb", portPath: "1" });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("broadcasts only when the tree changes and drops an oversized tree", async () => {
		const { deliverUsbDevicesWire } = await freshWire("broadcast");
		const calls: unknown[] = [];
		const wire = projectUsbDevices(
			{ status: "ok", board: null, roots: [node({ product: "C920" })] },
			[],
		);
		expect(deliverUsbDevicesWire(wire, (next) => calls.push(next))).toBe(true);
		expect(deliverUsbDevicesWire(wire, (next) => calls.push(next))).toBe(false);
		expect(calls).toHaveLength(1);

		const many = Array.from({ length: 513 }, (_, index) =>
			node({
				key: `fc400000.usb:usb2:${index + 1}`,
				portPath: String(index + 1),
				product: "C920",
			}),
		);
		const overflow = projectUsbDevices(
			{ status: "ok", board: "Synthetic board", roots: many },
			[],
		);
		expect(overflow).toEqual({
			status: "unavailable",
			board: "Synthetic board",
			nodes: [],
		});
	});

	it("replays only the latest snapshot after a hub and its children leave", async () => {
		const { deliverUsbDevicesWire, replayAuthenticatedUsbDevices } =
			await freshWire("hub-removal");
		const full = mockUsbDevicesWire();
		const remaining = {
			...full,
			nodes: full.nodes.filter(
				(item) => item.controller !== "fc400000.usb" || item.scope === "root",
			),
		};
		expect(full.nodes.length - remaining.nodes.length).toBe(3);
		const updates: unknown[] = [];
		deliverUsbDevicesWire(full, (next) => updates.push(next));
		deliverUsbDevicesWire(remaining, (next) => updates.push(next));
		expect(updates).toEqual([full, remaining]);
		expect(replayAuthenticatedUsbDevices({})).toEqual({
			usb_devices: remaining,
		});
	});

	it("keeps two same-label sockets separate on the local wire", () => {
		const roots = ["fc400000.usb", "fc800000.usb"].map((controller) =>
			node({
				controller,
				key: controller,
				socketKey: controller,
				port: {
					...node().port,
					basicName: "USB 0-1 (fc400000.usb)",
					nameKey: null,
					scope: "generic",
				},
			}),
		);
		const wire = projectUsbDevices({ status: "ok", board: null, roots }, []);
		expect(wire.nodes.map((item) => item.basicName)).toEqual([
			"USB 0-1 (fc400000.usb)",
			"USB 0-1 (fc400000.usb)",
		]);
		expect(wire.nodes.map((item) => item.socketKey)).toEqual([
			"fc400000.usb",
			"fc800000.usb",
		]);
	});

	it("keeps the usb tree off the remote socket", () => {
		const local = {
			usb_devices: {
				status: "ok",
				board: "Synthetic board",
				nodes: [
					{
						controller: "fc000000.usb",
						product: "Modem",
						portPath: "1",
					},
				],
			},
			is_streaming: true,
		};
		const socket = JSON.stringify(projectRemoteStatus(local));
		expect(socket).not.toContain("usb_devices");
		expect(socket).not.toContain("fc000000");
		expect(socket).toContain("is_streaming");
	});

	it("sends no tree to a browser that signs in before the first walk", async () => {
		const fresh = await freshWire("before-first-walk");
		expect(fresh.getUsbDevicesWire()).toBeUndefined();
		const hydrated = fresh.replayAuthenticatedUsbDevices({
			is_streaming: false,
		});
		expect("usb_devices" in hydrated).toBe(false);
		expect(hydrated).toEqual({ is_streaming: false });
	});

	it("replays a cached tree for a browser that connects after publication", async () => {
		const { deliverUsbDevicesWire, replayAuthenticatedUsbDevices } =
			await freshWire("after-publication");
		const wire = mockUsbDevicesWire();
		expect(
			wire.nodes.find((node) => node.socketKey === "fc800000.usb:1.2"),
		).toMatchObject({
			controller: "fc800000.usb",
			portPath: "1.2",
		});
		let broadcasts = 0;
		expect(
			deliverUsbDevicesWire(wire, () => {
				broadcasts += 1;
			}),
		).toBe(true);
		expect(
			deliverUsbDevicesWire(wire, () => {
				broadcasts += 1;
			}),
		).toBe(false);
		const hydrated = replayAuthenticatedUsbDevices({ is_streaming: false });
		expect(hydrated.usb_devices).toEqual(wire);
		expect(hydrated).toEqual({ is_streaming: false, usb_devices: wire });
		expect(hydrated.is_streaming).toBe(false);
		expect(broadcasts).toBe(1);
		const remote = JSON.stringify(projectRemoteStatus(hydrated));
		expect(remote).not.toContain("usb_devices");
		expect(remote).not.toContain("RM520N-GL");
		const adapter = await Bun.file(
			new URL("../../rpc/adapter.ts", import.meta.url),
		).text();
		expect(adapter).toContain(
			"replayAuthenticatedUsbDevices(initialStatus.status)",
		);
		const procedure = await Bun.file(
			new URL("../../rpc/procedures/status.procedure.ts", import.meta.url),
		).text();
		const getStatus = procedure.slice(
			procedure.indexOf("export const getStatusProcedure"),
			procedure.indexOf("export function buildInitialStatus"),
		);
		expect(getStatus).not.toContain("usb_devices");
		expect(getStatus).not.toContain("replayAuthenticatedUsbDevices");
	});

	it("refuses an unnamed or unmapped empty socket and a fabricated placeholder path", () => {
		const empty = {
			...node(),
			presence: "nothing-detected" as const,
			path: null,
			kind: "other" as const,
			product: null,
		};
		const mapped = projectUsbDevices(
			{ status: "ok", board: "Synthetic", roots: [empty] },
			[],
		);
		expect(mapped.nodes[0]).toMatchObject({
			presence: "nothing-detected",
			nameKey: "network.devices.detail.port",
			path: null,
		});
		expect(
			usbDevicesWireSchema.safeParse({ ...mapped, board: null }).success,
		).toBe(false);
		for (const invalid of [
			{ nameKey: null },
			{ scope: "generic" },
			{ path: "platform-fc400000.usb-usb-0:1" },
		]) {
			expect(
				usbDevicesWireSchema.safeParse({
					...mapped,
					nodes: [{ ...mapped.nodes[0], ...invalid }],
				}).success,
			).toBe(false);
		}
	});
	it("publishes a strict fixture tree without empty inventions", () => {
		const wire = mockUsbDevicesWire();
		expect(wire.status).toBe("ok");
		for (const item of wire.nodes)
			expect(Object.keys(item).sort()).toEqual(readerFields);
		expect(
			wire.nodes.find((item) => item.socketKey === "fc800000.usb:1.4"),
		).toMatchObject({
			presence: "present",
			kind: "modem",
			basicName: "USB 0-1.4 (fc800000.usb)",
		});
		expect(wire.nodes.some((item) => item.product === "RM520N-GL")).toBe(true);
		expect(
			wire.nodes.find((item) => item.socketKey === "fc400000.usb:1.2"),
		).toMatchObject({
			kind: "capture",
			speedClass: "usb2",
			superspeedCapable: true,
		});
	});

	it("keeps planted identifiers out of the status bytes and the remote frame", async () => {
		const root = await mkdtemp(join(tmpdir(), "ceraui-usb-bytes-"));
		try {
			const device = join(root, "sys/devices/platform/fc400000.usb/usb1/1-1");
			await mkdir(device, { recursive: true });
			await writeFile(join(device, "speed"), "480\n");
			await writeFile(join(device, "idVendor"), "2c7c\n");
			await writeFile(join(device, "idProduct"), "0801\n");
			const product = "Modem 111222333444555 AA:BB:CC:DD:EE:01";
			await writeFile(join(device, "product"), `${product}\n`);
			await writeFile(join(device, "imei"), IMEI);
			await writeFile(join(device, "iccid"), ICCID);
			await writeFile(join(device, "serial"), `${SERIAL}\n`);
			await writeFile(join(device, "manufacturer"), `${MAC}\n`);
			const flat = join(root, "sys/bus/usb/devices");
			await mkdir(flat, { recursive: true });
			await symlink(device, join(flat, "1-1"));
			const tree = await readUsbTree({ sysfsRoot: root });
			const wire = projectUsbDevices(tree, []);
			expect(wire.status).toBe("ok");
			expect(wire.nodes.length).toBeGreaterThan(0);
			for (const item of wire.nodes)
				expect(Object.keys(item).sort()).toEqual(readerFields);
			const local = buildMsg("status", {
				is_streaming: false,
				usb_devices: wire,
			});
			for (const secret of [IMEI, SERIAL, MAC, ICCID]) {
				expect(local).not.toContain(secret);
			}
			expect(local).toContain("usb_devices");
			expect(local).toContain(product);
			const sent: string[] = [];
			setControlChannel({
				isConnected: () => true,
				sendFrame: (frame) => {
					sent.push(JSON.stringify(frame));
					return true;
				},
			});
			try {
				expect(
					await relayStatusToGateway(
						"status",
						{ is_streaming: false, usb_devices: wire },
						1,
					),
				).toBe(true);
			} finally {
				resetStatusRelay();
			}
			expect(sent).toHaveLength(1);
			const remote = sent.join("\n");
			expect(JSON.parse(remote).payload).toStrictEqual({ is_streaming: false });
			const socket = JSON.stringify(
				projectRemoteStatus({ is_streaming: false, usb_devices: wire }),
			);
			expect(socket).toBe('{"is_streaming":false}');
			for (const frame of [remote, socket]) {
				expect(frame).not.toContain(product);
				expect(frame).not.toContain("usb_devices");
				for (const secret of [IMEI, SERIAL, MAC, ICCID, "fc400000"]) {
					expect(frame).not.toContain(secret);
				}
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
