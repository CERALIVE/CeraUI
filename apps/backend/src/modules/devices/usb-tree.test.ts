import { describe, expect, it, spyOn } from "bun:test";
import {
	cp,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import type { BoardProfile } from "@ceraui/rpc/boards";
import { boardProfiles } from "@ceraui/rpc/boards";
import { deriveModemStableKey } from "@ceraui/rpc/schemas";
import english from "../../../../../packages/i18n/messages/en.json";
import { devicesPageModel } from "../../../../frontend/src/main/network/devices-model.ts";
import orangeProfile from "../../tests/fixtures/usb-boards/orange.ts";
import rockProfile from "../../tests/fixtures/usb-boards/rock.ts";
import thirdProfile from "../../tests/fixtures/usb-boards/third.ts";
import * as scan from "../network/usb-net-scan-state.ts";
import { projectUsbDevices } from "./usb-devices-wire.ts";
import { UsbHistory } from "./usb-history.ts";
import {
	readUsbTree,
	sanitizeUsbProduct,
	USB_DEVICE_ATTRIBUTE_ALLOWLIST,
	type UsbTree,
	type UsbTreeNode,
	usbDevicePath,
} from "./usb-tree.ts";

const SERIAL = "SECRET-SERIAL-9f3a";
const MAC = "aa:bb:cc:dd:ee:ff";
const IMEI = "490154203237518";
const ICCID = "89014103211118510720";

type FixtureNet = { name: string; phy80211?: boolean };
type FixtureInterface = {
	suffix: string;
	interfaceClass?: string;
	driver?: string;
	net?: FixtureNet[];
	video?: string[];
};
type FixtureDevice = {
	name: string;
	controller: string;
	platformPrefix?: string;
	/**
	 * ehci: controller/usbN (ROCK onboard and USB 2 host).
	 * xhci: controller/xhci-hcd.N.auto/usbN.
	 * pci: pciDDDD:BB/DDDD:BB:DD.F/usbN.
	 */
	busDriver?: "ehci" | "xhci" | "pci";
	xhciIndex?: string;
	speed?: string;
	bos?: string;
	version?: string;
	deviceClass?: string;
	configurations?: string;
	vendor?: string;
	productId?: string;
	product?: string;
	maxchild?: string;
	planted?: Record<string, string>;
	interfaces?: FixtureInterface[];
};

function socketKeysByPlace(tree: UsbTree): Map<string, string> {
	const keys = new Map<string, string>();
	for (const node of flatten(tree.roots)) {
		if (node.presence !== "present" || node.controller === null) continue;
		const place =
			node.portPath === null
				? `${node.controller}:root:${node.rootSpeedClass}`
				: `${node.controller}:${node.portPath}:${node.rootSpeedClass}`;
		keys.set(place, node.socketKey);
	}
	return keys;
}

function flatten(nodes: readonly UsbTreeNode[]): UsbTreeNode[] {
	const out: UsbTreeNode[] = [];
	for (const node of nodes) {
		out.push(node);
		out.push(...flatten(node.children));
	}
	return out;
}

function nodeNamed(tree: UsbTree, kernelName: string): UsbTreeNode {
	const found = flatten(tree.roots).find(
		(node) => node.kernelName === kernelName,
	);
	if (found === undefined) {
		throw new Error(`missing ${kernelName}`);
	}
	return found;
}

async function withTree(
	devices: FixtureDevice[],
	board: BoardProfile | "detect",
	extra?: (root: string) => Promise<void>,
	readText?: (path: string) => Promise<string>,
): Promise<UsbTree> {
	const root = await mkdtemp(join(tmpdir(), "ceraui-usb-tree-"));
	try {
		await writeFixture(root, devices);
		if (extra) await extra(root);
		if (typeof board !== "string") await rauc(root, board.compatible);
		return await readUsbTree({
			sysfsRoot: root,
			...(board === "detect" ? {} : { profiles: [board] }),
			...(readText === undefined ? {} : { readText }),
		});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

export async function writeFixture(
	root: string,
	devices: FixtureDevice[],
): Promise<void> {
	const flat = join(root, "sys/bus/usb/devices");
	await mkdir(flat, { recursive: true });
	for (const device of devices) {
		const physical = physicalDir(root, device);
		await mkdir(physical, { recursive: true });
		await writeAttrs(physical, device);
		if (device.bos !== undefined)
			await writeFile(
				join(physical, "bos_descriptors"),
				Buffer.from(device.bos, "hex"),
			);
		for (const [name, value] of Object.entries(device.planted ?? {})) {
			await writeFile(join(physical, name), value);
		}
		for (const iface of device.interfaces ?? []) {
			const ifaceName = interfaceDirName(device.name, iface.suffix);
			const ifaceDir = join(physical, ifaceName);
			await mkdir(ifaceDir, { recursive: true });
			await writeFile(join(ifaceDir, "serial"), SERIAL);
			if (iface.interfaceClass !== undefined)
				await writeFile(
					join(ifaceDir, "bInterfaceClass"),
					`${iface.interfaceClass}\n`,
				);
			if (iface.driver) {
				const driverDir = join(root, "sys/bus/usb/drivers", iface.driver);
				await mkdir(driverDir, { recursive: true });
				await symlink(relative(ifaceDir, driverDir), join(ifaceDir, "driver"));
			}
			for (const net of iface.net ?? []) {
				const netDir = join(ifaceDir, "net", net.name);
				await mkdir(netDir, { recursive: true });
				if (net.phy80211) {
					const phy = join(root, "sys/class/ieee80211/phy0");
					await mkdir(phy, { recursive: true });
					await writeFile(join(phy, "macaddress"), `${MAC}\n`);
					await symlink(relative(netDir, phy), join(netDir, "phy80211"));
				}
			}
			for (const video of iface.video ?? []) {
				await mkdir(join(ifaceDir, "video4linux", video), {
					recursive: true,
				});
			}
			await symlink(relative(flat, ifaceDir), join(flat, ifaceName));
		}
		await symlink(relative(flat, physical), join(flat, device.name));
	}
}

/**
 * Copy a fixture tree to a path the caller names. The destination must not
 * exist yet. This never removes a path the caller supplied.
 */
export async function exportUsbFixture(
	source: string,
	destination: string,
): Promise<void> {
	if (destination.length === 0) {
		throw new Error("CERAUI_USB_KEEP must name a new path");
	}
	try {
		await lstat(destination);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			await cp(source, destination, {
				recursive: true,
				verbatimSymlinks: true,
			});
			return;
		}
		throw err;
	}
	throw new Error(
		`CERAUI_USB_KEEP must name a path that does not exist: ${destination}`,
	);
}

function interfaceDirName(deviceName: string, suffix: string): string {
	if (deviceName.startsWith("usb")) {
		return `${deviceName.slice(3)}-0:${suffix}`;
	}
	return `${deviceName}:${suffix}`;
}

function busOf(deviceName: string): string {
	return deviceName.startsWith("usb")
		? deviceName.slice(3)
		: (deviceName.split("-")[0] ?? "");
}

function physicalDir(root: string, device: FixtureDevice): string {
	const bus = busOf(device.name);
	const driver = device.busDriver ?? "xhci";
	const parts = [root, "sys/devices"];
	if (driver === "pci") {
		const [segment, busId] = device.controller.split(":");
		parts.push(`pci${segment}:${busId}`, device.controller);
	} else {
		parts.push("platform");
		if (device.platformPrefix) parts.push(device.platformPrefix);
		parts.push(device.controller);
		if (driver === "xhci") {
			parts.push(`xhci-hcd.${device.xhciIndex ?? "0"}.auto`);
		}
	}
	parts.push(`usb${bus}`);
	if (!device.name.startsWith("usb")) {
		const path = device.name.slice(bus.length + 1);
		const segments = path.split(".");
		for (let index = 0; index < segments.length; index++) {
			parts.push(`${bus}-${segments.slice(0, index + 1).join(".")}`);
		}
	}
	return join(...parts);
}

async function writeAttrs(dir: string, device: FixtureDevice): Promise<void> {
	const pairs: [string, string | undefined][] = [
		["speed", device.speed],
		["version", device.version],
		["bDeviceClass", device.deviceClass],
		["bNumConfigurations", device.configurations],
		["idVendor", device.vendor],
		["idProduct", device.productId],
		["product", device.product],
		["maxchild", device.maxchild],
	];
	for (const [name, value] of pairs) {
		if (value === undefined) continue;
		await writeFile(join(dir, name), `${value}\n`);
	}
}

function rootHub(
	name: string,
	controller: string,
	speed: string,
	prefix?: string,
): FixtureDevice {
	return {
		name,
		controller,
		...(prefix === undefined ? {} : { platformPrefix: prefix }),
		speed,
		version: speed === "5000" ? " 3.10" : " 2.00",
		deviceClass: "09",
		configurations: "01",
		maxchild: "1",
		interfaces: [{ suffix: "1.0", driver: "hub" }],
	};
}

describe("synthetic ROCK profile", () => {
	it("keeps J11 and internal paths distinct and only joins declared companions", async () => {
		expect(
			rockProfile.ports.map((p) => [
				p.id,
				p.place,
				p.paths.map((path) => `${path.controller}:${path.port}`),
			]),
		).toEqual([
			["A3-top", "socket", ["fc880000.usb:1", "fc8c0000.usb:1"]],
			["SS", "socket", ["fcd00000.usb:1"]],
			["A3-bot", "socket", ["fc400000.usb:1"]],
			["C", "socket", ["fc000000.usb:1"]],
			["internal", "built-in", ["fc800000.usb:1"]],
			["A2-bot", "socket", ["fc800000.usb:1.1"]],
			["A2-top", "socket", ["fc800000.usb:1.2"]],
			["BT", "built-in", ["fc800000.usb:1.3"]],
			["M2B", "socket", ["fc800000.usb:1.4"]],
		]);
		const tree = await withTree(
			["1-1.2.3", "1-1.3.3"].map((name) => ({
				name,
				controller: "fc400000.usb",
			})),
			rockProfile,
		);
		expect(nodeNamed(tree, "1-1.2.3").socketKey).toBe("A3-bot>hub.2>hub.3");
		expect(nodeNamed(tree, "1-1.3.3").socketKey).toBe("A3-bot>hub.3>hub.3");
	});
	it("uses basic names with no profile and keeps the product safety checks", async () => {
		const tree = await withTree(
			[{ name: "1-1", controller: "fc000000.usb" }],
			"detect",
		);
		expect(nodeNamed(tree, "1-1").port).toEqual({
			basicName: "USB 0-1 (fc000000.usb)",
			scope: "generic",
			side: null,
			nameKey: null,
		});
		expect(sanitizeUsbProduct("RM520N-GL")).toBe("RM520N-GL");
		expect(sanitizeUsbProduct("802.11ac NIC")).toBe("802.11ac NIC");
		expect(sanitizeUsbProduct("TL-WN823N")).toBe("TL-WN823N");
		expect(sanitizeUsbProduct("DW5821e Snapdragon X20 LTE")).toBe(
			"DW5821e Snapdragon X20 LTE",
		);
		expect(sanitizeUsbProduct("USB 10/100/1000 LAN 001122334455")).toBe(
			"USB 10/100/1000 LAN 001122334455",
		);
		expect(sanitizeUsbProduct("Cam Link 4K 0005D4F2A1B3")).toBe(
			"Cam Link 4K 0005D4F2A1B3",
		);
		expect(sanitizeUsbProduct("Modem SN 8612345678901")).toBe(
			"Modem SN 8612345678901",
		);
		expect(sanitizeUsbProduct("USB Serial Converter")).toBe(
			"USB Serial Converter",
		);
		for (const kept of [
			"RTL8812BU",
			"RTL8188EUS",
			"MT7921AUN",
			"USB3.0-CRW",
			"RM520N-GL",
			"C920",
			"Archer T3U Plus",
		]) {
			expect(sanitizeUsbProduct(kept)).toBe(kept);
		}
		expect(sanitizeUsbProduct("Cam Link 4K 2C1MX4A01234")).toBe(
			"Cam Link 4K 2C1MX4A01234",
		);
		expect(sanitizeUsbProduct("Capture A1B2C3D4E5F6G7H8")).toBe(
			"Capture A1B2C3D4E5F6G7H8",
		);
		expect(sanitizeUsbProduct("A1B2C3D4E5F6G7H8")).toBe("A1B2C3D4E5F6G7H8");
		for (const text of [
			"Orange Pi 5 Plus",
			"Radxa ROCK 5B+",
			"radxa,rock-5b-plus",
		]) {
			const detected = await withTree([], "detect", async (root) => {
				await mkdir(join(root, "proc/device-tree"), { recursive: true });
				await writeFile(join(root, "proc/device-tree/model"), text);
			});
			expect(detected.board).toBeNull();
		}
	});
});

describe("sysfs fixtures", () => {
	it("preserves bounded local product names through the page model, including identifier-like text", async () => {
		const names = [
			"Camera SN AB123456",
			"Stick SN12345678",
			"Camera Serial AB123456",
			"Cam serial number: AB123456",
			"Camera Serial Number: 12345",
			"Camera Serial Number: ABCDEF",
			"Cam S/N 1234",
			"Camera SN 12345",
			"Adapter MAC: AABB.CCDD.EEFF",
			"AA BB CC DD EE FF",
			"AABBCCDDEEFF",
			"AA:BB:CC:DD:EE:FF",
			"USB Serial Converter",
			"USB Serial Node",
			"USB Serial 2303",
			"USB Serial CP2102",
			"x".repeat(80),
		];
		const products = [
			...names,
			"  Cam\0era\u202e\tX  ",
			"x".repeat(81),
			"\0\u200b",
		];
		const tree = await withTree(
			products.map((product, i) => ({
				name: `1-${i + 1}`,
				controller: "fc400000.usb",
				product,
			})),
			"detect",
		);
		const rows = pageFor(tree).groups.flatMap((g) => g.rows);
		expect(rows).toHaveLength(products.length);
		expect(
			products.map(
				(_, i) => rows.find((r) => r.portPath === String(i + 1))?.product,
			),
		).toEqual([...names, "CameraX", null, null]);
	});
	it("recognizes a video interface even after usbfs takes the camera", async () => {
		const controller = "fc400000.usb";
		const tree = await withTree(
			[
				rootHub("usb1", controller, "480"),
				...["0e", "0E", "0e0", "0\0e", "01"].map((interfaceClass, i) => ({
					name: `1-${i + 1}`,
					controller,
					interfaces: [
						{ suffix: "1.0", interfaceClass: "01", driver: "snd_usb_audio" },
						{ suffix: "1.1", interfaceClass, driver: "usbfs" },
					],
				})),
			],
			"detect",
		);
		expect(
			pageFor(tree).groups.flatMap((g) => g.rows.map((r) => r.kind)),
		).toEqual(["capture", "capture", "other", "other", "other"]);
	});

	it("matches current router markers before masking and forgets retired names", async () => {
		const controller = "fc400000.usb";
		const name = "enx021234abcde0";
		const markers = spyOn(scan, "getRouterCellularMarkers").mockReturnValue(
			new Map([
				[
					name,
					{
						kind: "router-cellular",
						vendor: "PrivateVendor",
						model: "PrivateModel",
						vid_pid: "abcd:1234",
						duplicate_model: true,
						serial: SERIAL,
					},
				],
			]),
		);
		const devices = [
			rootHub("usb1", controller, "480"),
			{
				name: "1-1",
				controller,
				interfaces: [
					{
						suffix: "1.0",
						driver: "cdc_ether",
						net: [{ name: "eth0" }, { name }],
					},
				],
			},
			{
				name: "1-2",
				controller,
				interfaces: [{ suffix: "1.0", driver: "cdc_ether" }],
			},
			{
				name: "1-3",
				controller,
				interfaces: [{ suffix: "1.0", net: [{ name: "net0" }] }],
			},
		];
		try {
			const tree = await withTree(devices, "detect");
			const wire = projectUsbDevices(tree);
			expect(nodeNamed(tree, "1-1").netNames).toEqual(["eth0", "net0"]);
			for (const value of [
				name,
				"021234abcde0",
				"net0",
				"eth0",
				SERIAL,
				"PrivateModel",
				"PrivateVendor",
			])
				expect(JSON.stringify(wire)).not.toContain(value);
			const kinds = (input: UsbTree) =>
				pageFor(input).groups.flatMap((g) => g.rows.map((r) => r.kind));
			expect(kinds(tree)).toEqual(["modem", "other", "other"]);
			markers.mockReturnValue(new Map());
			expect(kinds(await withTree(devices, "detect"))).toEqual([
				"other",
				"other",
				"other",
			]);
		} finally {
			markers.mockRestore();
		}
	});
	it("labels the USB-C port on J11 (fc000000.usb) as a capture device", async () => {
		const tree = await withTree(
			[
				rootHub("usb9", "fc000000.usb", "480", "usbdrd3_0"),
				{
					name: "9-1",
					controller: "fc000000.usb",
					platformPrefix: "usbdrd3_0",
					speed: "480",
					version: " 2.00",
					deviceClass: "ef",
					configurations: "01",
					vendor: "0fd9",
					productId: "0067",
					product: "HD Webcam",
					interfaces: [
						{
							suffix: "1.0",
							driver: "uvcvideo",
							video: ["video0"],
						},
					],
				},
			],
			rockProfile,
		);
		const device = nodeNamed(tree, "9-1");
		expect(device.controller).toBe("fc000000.usb");
		expect(device.portPath).toBe("1");
		expect(device.port).toMatchObject({
			nameKey: "network.devices.cardTitle",
			basicName: "USB 0-1 (fc000000.usb)",
			scope: "socket",
		});
		expect(device.kind).toBe("capture");
		expect(device.speedMbps).toBe(480);
		expect(device.speedClass).toBe("usb2");
		expect(device.usbVersion).toBe("2.00");
		expect(device.videoNames).toEqual(["video0"]);
		expect(device.product).toBe("HD Webcam");
		expect(device.key).toBe("fc000000.usb:usb2:1");
		expect(device.key).not.toContain("9-1");
		expect(device.parentKey).toBe(nodeNamed(tree, "usb9").key);
		expect(
			flatten(tree.roots).every((node) => !node.kernelName.includes(":")),
		).toBe(true);
	});

	it("keeps the unconfirmed USB 3 path separate from USB 2 companions", async () => {
		const tree = await withTree(
			[
				rootHub("usb8", "fcd00000.usb", "5000"),
				{
					name: "8-1",
					controller: "fcd00000.usb",
					speed: "5000",
					version: " 3.20",
					deviceClass: "00",
					vendor: "2357",
					productId: "012d",
					product: "802.11ac NIC",
					interfaces: [
						{
							suffix: "1.0",
							driver: "rtl88x2bu",
							net: [{ name: "wlan0", phy80211: true }],
						},
					],
				},
				rootHub("usb4", "fc400000.usb", "5000"),
				{
					name: "4-1",
					controller: "fc400000.usb",
					speed: "5000",
					version: " 3.20",
					deviceClass: "09",
					vendor: "0bda",
					productId: "0411",
					product: "USB3.0 Hub",
					maxchild: "4",
					interfaces: [{ suffix: "1.0", driver: "hub" }],
				},
				rootHub("usb5", "fc880000.usb", "480"),
				{
					name: "5-1",
					controller: "fc880000.usb",
					speed: "480",
					version: " 2.00",
					deviceClass: "00",
					vendor: "2357",
					productId: "0109",
					product: "802.11n NIC",
					interfaces: [
						{
							suffix: "1.0",
							net: [{ name: "wlan1", phy80211: true }],
						},
					],
				},
				rootHub("usb6", "fc8c0000.usb", "12"),
				{
					name: "6-1",
					controller: "fc8c0000.usb",
					speed: "12",
					version: " 1.10",
					deviceClass: "00",
					product: "USB Keyboard",
				},
			],
			rockProfile,
		);

		const upperUsb3 = nodeNamed(tree, "8-1");
		expect(upperUsb3.kind).toBe("wifi");
		expect(upperUsb3.speedClass).toBe("usb3");
		expect(upperUsb3.netNames).toEqual(["wlan0"]);
		expect(upperUsb3.socketKey).toBe("SS");
		expect(upperUsb3.port).toMatchObject({
			basicName: "USB 0-1 (fcd00000.usb)",
			nameKey: null,
		});
		const lowerUsb3 = nodeNamed(tree, "4-1");
		expect(lowerUsb3.kind).toBe("hub");
		expect(lowerUsb3.speedClass).toBe("usb3");
		expect(lowerUsb3.maxPorts).toBe(4);
		expect(lowerUsb3.port).toMatchObject({
			nameKey: "network.devices.detail.port",
			basicName: "USB 0-1 (fc400000.usb)",
		});

		const upperUsb2 = nodeNamed(tree, "5-1");
		expect(upperUsb2.kind).toBe("wifi");
		expect(upperUsb2.speedClass).toBe("usb2");
		expect(upperUsb2.socketKey).toBe("A3-top");
		expect(upperUsb2.controller).not.toBe(upperUsb3.controller);

		const slow = nodeNamed(tree, "6-1");
		expect(slow.speedClass).toBe("full");
		expect(slow.port).toMatchObject({
			nameKey: "network.unclaimedAdapters.bus.usb",
			basicName: "USB 0-1 (fc880000.usb)",
		});
	});

	it("keeps the USB 2 and USB 3 views of one socket as two nodes", async () => {
		const tree = await withTree(
			[
				rootHub("usb1", "fc400000.usb", "480"),
				{
					name: "1-1",
					controller: "fc400000.usb",
					speed: "480",
					version: " 2.10",
					deviceClass: "09",
					maxchild: "4",
					product: "USB2.0 Hub",
					interfaces: [{ suffix: "1.0", driver: "hub" }],
				},
				rootHub("usb4", "fc400000.usb", "5000"),
				{
					name: "4-1",
					controller: "fc400000.usb",
					speed: "5000",
					version: " 3.10",
					deviceClass: "09",
					maxchild: "4",
					product: "USB3.0 Hub",
					interfaces: [{ suffix: "1.0", driver: "hub" }],
				},
			],
			rockProfile,
		);
		const usb2 = nodeNamed(tree, "1-1");
		const usb3 = nodeNamed(tree, "4-1");
		expect(usb2.key).toBe("fc400000.usb:usb2:1");
		expect(usb3.key).toBe("fc400000.usb:usb3:1");
		expect(usb2.socketKey).toBe("A3-bot");
		expect(usb3.socketKey).toBe("A3-bot");
		expect(usb2.parentKey).toBe("fc400000.usb:usb2:root");
		expect(usb3.parentKey).toBe("fc400000.usb:usb3:root");
	});

	it("places an external hub's children on the lower blue port", async () => {
		const tree = await withTree(
			[
				rootHub("usb1", "fc400000.usb", "480"),
				{
					name: "1-1",
					controller: "fc400000.usb",
					speed: "480",
					version: " 2.00",
					deviceClass: "09",
					vendor: "214b",
					productId: "7250",
					product: "USB2.0 Hub",
					maxchild: "4",
					interfaces: [{ suffix: "1.0", driver: "hub" }],
				},
				{
					name: "1-1.2",
					controller: "fc400000.usb",
					speed: "480",
					version: " 2.00",
					deviceClass: "00",
					vendor: "2c7c",
					productId: "0801",
					product: "RM520N-GL",
					interfaces: [
						{ suffix: "1.0", driver: "option" },
						{ suffix: "1.2", driver: "qmi_wwan", net: [{ name: "wwan0" }] },
					],
				},
			],
			rockProfile,
		);
		const hub = nodeNamed(tree, "1-1");
		const modem = nodeNamed(tree, "1-1.2");
		expect(hub.kind).toBe("hub");
		expect(hub.socketKey).toBe("A3-bot");
		expect(hub.children.map((child) => child.kernelName)).toEqual(["1-1.2"]);
		expect(modem.kind).toBe("modem");
		expect(modem.drivers).toEqual(["option", "qmi_wwan"]);
		expect(modem.netNames).toEqual(["wwan0"]);
		expect(modem.product).toBe("RM520N-GL");
		expect(modem.port).toEqual({
			basicName: "USB 0-1.2 (fc400000.usb)",
			scope: "hub-port",
			side: null,
			nameKey: null,
		});
		expect(modem.socketKey).toBe("A3-bot>hub.2");
		expect(modem.parentKey).toBe(hub.key);
	});

	it("names the black ports, the modem slot and a hub plugged into one", async () => {
		const tree = await withTree(
			[
				rootHub("usb3", "fc800000.usb", "480"),
				{
					name: "3-1",
					controller: "fc800000.usb",
					speed: "480",
					deviceClass: "09",
					vendor: "1a40",
					productId: "0101",
					product: "USB 2.0 Hub",
					maxchild: "4",
					interfaces: [{ suffix: "1.0", driver: "hub" }],
				},
				{
					name: "3-1.1",
					controller: "fc800000.usb",
					speed: "480",
					deviceClass: "09",
					product: "USB2.0 Hub",
					maxchild: "4",
					interfaces: [{ suffix: "1.0", driver: "hub" }],
				},
				{
					name: "3-1.1.1",
					controller: "fc800000.usb",
					speed: "480",
					deviceClass: "00",
					product: "Mass Storage",
					interfaces: [{ suffix: "1.0", driver: "usb-storage" }],
				},
				{
					name: "3-1.2",
					controller: "fc800000.usb",
					speed: "480",
					deviceClass: "00",
					product: "Archer T2U Nano",
					interfaces: [
						{
							suffix: "1.0",
							net: [{ name: "wlan2", phy80211: true }],
						},
					],
				},
				{
					name: "3-1.3",
					controller: "fc800000.usb",
					speed: "12",
					deviceClass: "e0",
					product: "Bluetooth Radio",
					interfaces: [{ suffix: "1.0", driver: "btusb" }],
				},
				{
					name: "3-1.4",
					controller: "fc800000.usb",
					speed: "480",
					deviceClass: "00",
					vendor: "413c",
					productId: "81d7",
					product: "DW5821e",
					interfaces: [
						{ suffix: "1.0", driver: "cdc_mbim", net: [{ name: "wwan1" }] },
					],
				},
			],
			rockProfile,
		);
		expect(nodeNamed(tree, "3-1").port.scope).toBe("built-in");
		expect(nodeNamed(tree, "3-1.2").port).toMatchObject({
			nameKey: "network.devices.kind.hub",
			basicName: "USB 0-1.2 (fc800000.usb)",
		});
		expect(nodeNamed(tree, "3-1.2").kind).toBe("wifi");
		expect(nodeNamed(tree, "3-1.1").kind).toBe("hub");
		expect(nodeNamed(tree, "3-1.1").port).toMatchObject({
			nameKey: "network.view.wifi",
			basicName: "USB 0-1.1 (fc800000.usb)",
		});
		const nested = nodeNamed(tree, "3-1.1.1");
		expect(nested.kind).toBe("other");
		expect(nested.port).toMatchObject({
			basicName: "USB 0-1.1.1 (fc800000.usb)",
			scope: "hub-port",
			nameKey: null,
		});
		expect(nested.socketKey).toBe("A2-bot>hub.1");
		expect(nodeNamed(tree, "3-1.3").port).toMatchObject({
			nameKey: "network.bluetooth.title",
			basicName: "USB 0-1.3 (fc800000.usb)",
		});
		expect(nodeNamed(tree, "3-1.3").kind).toBe("other");
		const slot = nodeNamed(tree, "3-1.4");
		expect(slot.kind).toBe("modem");
		expect(slot.port).toMatchObject({
			nameKey: "network.devices.kind.modem",
			basicName: "USB 0-1.4 (fc800000.usb)",
		});
		expect(slot.speedClass).toBe("usb2");
	});

	it("falls back to generic names on another board and an unknown controller", async () => {
		const orange = await withTree(
			[
				rootHub("usb5", "fc400000.usb", "480"),
				{
					name: "5-1",
					controller: "fc400000.usb",
					speed: "480",
					deviceClass: "09",
					product: "USB2.0 Hub",
					maxchild: "4",
					interfaces: [{ suffix: "1.0", driver: "hub" }],
				},
			],
			"detect",
			async (root) => {
				const model = join(root, "proc/device-tree");
				await mkdir(model, { recursive: true });
				await writeFile(join(model, "model"), "Orange Pi 5 Plus\0");
			},
		);
		expect(orange.board).toBeNull();
		expect(nodeNamed(orange, "5-1").port).toMatchObject({
			nameKey: null,
			basicName: "USB 0-1 (fc400000.usb)",
			scope: "generic",
		});

		const rock = await withTree(
			[
				rootHub("usb1", "fc000000.usb", "480", "usbdrd3_0"),
				{
					name: "1-1",
					controller: "fc000000.usb",
					platformPrefix: "usbdrd3_0",
					speed: "480",
					product: "HD Webcam",
					interfaces: [{ suffix: "1.0", driver: "uvcvideo" }],
				},
				{
					name: "2-1",
					controller: "aaaa0000.usb",
					speed: "480",
					product: "USB Disk",
					interfaces: [{ suffix: "1.0", driver: "usb-storage" }],
				},
			],
			"detect",
			async (root) => {
				const dir = join(root, "proc/device-tree");
				await mkdir(dir, { recursive: true });
				await writeFile(
					join(dir, "compatible"),
					"radxa,rock-5b-plus\0rockchip,rk3588\0",
				);
			},
		);
		expect(rock.board).toBeNull();
		expect(nodeNamed(rock, "1-1").port.basicName).toBe(
			"USB 0-1 (fc000000.usb)",
		);

		expect(nodeNamed(rock, "2-1").port).toMatchObject({
			nameKey: null,
			basicName: "USB 0-1 (aaaa0000.usb)",
			scope: "generic",
		});
		expect(nodeNamed(rock, "2-1").kind).toBe("other");
	});

	for (const [a, b, firstIndex, secondIndex] of [
		["1", "2", "0", "0"],
		["9", "5", "12", "6"],
	] as const) {
		it(`keeps unknown controllers distinct and stable on buses ${a} and ${b}`, async () => {
			const disk = (bus: string, controller: string, xhciIndex: string) => [
				{ ...rootHub(`usb${bus}`, controller, "480"), xhciIndex },
				{
					name: `${bus}-1`,
					controller,
					xhciIndex,
					speed: "480",
					product: "USB disk",
				},
			];
			const tree = await withTree(
				[
					...disk(a, "dummy_hcd.0", firstIndex),
					...disk(b, "dummy_hcd.1", secondIndex),
				],
				"detect",
			);
			const first = nodeNamed(tree, `${a}-1`);
			const second = nodeNamed(tree, `${b}-1`);
			expect(first.controller).toBeNull();
			expect(second.controller).toBeNull();
			expect(first.key).not.toBe(second.key);
			expect(first.key).toBe("hcd0:usb2:1");
			expect(second.key).toBe("hcd1:usb2:1");
			expect(first.socketKey).toBe("hcd0:1");
			expect(second.socketKey).toBe("hcd1:1");
			expect(first.port.basicName).toBe("USB 0-1 (hcd0)");
			expect(second.port.basicName).toBe("USB 0-1 (hcd1)");
			expect(nodeNamed(tree, `usb${b}`).port.basicName).toBe("hcd1");
			expect(JSON.stringify(projectUsbDevices(tree))).not.toContain(
				"dummy_hcd",
			);
			expect(pageFor(tree).groups.filter((g) => !g.builtIn)).toMatchObject([
				{ id: "hcd0:1", nameKey: null, basicName: "USB 0-1 (hcd0)" },
				{ id: "hcd1:1", nameKey: null, basicName: "USB 0-1 (hcd1)" },
			]);
		});
	}

	for (const [bus, xhciIndex] of [
		["1", "12"],
		["6", "3"],
	] as const) {
		it(`uses the mapped xHCI address instead of bus ${bus} or auto index ${xhciIndex}`, async () => {
			const controller = "ff540000.xhci";
			const name = `${bus}-1`;
			const tree = await withTree(
				[
					{ ...rootHub(`usb${bus}`, controller, "5000"), xhciIndex },
					{ name, controller, xhciIndex, speed: "5000" },
				],
				"detect",
			);
			expect(nodeNamed(tree, name)).toMatchObject({
				controller: null,
				key: "ff540000.xhci:usb3:1",
				socketKey: "ff540000.xhci:1",
				port: { basicName: "USB 0-1 (ff540000.xhci)", nameKey: null },
			});
		});

		it(`uses the persistent address on bus ${bus} behind bare xhci-hcd.${xhciIndex}`, async () => {
			const controller = `xhci-hcd.${xhciIndex}`;
			const shape = {
				busDriver: "ehci",
				platformPrefix: "ff540000.xhci",
			} as const;
			const tree = await withTree(
				[
					shapedRoot(`usb${bus}`, controller, "5000", shape),
					{ name: `${bus}-1`, controller, speed: "5000", ...shape },
				],
				"detect",
			);
			expect(pageFor(tree).groups.filter((g) => !g.builtIn)).toMatchObject([
				{
					id: "ff540000.xhci:1",
					basicName: "USB 0-1 (ff540000.xhci)",
					nameKey: null,
					side: null,
					rows: [{ key: "ff540000.xhci:usb3:1", scope: "generic" }],
				},
			]);
		});
	}

	const numberedHost = (controller: string, platformPrefix?: string) => {
		// The driver is already in the fixture path, so omit the auto wrapper.
		const shape = {
			busDriver: "ehci",
			...(platformPrefix ? { platformPrefix } : {}),
		} as const;
		return withTree(
			[
				shapedRoot("usb6", controller, "5000", shape),
				{ name: "6-1", controller, speed: "5000", ...shape },
			],
			"detect",
		);
	};
	for (const [driver, path] of [
		["xhci-hcd.3", null],
		["xhci-hcd.3.auto", "platform-xhci-hcd.3.auto-usb-0:1"],
	] as const) {
		it(`prefers the PCI address behind ${driver} without changing the modem path`, async () => {
			const tree = await numberedHost(driver, "0000:00:14.0");
			expect(nodeNamed(tree, "6-1").path).toBe(path);
			expect(pageFor(tree).groups.filter((g) => !g.builtIn)).toMatchObject([
				{
					id: "0000:00:14.0:1",
					basicName: "USB 0-1 (0000:00:14.0)",
					nameKey: null,
					rows: [{ key: "0000:00:14.0:usb3:1" }],
				},
			]);
		});
	}

	it("marks bare xhci-hcd.3 without an address as temporary on bus 6", async () => {
		const tree = await numberedHost("xhci-hcd.3");
		expect(nodeNamed(tree, "6-1").path).toBeNull();
		expect(pageFor(tree).groups.filter((g) => !g.builtIn)).toMatchObject([
			{
				id: "bus6:1",
				basicName: "USB 0-1 (bus6)",
				nameKey: "network.devices.temporaryPort",
				rows: [{ key: "bus6:usb3:1", controller: null }],
			},
		]);
	});

	it("keeps a direct HCD instance without publishing the driver in its path", async () => {
		const controller = "dummy_hcd.3";
		const tree = await withTree(
			[
				shapedRoot("usb7", controller, "480", { busDriver: "ehci" }),
				{ name: "7-1", controller, busDriver: "ehci", speed: "480" },
			],
			"detect",
		);
		const wire = projectUsbDevices(tree);
		const device = wire.nodes.find((n) => n.key === "hcd3:usb2:1");
		expect(device?.socketKey).toBe("hcd3:1");
		expect(device?.path).toBeNull();
		expect(JSON.stringify(wire)).not.toContain("dummy_hcd");
	});

	it("marks a bus-only heading as temporary", async () => {
		const controller = "unidentified-host";
		const tree = await withTree(
			[
				rootHub("usb1", controller, "480"),
				{ name: "1-1", controller, speed: "480" },
			],
			"detect",
		);
		expect(nodeNamed(tree, "1-1")).toMatchObject({
			controller: null,
			key: "bus1:usb2:1",
			socketKey: "bus1:1",
			port: { basicName: "USB 0-1 (bus1)" },
		});
		expect(pageFor(tree).groups.filter((g) => !g.builtIn)).toMatchObject([
			{
				id: "bus1:1",
				basicName: "USB 0-1 (bus1)",
				nameKey: "network.devices.temporaryPort",
			},
		]);
	});

	it("keeps matching ports on two unidentified buses under separate temporary headings", async () => {
		const tree = await withTree(
			[
				rootHub("usb1", "unidentified-a", "480"),
				{ name: "1-1", controller: "unidentified-a", speed: "480" },
				rootHub("usb2", "unidentified-b", "480"),
				{ name: "2-1", controller: "unidentified-b", speed: "480" },
			],
			"detect",
		);
		expect(
			["1-1", "2-1"].map((name) => {
				const node = nodeNamed(tree, name);
				return [node.controller, node.key, node.socketKey];
			}),
		).toEqual([
			[null, "bus1:usb2:1", "bus1:1"],
			[null, "bus2:usb2:1", "bus2:1"],
		]);
		expect(nodeNamed(tree, "usb2").port.basicName).toBe("bus2");
		expect(
			pageFor(tree)
				.groups.filter((g) => !g.builtIn)
				.map((g) => [g.id, g.basicName, g.nameKey]),
		).toEqual([
			["bus1:1", "USB 0-1 (bus1)", "network.devices.temporaryPort"],
			["bus2:1", "USB 0-1 (bus2)", "network.devices.temporaryPort"],
		]);
	});

	it("never publishes arbitrary controller labels, serials or MACs in USB paths", async () => {
		const controller = `private-host-${SERIAL}-${MAC}`;
		const tree = await withTree(
			[
				shapedRoot("usb1", controller, "480", { busDriver: "ehci" }),
				{ name: "1-1", controller, busDriver: "ehci", speed: "480" },
			],
			"detect",
		);
		const wire = projectUsbDevices(tree);
		expect(wire.status).toBe("ok");
		expect(wire.nodes.map((n) => n.key)).toEqual([
			"bus1:usb2:root",
			"bus1:usb2:1",
		]);
		for (const value of ["private-host", SERIAL, MAC])
			expect(JSON.stringify(wire)).not.toContain(value);
	});

	it("retains complete product text without reading separate identifier fields", async () => {
		const opened: string[] = [];
		const tree = await withTree(
			[
				rootHub("usb1", "fc400000.usb", "480"),
				{
					name: "1-1",
					controller: "fc400000.usb",
					speed: "480",
					deviceClass: "00",
					vendor: "2c7c",
					productId: "0801",
					product: "RM520N-GL IMEI 111222333444555",
					planted: {
						serial: SERIAL,
						address: MAC,
						imei: IMEI,
						iccid: ICCID,
						manufacturer: "Quectel",
					},
					interfaces: [
						{ suffix: "1.0", driver: "option" },
						{
							suffix: "1.2",
							driver: "qmi_wwan",
							net: [{ name: "wwan0" }],
						},
					],
				},
				{
					name: "1-2",
					controller: "fc400000.usb",
					speed: "480",
					product: "ICCID 12341234123412341234",
					planted: { serial: SERIAL },
				},
				{
					name: "1-3",
					controller: "fc400000.usb",
					speed: "480",
					product: "Archer T3U",
					interfaces: [
						{
							suffix: "1.0",
							net: [
								{ name: "wlx001122334455", phy80211: true },
								{ name: "enx001122334466" },
							],
						},
					],
				},
			],
			rockProfile,
			undefined,
			async (path) => {
				opened.push(basename(path));
				return await readFile(path, "utf8");
			},
		);
		const encoded = JSON.stringify(tree);
		expect(encoded).not.toContain(SERIAL);
		expect(encoded).not.toContain(MAC);
		expect(encoded).not.toContain(IMEI);
		expect(encoded).not.toContain(ICCID);
		expect(nodeNamed(tree, "1-1").product).toBe(
			"RM520N-GL IMEI 111222333444555",
		);
		expect(nodeNamed(tree, "1-2").product).toBe("ICCID 12341234123412341234");
		for (const node of flatten(tree.roots)) {
			expect(Object.keys(node)).not.toContain("imei");
			expect(Object.keys(node)).not.toContain("iccid");
		}
		expect(nodeNamed(tree, "1-3").product).toBe("Archer T3U");
		expect(nodeNamed(tree, "1-3").kind).toBe("wifi");
		expect(nodeNamed(tree, "1-3").netNames).toEqual(["net0", "net1"]);
		expect(encoded).not.toContain("wlx001122334455");
		expect(encoded).not.toContain("enx001122334466");
		expect(encoded).not.toContain("001122334455");
		expect(encoded).not.toContain("001122334466");
		const allowed = new Set<string>([
			...USB_DEVICE_ATTRIBUTE_ALLOWLIST,
			"bInterfaceClass",
		]);
		expect(opened).toContain("bInterfaceClass");
		expect(opened.length).toBeGreaterThan(0);
		for (const name of opened) {
			expect(allowed.has(name)).toBe(true);
		}
		expect(opened).not.toContain("serial");
		expect(opened).not.toContain("manufacturer");
		expect(opened).not.toContain("address");
		expect(opened).not.toContain("macaddress");
		expect(opened).not.toContain("iccid");
		expect(opened).not.toContain("imei");
		expect(sanitizeUsbProduct(SERIAL)).toBe(SERIAL);
		expect(sanitizeUsbProduct("USB Serial Converter")).toBe(
			"USB Serial Converter",
		);
		expect(sanitizeUsbProduct("RM520N-GL")).toBe("RM520N-GL");
	});

	it("returns an empty tree when sysfs is missing and ignores a bad speed", async () => {
		const emptyRoot = await mkdtemp(join(tmpdir(), "ceraui-usb-tree-"));
		try {
			const empty = await readUsbTree({
				sysfsRoot: emptyRoot,
			});
			expect(empty).toEqual({
				board: null,
				status: "unavailable",
				roots: [],
			});
		} finally {
			await rm(emptyRoot, { recursive: true, force: true });
		}

		const tree = await withTree(
			[
				{
					name: "usb1",
					controller: "fc000000.usb",
					speed: "fast",
					product: "",
					configurations: "10",
				},
			],
			"detect",
		);
		const root = nodeNamed(tree, "usb1");
		expect(root.speedMbps).toBeNull();
		expect(root.speedClass).toBe("unknown");
		expect(root.port.scope).toBe("root");
		expect(root.product).toBeNull();
		expect(root.configurationCount).toBe(10);
		expect(tree.status).toBe("ok");
	});

	it("pairs PCI USB 2 and USB 3 halves without using the bus number", async () => {
		const tree = await withTree(
			[
				pciRoot("usb1", "0000:00:0d.0", "480"),
				{
					name: "1-1",
					controller: "0000:00:0d.0",
					busDriver: "pci",
					speed: "480",
					product: "USB disk",
				},
				pciRoot("usb3", "0000:00:14.0", "480"),
				{
					name: "3-1",
					controller: "0000:00:14.0",
					busDriver: "pci",
					speed: "480",
					product: "USB disk",
				},
				pciRoot("usb4", "0000:00:14.0", "5000"),
				{
					name: "4-1",
					controller: "0000:00:14.0",
					busDriver: "pci",
					speed: "5000",
					product: "USB disk",
				},
			],
			"detect",
			async (root) => {
				await linkPortPeers(root, "usb3", "usb4");
			},
		);
		const slow = nodeNamed(tree, "1-1");
		const usb2 = nodeNamed(tree, "3-1");
		const usb3 = nodeNamed(tree, "4-1");
		expect(slow.controller).toBe("0000:00:0d.0");
		expect(slow.key).toBe("0000:00:0d.0:usb2:1");
		expect(slow.key).not.toContain("1-1");
		expect(usb2.key).toBe("0000:00:14.0:usb2:1");
		expect(usb3.key).toBe("0000:00:14.0:usb3:1");
		expect(usb2.key).not.toContain("3-1");
		expect(slow.port.basicName).toBe("USB 0-1 (0000:00:0d.0)");
		expect(usb2.port.basicName).toBe("USB 0-1 (0000:00:14.0)");
		expect(usb3.port.basicName).toBe("USB 0-1 (0000:00:14.0)");
		expect(slow.socketKey).not.toBe(usb2.socketKey);
		expect(usb2.socketKey).toBe("0000:00:14.0:1");
		expect(usb3.socketKey).toBe(usb2.socketKey);
		expect(slow.socketKey).toBe("0000:00:0d.0:1");
	});

	it("follows synthetic ROCK 5B+ device paths", async () => {
		const root = await mkdtemp(join(tmpdir(), "ceraui-usb-tree-"));
		try {
			await writeFixture(root, rockNormalTree());
			const pathOf = async (name: string) =>
				realpath(join(root, "sys/bus/usb/devices", name));
			expect(await pathOf("9-1")).toContain(
				"fc000000.usb/xhci-hcd.10.auto/usb9/9-1",
			);
			expect(await pathOf("9-1:1.4")).toContain("9-1/9-1:1.4");
			expect(await pathOf("1-1.2")).toContain(
				"fc400000.usb/xhci-hcd.0.auto/usb1/1-1/1-1.2",
			);
			expect(await pathOf("2-1.4")).toContain("fc800000.usb/usb2/2-1/2-1.4");
			expect(await pathOf("2-1.4")).not.toContain("xhci-hcd");
			expect(await pathOf("2-1.2:2.6")).toContain("2-1.2/2-1.2:2.6");
			expect(await pathOf("usb3")).toContain("fc840000.usb/usb3");
			expect(await pathOf("usb8")).toContain(
				"fcd00000.usb/xhci-hcd.5.auto/usb8",
			);
			await expect(pathOf("usb9:1.0")).rejects.toThrow();

			await rauc(root, rockProfile.compatible);
			const tree = await readUsbTree({ sysfsRoot: root, profiles });
			expect(tree.status).toBe("ok");
			const modem = nodeNamed(tree, "9-1");
			expect(modem.kind).toBe("modem");
			expect(modem.speedMbps).toBe(480);
			expect(modem.speedClass).toBe("usb2");
			expect(modem.port).toMatchObject({
				nameKey: "network.devices.cardTitle",
				basicName: "USB 0-1 (fc000000.usb)",
			});
			expect(modem.socketKey).toBe("C");
			expect(modem.presence).toBe("present");
			expect(modem.netNames).toEqual(["net0"]);
			const stick = nodeNamed(tree, "1-1.2");
			expect(stick.kind).toBe("wifi");
			expect(stick.port).toMatchObject({
				basicName: "USB 0-1.2 (fc400000.usb)",
				scope: "hub-port",
			});
			expect(stick.socketKey).toBe("A3-bot>hub.2");
			expect(stick.netNames).toEqual(["net0"]);
			expect(nodeNamed(tree, "2-1.2").socketKey).toBe("A2-top");
			expect(nodeNamed(tree, "2-1.3").port).toMatchObject({
				nameKey: "network.bluetooth.title",
				basicName: "USB 0-1.3 (fc800000.usb)",
			});
			expect(nodeNamed(tree, "2-1.4").port).toMatchObject({
				nameKey: "network.devices.kind.modem",
				basicName: "USB 0-1.4 (fc800000.usb)",
				scope: "socket",
			});
			const encoded = JSON.stringify(tree);
			expect(encoded).not.toContain("001122334455");
			expect(encoded).not.toContain("wlx001122334455");
			expect(encoded).not.toContain("wwx001122334455");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("shows J11 as nothing detected when the USB-C controller has no host bus", async () => {
		const root = await mkdtemp(join(tmpdir(), "ceraui-usb-tree-"));
		try {
			await writeFixture(root, rockStuckTree());
			const pathOf = async (name: string) =>
				realpath(join(root, "sys/bus/usb/devices", name));
			expect(await pathOf("3-1.4")).toContain("fc800000.usb/usb3/3-1/3-1.4");
			expect(await pathOf("3-1.4")).not.toContain("xhci-hcd");
			expect(await pathOf("usb2")).toContain("fc840000.usb/usb2");
			expect(await pathOf("usb7")).toContain(
				"fcd00000.usb/xhci-hcd.9.auto/usb7",
			);
			await expect(pathOf("9-1")).rejects.toThrow();
			await expect(pathOf("usb9")).rejects.toThrow();

			await rauc(root, rockProfile.compatible);
			const tree = await readUsbTree({ sysfsRoot: root, profiles });
			expect(tree.status).toBe("ok");
			const j11 = flatten(tree.roots).find((node) => node.socketKey === "C");
			expect(j11).toMatchObject({
				controller: "fc000000.usb",
				presence: "nothing-detected",
				port: {
					nameKey: "network.devices.cardTitle",
					basicName: "USB 0-1 (fc000000.usb)",
				},
				speedClass: "unknown",
				product: null,
			});
			expect(
				flatten(tree.roots).some(
					(node) =>
						node.controller === "fc000000.usb" && node.presence === "present",
				),
			).toBe(false);
			expect(nodeNamed(tree, "3-1.4").socketKey).toBe("M2B");
			expect(nodeNamed(tree, "1-1.2").socketKey).toBe("A3-bot>hub.2");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("shows an empty socket when its root hub is up and the port is idle", async () => {
		const tree = await withTree(
			[
				rootHub("usb1", "fc400000.usb", "480"),
				rootHub("usb2", "fc800000.usb", "480"),
				{
					name: "2-1",
					controller: "fc800000.usb",
					speed: "480",
					deviceClass: "09",
					product: "Hub",
					maxchild: "4",
					interfaces: [{ suffix: "1.0", driver: "hub" }],
				},
				{
					name: "2-1.4",
					controller: "fc800000.usb",
					speed: "480",
					product: "DW5821e",
					interfaces: [{ suffix: "1.0" }],
				},
			],
			rockProfile,
		);
		expect(
			flatten(tree.roots).find((node) => node.socketKey === "A3-bot"),
		).toMatchObject({
			presence: "nothing-detected",
			port: {
				basicName: "USB 0-1 (fc400000.usb)",
				nameKey: "network.devices.detail.port",
			},
		});
		expect(
			flatten(tree.roots).find((node) => node.socketKey === "A2-top"),
		).toMatchObject({ presence: "nothing-detected" });
		expect(
			flatten(tree.roots).find((node) => node.socketKey === "A2-bot"),
		).toMatchObject({ presence: "nothing-detected" });
		expect(nodeNamed(tree, "2-1.4")).toMatchObject({
			socketKey: "M2B",
			presence: "present",
		});
	});

	it("keeps populated sockets behind the onboard hub under their own headings", async () => {
		const tree = await withTree(rockNormalTree(), rockProfile);
		const page = devicesPageModel(projectUsbDevices(tree));
		expect(page.status).toBe("ok");
		if (page.status !== "ok") return;
		const upper = page.groups.find((group) => group.id === "A2-top");
		const slot = page.groups.find((group) => group.id === "M2B");
		expect(upper).toMatchObject({
			builtIn: false,
			basicName: "USB 0-1.2 (fc800000.usb)",
			nameKey: "network.devices.kind.hub",
		});
		expect(upper?.rows.some((row) => row.state === "on")).toBe(true);
		expect(slot).toMatchObject({
			builtIn: false,
			basicName: "USB 0-1.4 (fc800000.usb)",
			nameKey: "network.devices.kind.modem",
		});
		expect(slot?.rows.some((row) => row.state === "on")).toBe(true);
		const builtIn = page.groups.find((group) => group.builtIn);
		expect(builtIn).toBeDefined();
		expect(
			builtIn?.rows.some((row) => row.title === "network.bluetooth.title"),
		).toBe(true);
		expect(builtIn?.internals.some((row) => row.scope === "root")).toBe(true);
		expect(builtIn?.rows.some((row) => row.scope === "root")).toBe(false);
		expect(
			page.groups.some((group) => group.basicName === "USB root hub"),
		).toBe(false);
		expect(
			builtIn?.rows.some((row) =>
				upper?.rows.some((item) => item.key === row.key),
			),
		).toBe(false);
		expect(
			builtIn?.rows.some((row) =>
				slot?.rows.some((item) => item.key === row.key),
			),
		).toBe(false);
	});

	it("refuses to replace an existing fixture export path", async () => {
		const source = await mkdtemp(join(tmpdir(), "ceraui-usb-src-"));
		const dest = await mkdtemp(join(tmpdir(), "ceraui-usb-dest-"));
		try {
			await writeFile(join(source, "tree"), "fixture\n");
			await writeFile(join(dest, "keep-me"), "safe\n");
			await expect(exportUsbFixture(source, dest)).rejects.toThrow(
				/does not exist/,
			);
			expect(await readFile(join(dest, "keep-me"), "utf8")).toBe("safe\n");
			const fresh = join(dest, "fresh");
			await exportUsbFixture(source, fresh);
			expect(await readFile(join(fresh, "tree"), "utf8")).toBe("fixture\n");
		} finally {
			await rm(source, { recursive: true, force: true });
			await rm(dest, { recursive: true, force: true });
		}
	});

	it("reads a full ROCK 5B+ tree and folds its controllers", async () => {
		const root = await mkdtemp(join(tmpdir(), "ceraui-usb-tree-"));
		try {
			await writeFixture(root, rockFoldedTree());
			const pathOf = async (name: string) =>
				realpath(join(root, "sys/bus/usb/devices", name));
			expect(await pathOf("9-1")).toContain(
				"fc000000.usb/xhci-hcd.10.auto/usb9/9-1",
			);
			expect(await pathOf("1-1.2")).toContain(
				"fc400000.usb/xhci-hcd.0.auto/usb1/1-1/1-1.2",
			);
			expect(await pathOf("2-1.3")).toContain("fc800000.usb/usb2/2-1/2-1.3");
			expect(await pathOf("2-1.3")).not.toContain("xhci-hcd");
			expect(await pathOf("usb3")).toContain("fc840000.usb/usb3");
			expect(await pathOf("usb6")).toContain("fc8c0000.usb/usb6");

			await rauc(root, rockProfile.compatible);
			const tree = await readUsbTree({ sysfsRoot: root, profiles });
			expect(tree.status).toBe("ok");
			expect(nodeNamed(tree, "1-1")).toMatchObject({
				kind: "hub",
				product: "USB2.0 HUB",
				vendorId: "214b",
				productId: "7250",
				port: {
					nameKey: "network.devices.detail.port",
					basicName: "USB 0-1 (fc400000.usb)",
				},
			});
			expect(nodeNamed(tree, "1-1.2")).toMatchObject({
				kind: "wifi",
				product: "802.11ac NIC",
				vendorId: "2357",
				productId: "012d",
				socketKey: "A3-bot>hub.2",
				port: { scope: "hub-port", basicName: "USB 0-1.2 (fc400000.usb)" },
			});
			expect(nodeNamed(tree, "1-1.3").kind).toBe("wifi");
			expect(nodeNamed(tree, "2-1.2")).toMatchObject({
				kind: "modem",
				product: "DW5821e Snapdragon X20 LTE",
				vendorId: "413c",
				productId: "81d7",
				port: { nameKey: "network.devices.kind.hub" },
			});
			expect(nodeNamed(tree, "2-1")).toMatchObject({
				kind: "hub",
				product: "USB 2.0 Hub",
				vendorId: "1a40",
				productId: "0101",
				port: { scope: "built-in", basicName: "USB 0-1 (fc800000.usb)" },
			});
			expect(nodeNamed(tree, "2-1.3")).toMatchObject({
				kind: "other",
				product: "Bluetooth Radio",
				vendorId: "13d3",
				productId: "3572",
				speedClass: "full",
				port: {
					nameKey: "network.bluetooth.title",
					basicName: "USB 0-1.3 (fc800000.usb)",
					scope: "built-in",
				},
			});
			expect(nodeNamed(tree, "2-1.4").port).toMatchObject({
				nameKey: "network.devices.kind.modem",
				basicName: "USB 0-1.4 (fc800000.usb)",
			});
			expect(nodeNamed(tree, "9-1")).toMatchObject({
				kind: "modem",
				product: "RM520N-GL",
				vendorId: "2c7c",
				productId: "0801",
				speedMbps: 480,
				socketKey: "C",
			});
			expect(nodeNamed(tree, "usb9").product).toBe("xHCI Host Controller");
			expect(nodeNamed(tree, "usb10").product).toBe("xHCI Host Controller");
			expect(nodeNamed(tree, "usb2").product).toBe("EHCI Host Controller");
			expect(nodeNamed(tree, "usb3").product).toBe(
				"Generic Platform OHCI controller",
			);
			expect(nodeNamed(tree, "usb5").port.scope).toBe("root");
			expect(nodeNamed(tree, "usb6").product).toBe(
				"Generic Platform OHCI controller",
			);

			const wire = projectUsbDevices(tree);
			expect(wire.status).toBe("ok");
			expect(wire.nodes.length).toBeGreaterThan(0);
			const page = devicesPageModel(wire);
			expect(page.status).toBe("ok");
			if (page.status !== "ok") return;
			expect(page.groups.map((group) => group.id)).toEqual([
				"A2-bot",
				"A2-top",
				"A3-bot",
				"A3-top",
				"C",
				"M2B",
				"built-in",
			]);
			expect(
				page.groups.some((group) => group.basicName === "USB root hub"),
			).toBe(false);
			const builtIn = page.groups.find((group) => group.builtIn);
			expect(builtIn?.rows.map((row) => row.title)).toEqual([
				"network.bluetooth.title",
			]);
			expect(builtIn?.internals.length).toBeGreaterThan(8);
			expect(
				builtIn?.internals.some(
					(row) => row.product === "xHCI Host Controller",
				),
			).toBe(true);
			expect(
				builtIn?.internals.some(
					(row) => row.product === "EHCI Host Controller",
				),
			).toBe(true);
			expect(
				builtIn?.internals.some(
					(row) => row.product === "Generic Platform OHCI controller",
				),
			).toBe(true);
			expect(
				builtIn?.internals.some((row) => row.product === "USB 2.0 Hub"),
			).toBe(true);
			expect(
				page.groups
					.filter((group) => !group.builtIn)
					.some((group) => group.rows.some((row) => row.scope === "root")),
			).toBe(false);
			expect(page.summary).toMatchObject({
				devices: 5,
				hubs: 1,
				ports: 4,
			});
			const encoded = JSON.stringify({ tree, wire, page });
			expect(encoded).not.toContain(SERIAL);
			expect(encoded).not.toContain(IMEI);
			expect(encoded).not.toContain(ICCID);
			expect(encoded).not.toContain("aabbccddeeff");
			expect(encoded).not.toContain("wwxaabbccddeeff");
			const keep = process.env.CERAUI_USB_KEEP;
			if (keep) await exportUsbFixture(root, keep);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps the same socket key when bus numbers change", async () => {
		const normal = await withTree(rockNormalTree(), rockProfile);
		const stuck = await withTree(rockStuckTree(), rockProfile);
		const normalKeys = socketKeysByPlace(normal);
		const stuckKeys = socketKeysByPlace(stuck);
		const shared = [...normalKeys.keys()].filter((key) => stuckKeys.has(key));
		expect(shared.length).toBeGreaterThan(0);
		for (const key of shared) {
			expect(stuckKeys.get(key)).toBe(normalKeys.get(key));
		}
		expect(shared.some((key) => key.startsWith("fc800000.usb:"))).toBe(true);
		expect(shared.some((key) => key.startsWith("fcd00000.usb:"))).toBe(true);
		expect(stuckKeys.has("fc000000.usb:1:usb2")).toBe(false);
		expect(normalKeys.has("fc000000.usb:1:usb2")).toBe(true);
	});

	it("follows the 5.10 kernel usbdrd path", async () => {
		const root = await mkdtemp(join(tmpdir(), "ceraui-usb-tree-"));
		try {
			await writeFixture(root, [
				shapedRoot("usb7", "fc400000.usb", "480", {
					busDriver: "xhci",
					xhciIndex: "11",
					platformPrefix: "usbdrd3_1",
				}),
				{
					name: "7-1",
					controller: "fc400000.usb",
					platformPrefix: "usbdrd3_1",
					xhciIndex: "11",
					speed: "480",
					deviceClass: "09",
					product: "Hub",
					maxchild: "4",
					interfaces: [{ suffix: "1.0", driver: "hub" }],
				},
				{
					name: "7-1.1",
					controller: "fc400000.usb",
					platformPrefix: "usbdrd3_1",
					xhciIndex: "11",
					speed: "480",
					product: "Wi-Fi stick",
					interfaces: [
						{
							suffix: "1.0",
							net: [{ name: "wlx001122334455", phy80211: true }],
						},
					],
				},
				shapedRoot("usb1", "fc800000.usb", "480", { busDriver: "ehci" }),
				{
					name: "1-1",
					controller: "fc800000.usb",
					busDriver: "ehci",
					speed: "480",
					deviceClass: "09",
					product: "Hub",
					maxchild: "4",
					interfaces: [{ suffix: "1.0", driver: "hub" }],
				},
				{
					name: "1-1.4",
					controller: "fc800000.usb",
					busDriver: "ehci",
					speed: "480",
					product: "Modem",
					interfaces: [{ suffix: "1.0", driver: "option" }],
				},
			]);
			const pathOf = async (name: string) =>
				realpath(join(root, "sys/bus/usb/devices", name));
			expect(await pathOf("7-1.1")).toContain(
				"usbdrd3_1/fc400000.usb/xhci-hcd.11.auto/usb7/7-1/7-1.1",
			);
			expect(await pathOf("1-1.4")).toContain("fc800000.usb/usb1/1-1/1-1.4");
			expect(await pathOf("1-1.4")).not.toContain("xhci-hcd");
			expect(await pathOf("7-0:1.0")).toContain("7-0:1.0");
			await rauc(root, rockProfile.compatible);
			const tree = await readUsbTree({ sysfsRoot: root, profiles });
			expect(nodeNamed(tree, "7-1").socketKey).toBe("A3-bot");
			expect(nodeNamed(tree, "7-1.1").kind).toBe("wifi");
			expect(nodeNamed(tree, "7-1.1").netNames).toEqual(["net0"]);
			expect(nodeNamed(tree, "1-1.4").kind).toBe("modem");
			expect(nodeNamed(tree, "1-1.4").socketKey).toBe("M2B");
			expect(JSON.stringify(tree)).not.toContain("001122334455");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

function pciRoot(
	name: string,
	controller: string,
	speed: string,
): FixtureDevice {
	return {
		...rootHub(name, controller, speed),
		busDriver: "pci",
	};
}

function shapedRoot(
	name: string,
	controller: string,
	speed: string,
	shape: {
		busDriver: "ehci" | "xhci";
		xhciIndex?: string;
		platformPrefix?: string;
	},
): FixtureDevice {
	return {
		...rootHub(name, controller, speed, shape.platformPrefix),
		busDriver: shape.busDriver,
		...(shape.xhciIndex === undefined ? {} : { xhciIndex: shape.xhciIndex }),
	};
}

function numberedIfaces(
	config: string,
	count: number,
	driver: string,
): FixtureInterface[] {
	return Array.from({ length: count }, (_, index) => {
		const suffix = `${config}.${index}`;
		if (index === 0) return { suffix, driver };
		return { suffix };
	});
}

function rockNormalTree(): FixtureDevice[] {
	const xhci = (
		name: string,
		controller: string,
		speed: string,
		index: string,
	): FixtureDevice =>
		shapedRoot(name, controller, speed, {
			busDriver: "xhci",
			xhciIndex: index,
		});
	const ehci = (
		name: string,
		controller: string,
		speed: string,
	): FixtureDevice =>
		shapedRoot(name, controller, speed, { busDriver: "ehci" });
	return [
		xhci("usb1", "fc400000.usb", "480", "0"),
		{
			name: "1-1",
			controller: "fc400000.usb",
			xhciIndex: "0",
			speed: "480",
			deviceClass: "09",
			product: "Hub",
			maxchild: "4",
			interfaces: [{ suffix: "1.0", driver: "hub" }],
		},
		{
			name: "1-1.2",
			controller: "fc400000.usb",
			xhciIndex: "0",
			speed: "480",
			product: "Wi-Fi stick",
			interfaces: [
				{
					suffix: "1.0",
					net: [{ name: "wlx001122334455", phy80211: true }],
				},
			],
		},
		{
			name: "1-1.3",
			controller: "fc400000.usb",
			xhciIndex: "0",
			speed: "480",
			product: "Wi-Fi stick",
			interfaces: [{ suffix: "1.0" }],
		},
		ehci("usb2", "fc800000.usb", "480"),
		{
			name: "2-1",
			controller: "fc800000.usb",
			busDriver: "ehci",
			speed: "480",
			deviceClass: "09",
			product: "Hub",
			maxchild: "4",
			interfaces: [{ suffix: "1.0", driver: "hub" }],
		},
		{
			name: "2-1.2",
			controller: "fc800000.usb",
			busDriver: "ehci",
			speed: "480",
			product: "Modem",
			interfaces: numberedIfaces("2", 7, "option"),
		},
		{
			name: "2-1.3",
			controller: "fc800000.usb",
			busDriver: "ehci",
			speed: "12",
			product: "Bluetooth adapter",
			interfaces: [
				{ suffix: "1.0", driver: "btusb" },
				{ suffix: "1.1", driver: "btusb" },
			],
		},
		{
			name: "2-1.4",
			controller: "fc800000.usb",
			busDriver: "ehci",
			speed: "480",
			product: "Modem",
			interfaces: numberedIfaces("2", 7, "option"),
		},
		ehci("usb3", "fc840000.usb", "12"),
		xhci("usb4", "fc400000.usb", "5000", "0"),
		ehci("usb5", "fc880000.usb", "480"),
		ehci("usb6", "fc8c0000.usb", "12"),
		xhci("usb7", "fcd00000.usb", "480", "5"),
		xhci("usb8", "fcd00000.usb", "5000", "5"),
		xhci("usb9", "fc000000.usb", "480", "10"),
		{
			name: "9-1",
			controller: "fc000000.usb",
			xhciIndex: "10",
			speed: "480",
			version: " 2.00",
			product: "Modem",
			interfaces: [
				{ suffix: "1.0", driver: "option" },
				{ suffix: "1.1", driver: "option" },
				{ suffix: "1.2", driver: "option" },
				{ suffix: "1.3", driver: "option" },
				{
					suffix: "1.4",
					driver: "qmi_wwan",
					net: [{ name: "wwx001122334455" }],
				},
			],
		},
		xhci("usb10", "fc000000.usb", "5000", "10"),
	];
}

function rockStuckTree(): FixtureDevice[] {
	const xhci = (
		name: string,
		controller: string,
		speed: string,
		index: string,
	): FixtureDevice =>
		shapedRoot(name, controller, speed, {
			busDriver: "xhci",
			xhciIndex: index,
		});
	const ehci = (
		name: string,
		controller: string,
		speed: string,
	): FixtureDevice =>
		shapedRoot(name, controller, speed, { busDriver: "ehci" });
	return [
		xhci("usb1", "fc400000.usb", "480", "0"),
		{
			name: "1-1",
			controller: "fc400000.usb",
			xhciIndex: "0",
			speed: "480",
			deviceClass: "09",
			product: "Hub",
			maxchild: "4",
			interfaces: [{ suffix: "1.0", driver: "hub" }],
		},
		{
			name: "1-1.2",
			controller: "fc400000.usb",
			xhciIndex: "0",
			speed: "480",
			product: "Wi-Fi stick",
			interfaces: [{ suffix: "1.0" }],
		},
		{
			name: "1-1.3",
			controller: "fc400000.usb",
			xhciIndex: "0",
			speed: "480",
			product: "Wi-Fi stick",
			interfaces: [{ suffix: "1.0" }],
		},
		ehci("usb2", "fc840000.usb", "12"),
		ehci("usb3", "fc800000.usb", "480"),
		{
			name: "3-1",
			controller: "fc800000.usb",
			busDriver: "ehci",
			speed: "480",
			deviceClass: "09",
			product: "Hub",
			maxchild: "4",
			interfaces: [{ suffix: "1.0", driver: "hub" }],
		},
		{
			name: "3-1.2",
			controller: "fc800000.usb",
			busDriver: "ehci",
			speed: "480",
			product: "Modem",
			interfaces: numberedIfaces("2", 7, "option"),
		},
		{
			name: "3-1.3",
			controller: "fc800000.usb",
			busDriver: "ehci",
			speed: "12",
			product: "Bluetooth adapter",
			interfaces: [
				{ suffix: "1.0", driver: "btusb" },
				{ suffix: "1.1", driver: "btusb" },
			],
		},
		{
			name: "3-1.4",
			controller: "fc800000.usb",
			busDriver: "ehci",
			speed: "480",
			product: "Modem",
			interfaces: numberedIfaces("2", 7, "option"),
		},
		xhci("usb4", "fc400000.usb", "5000", "0"),
		ehci("usb5", "fc880000.usb", "480"),
		ehci("usb6", "fc8c0000.usb", "12"),
		xhci("usb7", "fcd00000.usb", "480", "9"),
		xhci("usb8", "fcd00000.usb", "5000", "9"),
	];
}

/**
 * Synthetic sysfs shape for a ROCK 5B+ with a hub, Wi-Fi sticks, modems and
 * radios attached: the same controller addresses and the 9-1 modem path.
 * Attributes that are not on the allowlist are planted so a leak fails the
 * test.
 */
function rockFoldedTree(): FixtureDevice[] {
	const xhci = (
		name: string,
		controller: string,
		speed: string,
		index: string,
	): FixtureDevice =>
		image3Root(
			name,
			controller,
			speed,
			{
				busDriver: "xhci",
				xhciIndex: index,
			},
			"xHCI Host Controller",
			speed === "5000" ? "0003" : "0002",
		);
	const ehci = (name: string, controller: string): FixtureDevice =>
		image3Root(
			name,
			controller,
			"480",
			{ busDriver: "ehci" },
			"EHCI Host Controller",
			"0002",
		);
	const ohci = (name: string, controller: string): FixtureDevice =>
		image3Root(
			name,
			controller,
			"12",
			{ busDriver: "ehci" },
			"Generic Platform OHCI controller",
			"0001",
		);
	const wifi = (name: string): FixtureDevice => ({
		name,
		controller: "fc400000.usb",
		xhciIndex: "0",
		speed: "480",
		version: " 2.00",
		vendor: "2357",
		productId: "012d",
		product: "802.11ac NIC",
		interfaces: [
			{
				suffix: "1.0",
				net: [{ name: "wlxaabbccddeeff", phy80211: true }],
			},
		],
	});
	const dell = (name: string): FixtureDevice => ({
		name,
		controller: "fc800000.usb",
		busDriver: "ehci",
		speed: "480",
		version: " 2.00",
		vendor: "413c",
		productId: "81d7",
		product: "DW5821e Snapdragon X20 LTE",
		interfaces: [{ suffix: "1.0", driver: "option" }],
	});
	return [
		xhci("usb1", "fc400000.usb", "480", "0"),
		{
			name: "1-1",
			controller: "fc400000.usb",
			xhciIndex: "0",
			speed: "480",
			version: " 2.00",
			deviceClass: "09",
			vendor: "214b",
			productId: "7250",
			product: "USB2.0 HUB",
			maxchild: "4",
			interfaces: [{ suffix: "1.0", driver: "hub" }],
		},
		wifi("1-1.2"),
		wifi("1-1.3"),
		ehci("usb2", "fc800000.usb"),
		{
			name: "2-1",
			controller: "fc800000.usb",
			busDriver: "ehci",
			speed: "480",
			version: " 2.00",
			deviceClass: "09",
			vendor: "1a40",
			productId: "0101",
			product: "USB 2.0 Hub",
			maxchild: "4",
			interfaces: [{ suffix: "1.0", driver: "hub" }],
		},
		dell("2-1.2"),
		{
			name: "2-1.3",
			controller: "fc800000.usb",
			busDriver: "ehci",
			speed: "12",
			version: " 1.10",
			vendor: "13d3",
			productId: "3572",
			product: "Bluetooth Radio",
			interfaces: [
				{ suffix: "1.0", driver: "btusb" },
				{ suffix: "1.1", driver: "btusb" },
			],
		},
		dell("2-1.4"),
		ohci("usb3", "fc840000.usb"),
		xhci("usb4", "fc400000.usb", "5000", "0"),
		ehci("usb5", "fc880000.usb"),
		ohci("usb6", "fc8c0000.usb"),
		xhci("usb7", "fcd00000.usb", "480", "5"),
		xhci("usb8", "fcd00000.usb", "5000", "5"),
		xhci("usb9", "fc000000.usb", "480", "10"),
		{
			name: "9-1",
			controller: "fc000000.usb",
			xhciIndex: "10",
			speed: "480",
			version: " 2.00",
			vendor: "2c7c",
			productId: "0801",
			product: "RM520N-GL",
			planted: { imei: IMEI, serial: SERIAL, iccid: ICCID },
			interfaces: [
				{ suffix: "1.0", driver: "option" },
				{
					suffix: "1.4",
					driver: "qmi_wwan",
					net: [{ name: "wwxaabbccddeeff" }],
				},
			],
		},
		xhci("usb10", "fc000000.usb", "5000", "10"),
	];
}

function image3Root(
	name: string,
	controller: string,
	speed: string,
	shape: {
		busDriver: "ehci" | "xhci";
		xhciIndex?: string;
	},
	product: string,
	productId: string,
): FixtureDevice {
	return {
		...shapedRoot(name, controller, speed, shape),
		vendor: "1d6b",
		productId,
		product,
	};
}

async function linkPortPeers(
	root: string,
	left: string,
	right: string,
	port = "1",
	otherPort = port,
): Promise<void> {
	const dir = (usbName: string, number: string) => {
		const bus = usbName.slice(3);
		return join(
			root,
			"sys/bus/usb/devices",
			usbName,
			`${bus}-0:1.0`,
			`usb${bus}-port${number}`,
		);
	};
	const leftDir = dir(left, port);
	const rightDir = dir(right, otherPort);
	await mkdir(leftDir, { recursive: true });
	await mkdir(rightDir, { recursive: true });
	await symlink(relative(leftDir, rightDir), join(leftDir, "peer"));
	await symlink(relative(rightDir, leftDir), join(rightDir, "peer"));
}

const profiles: readonly BoardProfile[] = [
	rockProfile,
	orangeProfile,
	thirdProfile,
];
async function rauc(root: string, compatible: string) {
	await mkdir(join(root, "etc/rauc"), { recursive: true });
	await writeFile(
		join(root, "etc/rauc/system.conf"),
		`[system]\ncompatible=${compatible}\n`,
	);
}
function expectedStableKey(idPath: string): string {
	const key = deriveModemStableKey(idPath);
	if (!key) throw new Error(`no modem key for ${idPath}`);
	return key;
}
function pageFor(tree: UsbTree) {
	const wire = projectUsbDevices(tree);
	expect(wire.status).toBe("ok");
	const page = devicesPageModel(wire);
	if (page.status !== "ok") throw new Error("missing USB page");
	return page;
}

it("groups both halves of the ROCK 5B+ upper blue hub and counts one unplug", async () => {
	const compatible = "ceralive-rock-5b-plus";
	const hub = { deviceClass: "09", vendor: "0bda", planted: { devnum: "2" } };
	const tree = await withTree(
		[
			shapedRoot("usb5", "fc880000.usb", "480", { busDriver: "ehci" }),
			{
				...hub,
				name: "5-1",
				controller: "fc880000.usb",
				busDriver: "ehci",
				speed: "480",
				productId: "5411",
			},
			shapedRoot("usb8", "fcd00000.usb", "5000", {
				busDriver: "xhci",
				xhciIndex: "9",
			}),
			{
				...hub,
				name: "8-1",
				controller: "fcd00000.usb",
				xhciIndex: "9",
				speed: "5000",
				productId: "0411",
			},
		],
		"detect",
		(root) => rauc(root, compatible),
	);
	const upper = "network.devices.port.blueUpper";
	const groups = pageFor(tree).groups.filter(
		(group) => group.nameKey === upper,
	);
	expect(groups).toHaveLength(1);
	for (const name of ["5-1", "8-1"]) {
		expect(nodeNamed(tree, name).socketKey).toBe(groups[0]?.id);
	}

	// Top-level udev removals from the December 30, 2026 plug test, in order.
	const history = new UsbHistory(
		boardProfiles.find((p) => p.compatible === compatible),
	);
	history.live = true;
	history.reconcile(tree, history.sequence);
	history.edge({
		action: "remove",
		devpath: "/devices/platform/fcd00000.usb/xhci-hcd.9.auto/usb8/8-1",
		busnum: 8,
		devnum: 2,
		product: "0bda:0411",
		type: "9/0/3",
		seqnum: 4955,
	});
	history.edge({
		action: "remove",
		devpath: "/devices/platform/fc880000.usb/usb5/5-1",
		busnum: 5,
		devnum: 2,
		product: "0bda:5411",
		type: "9/0/2",
		seqnum: 5017,
	});
	expect(history.snapshot().rows).toMatchObject([
		{
			socketKey: groups[0]?.id,
			nameKey: upper,
			kind: "hub",
			reason: "remove",
			count: 1,
		},
	]);
});

it("names the ROCK 5B+ reader and full-speed YubiKey positions but not the unverified slot", async () => {
	const tree = await withTree(
		[
			...rockNormalTree(),
			{
				name: "2-1.1",
				controller: "fc800000.usb",
				busDriver: "ehci",
				speed: "480",
			},
			{
				name: "6-1",
				controller: "fc8c0000.usb",
				busDriver: "ehci",
				speed: "12",
				vendor: "1050",
				productId: "0407",
			},
		],
		"detect",
		(root) => rauc(root, "ceralive-rock-5b-plus"),
	);
	expect(tree.board).toBe("ROCK 5B+");
	expect(nodeNamed(tree, "6-1")).toMatchObject({
		rootSpeedClass: "full",
		speedMbps: 12,
		socketKey: "blue-upper",
		port: { scope: "socket", nameKey: "network.devices.port.blueUpper" },
	});
	const upper = pageFor(tree).groups.filter(
		(group) => group.id === "blue-upper",
	);
	expect(upper.map((group) => group.rows.map((row) => row.state))).toEqual([
		["on"],
	]);
	for (const [name, position] of Object.entries({
		"1-1": "blueLower",
		"2-1.1": "otherLower",
		"2-1.2": "otherUpper",
		"9-1": "usbCData",
	})) {
		expect(nodeNamed(tree, name).port.nameKey).toBe(
			`network.devices.port.${position}`,
		);
	}
	for (const name of ["2-1", "2-1.3"]) {
		expect(nodeNamed(tree, name).port.scope).toBe("built-in");
	}
	expect(nodeNamed(tree, "2-1.4").port).toMatchObject({
		scope: "generic",
		nameKey: null,
	});
});

describe("Orange Pi 5 Plus plug captures, December 30, 2026", () => {
	const compatible = "ceralive-orangepi5-plus";
	const onboard = { controller: "fc400000.usb", xhciIndex: "3" };
	const idle: FixtureDevice[] = [
		{ ...rootHub("usb1", onboard.controller, "480"), ...onboard },
		{ ...rootHub("usb2", onboard.controller, "5000"), ...onboard },
		{ ...onboard, name: "1-1", speed: "480", deviceClass: "09" },
		{ ...onboard, name: "2-1", speed: "5000", deviceClass: "09" },
		{
			...onboard,
			name: "1-1.1",
			speed: "480",
			vendor: "0e8d",
			productId: "0717",
		},
	];
	const detect = (root: string) => rauc(root, compatible);

	it("names the Sony FX30 on the Orange USB-C SuperSpeed root", async () => {
		const controller = "fc000000.usb";
		const xhciIndex = "9";
		const tree = await withTree(
			[
				{ ...rootHub("usb7", controller, "480"), xhciIndex },
				{ ...rootHub("usb8", controller, "5000"), xhciIndex },
				{
					name: "8-1",
					controller,
					xhciIndex,
					speed: "5000",
					vendor: "054c",
					productId: "0e0e",
					planted: { devnum: "2" },
				},
			],
			"detect",
			detect,
		);
		expect(nodeNamed(tree, "8-1")).toMatchObject({
			socketKey: "usb-c-data",
			rootSpeedClass: "usb3",
			speedMbps: 5000,
			port: { scope: "socket", nameKey: "network.devices.port.usbCData" },
		});
	});

	it("never calls a partial socket empty when only its USB 2 path is verified", async () => {
		const controller = "fc000000.usb";
		const partial: BoardProfile = {
			compatible: "test-partial",
			title: "Partial USB-C",
			ports: [
				{
					id: "usb-c-data",
					place: "socket",
					partial: true,
					nameKey: "network.devices.port.usbCData",
					paths: [{ controller, rootSide: "usb2", port: "1" }],
				},
			],
		};
		const roots = [
			rootHub("usb7", controller, "480"),
			rootHub("usb8", controller, "5000"),
		];
		for (const extra of [[], [{ name: "8-1", controller, speed: "5000" }]]) {
			const tree = await withTree([...roots, ...extra], partial);
			expect(pageFor(tree).groups.map((g) => g.nameKey)).not.toContain(
				"network.devices.port.usbCData",
			);
			if (extra.length) {
				expect(nodeNamed(tree, "8-1").port).toMatchObject({
					scope: "generic",
					nameKey: null,
				});
			}
		}
		const occupied = await withTree(
			[...roots, { name: "7-1", controller, speed: "12" }],
			partial,
		);
		expect(nodeNamed(occupied, "7-1").port.nameKey).toBe(
			"network.devices.port.usbCData",
		);
	});

	it("maps both full-speed OHCI arrivals to their USB 2 sockets, not separate ports", async () => {
		const devices: FixtureDevice[] = [];
		for (const [bus, controller] of [
			["4", "fc8c0000.usb"],
			["3", "fc840000.usb"],
		] as const) {
			devices.push(
				shapedRoot(`usb${bus}`, controller, "12", { busDriver: "ehci" }),
				{ name: `${bus}-1`, controller, busDriver: "ehci", speed: "12" },
			);
		}
		const tree = await withTree(devices, "detect", detect);
		for (const [name, id] of [
			["4-1", "usb2-upper"],
			["3-1", "usb2-lower"],
		] as const) {
			expect(nodeNamed(tree, name)).toMatchObject({
				socketKey: id,
				rootSpeedClass: "full",
			});
			expect(
				flatten(tree.roots)
					.filter((n) => n.socketKey === id)
					.map((n) => n.presence),
			).toEqual(["present"]);
		}
	});

	it("keeps both hub halves and MediaTek wireless off the external port count", async () => {
		const tree = await withTree(idle, "detect", detect);
		expect(pageFor(tree)).toMatchObject({
			board: "Orange Pi 5 Plus",
			summary: { hubs: 0, devices: 0, ports: 0 },
		});
		for (const name of ["1-1", "2-1", "1-1.1"]) {
			expect(nodeNamed(tree, name).port.scope).toBe("built-in");
		}
		expect(nodeNamed(tree, "1-1").socketKey).toBe(
			nodeNamed(tree, "2-1").socketKey,
		);
	});

	// Each row replays a separate visit, not five devices connected at once.
	for (const [name, controller, speed, devnum, seqnum, product, position] of [
		["3-1", "fc880000.usb", "480", 2, 4599, "05e3:0764", "usb2Upper"],
		["6-1", "fc800000.usb", "480", 2, 4630, "05e3:0764", "usb2Lower"],
		["2-1.3", "fc400000.usb", "5000", 3, 4661, "05e3:0764", "blueLower"],
		["2-1.4", "fc400000.usb", "5000", 4, 4692, "05e3:0764", "blueUpper"],
		["7-1", "fc000000.usb", "480", 2, 4743, "2ca3:0020", "usbCData"],
		["1-1.3", "fc400000.usb", "480", 5, 4675, "046d:c54d", "blueLower"],
		["1-1.4", "fc400000.usb", "480", 6, 4730, "046d:c54d", "blueUpper"],
		["7-1", "fc000000.usb", "12", 2, 4802, "1050:0407", "usbCData"],
	] as const) {
		it(`names ${controller} ${name} at ${speed} Mb/s in the tree and history`, async () => {
			const usbC = controller === "fc000000.usb";
			const device: FixtureDevice = {
				name,
				controller,
				speed,
				...(usbC
					? { xhciIndex: "9" }
					: controller === onboard.controller
						? onboard
						: { busDriver: "ehci" }),
				vendor: product.slice(0, 4),
				productId: product.slice(5),
				planted: { devnum: String(devnum) },
			};
			const devices = [...idle, device];
			if (controller !== onboard.controller) {
				devices.push(
					shapedRoot(
						`usb${busOf(name)}`,
						controller,
						"480",
						usbC
							? { busDriver: "xhci", xhciIndex: "9" }
							: { busDriver: "ehci" },
					),
				);
			}
			const tree = await withTree(devices, "detect", detect);
			const nameKey = `network.devices.port.${position}`;
			expect(nodeNamed(tree, name).port).toMatchObject({
				scope: "socket",
				nameKey,
			});
			const history = new UsbHistory(
				boardProfiles.find((p) => p.compatible === compatible),
			);
			history.edge({
				action: "add",
				devpath: physicalDir("/", device).slice("/sys".length),
				devnum,
				seqnum,
				product,
			});
			history.reconcile(tree, history.sequence);
			expect(history.snapshot().rows).toMatchObject([
				{ reason: "add", nameKey, count: 1, speeds: [Number(speed)] },
			]);
		});
	}
});

describe("SuperSpeed evidence", () => {
	const capable =
		"050f2a0003071002000000000a1003000e00010aff071410040011223344556677889900000000000000";
	const controller = "fc400000.usb";
	const camera = {
		name: "1-1",
		controller,
		version: "2.10",
		speed: "480",
		interfaces: [{ suffix: "1.0", driver: "uvcvideo" }],
	};
	for (const [scenario, bos, expected] of [
		["complete", capable, true],
		["USB 2 extension only", "050f0c00010710020e040000", false],
		["bit 11 instead of bit 3", "050f0f00010a1003000608010aff07", false],
		["no capabilities", "050f050000", false],
		["missing", undefined, null],
		["empty", "", null],
		["short header", "050f04", null],
		["wrong header size", "060f050000", null],
		["wrong descriptor", "050e050000", null],
		["truncated", capable.slice(0, -2), null],
		["wrong total high byte", capable.replace("2a00", "2a01"), null],
		["count too low", capable.replace("000307", "000207"), null],
		["count too high", capable.replace("000307", "000407"), null],
		["trailing overrun", capable.replace("141004", "151004"), null],
		["trailing underrun", capable.replace("141004", "131004"), null],
		["trailing wrong type", capable.replace("141004", "140f04"), null],
		["trailing zero size", capable.replace("141004", "001004"), null],
		["short capability", "050f0700010210", null],
	] as const) {
		it(`uses the whole BOS, not bcdUSB: ${scenario}`, async () => {
			const device = {
				...camera,
				version: expected ? "2.10" : "3.20",
				...(bos === undefined ? {} : { bos }),
			};
			const tree = await withTree([device], "detect");
			expect(projectUsbDevices(tree).nodes[0]?.superspeedCapable).toBe(
				expected,
			);
			expect(pageFor(tree).groups[0]?.rows[0]?.hint).toBe(
				expected ? "capture-usb2" : null,
			);
		});
	}
	for (const [speed, speedClass, warn] of [
		["480", "usb2", true],
		["12", "full", true],
		["1.5", "low", true],
		["5000", "usb3", false],
		["10000", "usb3", false],
		["", "unknown", false],
		["0", "unknown", false],
		["fast", "unknown", false],
		["48\x000", "unknown", false],
		["1\0.5", "unknown", false],
		["480\0", "unknown", false],
		["1e2", "unknown", false],
		["12 Mbps", "unknown", false],
	] as const) {
		it(`checks the negotiated speed ${JSON.stringify(speed)}`, async () => {
			const tree = await withTree(
				[{ ...camera, speed, bos: capable }],
				"detect",
			);
			expect(pageFor(tree).groups[0]?.rows[0]).toMatchObject({
				speedClass,
				hint: warn ? "capture-usb2" : null,
			});
		});
	}
	it("never warns for a Bluetooth radio even with SuperSpeed capability", async () => {
		const tree = await withTree(
			[
				{
					name: "1-1",
					controller,
					product: "Bluetooth Radio",
					speed: "12",
					bos: capable,
				},
			],
			"detect",
		);
		expect(projectUsbDevices(tree).nodes[0]?.superspeedCapable).toBe(true);
		expect(pageFor(tree).groups[0]?.rows[0]).toMatchObject({
			kind: "other",
			hint: null,
		});
	});
	it("uses only the binary reader for BOS and keeps unreadable capability unknown", async () => {
		const root = await mkdtemp(join(tmpdir(), "usb-bos-"));
		try {
			await writeFixture(root, [camera]);
			const binary: string[] = [];
			const text: string[] = [];
			for (const readable of [true, false]) {
				const tree = await readUsbTree({
					sysfsRoot: root,
					readText: async (path) => {
						text.push(basename(path));
						return readFile(path, "utf8");
					},
					readBytes: async (path) => {
						binary.push(basename(path));
						if (!readable) throw new Error("unavailable");
						return Buffer.from(capable, "hex");
					},
				});
				expect(projectUsbDevices(tree).nodes[0]?.superspeedCapable).toBe(
					readable ? true : null,
				);
			}
			expect(binary).toEqual(["bos_descriptors", "bos_descriptors"]);
			expect(text).not.toContain("bos_descriptors");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("stable USB paths", () => {
	const controller = "aaaa0000.usb";
	const connection = {
		devnum: 2,
		product: "0bda:0066",
		type: "0/0/0",
		interfaces: "",
	} as const;
	const identity = {
		planted: { devnum: "2" },
		vendor: "0bda",
		productId: "0066",
	};
	const peerRoots = [
		{ ...rootHub("usb1", controller, "480"), maxchild: "8" },
		{ ...rootHub("usb2", controller, "5000"), maxchild: "8" },
	];
	const peers = (root: string) => linkPortPeers(root, "usb1", "usb2", "4", "7");
	it("keeps the first plug and a 500 ms companion return on one socket with both measured speeds", async () => {
		const { UsbHistory } = await import("./usb-history.ts");
		const history = new UsbHistory();
		const fast = `/devices/platform/${controller}/usb2/2-7`;
		const slow = `/devices/platform/${controller}/usb1/1-4`;
		const vacant = await withTree(peerRoots, "detect", peers);
		const walk = (name: string, speed: string) =>
			withTree(
				[
					...peerRoots,
					{
						...identity,
						controller,
						name,
						speed,
						interfaces: [{ suffix: "1.0", interfaceClass: "0e" }],
					},
				],
				"detect",
				peers,
			);
		const initial = await walk("2-7", "5000");
		const returned = await walk("1-4", "480");
		const clock = spyOn(Date, "now").mockReturnValue(1000);
		try {
			history.edge({
				...connection,
				action: "add",
				devpath: fast,
			});
			expect(history.snapshot().rows).toMatchObject([
				{ reason: "add", count: 1 },
			]);
			history.reconcile(vacant, 0);
			history.reconcile(initial, history.sequence);
			clock.mockReturnValue(2000);
			history.edge({ ...connection, action: "remove", devpath: fast });
			clock.mockReturnValue(2500);
			history.edge({ ...connection, action: "add", devpath: slow });
			history.reconcile(returned, history.sequence);
			const socket = {
				socketKey: `${controller}:4`,
				basicName: `USB 0-4 (${controller})`,
				kind: "capture",
			};
			expect(history.snapshot().rows).toMatchObject([
				{ ...socket, reason: "add", count: 2, at: 2500, speeds: [480, 5000] },
				{ ...socket, reason: "remove", count: 1, at: 2000, speeds: [5000] },
			]);
		} finally {
			clock.mockRestore();
		}
	});
	it("a vacant walk cannot replace the binding of a plug that arrived during it", async () => {
		const { UsbHistory } = await import("./usb-history.ts");
		const history = new UsbHistory();
		const vacant = await withTree(peerRoots, "detect", peers);
		const devpath = `/devices/platform/${controller}/usb2/2-7`;
		history.edge({ ...connection, action: "add", devpath });
		expect(history.snapshot().rows).toMatchObject([
			{ reason: "add", count: 1 },
		]);
		history.reconcile(vacant, 0);
		history.reconcile(
			await withTree(
				[
					...peerRoots,
					{
						...identity,
						controller,
						name: "2-7",
						interfaces: [{ suffix: "1.0", interfaceClass: "0e" }],
					},
				],
				"detect",
				peers,
			),
			history.sequence,
		);
		history.edge({ ...connection, action: "remove", devpath });
		expect(history.snapshot().rows).toMatchObject([
			{ reason: "remove", kind: "capture", count: 1 },
			{ reason: "add", kind: "capture", count: 1 },
		]);
	});
	for (const prior of [false, true]) {
		it(`reusing a vacant bus on another controller preserves history (destination history: ${prior})`, async () => {
			const { UsbHistory } = await import("./usb-history.ts");
			const history = new UsbHistory();
			const other = "bbbb0000.usb";
			const vacant = async (host: string, bus: number) =>
				withTree(
					[rootHub(`usb${bus}`, host, "480")],
					"detect",
					async (root) => {
						await mkdir(
							join(
								root,
								`sys/bus/usb/devices/usb${bus}/${bus}-0:1.0/usb${bus}-port1`,
							),
							{ recursive: true },
						);
					},
				);
			const cycle = (host: string, bus: number) => {
				for (const action of ["add", "remove"] as const)
					history.edge({
						...connection,
						action,
						devpath: `/devices/platform/${host}/usb${bus}/${bus}-1`,
					});
			};
			if (prior) {
				history.reconcile(await vacant(other, 2), history.sequence);
				cycle(other, 2);
			}
			history.reconcile(await vacant(controller, 1), history.sequence);
			cycle(controller, 1);
			const recorded = history.snapshot();
			history.reconcile(await vacant(other, 1), history.sequence);
			expect(history.snapshot()).toEqual(recorded);
			cycle(other, 1);
			expect(
				history
					.snapshot()
					.rows.map((row) => [row.basicName, row.reason, row.count]),
			).toEqual([
				[`USB 0-1 (${other})`, "remove", prior ? 2 : 1],
				[`USB 0-1 (${other})`, "add", prior ? 2 : 1],
				[`USB 0-1 (${controller})`, "remove", 1],
				[`USB 0-1 (${controller})`, "add", 1],
			]);
		});
	}
	it("keeps the occupied half when its vacant companion loses the reciprocal link", async () => {
		const { UsbHistory } = await import("./usb-history.ts");
		const history = new UsbHistory();
		const devices = [
			...peerRoots,
			{
				...identity,
				controller,
				name: "2-7",
				speed: "5000",
				interfaces: [{ suffix: "1.0", interfaceClass: "0e" }],
			},
		];
		const linked = await withTree(devices, "detect", peers);
		history.reconcile(linked, history.sequence);
		const missingBacklink = await withTree(devices, "detect", async (root) => {
			await peers(root);
			await rm(join(root, "sys/bus/usb/devices/usb2/2-0:1.0/usb2-port7/peer"));
		});
		expect(nodeNamed(missingBacklink, "2-7").port.side).toBe("usb3");
		history.reconcile(missingBacklink, history.sequence);
		expect(history.snapshot().rows).toEqual([]);
		history.reconcile(linked, history.sequence);
		expect(history.snapshot().rows).toEqual([]);
		history.edge({
			...connection,
			action: "remove",
			devpath: `/devices/platform/${controller}/usb2/2-7`,
		});
		expect(history.snapshot().rows).toMatchObject([
			{
				reason: "remove",
				kind: "capture",
				count: 1,
				basicName: `USB 0-4 (${controller})`,
			},
		]);
	});
	it("counts one plug when both halves arrive after a vacant first walk", async () => {
		const { UsbHistory } = await import("./usb-history.ts");
		const history = new UsbHistory();
		history.reconcile(
			await withTree(peerRoots, "detect", peers),
			history.sequence,
		);
		const halves = ["1-4", "2-7"].map((name) => ({
			...identity,
			controller,
			name,
			deviceClass: "09",
			devpath: `/devices/platform/${controller}/usb${name[0]}/${name}`,
		}));
		for (const { devpath } of halves)
			history.edge({
				...connection,
				type: devpath.endsWith("2-7") ? "9/0/3" : "9/0/2",
				action: "add",
				devpath,
			});
		const immediate = history.snapshot().rows;
		history.reconcile(
			await withTree([...peerRoots, ...halves], "detect", peers),
			history.sequence,
		);
		expect(history.snapshot().rows).toMatchObject([
			{
				reason: "add",
				kind: "hub",
				count: 1,
				basicName: `USB 0-4 (${controller})`,
			},
		]);
		expect(immediate).toMatchObject([{ reason: "add", count: 1 }]);
		for (const { devpath } of halves)
			history.edge({
				...connection,
				type: devpath.endsWith("2-7") ? "9/0/3" : "9/0/2",
				action: "remove",
				devpath,
			});
		expect(history.snapshot().rows).toMatchObject([
			{ reason: "remove", kind: "hub", count: 1 },
			{ reason: "add", kind: "hub", count: 1 },
		]);
	});
	it("keeps a known speed across removal and unknown readings on the other half", async () => {
		const { UsbHistory } = await import("./usb-history.ts");
		const history = new UsbHistory();
		const walk = async (name: string, speed: string) => {
			const tree = await withTree(
				[...peerRoots, { ...identity, controller, name, speed }],
				"detect",
				peers,
			);
			history.reconcile(tree, history.sequence);
		};
		await walk("2-7", "5000");
		history.edge({
			...connection,
			action: "remove",
			devpath: `/devices/platform/${controller}/usb2/2-7`,
		});
		history.edge({
			...connection,
			action: "add",
			devpath: `/devices/platform/${controller}/usb1/1-4`,
		});
		await walk("1-4", "unknown");
		expect(history.snapshot().rows.map((r) => r.reason)).toEqual([
			"add",
			"remove",
		]);
		await walk("1-4", "480");
		expect(history.snapshot().rows).toMatchObject([
			{ reason: "add", count: 1, speeds: [480] },
			{ reason: "remove", count: 1, speeds: [5000] },
		]);
		expect(new Set(history.snapshot().rows.map((r) => r.basicName))).toEqual(
			new Set([`USB 0-4 (${controller})`]),
		);
	});
	it("counts mapped halves before a walk and learned kernel halves afterwards once", async () => {
		const { UsbHistory } = await import("./usb-history.ts");
		for (const profile of [thirdProfile, undefined]) {
			const history = new UsbHistory(profile);
			const second = profile ? "bbbb0000.usb" : controller;
			const paths = [
				`/devices/platform/${controller}/usb1/1-4`,
				`/devices/platform/${second}/usb2/2-7`,
			];
			if (!profile) {
				history.reconcile(
					await withTree(
						[
							...peerRoots,
							{ ...identity, controller, name: "2-7", deviceClass: "09" },
							{ ...identity, controller, name: "1-4", deviceClass: "09" },
						],
						"detect",
						peers,
					),
					history.sequence,
				);
			}
			const actions = profile
				? (["add", "remove"] as const)
				: (["remove", "add"] as const);
			for (const action of actions) {
				for (const devpath of paths)
					history.edge({
						...connection,
						type: devpath.endsWith("2-7") ? "9/0/3" : "9/0/2",
						action,
						devpath,
					});
			}
			expect(history.snapshot().rows.map((r) => [r.reason, r.count])).toEqual(
				profile
					? [
							["remove", 1],
							["add", 1],
						]
					: [
							["add", 1],
							["remove", 1],
						],
			);
		}
	});
	const partial = (port: string, rootSide?: "usb2" | "usb3"): BoardProfile => ({
		...thirdProfile,
		ports: [
			{
				id: "external",
				place: "socket",
				paths: [{ controller, port, ...(rootSide ? { rootSide } : {}) }],
				nameKey: "network.devices.detail.port",
			},
		],
	});
	const crossedPeers = async (root: string) => {
		await peers(root);
		await linkPortPeers(root, "usb1", "usb2", "8", "4");
	};
	it("uses the board side of a vacant port for a dropout between walks", async () => {
		const { UsbHistory } = await import("./usb-history.ts");
		const profile = partial("4", "usb3");
		const history = new UsbHistory(profile);
		history.reconcile(await withTree(peerRoots, profile), history.sequence);
		for (const action of ["add", "remove"] as const)
			history.edge({
				...connection,
				action,
				devpath: `/devices/platform/${controller}/usb2/2-4`,
			});
		expect(history.snapshot().rows.map((r) => r.socketKey)).toEqual([
			"external",
			"external",
		]);
	});
	const omitRootSpeed = (root: string) =>
		rm(join(root, "sys/bus/usb/devices/usb2/speed"));

	it("keeps both rates through missing root evidence, late peers, changed companions and a partial board mapping", async () => {
		const { UsbHistory } = await import("./usb-history.ts");
		for (const profile of [undefined, partial("4", "usb2")]) {
			const h = new UsbHistory(profile);
			const fast = { ...identity, controller, name: "2-7", speed: "5000" };
			const slow = { ...identity, controller, name: "1-4", speed: "480" };
			const walk = async (
				devices: FixtureDevice[],
				prepare?: (root: string) => Promise<void>,
			) =>
				h.reconcile(
					await withTree(
						[...peerRoots, ...devices],
						profile ?? "detect",
						prepare,
					),
					h.sequence,
				);
			await walk([fast], omitRootSpeed);
			await walk([fast]);
			await walk([fast], omitRootSpeed);
			expect(h.snapshot().rows).toEqual([]);
			h.edge({
				...connection,
				action: "remove",
				side: "usb3",
				devpath: `/devices/platform/${controller}/usb2/2-7`,
			});
			h.edge({
				...connection,
				action: "add",
				side: "usb2",
				devpath: `/devices/platform/${controller}/usb1/1-4`,
			});
			await walk([slow], omitRootSpeed);
			await walk([slow], peers);
			expect(h.snapshot().rows).toMatchObject([
				{
					reason: "add",
					speeds: [480],
					socketKey: profile ? "external" : `${controller}:4`,
				},
				{
					reason: "remove",
					speeds: [5000],
					socketKey: profile ? "external" : `${controller}:4`,
				},
			]);
			await walk([slow], (root) =>
				linkPortPeers(root, "usb1", "usb2", "5", "7"),
			);
			expect(h.snapshot().rows).toMatchObject([
				{ reason: "add", count: 1 },
				{ reason: "remove", count: 1, socketKey: `${controller}:5` },
			]);
		}
	});
	it("does not close a listed device whose link cannot be resolved or whose devnum changes mid-read", async () => {
		const { UsbHistory } = await import("./usb-history.ts");
		const h = new UsbHistory();
		const n = { ...identity, controller, name: "1-4", speed: "480" };
		const ok = await withTree([n], "detect");
		h.reconcile(ok, 0);
		h.reconcile(
			await withTree([], "detect", (root) =>
				symlink("missing", join(root, "sys/bus/usb/devices/1-4")),
			),
			h.sequence,
		);
		let number = 2;
		h.reconcile(
			await withTree([n], "detect", undefined, async (p) =>
				p.endsWith("/devnum") ? String(number++) : readFile(p, "utf8"),
			),
			h.sequence,
		);
		h.reconcile(ok, h.sequence);
		expect(h.snapshot().rows).toEqual([]);
	});
	it("distinguishes a private host replaced on the same bus without publishing its name", async () => {
		const { UsbHistory } = await import("./usb-history.ts");
		const h = new UsbHistory();
		for (const controller of ["private-one", "private-two"]) {
			const snap = await withTree(
				[{ ...identity, controller, name: "1-4", speed: "480" }],
				"detect",
			);
			h.reconcile(snap, h.sequence);
		}
		expect(h.snapshot().rows.map((r) => [r.reason, r.count])).toEqual([
			["add", 1],
			["remove", 1],
		]);
		h.edge({
			...connection,
			action: "remove",
			devpath: "/devices/platform/private-one/xhci-hcd.0.auto/usb1/1-4",
		});
		expect(h.snapshot().rows.map((r) => r.count)).toEqual([1, 1]);
		expect(JSON.stringify(h.snapshot())).not.toContain("private-");
	});
	it("keeps the event controller when both roots vanish during a scan", async () => {
		const { UsbHistory } = await import("./usb-history.ts");
		const h = new UsbHistory();
		const nodes = [
			{ ...identity, controller, name: "1-4", speed: "480" },
			{ ...identity, controller, name: "2-7", speed: "5000" },
		];
		const normal = await withTree([...peerRoots, ...nodes], "detect");
		const transient = await withTree(nodes, "detect");
		expect(nodeNamed(transient, "1-4").key).toBe("bus1:unknown:4");
		h.reconcile(normal, 0);
		h.reconcile(transient, h.sequence);
		for (const n of nodes)
			h.edge({
				...connection,
				action: "remove",
				devpath: `/devices/platform/${controller}/usb${n.name[0]}/${n.name}`,
			});
		expect(h.snapshot().rows.map((r) => [r.reason, r.count, r.speeds])).toEqual(
			[
				["remove", 1, [5000]],
				["remove", 1, [480]],
			],
		);
	});
	it("bounds the USB read with the kernel event counter and keeps those numbers local", async () => {
		let counter = "";
		const snap = await withTree(
			[{ ...identity, controller, name: "1-4", speed: "480" }],
			"detect",
			async (root) => {
				counter = join(root, "sys/kernel/uevent_seqnum");
				await mkdir(join(root, "sys/kernel"), { recursive: true });
				await writeFile(counter, "41\n");
			},
			async (path) => {
				if (path.endsWith("/devnum")) await writeFile(counter, "43\n");
				return readFile(path, "utf8");
			},
		);
		expect(snap.uevent).toEqual({ start: 41, end: 43 });
		expect(projectUsbDevices(snap)).not.toHaveProperty("uevent");
	});
	it("keeps unsided ROCK internals built in when usb2 has no speed", async () => {
		const devices = rockNormalTree().filter(
			(device) =>
				device.controller === "fc800000.usb" &&
				["usb2", "2-1", "2-1.3"].includes(device.name),
		);
		const tree = await withTree(devices, rockProfile, omitRootSpeed);
		expect(nodeNamed(tree, "usb2").speedClass).toBe("unknown");
		expect(nodeNamed(tree, "2-1")).toMatchObject({
			rootSpeedClass: "unknown",
			kind: "hub",
			socketKey: "internal",
			port: { scope: "built-in" },
		});
		expect(nodeNamed(tree, "2-1.3")).toMatchObject({
			rootSpeedClass: "unknown",
			product: "Bluetooth adapter",
			socketKey: "BT",
			port: { scope: "built-in" },
		});
		expect(pageFor(tree).summary).toEqual({ devices: 0, hubs: 0, ports: 0 });
	});
	it("leaves a qualified socket generic without a false empty on unknown speed", async () => {
		const tree = await withTree(
			[...peerRoots, { name: "2-4", controller, speed: "5000" }],
			partial("4", "usb3"),
			omitRootSpeed,
		);
		expect(nodeNamed(tree, "2-4")).toMatchObject({
			rootSpeedClass: "unknown",
			speedClass: "usb3",
			port: { scope: "generic" },
		});
		expect(
			flatten(tree.roots).filter((n) => n.presence === "nothing-detected"),
		).toEqual([]);
	});
	it("keeps the direct ROCK socket without folding an unreadable peer", async () => {
		const host = "fc400000.usb";
		for (const otherPort of ["1", "2"]) {
			const other = `4-${otherPort}`;
			const tree = await withTree(
				[
					rootHub("usb1", host, "480"),
					{ ...rootHub("usb4", host, "5000"), maxchild: "2" },
					rootHub("1-1", host, "480"),
					rootHub(other, host, "5000"),
				],
				rockProfile,
				(root) => linkPortPeers(root, "usb1", "usb4", "1", otherPort),
				async (path) => {
					if (path.endsWith("/usb4/speed")) throw new Error("unreadable");
					return readFile(path, "utf8");
				},
			);
			expect(nodeNamed(tree, "1-1")).toMatchObject({
				rootSpeedClass: "usb2",
				socketKey: "A3-bot",
				port: { scope: "socket" },
			});
			const peer = nodeNamed(tree, other);
			expect(peer.rootSpeedClass).toBe("unknown");
			expect(peer.port.peerKey).toBeUndefined();
			if (otherPort !== "1") {
				expect(peer.port.scope).toBe("generic");
				expect(peer.socketKey).not.toBe("A3-bot");
			}
			expect(pageFor(tree).summary.hubs).toBe(2);
		}
	});
	it("keeps both named port 4 sockets distinct when both roots are idle", async () => {
		const tree = await withTree(peerRoots, splitProfile, crossedPeers);
		const empty = projectUsbDevices(tree)
			.nodes.filter((n) => n.presence === "nothing-detected")
			.sort((a, b) => a.socketKey.localeCompare(b.socketKey, "en"));
		expect(empty.map((n) => [n.socketKey, n.key, n.path])).toEqual([
			["slow", "aaaa0000.usb:usb2:nothing-detected:4", null],
			["super", "aaaa0000.usb:usb3:nothing-detected:4", null],
		]);
	});
	for (const [side, wrong, generic] of [
		["usb2", "2-4", "8"],
		["usb3", "1-4", "4"],
	] as const) {
		it(`keeps ${side} port 4 empty when only the other root's port 4 is occupied`, async () => {
			const tree = await withTree(
				[
					...peerRoots,
					{ name: wrong, controller, speed: side === "usb2" ? "5000" : "480" },
				],
				partial("4", side),
				crossedPeers,
			);
			expect(nodeNamed(tree, wrong)).toMatchObject({
				socketKey: `${controller}:${generic}`,
				port: {
					scope: "generic",
					basicName: `USB 0-${generic} (${controller})`,
				},
			});
			expect(
				tree.roots.filter((n) => n.presence === "nothing-detected"),
			).toMatchObject([
				{
					key: `${controller}:${side}:nothing-detected:4`,
					path: null,
					socketKey: "external",
				},
			]);
			expect(pageFor(tree).groups.filter((g) => !g.builtIn)).toMatchObject([
				{
					id: `${controller}:${generic}`,
					nameKey: null,
					rows: [{ state: "on" }],
				},
				{
					id: "external",
					nameKey: "network.devices.detail.port",
					basicName: "USB 0-4 (aaaa0000.usb)",
					rows: [{ state: "empty" }],
				},
			]);
		});
	}
	const branches = [
		...peerRoots,
		{ ...rootHub("1-4", controller, "480"), maxchild: "4" },
		{ ...rootHub("2-7", controller, "5000"), maxchild: "4" },
		{ ...rootHub("2-4", controller, "5000"), maxchild: "4" },
		{ name: "1-4.1", controller, product: "Keyboard", speed: "12" },
		{ name: "2-7.1", controller, product: "Disk", speed: "5000" },
		{ name: "2-4.1", controller, product: "Camera", speed: "5000" },
	];
	for (const [port, companion] of [
		["4", "2-7"],
		["4.1", "2-7.1"],
	] as const) {
		it(`keeps only the direct ${port} claim when either peer root lacks speed`, async () => {
			for (const missing of ["usb2", "usb1"]) {
				const tree = await withTree(branches, partial(port), async (root) => {
					await peers(root);
					if (missing === "usb2") await omitRootSpeed(root);
					else await rm(join(root, "sys/bus/usb/devices/usb1/speed"));
				});
				const direct = nodeNamed(tree, `1-${port}`);
				expect(direct.socketKey).toBe("external");
				expect(direct.port.scope).toBe("socket");
				expect(direct.rootSpeedClass).toBe(
					missing === "usb1" ? "unknown" : "usb2",
				);
				for (const name of [`2-${port}`, companion]) {
					const other = nodeNamed(tree, name);
					expect(other.socketKey).not.toBe("external");
					expect(other.port.scope).toBe("generic");
					expect(other.rootSpeedClass).toBe(
						missing === "usb2" ? "unknown" : "usb3",
					);
				}
				expect(
					flatten(tree.roots).filter((n) => n.presence === "nothing-detected"),
				).toEqual([]);
				expect(pageFor(tree).summary.hubs).toBe(3);
			}
		});
	}
	it("limits unsided 4.1 to the root with the proven 4-to-7 pair", async () => {
		const tree = await withTree(branches, partial("4.1"), peers);
		expect(nodeNamed(tree, "1-4.1")).toMatchObject({
			socketKey: "external",
			port: { scope: "socket" },
		});
		for (const name of ["2-4.1", "2-7.1"]) {
			const child = nodeNamed(tree, name);
			expect(child.port.scope).toBe("generic");
			expect(child.socketKey).not.toBe("external");
		}
	});
	it("neither assigns nor shows an empty unqualified 4.1 across crossed root pairs", async () => {
		const profile = partial("4.1");
		const tree = await withTree(branches, profile, crossedPeers);
		for (const name of ["1-4.1", "2-4.1"]) {
			expect(nodeNamed(tree, name).port.scope).toBe("generic");
		}
		const idle = await withTree(
			branches.filter((device) => !device.name.endsWith(".1")),
			profile,
			crossedPeers,
		);
		for (const snapshot of [tree, idle]) {
			expect(
				flatten(snapshot.roots).filter((n) => n.socketKey === "external"),
			).toEqual([]);
		}
	});
	for (const [side, selected, other] of [
		["usb2", "1-4.1", "2-4.1"],
		["usb3", "2-4.1", "1-4.1"],
	] as const) {
		it(`assigns only ${side} 4.1 across crossed root pairs`, async () => {
			const tree = await withTree(branches, partial("4.1", side), crossedPeers);
			expect(nodeNamed(tree, selected)).toMatchObject({
				socketKey: "external",
				port: { scope: "socket" },
			});
			expect(nodeNamed(tree, other).port.scope).toBe("generic");
			expect(nodeNamed(tree, "2-7.1").port.scope).toBe("generic");
		});
	}
	for (const [port, side] of [
		["4", "usb2"],
		["7", "usb3"],
	] as const) {
		it(`folds only the actual peers of ${side} port ${port} and retains every child`, async () => {
			const tree = await withTree(branches, partial(port, side), crossedPeers);
			expect(nodeNamed(tree, "2-4.1").port.scope).toBe("generic");
			const page = pageFor(tree);
			expect(page.summary).toEqual({ ports: 2, hubs: 2, devices: 3 });
			expect(page.groups.filter((g) => !g.builtIn)).toMatchObject([
				{
					id: "aaaa0000.usb:8",
					basicName: "USB 0-8 (aaaa0000.usb)",
					nameKey: null,
					rows: [
						{ depth: 0, portPath: "4", kind: "hub" },
						{ depth: 1, product: "Camera" },
					],
				},
				{
					id: "external",
					basicName: `USB 0-${port} (${controller})`,
					nameKey: "network.devices.detail.port",
					rows: [
						{ depth: 0, portPath: "7", kind: "hub" },
						{ depth: 1, product: "Keyboard" },
						{ depth: 1, product: "Disk" },
					],
				},
			]);
		});
	}
	it("maps USB 3 port 4 only with USB 2 port 8, not the 4-to-7 pair", async () => {
		const tree = await withTree(
			[...branches, { ...rootHub("1-8", controller, "480"), maxchild: "4" }],
			partial("4", "usb3"),
			crossedPeers,
		);
		expect(
			["2-4", "1-8", "1-4", "2-7"].map(
				(name) => nodeNamed(tree, name).socketKey,
			),
		).toEqual(["external", "external", "aaaa0000.usb:4", "aaaa0000.usb:4"]);
		expect(pageFor(tree).groups.filter((g) => !g.builtIn)).toMatchObject([
			{
				id: "aaaa0000.usb:4",
				nameKey: null,
				rows: [
					{ depth: 0, portPath: "7", kind: "hub" },
					{ depth: 1, product: "Keyboard" },
					{ depth: 1, product: "Disk" },
				],
			},
			{
				id: "external",
				basicName: "USB 0-4 (aaaa0000.usb)",
				nameKey: "network.devices.detail.port",
				rows: [
					{ depth: 0, portPath: "4", kind: "hub" },
					{ depth: 1, product: "Camera" },
				],
			},
		]);
	});
	it("omits the ambiguous empty socket even when neither pair is occupied", async () => {
		const tree = await withTree(peerRoots, partial("4"), crossedPeers);
		expect(pageFor(tree).groups.filter((g) => !g.builtIn)).toEqual([]);
	});
	it("does not guess which crossed pair an unqualified port 4 names", async () => {
		const tree = await withTree(branches, partial("4"), crossedPeers);
		expect(
			flatten(tree.roots).filter((n) => n.socketKey === "external"),
		).toEqual([]);
		expect(
			["1-4", "2-7", "2-4"].map((name) => nodeNamed(tree, name).socketKey),
		).toEqual(["aaaa0000.usb:4", "aaaa0000.usb:4", "aaaa0000.usb:8"]);
	});
	it("keeps an unqualified port 4 when both roots prove the same socket", async () => {
		const tree = await withTree(
			[
				...peerRoots,
				rootHub("1-4", controller, "480"),
				rootHub("2-4", controller, "5000"),
			],
			partial("4"),
			(root) => linkPortPeers(root, "usb1", "usb2", "4"),
		);
		expect(pageFor(tree).groups.filter((g) => !g.builtIn)).toMatchObject([
			{ id: "external", rows: [{ kind: "hub", speedClass: "usb3" }] },
		]);
	});
	for (const [port, opposite] of [
		["4", "2-7"],
		["7", "1-4"],
	] as const) {
		it(`keeps the mapped ${port} heading when only ${opposite} is occupied`, async () => {
			const tree = await withTree(
				[...peerRoots, { name: opposite, controller }],
				partial(port),
				peers,
			);
			expect(flatten(tree.roots).map((n) => n.presence)).toEqual([
				"present",
				"present",
				"present",
			]);
			expect(pageFor(tree).groups.filter((g) => !g.builtIn)).toMatchObject([
				{
					id: "external",
					nameKey: "network.devices.detail.port",
					basicName: `USB 0-${port} (${controller})`,
					rows: [{ state: "on", place: `USB 0-${opposite.slice(2)}` }],
				},
			]);
		});
		it(`folds opposite hubs under mapped ${port} without joining their children`, async () => {
			const tree = await withTree(
				[
					...peerRoots,
					{ name: "1-4", controller, deviceClass: "09" },
					{ name: "2-7", controller, deviceClass: "09" },
					{ name: "1-4.1", controller, product: "Keyboard", speed: "12" },
					{ name: "2-7.1", controller, product: "Disk", speed: "5000" },
				],
				partial(port),
				peers,
			);
			expect(
				["1-4", "2-7"].map((name) => nodeNamed(tree, name).socketKey),
			).toEqual(["external", "external"]);
			const page = pageFor(tree);
			expect(page.summary).toEqual({ ports: 1, hubs: 1, devices: 2 });
			expect(
				page.groups
					.find((g) => g.id === "external")
					?.rows.map((r) => [r.depth, r.product, r.speedClass]),
			).toEqual([
				[0, null, "unknown"],
				[1, "Keyboard", "full"],
				[1, "Disk", "usb3"],
			]);
		});
	}
	it("does not transfer a profile from missing, conflicting or downstream peer evidence", async () => {
		const device = { controller, name: "2-7" };
		for (const extra of [
			undefined,
			async (root: string) => {
				await peers(root);
				const back = join(
					root,
					"sys/bus/usb/devices/usb1/1-0:1.0/usb1-port4/peer",
				);
				await rm(back);
				await symlink("../usb2-port8", back);
			},
		]) {
			const tree = await withTree([...peerRoots, device], partial("4"), extra);
			expect(nodeNamed(tree, device.name).port.side).toBe("usb3");
			expect(
				pageFor(tree)
					.groups.find((g) => g.id === "external")
					?.rows.map((r) => r.state),
			).toEqual(["empty"]);
		}
		const orphan = await withTree(
			[...peerRoots, { controller, name: "2-7.1" }],
			partial("4.1"),
			peers,
		);
		expect(nodeNamed(orphan, "2-7.1").port.scope).toBe("generic");
		const separate = await withTree(
			[...peerRoots, device, { controller, name: "1-4" }],
			{
				...partial("4"),
				ports: [
					...partial("4").ports,
					{ id: "second", place: "socket", paths: [{ controller, port: "7" }] },
				],
			},
			peers,
		);
		expect(
			pageFor(separate)
				.groups.filter((g) => !g.builtIn)
				.map((g) => g.id),
		).toEqual(["external", "second"]);
	});
	for (const pairing of ["kernel", "profile"] as const) {
		it(`folds only the ${pairing} socket hubs, preserving every raw branch in either order`, async () => {
			const a = "aaaa0000.usb";
			const b = pairing === "kernel" ? a : "bbbb0000.usb";
			const tree = await withTree(
				[
					rootHub("usb1", a, "480"),
					rootHub("usb2", b, "5000"),
					{ name: "1-4", controller: a, deviceClass: "09", speed: "480" },
					{ name: "2-7", controller: b, deviceClass: "09", speed: "5000" },
					{ name: "1-4.1", controller: a, deviceClass: "09", speed: "480" },
					{ name: "1-4.1.3", controller: a, product: "Keyboard", speed: "12" },
					{ name: "2-7.1", controller: b, deviceClass: "09", speed: "5000" },
					{ name: "2-7.1.2", controller: b, product: "Camera", speed: "5000" },
				],
				pairing === "kernel" ? "detect" : thirdProfile,
				pairing === "kernel"
					? (root) => linkPortPeers(root, "usb1", "usb2", "4", "7")
					: undefined,
			);
			const wire = projectUsbDevices(tree);
			expect(wire.nodes).toHaveLength(8);
			expect(wire.nodes.filter((n) => n.kind === "hub")).toHaveLength(6);
			const original = structuredClone(wire);
			for (const nodes of [wire.nodes, [...wire.nodes].reverse()]) {
				const page = devicesPageModel({ ...wire, nodes });
				if (page.status !== "ok") throw new Error("missing page");
				expect(page.summary).toEqual({ devices: 2, hubs: 3, ports: 1 });
				const group = page.groups.find((g) => !g.builtIn);
				expect(group?.basicName).toBe("USB 0-4 (aaaa0000.usb)");
				expect(
					group?.rows.map((r) => [
						r.portPath,
						r.depth,
						r.speedClass,
						r.lastChild,
						r.guides,
					]),
				).toEqual([
					["7", 0, "usb3", false, []],
					["4.1", 1, "usb2", false, []],
					["4.1.3", 2, "full", true, [true]],
					["7.1", 1, "usb3", true, []],
					["7.1.2", 2, "usb3", true, [false]],
				]);
			}
			expect(wire).toEqual(original);
		});
	}
	for (const hub of [false, true]) {
		it(`keeps unlisted 1.2 external behind a built-in hub (hub=${hub})`, async () => {
			const controller = "fc400000.usb";
			const tree = await withTree(
				[
					rootHub("usb1", controller, "480"),
					{ name: "1-1", controller, deviceClass: "09" },
					{ name: "1-1.1", controller, product: "Internal" },
					{ name: "1-1.2", controller, deviceClass: hub ? "09" : "00" },
					...(hub ? [{ name: "1-1.2.3", controller, product: "Child" }] : []),
				],
				orangeProfile,
			);
			const page = pageFor(tree);
			expect(page.summary).toEqual({ devices: 1, ports: 1, hubs: Number(hub) });
			expect(
				page.groups.find((g) => g.builtIn)?.rows.map((r) => r.product),
			).toEqual(["Internal"]);
			const external = page.groups.filter((g) => !g.builtIn);
			expect(external).toHaveLength(1);
			expect(external[0]).toMatchObject({
				nameKey: null,
				basicName: "USB 0-1.2 (fc400000.usb)",
			});
			expect(
				external[0]?.rows.map((r) => [r.scope, r.portPath, r.depth]),
			).toEqual(
				hub
					? [
							["generic", "1.2", 0],
							["generic", "1.2.3", 1],
						]
					: [["generic", "1.2", 0]],
			);
		});
	}
	for (const [mapped, child, path, side] of [
		["4", "2-7.1", "7.1", "usb3"],
		["7", "1-4.1", "4.1", "usb2"],
	] as const) {
		it(`omits empty socket ${mapped} without mapping detached peer child ${child}`, async () => {
			const tree = await withTree(
				[...peerRoots, { name: child, controller, product: "Disk" }],
				partial(mapped),
				peers,
			);
			const page = pageFor(tree);
			expect(
				flatten(tree.roots).filter((n) => n.presence === "nothing-detected"),
			).toEqual([]);
			expect(page.groups.filter((g) => !g.builtIn)).toMatchObject([
				{
					basicName: `USB 0-${path} (${controller})`,
					nameKey: null,
					side,
					rows: [
						{ product: "Disk", portPath: path, scope: "generic", depth: 0 },
					],
				},
			]);
		});
	}
	it("keeps detached branches distinct when the profile pairs only their roots", async () => {
		const other = "bbbb0000.usb";
		const tree = await withTree(
			[
				{ ...rootHub("usb1", controller, "480"), maxchild: "8" },
				{ ...rootHub("usb2", other, "5000"), maxchild: "8" },
				{ name: "1-4.1", controller, product: "Keyboard", speed: "12" },
				{ name: "2-7.1", controller: other, product: "Disk", speed: "5000" },
			],
			thirdProfile,
		);
		const page = pageFor(tree);
		expect(page.summary).toEqual({ devices: 2, hubs: 0, ports: 2 });
		const groups = page.groups.filter((g) => !g.builtIn);
		groups.sort((a, b) => a.basicName.localeCompare(b.basicName, "en"));
		expect(groups).toMatchObject([
			{
				basicName: "USB 0-4.1 (aaaa0000.usb)",
				rows: [{ product: "Keyboard", portPath: "4.1", depth: 0 }],
			},
			{
				basicName: "USB 0-7.1 (bbbb0000.usb)",
				rows: [{ product: "Disk", portPath: "7.1", depth: 0 }],
			},
		]);
	});
	it("keeps detached headings stable across sibling changes and separates paired sides", async () => {
		const other = "bbbb0000.usb";
		const buses = [
			{ ...rootHub("usb1", controller, "480"), maxchild: "8" },
			{ ...rootHub("usb2", other, "5000"), maxchild: "8" },
		];
		const keyboard = {
			name: "1-4.1",
			controller,
			product: "Keyboard",
			speed: "12",
		};
		const disk = {
			name: "2-7.1",
			controller: other,
			product: "Disk",
			speed: "5000",
		};
		const slowHub = rootHub("1-4", controller, "480");
		const fastHub = rootHub("2-7", other, "5000");
		const slowHeading = "USB 0-4.1 (aaaa0000.usb)";
		const fastHeading = "USB 0-7.1 (bbbb0000.usb)";
		for (const [child, sibling, hub, heading, siblingHeading] of [
			[disk, keyboard, slowHub, fastHeading, slowHeading],
			[keyboard, disk, fastHub, slowHeading, fastHeading],
		] as const) {
			for (const branch of [[sibling], [hub, sibling], []]) {
				const tree = await withTree([...buses, child, ...branch], thirdProfile);
				const external = pageFor(tree).groups.filter((g) => !g.builtIn);
				expect(external).toHaveLength(branch.length ? 2 : 1);
				const groups = external.filter((group) =>
					group.rows.some((row) => row.product === child.product),
				);
				expect(groups).toMatchObject([
					{
						basicName: heading,
						nameKey: null,
						rows: [{ product: child.product, depth: 0 }],
					},
				]);
				if (branch.length === 2) {
					expect(nodeNamed(tree, sibling.name).port.basicName).toBe(
						siblingHeading,
					);
					expect(external.find((g) => g.id === "test")?.basicName).toBe(
						"USB 0-4 (aaaa0000.usb)",
					);
				}
			}
		}
		const paired = await withTree(
			[...peerRoots, keyboard, { ...disk, name: "2-4.1", controller }],
			partial("4"),
			(root) => linkPortPeers(root, "usb1", "usb2", "4"),
		);
		const page = pageFor(paired);
		expect(page.summary).toEqual({ devices: 2, hubs: 0, ports: 2 });
		expect(page.groups.filter((g) => !g.builtIn)).toMatchObject([
			{
				basicName: slowHeading,
				side: "usb2",
				rows: [{ product: "Keyboard", depth: 0 }],
			},
			{
				basicName: slowHeading,
				side: "usb3",
				rows: [{ product: "Disk", depth: 0 }],
			},
		]);
	});
	it("keeps detached 4.1 and 7.1 separate when only roots 4 and 7 are peers", async () => {
		const tree = await withTree(
			[
				...peerRoots,
				{ name: "1-4.1", controller, product: "Keyboard", speed: "12" },
				{ name: "2-7.1", controller, product: "Disk", speed: "5000" },
			],
			"detect",
			peers,
		);
		const page = pageFor(tree);
		expect(page.summary).toEqual({ devices: 2, hubs: 0, ports: 2 });
		expect(page.groups.filter((g) => !g.builtIn)).toMatchObject([
			{
				id: "aaaa0000.usb:usb2:4.1",
				basicName: "USB 0-4.1 (aaaa0000.usb)",
				side: "usb2",
				rows: [{ product: "Keyboard", scope: "generic", depth: 0 }],
			},
			{
				id: "aaaa0000.usb:usb3:7.1",
				basicName: "USB 0-7.1 (aaaa0000.usb)",
				side: "usb3",
				rows: [{ product: "Disk", scope: "generic", depth: 0 }],
			},
		]);
	});
	const pairedOrangeHubs = (port: "1.2" | "1.3" | "1.2.1") => {
		const controller = "fc400000.usb";
		const external =
			port === "1.2.1"
				? [
						rootHub("1-1.2", controller, "480"),
						rootHub("2-1.2", controller, "5000"),
					]
				: [];
		return withTree(
			[
				rootHub("usb1", controller, "480"),
				rootHub("usb2", controller, "5000"),
				{ ...rootHub("1-1", controller, "480"), maxchild: "4" },
				{ ...rootHub("2-1", controller, "5000"), maxchild: "4" },
				...external,
				{ name: `1-${port}`, controller, product: "Keyboard", speed: "12" },
				{ name: `2-${port}`, controller, product: "Disk", speed: "5000" },
			],
			orangeProfile,
			(root) => linkPortPeers(root, "usb1", "usb2", "1"),
		);
	};
	it("keeps unlisted 1.2 ports separate behind root-paired built-in hubs", async () => {
		const page = pageFor(await pairedOrangeHubs("1.2"));
		expect(page.summary).toEqual({ devices: 2, hubs: 0, ports: 2 });
		expect(page.groups.filter((g) => !g.builtIn)).toMatchObject([
			{
				id: "fc400000.usb:usb2:1.2",
				basicName: "USB 0-1.2 (fc400000.usb)",
				nameKey: null,
				side: "usb2",
				rows: [{ product: "Keyboard", scope: "generic", depth: 0 }],
			},
			{
				id: "fc400000.usb:usb3:1.2",
				basicName: "USB 0-1.2 (fc400000.usb)",
				nameKey: null,
				side: "usb3",
				rows: [{ product: "Disk", scope: "generic", depth: 0 }],
			},
		]);
	});
	it("keeps each unlisted 1.2 hub with its own child behind paired built-in hubs", async () => {
		const page = pageFor(await pairedOrangeHubs("1.2.1"));
		expect(page.summary).toEqual({ devices: 2, hubs: 2, ports: 2 });
		expect(page.groups.filter((g) => !g.builtIn)).toMatchObject([
			{
				id: "fc400000.usb:usb2:1.2",
				basicName: "USB 0-1.2 (fc400000.usb)",
				side: "usb2",
				rows: [
					{ kind: "hub", scope: "generic", depth: 0 },
					{ product: "Keyboard", portPath: "1.2.1", depth: 1 },
				],
			},
			{
				id: "fc400000.usb:usb3:1.2",
				basicName: "USB 0-1.2 (fc400000.usb)",
				side: "usb3",
				rows: [
					{ kind: "hub", scope: "generic", depth: 0 },
					{ product: "Disk", portPath: "1.2.1", depth: 1 },
				],
			},
		]);
	});
	it("keeps explicitly mapped 1.3 on one socket behind root-paired built-in hubs", async () => {
		const page = pageFor(await pairedOrangeHubs("1.3"));
		expect(page.summary).toEqual({ devices: 2, hubs: 0, ports: 1 });
		expect(page.groups.filter((g) => !g.builtIn)).toMatchObject([
			{
				id: "camera",
				basicName: "USB 0-1.3 (fc400000.usb)",
				side: null,
				rows: [
					{ product: "Keyboard", scope: "socket" },
					{ product: "Disk", scope: "socket" },
				],
			},
		]);
	});
	it("does not merge identical paths when one or both roots disappear", async () => {
		const controller = "fc400000.usb";
		for (const hubs of [[], [rootHub("usb1", controller, "480")]]) {
			const tree = await withTree(
				[
					...hubs,
					{ name: "1-1", controller, speed: "480" },
					{ name: "2-1", controller, speed: "5000" },
				],
				"detect",
			);
			expect(pageFor(tree).groups.filter((g) => !g.builtIn)).toHaveLength(2);
			expect(nodeNamed(tree, "2-1").port.side).toBeNull();
		}
	});
	it("requires an exact single RAUC identity even with a matching profile installed", async () => {
		const root = await mkdtemp(join(tmpdir(), "usb-identity-"));
		try {
			await writeFixture(root, [{ name: "1-1", controller: "fc400000.usb" }]);
			await rauc(root, rockProfile.compatible);
			const config = join(root, "etc/rauc/system.conf");
			for (const value of [
				"ceralive-rock-5b-plus-extra",
				"ceralive-rock-5b-plus=bad",
				"ceralive-rock-5b-plus\ncompatible=ceralive-rock-5b-plus",
				"ceralive-x86-minipc",
			]) {
				await writeFile(config, `[system]\ncompatible=${value}\n`);
				expect(
					pageFor(await readUsbTree({ sysfsRoot: root, profiles })).board,
				).toBeNull();
			}
			await rm(config);
			await mkdir(config);
			expect(
				pageFor(await readUsbTree({ sysfsRoot: root, profiles })).board,
			).toBeNull();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("maps only the exact ROCK 5B+ compatible even with one root visible", async () => {
		const controller = "fc400000.usb";
		const tree = await withTree(
			[
				rootHub("usb1", controller, "480"),
				{ name: "1-1", controller, deviceClass: "09" },
			],
			"detect",
			(root) => rauc(root, "ceralive-rock-5b-plus"),
		);
		expect(pageFor(tree)).toMatchObject({
			board: "ROCK 5B+",
			summary: { hubs: 1, devices: 0, ports: 1 },
		});
		expect(
			flatten(tree.roots).filter((n) => n.presence === "present"),
		).toHaveLength(2);
		expect(nodeNamed(tree, "1-1").port).toMatchObject({
			scope: "socket",
			basicName: "USB 0-1 (fc400000.usb)",
			nameKey: "network.devices.port.blueLower",
		});
	});
	for (const compatible of [
		null,
		"unknown",
		"ceralive-x86-minipc",
		"ceralive-rock-5b-plus-extra",
		"ceralive-orangepi5-plus-extra",
	]) {
		it(`does not invent a map for ${compatible}`, async () => {
			const controller = "fc400000.usb";
			const tree = await withTree(
				[
					rootHub("usb1", controller, "480"),
					{ name: "1-1", controller, deviceClass: "09" },
				],
				"detect",
				async (root) => {
					if (compatible) await rauc(root, compatible);
				},
			);
			expect(pageFor(tree)).toMatchObject({
				board: null,
				summary: { hubs: 1, devices: 0, ports: 1 },
			});
			expect(flatten(tree.roots).map((n) => n.presence)).toEqual([
				"present",
				"present",
			]);
			expect(nodeNamed(tree, "1-1").port).toMatchObject({
				scope: "generic",
				basicName: "USB 0-1 (fc400000.usb)",
				nameKey: null,
			});
		});
	}
	it("does not infer root ancestry from a device's negotiated rate", async () => {
		const tree = await withTree(
			[{ name: "2-1", controller: "fc000000.usb", speed: "5000" }],
			"detect",
		);
		expect(nodeNamed(tree, "2-1").rootSpeedClass).toBe("unknown");
		expect(projectUsbDevices(tree).nodes[0]).toMatchObject({
			rootSpeedClass: "unknown",
			speedClass: "usb3",
			side: null,
		});
	});
	it("preserves generic names across bus changes and a new earlier controller", async () => {
		const controller = "fc400000.usb";
		const names = async (bus: string, extra: FixtureDevice[]) => {
			const tree = await withTree(
				[
					rootHub(`usb${bus}`, controller, "480"),
					{ name: `${bus}-1`, controller },
					...extra,
				],
				"detect",
			);
			const group = pageFor(tree).groups.find((g) =>
				g.rows.some((row) => row.controller === controller),
			);
			return [group?.id, group?.basicName];
		};
		const before = await names("2", []);
		expect(
			await names("7", [
				rootHub("usb1", "fc000000.usb", "480"),
				{ name: "1-1", controller: "fc000000.usb" },
			]),
		).toEqual(before);
		expect(before).toEqual(["fc400000.usb:1", "USB 0-1 (fc400000.usb)"]);
	});
	const pci = "0000:00:14.0";
	const roots = [pciRoot("usb3", pci, "480"), pciRoot("usb4", pci, "5000")];
	for (const names of [["3-2", "4-9"], ["3-2"], ["4-9"]]) {
		it(`uses USB 2 port 2 for kernel peers ${names}`, async () => {
			const tree = await withTree(
				[
					...roots,
					...names.map((name) => ({
						name,
						controller: pci,
						busDriver: "pci" as const,
						speed: "12",
					})),
				],
				"detect",
				(root) => linkPortPeers(root, "usb3", "usb4", "2", "9"),
			);
			const groups = pageFor(tree).groups.filter((g) => !g.builtIn);
			expect(groups.map((g) => g.basicName)).toEqual([
				"USB 0-2 (0000:00:14.0)",
			]);
			expect(groups[0]?.id).toBe("0000:00:14.0:2");
			expect(groups[0]?.rows.map((row) => row.place)).toEqual(
				names.map((n) => `USB 0-${n.slice(2)}`),
			);
			const devices = projectUsbDevices(tree).nodes.filter(
				(n) => n.scope !== "root",
			);
			expect(devices.map((n) => [n.rootSpeedClass, n.side, n.path])).toEqual(
				names.map((n) => [
					n.startsWith("3") ? "usb2" : "usb3",
					null,
					expectedStableKey(`pci-${pci}-usb-0:${n.slice(2)}:1.4`),
				]),
			);
		});
	}
	it("keeps opposite unpaired sides with the same port number separate", async () => {
		const tree = await withTree(
			[
				...roots,
				...["3-2", "4-2"].map((name) => ({
					name,
					controller: pci,
					busDriver: "pci" as const,
				})),
			],
			"detect",
		);
		const groups = pageFor(tree).groups.filter((g) => !g.builtIn);
		expect(groups.map((g) => [g.id, g.side])).toEqual([
			[`${pci}:usb2:2`, "usb2"],
			[`${pci}:usb3:2`, "usb3"],
		]);
	});
	it("starts two unnamed sockets behind an internal hub even as USB-C appears", async () => {
		const controller = "fc400000.usb";
		const devices: FixtureDevice[] = [
			rootHub("usb1", controller, "480"),
			{ name: "1-1", controller, deviceClass: "09" },
			{
				name: "1-1.3",
				controller,
				interfaces: [{ suffix: "1.0", driver: "uvcvideo" }],
			},
			{
				name: "1-1.4",
				controller,
				interfaces: [{ suffix: "1.0", driver: "option" }],
			},
		];
		const tree = await withTree(devices, orangeProfile);
		const page = pageFor(tree);
		expect(page.summary).toEqual({ devices: 2, ports: 2, hubs: 0 });
		const external = page.groups.filter((g) => !g.builtIn);
		expect(external.map((g) => [g.id, g.rows[0]?.kind, g.basicName])).toEqual([
			["camera", "capture", "USB 0-1.3 (fc400000.usb)"],
			["modem", "modem", "USB 0-1.4 (fc400000.usb)"],
		]);
		const after = pageFor(
			await withTree(
				[
					...devices,
					rootHub("usb2", "fc000000.usb", "480"),
					{ name: "2-1", controller: "fc000000.usb" },
				],
				orangeProfile,
			),
		);
		expect(
			after.groups.filter((g) => g.id === "camera" || g.id === "modem"),
		).toEqual(external);
	});
	it("uses the first mapped path even when only the other exists", async () => {
		const tree = await withTree(
			[{ controller: "bbbb0000.usb", name: "3-7" }],
			thirdProfile,
		);
		expect(pageFor(tree).groups).toMatchObject([
			{
				id: "test",
				basicName: "USB 0-4 (aaaa0000.usb)",
				nameKey: "network.devices.detail.port",
				rows: [{ place: "USB 0-7" }],
			},
		]);
	});
	it("normalizes a device path under / and a symlinked fixture root", async () => {
		const root = await mkdtemp(join(tmpdir(), "usb-alias-"));
		try {
			const fixture = join(root, "tree");
			await writeFixture(fixture, [
				{ controller: "fc400000.usb", name: "1-1.2", xhciIndex: "11" },
			]);
			await symlink(fixture, join(root, "alias"));
			const tree = await readUsbTree({ sysfsRoot: join(root, "alias") });
			const expected = expectedStableKey(
				"platform-xhci-hcd.11.auto-usb-0:1.2:1.1",
			);
			expect(projectUsbDevices(tree).nodes[0]?.path).toBe(expected);
			expect(
				usbDevicePath(
					"/",
					"/sys/devices/platform/fc400000.usb/xhci-hcd.11.auto/usb1/1-1/1-1.2",
				),
			).toBe(expected);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

// Scan actual data files rather than trusting an empty or incomplete registry.
async function checkRegistry(directory: string, list: readonly BoardProfile[]) {
	const files = (await readdir(directory)).filter(
		(file) => file.endsWith(".ts") && file !== "index.ts",
	);
	for (const file of files) {
		const profile = (await import(join(directory, file))).default;
		if (!list.includes(profile)) throw new Error(`unregistered ${file}`);
	}
	if (files.length !== list.length) throw new Error("missing file");
}
function checkProfiles(
	list: readonly BoardProfile[],
	captures: Record<string, string[]>,
) {
	const compatible = new Set<string>();
	for (const profile of list) {
		if (profile.compatible === "ceralive-x86-minipc")
			throw new Error("unmapped platform");
		if (compatible.has(profile.compatible))
			throw new Error("duplicate compatible");
		compatible.add(profile.compatible);
		const evidence = captures[profile.compatible] ?? [];
		for (const item of evidence) {
			if (
				!/^(?:[^:\s]+|[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]):(?:usb[23]:)?[1-9]\d*(?:\.[1-9]\d*)*$/.test(
					item,
				)
			)
				throw new Error(`invalid capture ${item}`);
		}
		const ids = new Set<string>();
		const claimed = new Set<string>();
		for (const port of profile.ports) {
			if (port.id === "built-in" || port.id.includes(">"))
				throw new Error("reserved port id");
			if (ids.has(port.id)) throw new Error("duplicate id");
			ids.add(port.id);
			if (port.nameKey && !Object.hasOwn(english, port.nameKey))
				throw new Error("unknown name");
			for (const path of port.paths) {
				const { controller, port: number, rootSide } = path;
				if ("rootSide" in path && rootSide !== "usb2" && rootSide !== "usb3")
					throw new Error("invalid root side");
				for (const side of rootSide ? [rootSide] : ["usb2", "usb3"]) {
					const claim = `${controller}:${side}:${number}`;
					if (claimed.has(claim)) throw new Error("duplicate path");
					claimed.add(claim);
				}
				const key = rootSide
					? `${controller}:${rootSide}:${number}`
					: `${controller}:${number}`;
				if (!evidence.includes(key)) throw new Error(`missing capture ${key}`);
			}
		}
	}
}
const syntheticCaptures = {
	"ceralive-rock-5b-plus": [
		"fc880000.usb:1",
		"fc8c0000.usb:1",
		"fcd00000.usb:1",
		"fc400000.usb:1",
		"fc000000.usb:1",
		"fc800000.usb:1",
		"fc800000.usb:1.1",
		"fc800000.usb:1.2",
		"fc800000.usb:1.3",
		"fc800000.usb:1.4",
	],
	"ceralive-orangepi5-plus": [
		"fc400000.usb:1",
		"fc400000.usb:1.1",
		"fc400000.usb:1.3",
		"fc400000.usb:1.4",
		"fc800000.usb:1",
		"fc840000.usb:1",
		"fc880000.usb:1",
		"fc8c0000.usb:1",
		"fc000000.usb:1",
	],
	"test-third": ["aaaa0000.usb:4", "bbbb0000.usb:7"],
};
const splitProfile = {
	...thirdProfile,
	ports: [
		{
			id: "slow",
			place: "socket",
			nameKey: "network.devices.detail.port",
			paths: [{ controller: "aaaa0000.usb", port: "4", rootSide: "usb2" }],
		},
		{
			id: "super",
			place: "socket",
			nameKey: "network.devices.cardTitle",
			paths: [{ controller: "aaaa0000.usb", port: "4", rootSide: "usb3" }],
		},
	],
} as const satisfies BoardProfile;
describe("profile inventory", () => {
	it("requires exact side evidence for each qualified path", () => {
		const check = (paths: string[]) =>
			checkProfiles([splitProfile], { "test-third": paths });
		check(["aaaa0000.usb:usb2:4", "aaaa0000.usb:usb3:4"]);
		expect(() => check(["aaaa0000.usb:4"])).toThrow("missing capture");
		expect(() => check(["aaaa0000.usb:usb3:4"])).toThrow(
			"missing capture aaaa0000.usb:usb2:4",
		);
		expect(() => check(["aaaa0000.usb:usb2:4"])).toThrow(
			"missing capture aaaa0000.usb:usb3:4",
		);
		for (const side of ["usb4", "", "USB2", "usb2:usb3"]) {
			expect(() =>
				check([
					"aaaa0000.usb:usb2:4",
					"aaaa0000.usb:usb3:4",
					`aaaa0000.usb:${side}:4`,
				]),
			).toThrow("invalid capture");
		}
		const port = splitProfile.ports[0];
		for (const rootSide of ["usb4", "", null, undefined]) {
			const path = { ...port.paths[0] };
			Object.assign(path, { rootSide });
			expect(() =>
				checkProfiles(
					[{ ...splitProfile, ports: [{ ...port, paths: [path] }] }],
					syntheticCaptures,
				),
			).toThrow("invalid root side");
		}
	});
	it("rejects overlapping claims within and across sockets in either order", () => {
		const [slow, fast] = splitProfile.ports;
		const anySide = {
			...slow,
			id: "either",
			paths: [{ controller: "aaaa0000.usb", port: "4" }],
		} as const;
		const check = (ports: BoardProfile["ports"]) =>
			checkProfiles([{ ...splitProfile, ports }], {
				"test-third": [
					"aaaa0000.usb:4",
					"aaaa0000.usb:usb2:4",
					"aaaa0000.usb:usb3:4",
				],
			});
		for (const port of [slow, fast]) {
			expect(() => check([anySide, port])).toThrow("duplicate path");
			expect(() => check([port, anySide])).toThrow("duplicate path");
			expect(() => check([port, { ...port, id: "other" }])).toThrow(
				"duplicate path",
			);
			expect(() =>
				check([{ ...port, paths: [port.paths[0], port.paths[0]] }]),
			).toThrow("duplicate path");
		}
	});
	it("detects a real omitted third file", async () => {
		const dir = join(import.meta.dir, "../../tests/fixtures/usb-boards");
		await checkRegistry(dir, profiles);
		await expect(
			checkRegistry(dir, [rockProfile, orangeProfile]),
		).rejects.toThrow("unregistered third.ts");
	});
	it("rejects duplicate claims, missing captures and untranslated names", () => {
		const port = thirdProfile.ports[0];
		if (!port) throw new Error("missing port");
		const check = (list: readonly BoardProfile[]) =>
			checkProfiles(list, syntheticCaptures);
		check(profiles);
		expect(() => check([...profiles, thirdProfile])).toThrow(
			"duplicate compatible",
		);
		expect(() => check([{ ...thirdProfile, ports: [port, port] }])).toThrow(
			"duplicate id",
		);
		expect(() =>
			check([{ ...thirdProfile, ports: [port, { ...port, id: "another" }] }]),
		).toThrow("duplicate path");
		expect(() =>
			check([{ ...thirdProfile, ports: [{ ...port, nameKey: "absent" }] }]),
		).toThrow("unknown name");
		expect(() =>
			check([{ ...thirdProfile, compatible: "ceralive-x86-minipc" }]),
		).toThrow("unmapped platform");
		expect(() => checkProfiles([thirdProfile], {})).toThrow("missing capture");
	});
	it("registers every production board file", async () => {
		const directory = join(
			import.meta.dir,
			"../../../../../packages/rpc/src/boards",
		);
		await checkRegistry(directory, boardProfiles);
		const captures: Record<string, string[]> = {};
		for (const profile of boardProfiles) {
			const path = join(
				import.meta.dir,
				"../../tests/fixtures/usb-captures",
				`${profile.compatible}.json`,
			);
			const paths: unknown = JSON.parse(await readFile(path, "utf8"));
			if (
				!Array.isArray(paths) ||
				!paths.every((item) => typeof item === "string")
			)
				throw new Error(`invalid capture ${path}`);
			captures[profile.compatible] = paths;
		}
		checkProfiles(boardProfiles, captures);
	});
	for (const profile of [
		...profiles,
		...boardProfiles,
		{ ...splitProfile, title: "Synthetic split roots" },
	]) {
		it(`projects every ${profile.title} path into its own declared group`, async () => {
			for (const port of profile.ports) {
				for (const { controller, port: number, rootSide } of port.paths) {
					const busDriver = rootSide ? "xhci" : "ehci";
					const speed = rootSide === "usb3" ? "5000" : "480";
					const tree = await withTree(
						[
							{
								...shapedRoot("usb7", controller, speed, { busDriver }),
								...(rootSide ? { maxchild: number.split(".")[0] ?? "1" } : {}),
							},
							{
								name: `7-${number}`,
								controller,
								busDriver,
								...(rootSide ? { speed } : {}),
								interfaces: [{ suffix: "1.0", driver: "option" }],
							},
						],
						profile,
					);
					const wire = projectUsbDevices(tree);
					expect(wire.board).toBe(profile.title);
					const device = wire.nodes.find((n) => n.kind === "modem");
					if (rootSide) expect(device?.rootSpeedClass).toBe(rootSide);
					const expected = expectedStableKey(
						`platform-${rootSide ? "xhci-hcd.0.auto" : controller}-usb-0:${number}:1.0`,
					);
					expect(device).toMatchObject({
						path: expected,
						socketKey: port.id,
						scope: port.place,
						nameKey: port.nameKey ?? null,
					});
					expect(
						wire.nodes
							.filter(
								(n) => n.scope === "root" || n.presence === "nothing-detected",
							)
							.every((n) => n.path === null),
					).toBe(true);
					const group = pageFor(tree).groups.find((g) =>
						g.rows.some((row) => row.key === device?.key),
					);
					expect(group?.id).toBe(
						port.place === "built-in" ? "built-in" : port.id,
					);
				}
			}
		});
	}
});
