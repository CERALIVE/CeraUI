import { describe, expect, it } from "bun:test";
import {
	cp,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";

import { devicesPageModel } from "../../../../frontend/src/main/network/devices-model.ts";
import { projectUsbDevices } from "./usb-devices-wire.ts";
import {
	boardFromIdentityText,
	describeUsbPort,
	ROCK_5B_PLUS_PORTS,
	readUsbTree,
	sanitizeUsbProduct,
	USB_DEVICE_ATTRIBUTE_ALLOWLIST,
	type UsbTree,
	type UsbTreeBoard,
	type UsbTreeNode,
} from "./usb-tree.ts";

const SERIAL = "SECRET-SERIAL-9f3a";
const MAC = "aa:bb:cc:dd:ee:ff";
const IMEI = "490154203237518";
const ICCID = "89014103211118510720";

type FixtureNet = { name: string; phy80211?: boolean };
type FixtureInterface = {
	suffix: string;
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
	board: UsbTreeBoard | "detect",
	extra?: (root: string) => Promise<void>,
	readText?: (path: string) => Promise<string>,
): Promise<UsbTree> {
	const root = await mkdtemp(join(tmpdir(), "ceraui-usb-tree-"));
	try {
		await writeFixture(root, devices);
		if (extra) await extra(root);
		return await readUsbTree({
			sysfsRoot: root,
			...(board === "detect" ? {} : { board }),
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
		for (const [name, value] of Object.entries(device.planted ?? {})) {
			await writeFile(join(physical, name), value);
		}
		for (const iface of device.interfaces ?? []) {
			const ifaceName = interfaceDirName(device.name, iface.suffix);
			const ifaceDir = join(physical, ifaceName);
			await mkdir(ifaceDir, { recursive: true });
			await writeFile(join(ifaceDir, "serial"), SERIAL);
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

describe("ROCK 5B+ port map", () => {
	it("names J11, the USB 3 A ports and the onboard hub ports", () => {
		const byLabel = (label: string) =>
			ROCK_5B_PLUS_PORTS.filter((port) => port.label === label);

		expect(byLabel("C").map((port) => port.controller)).toEqual([
			"fc000000.usb",
		]);
		expect(byLabel("C")[0]?.name).toBe("USB-C data port");
		expect(
			byLabel("A3-top")
				.map((port) => port.controller)
				.sort(),
		).toEqual(["fc880000.usb", "fc8c0000.usb", "fcd00000.usb"].sort());
		expect(byLabel("A3-bot")).toEqual([
			{
				controller: "fc400000.usb",
				portPath: "1",
				label: "A3-bot",
				name: "Lower blue port",
				scope: "socket",
				portClass: "usb3",
				colour: "blue",
			},
		]);
		expect(byLabel("A2-top")[0]?.portPath).toBe("1.2");
		expect(byLabel("A2-bot")[0]?.portPath).toBe("1.1");
		expect(byLabel("M2B")[0]?.name).toBe("Modem slot inside");
		expect(byLabel("BT")[0]?.name).toBe("Bluetooth");
		expect(byLabel("A3-top")[0]?.portClass).toBe("usb3");
		expect(byLabel("A3-top")[0]?.colour).toBe("blue");
		expect(byLabel("A2-top")[0]?.portClass).toBe("usb2");
		expect(byLabel("A2-top")[0]?.colour).toBe("black");
		expect(byLabel("M2B")[0]?.portClass).toBe("usb2");
		expect(byLabel("M2B")[0]?.scope).toBe("socket");
		expect(byLabel("C")[0]?.portClass).toBe("usb3");
		expect(describeUsbPort("rock-5b-plus", "fc400000.usb", "1.2.3").label).toBe(
			">hub.2>hub.3",
		);
		expect(describeUsbPort("rock-5b-plus", "fc400000.usb", "1.3.3").label).toBe(
			">hub.3>hub.3",
		);
	});

	it("uses generic names when the board is not a ROCK 5B+", () => {
		expect(describeUsbPort("generic", "fc000000.usb", "1")).toEqual({
			label: null,
			name: "USB port 1",
			scope: "generic",
			socketLabel: null,
			socketName: null,
			hubPort: null,
			portClass: null,
			colour: null,
		});
		expect(sanitizeUsbProduct("RM520N-GL")).toBe("RM520N-GL");
		expect(sanitizeUsbProduct("802.11ac NIC")).toBe("802.11ac NIC");
		expect(sanitizeUsbProduct("TL-WN823N")).toBe("TL-WN823N");
		expect(sanitizeUsbProduct("DW5821e Snapdragon X20 LTE")).toBe(
			"DW5821e Snapdragon X20 LTE",
		);
		expect(sanitizeUsbProduct("USB 10/100/1000 LAN 001122334455")).toBeNull();
		expect(sanitizeUsbProduct("Cam Link 4K 0005D4F2A1B3")).toBeNull();
		expect(sanitizeUsbProduct("Modem SN 8612345678901")).toBeNull();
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
		expect(sanitizeUsbProduct("Cam Link 4K 2C1MX4A01234")).toBeNull();
		expect(sanitizeUsbProduct("Capture A1B2C3D4E5F6G7H8")).toBeNull();
		expect(sanitizeUsbProduct("A1B2C3D4E5F6G7H8")).toBeNull();
		expect(boardFromIdentityText("Orange Pi 5 Plus")).toBe("generic");
		expect(boardFromIdentityText("Radxa ROCK 5B+")).toBe("rock-5b-plus");
		expect(boardFromIdentityText("radxa,rock-5b-plus")).toBe("rock-5b-plus");
	});
});

describe("sysfs fixtures", () => {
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
			"rock-5b-plus",
		);
		const device = nodeNamed(tree, "9-1");
		expect(device.controller).toBe("fc000000.usb");
		expect(device.portPath).toBe("1");
		expect(device.port).toMatchObject({
			label: "C",
			name: "USB-C data port",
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

	it("names both USB 3 A ports and the USB 2 side of the upper blue port", async () => {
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
			"rock-5b-plus",
		);

		const upperUsb3 = nodeNamed(tree, "8-1");
		expect(upperUsb3.kind).toBe("wifi");
		expect(upperUsb3.speedClass).toBe("usb3");
		expect(upperUsb3.netNames).toEqual(["wlan0"]);
		expect(upperUsb3.port).toMatchObject({
			label: "A3-top",
			name: "Upper blue port",
		});

		const lowerUsb3 = nodeNamed(tree, "4-1");
		expect(lowerUsb3.kind).toBe("hub");
		expect(lowerUsb3.speedClass).toBe("usb3");
		expect(lowerUsb3.maxPorts).toBe(4);
		expect(lowerUsb3.port).toMatchObject({
			label: "A3-bot",
			name: "Lower blue port",
		});

		const upperUsb2 = nodeNamed(tree, "5-1");
		expect(upperUsb2.kind).toBe("wifi");
		expect(upperUsb2.speedClass).toBe("usb2");
		expect(upperUsb2.port.label).toBe("A3-top");
		expect(upperUsb2.controller).not.toBe(upperUsb3.controller);

		const slow = nodeNamed(tree, "6-1");
		expect(slow.speedClass).toBe("full");
		expect(slow.port).toMatchObject({
			label: "A3-top",
			name: "Upper blue port",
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
			"rock-5b-plus",
		);
		const usb2 = nodeNamed(tree, "1-1");
		const usb3 = nodeNamed(tree, "4-1");
		expect(usb2.key).toBe("fc400000.usb:usb2:1");
		expect(usb3.key).toBe("fc400000.usb:usb3:1");
		expect(usb2.port.label).toBe("A3-bot");
		expect(usb3.port.label).toBe("A3-bot");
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
			"rock-5b-plus",
		);
		const hub = nodeNamed(tree, "1-1");
		const modem = nodeNamed(tree, "1-1.2");
		expect(hub.kind).toBe("hub");
		expect(hub.port.label).toBe("A3-bot");
		expect(hub.children.map((child) => child.kernelName)).toEqual(["1-1.2"]);
		expect(modem.kind).toBe("modem");
		expect(modem.drivers).toEqual(["option", "qmi_wwan"]);
		expect(modem.netNames).toEqual(["wwan0"]);
		expect(modem.product).toBe("RM520N-GL");
		expect(modem.port).toEqual({
			label: ">hub.2",
			name: "Hub port 2",
			scope: "hub-port",
			socketLabel: "A3-bot",
			socketName: "Lower blue port",
			hubPort: 2,
			portClass: "usb3",
			colour: "blue",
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
			"rock-5b-plus",
		);
		expect(nodeNamed(tree, "3-1").port.name).toBe("Onboard hub");
		expect(nodeNamed(tree, "3-1.2").port).toMatchObject({
			label: "A2-top",
			name: "Upper black port",
		});
		expect(nodeNamed(tree, "3-1.2").kind).toBe("wifi");
		expect(nodeNamed(tree, "3-1.1").kind).toBe("hub");
		expect(nodeNamed(tree, "3-1.1").port).toMatchObject({
			label: "A2-bot",
			name: "Lower black port",
		});
		const nested = nodeNamed(tree, "3-1.1.1");
		expect(nested.kind).toBe("other");
		expect(nested.port).toMatchObject({
			label: ">hub.1",
			name: "Hub port 1",
			socketLabel: "A2-bot",
			socketName: "Lower black port",
			hubPort: 1,
		});
		expect(nodeNamed(tree, "3-1.3").port).toMatchObject({
			label: "BT",
			name: "Bluetooth",
		});
		expect(nodeNamed(tree, "3-1.3").kind).toBe("other");
		const slot = nodeNamed(tree, "3-1.4");
		expect(slot.kind).toBe("modem");
		expect(slot.port).toMatchObject({
			label: "M2B",
			name: "Modem slot inside",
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
		expect(orange.board).toBe("generic");
		expect(nodeNamed(orange, "5-1").port).toMatchObject({
			label: null,
			name: "USB port 1",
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
		expect(rock.board).toBe("rock-5b-plus");
		expect(nodeNamed(rock, "1-1").port.name).toBe("USB-C data port");
		// Two controllers, so generic names carry the controller number.
		expect(nodeNamed(rock, "2-1").port).toMatchObject({
			label: null,
			name: "USB 1 port 1",
			scope: "generic",
		});
		expect(nodeNamed(rock, "2-1").kind).toBe("other");
	});

	it("keeps buses apart when the path names no known controller", async () => {
		const tree = await withTree(
			[
				rootHub("usb1", "dummy_hcd.0", "480"),
				{
					name: "1-1",
					controller: "dummy_hcd.0",
					speed: "480",
					product: "USB disk",
				},
				rootHub("usb2", "dummy_hcd.1", "480"),
				{
					name: "2-1",
					controller: "dummy_hcd.1",
					speed: "480",
					product: "USB disk",
				},
			],
			"generic",
		);
		const first = nodeNamed(tree, "1-1");
		const second = nodeNamed(tree, "2-1");
		expect(first.controller).toBeNull();
		expect(first.key).not.toBe(second.key);
		expect(first.socketKey).toBe("bus1:1");
		expect(second.socketKey).toBe("bus2:1");
		expect(first.port.name).toBe("USB 1 port 1");
		expect(second.port.name).toBe("USB 2 port 1");
		expect(nodeNamed(tree, "usb2").port.name).toBe("USB 2 root hub");
	});

	it("never returns a planted serial, MAC, IMEI or ICCID", async () => {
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
					product: `RM520N-GL IMEI ${IMEI}`,
					planted: {
						serial: SERIAL,
						address: MAC,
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
					product: `ICCID ${ICCID}`,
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
			"rock-5b-plus",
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
		expect(encoded.toLowerCase()).not.toContain("imei");
		expect(encoded.toLowerCase()).not.toContain("iccid");
		expect(nodeNamed(tree, "1-1").product).toBeNull();
		expect(nodeNamed(tree, "1-2").product).toBeNull();
		expect(nodeNamed(tree, "1-3").product).toBe("Archer T3U");
		expect(nodeNamed(tree, "1-3").kind).toBe("wifi");
		expect(nodeNamed(tree, "1-3").netNames).toEqual(["net0", "net1"]);
		expect(encoded).not.toContain("wlx001122334455");
		expect(encoded).not.toContain("enx001122334466");
		expect(encoded).not.toContain("001122334455");
		expect(encoded).not.toContain("001122334466");
		const allowed = new Set<string>([
			...USB_DEVICE_ATTRIBUTE_ALLOWLIST,
			"model",
			"compatible",
		]);
		expect(opened.length).toBeGreaterThan(0);
		for (const name of opened) {
			expect(allowed.has(name)).toBe(true);
		}
		expect(opened).not.toContain("serial");
		expect(opened).not.toContain("manufacturer");
		expect(opened).not.toContain("address");
		expect(opened).not.toContain("macaddress");
		expect(opened).not.toContain("iccid");
		expect(sanitizeUsbProduct(SERIAL)).toBeNull();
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
				board: "generic",
			});
			expect(empty).toEqual({
				board: "generic",
				status: "unavailable",
				roots: [],
				xhciControllers: {},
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
			"generic",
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
			"generic",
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
		expect(slow.port.name).toBe("USB 1 port 1");
		expect(usb2.port.name).toBe("USB 2 port 1");
		expect(usb3.port.name).toBe("USB 2 port 1");
		expect(slow.socketKey).not.toBe(usb2.socketKey);
		expect(usb2.socketKey).toBe("0000:00:14.0:1");
		expect(usb3.socketKey).toBe(usb2.socketKey);
		expect(slow.socketKey).toBe("0000:00:0d.0:1");
	});

	it("follows measured ROCK 5B+ device paths", async () => {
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

			const tree = await readUsbTree({
				sysfsRoot: root,
				board: "rock-5b-plus",
			});
			expect(tree.status).toBe("ok");
			const modem = nodeNamed(tree, "9-1");
			expect(modem.kind).toBe("modem");
			expect(modem.speedMbps).toBe(480);
			expect(modem.speedClass).toBe("usb2");
			expect(modem.port).toMatchObject({
				label: "C",
				name: "USB-C data port",
				portClass: "usb3",
			});
			expect(modem.socketKey).toBe("C");
			expect(modem.presence).toBe("present");
			expect(modem.netNames).toEqual(["net0"]);
			const stick = nodeNamed(tree, "1-1.2");
			expect(stick.kind).toBe("wifi");
			expect(stick.port).toMatchObject({
				label: ">hub.2",
				socketLabel: "A3-bot",
				colour: "blue",
				portClass: "usb3",
			});
			expect(stick.netNames).toEqual(["net0"]);
			expect(nodeNamed(tree, "2-1.2").port.label).toBe("A2-top");
			expect(nodeNamed(tree, "2-1.3").port).toMatchObject({
				label: "BT",
				name: "Bluetooth",
			});
			expect(nodeNamed(tree, "2-1.4").port).toMatchObject({
				label: "M2B",
				name: "Modem slot inside",
				portClass: "usb2",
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

			const tree = await readUsbTree({
				sysfsRoot: root,
				board: "rock-5b-plus",
			});
			expect(tree.status).toBe("ok");
			const j11 = flatten(tree.roots).find((node) => node.socketKey === "C");
			expect(j11).toMatchObject({
				controller: "fc000000.usb",
				presence: "nothing-detected",
				port: { label: "C", name: "USB-C data port" },
				speedClass: "unknown",
				product: null,
			});
			expect(
				flatten(tree.roots).some(
					(node) =>
						node.controller === "fc000000.usb" && node.presence === "present",
				),
			).toBe(false);
			expect(nodeNamed(tree, "3-1.4").port.label).toBe("M2B");
			expect(nodeNamed(tree, "1-1.2").port.socketLabel).toBe("A3-bot");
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
			"rock-5b-plus",
		);
		expect(
			flatten(tree.roots).find((node) => node.socketKey === "A3-bot"),
		).toMatchObject({
			presence: "nothing-detected",
			port: { name: "Lower blue port" },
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
		const tree = await withTree(rockNormalTree(), "rock-5b-plus");
		const page = devicesPageModel(projectUsbDevices(tree, []));
		expect(page.status).toBe("ok");
		if (page.status !== "ok") return;
		const upper = page.groups.find((group) => group.id === "A2-top");
		const slot = page.groups.find((group) => group.id === "M2B");
		expect(upper).toMatchObject({
			builtIn: false,
			name: "Upper black port",
			label: "A2-top",
		});
		expect(upper?.rows.some((row) => row.state === "on")).toBe(true);
		expect(slot).toMatchObject({
			builtIn: false,
			name: "Modem slot inside",
			label: "M2B",
		});
		expect(slot?.rows.some((row) => row.state === "on")).toBe(true);
		const builtIn = page.groups.find((group) => group.builtIn);
		expect(builtIn).toBeDefined();
		expect(builtIn?.rows.some((row) => row.title === "Bluetooth")).toBe(true);
		expect(builtIn?.internals.some((row) => row.scope === "root")).toBe(true);
		expect(builtIn?.rows.some((row) => row.scope === "root")).toBe(false);
		expect(page.groups.some((group) => group.name === "USB root hub")).toBe(
			false,
		);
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

			const tree = await readUsbTree({
				sysfsRoot: root,
				board: "rock-5b-plus",
			});
			expect(tree.status).toBe("ok");
			expect(nodeNamed(tree, "1-1")).toMatchObject({
				kind: "hub",
				product: "USB2.0 HUB",
				vendorId: "214b",
				productId: "7250",
				port: { label: "A3-bot", name: "Lower blue port" },
			});
			expect(nodeNamed(tree, "1-1.2")).toMatchObject({
				kind: "wifi",
				product: "802.11ac NIC",
				vendorId: "2357",
				productId: "012d",
				port: { label: ">hub.2", socketLabel: "A3-bot" },
			});
			expect(nodeNamed(tree, "1-1.3").kind).toBe("wifi");
			expect(nodeNamed(tree, "2-1.2")).toMatchObject({
				kind: "modem",
				product: "DW5821e Snapdragon X20 LTE",
				vendorId: "413c",
				productId: "81d7",
				port: { label: "A2-top" },
			});
			expect(nodeNamed(tree, "2-1")).toMatchObject({
				kind: "hub",
				product: "USB 2.0 Hub",
				vendorId: "1a40",
				productId: "0101",
				port: { scope: "built-in", name: "Onboard hub" },
			});
			expect(nodeNamed(tree, "2-1.3")).toMatchObject({
				kind: "other",
				product: "Bluetooth Radio",
				vendorId: "13d3",
				productId: "3572",
				speedClass: "full",
				port: { label: "BT", name: "Bluetooth", scope: "built-in" },
			});
			expect(nodeNamed(tree, "2-1.4").port).toMatchObject({
				label: "M2B",
				name: "Modem slot inside",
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

			const wire = projectUsbDevices(tree, []);
			const page = devicesPageModel(wire);
			expect(page.status).toBe("ok");
			if (page.status !== "ok") return;
			expect(page.groups.map((group) => group.name)).toEqual([
				"Upper blue port",
				"Lower blue port",
				"Upper black port",
				"Lower black port",
				"USB-C data port",
				"Modem slot inside",
				"",
			]);
			expect(page.groups.some((group) => group.name === "USB root hub")).toBe(
				false,
			);
			const builtIn = page.groups.find((group) => group.builtIn);
			expect(builtIn?.rows.map((row) => row.title)).toEqual(["Bluetooth"]);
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
		const normal = await withTree(rockNormalTree(), "rock-5b-plus");
		const stuck = await withTree(rockStuckTree(), "rock-5b-plus");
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
			const tree = await readUsbTree({
				sysfsRoot: root,
				board: "rock-5b-plus",
			});
			expect(nodeNamed(tree, "7-1").port.label).toBe("A3-bot");
			expect(nodeNamed(tree, "7-1.1").kind).toBe("wifi");
			expect(nodeNamed(tree, "7-1.1").netNames).toEqual(["net0"]);
			expect(nodeNamed(tree, "1-1.4").kind).toBe("modem");
			expect(nodeNamed(tree, "1-1.4").port.label).toBe("M2B");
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
 * Sysfs shape read from a ROCK 5B+ with a hub, Wi-Fi sticks, modems and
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
): Promise<void> {
	const dir = (usbName: string) => {
		const bus = usbName.slice(3);
		return join(
			root,
			"sys/bus/usb/devices",
			usbName,
			`${bus}-0:1.0`,
			`usb${bus}-port${port}`,
		);
	};
	const leftDir = dir(left);
	const rightDir = dir(right);
	await mkdir(leftDir, { recursive: true });
	await mkdir(rightDir, { recursive: true });
	await symlink(relative(leftDir, rightDir), join(leftDir, "peer"));
	await symlink(relative(rightDir, leftDir), join(rightDir, "peer"));
}
