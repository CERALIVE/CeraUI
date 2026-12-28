/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2024-2025 CeraLive project

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

/*
 * Read-only USB tree.
 *
 * Walks /sys/bus/usb/devices and reports hubs, link speed and a plain port
 * name. The identity of a port is the controller address plus the port path
 * (and which root-hub speed that path sits on). Bus numbers and xhci-hcd.N
 * change across kernels and reboots. Use bus numbers only as a last resort.
 *
 * A controller address identifies a location only within an exact board profile.
 * Without one, only a kernel peer link can pair opposite root hubs.
 *
 * Attributes opened on a device node are USB_DEVICE_ATTRIBUTE_ALLOWLIST and
 * nothing else. Interfaces expose bInterfaceClass. Never read a separate
 * serial or address. A product name can itself contain identifiers.
 * This module never writes sysfs and never changes port power or speed.
 */

import { lstat, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import {
	type BoardProfile,
	boardProfiles,
	type PortPath,
} from "@ceraui/rpc/boards";
import { canonicalModemIdPath, portLabelFromIdPath } from "@ceraui/rpc/schemas";
import { getRouterCellularMarkers } from "../network/usb-net-scan-state.ts";
import { readRaucCompatible } from "../system/update-orchestrator/os-identity.ts";

const TEXT_ATTRIBUTES = [
	"speed",
	"version",
	"bDeviceClass",
	"bNumConfigurations",
	"idVendor",
	"idProduct",
	"product",
	"maxchild",
] as const;

const BOS = "bos_descriptors";
export const USB_DEVICE_ATTRIBUTE_ALLOWLIST = [
	...TEXT_ATTRIBUTES,
	BOS,
] as const;
type DeviceAttr = (typeof TEXT_ATTRIBUTES)[number];

/** What the device is, from drivers and class. Bluetooth stays "other". */
export type UsbDeviceKind = "modem" | "wifi" | "capture" | "hub" | "other";

/**
 * Link rate class from the sysfs `speed` value (Mb/s).
 * usb2 is 480. usb3 is 5000 and faster. full is 12. low is 1.5.
 */
export type UsbLinkClass = "usb3" | "usb2" | "full" | "low" | "unknown";

export type UsbPortScope =
	"socket" | "hub-port" | "built-in" | "root" | "generic";

export type UsbPortPlacement = {
	/** The device on the kernel-paired root port, never an inferred descendant. */
	readonly peerKey?: string;
	readonly scope: UsbPortScope;
	readonly basicName: string;
	readonly nameKey: string | null;
	readonly side: "usb2" | "usb3" | null;
};

const MODEM_DRIVERS: ReadonlySet<string> = new Set([
	"qmi_wwan",
	"cdc_mbim",
	"option",
]);

const MAC_IFACE = /^(?:en|wl|ww)x[0-9a-f]{12}$/i;
const HEX_RUN = /[0-9a-f]{12}/i;
const INTERFACE_NAME = /:\d+\.\d+$/;
const DEVICE_NAME = /^usb\d+$|^\d+-\d+(?:\.\d+)*$/;
const ENDPOINT_NAME = /^[A-Za-z][A-Za-z0-9._-]{0,15}$/;
const DRIVER_NAME = /^[a-z0-9_]+$/;
const PCI_CONTROLLER =
	/([0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f])(?=\/usb\d+(?:\/|$))/;

export type UsbTreeNode = {
	/**
	 * controller + root-hub speed class + port path.
	 * A USB 2 device and a USB 3 device on one xHCI controller share the
	 * port path but not the root-hub speed, so both stay in the tree.
	 */
	readonly key: string;
	readonly parentKey: string | null;
	/** Kernel device name (`1-1.2`, `usb1`). Not stable across reboots. */
	readonly kernelName: string;
	readonly controller: string | null;
	readonly portPath: string | null;
	readonly rootSpeedClass: UsbLinkClass;
	readonly speedMbps: number | null;
	readonly speedClass: UsbLinkClass;
	/** bcdUSB text, for example "2.00" or "3.20". */
	readonly usbVersion: string | null;
	readonly superspeedCapable: boolean | null;
	readonly vendorId: string | null;
	readonly productId: string | null;
	readonly product: string | null;
	readonly deviceClass: number | null;
	readonly configurationCount: number | null;
	readonly maxPorts: number | null;
	readonly kind: UsbDeviceKind;
	readonly drivers: readonly string[];
	readonly netNames: readonly string[];
	readonly videoNames: readonly string[];
	readonly port: UsbPortPlacement;
	readonly path: string | null;
	readonly socketKey: string;
	/**
	 * `present` for a device the kernel enumerated.
	 * `nothing-detected` for a mapped socket whose controller brought up
	 * no host bus. That is not a failed read.
	 */
	readonly presence: "present" | "nothing-detected";
	readonly children: readonly UsbTreeNode[];
};

export type UsbTreeStatus = "ok" | "unavailable";

export type UsbTree = {
	readonly board: string | null;
	/** `unavailable` when `/sys/bus/usb/devices` could not be read. */
	readonly status: UsbTreeStatus;
	readonly roots: readonly UsbTreeNode[];
};

export type ReadUsbTreeOptions = {
	/** Directory that contains `sys/bus/usb/devices`. `/` on a device. */
	readonly sysfsRoot: string;
	readonly profiles?: readonly BoardProfile[];
	/** Allowlisted device attributes only. */
	readonly readText?: (path: string) => Promise<string>;
	readonly readBytes?: (path: string) => Promise<Uint8Array>;
};

export function sanitizeUsbProduct(raw: string | null): string | null {
	if (raw === null) return null;
	const text = raw
		.replaceAll("\0", "")
		.replace(/[\p{Cc}\p{Cf}]/gu, "")
		.trim();
	if (text.length === 0 || text.length > 80) return null;
	return text;
}

export function usbDevicePath(root: string, device: string): string | null {
	const path = `/${relative(root, device)}`;
	if (!path.startsWith("/sys/devices/") && !path.startsWith("/devices/"))
		return null;
	return canonicalModemIdPath(path) ?? null;
}

function basicName({ controller, port }: PortPath): string {
	return `${portLabelFromIdPath(`${controller}-usb-0:${port}`)} (${controller})`;
}

async function detectProfile(root: string, profiles: readonly BoardProfile[]) {
	const compatible = await readRaucCompatible(
		join(root, "etc/rauc/system.conf"),
	).catch(() => null);
	return profiles.find((profile) => profile.compatible === compatible);
}

export async function readUsbTree(
	options: ReadUsbTreeOptions,
): Promise<UsbTree> {
	const readers = {
		readText: options.readText ?? defaultReadText,
		readBytes: options.readBytes ?? readFile,
		routerNames: new Set(getRouterCellularMarkers().keys()),
	};
	const root = await realpath(options.sysfsRoot).catch(() => options.sysfsRoot);
	const profile = await detectProfile(root, options.profiles ?? boardProfiles);
	const board = profile?.title ?? null;
	const devicesDir = join(root, "sys/bus/usb/devices");
	let names: string[];
	try {
		names = await readdir(devicesDir);
	} catch {
		return { board, status: "unavailable", roots: [] };
	}
	names.sort((a, b) => a.localeCompare(b, "en"));

	const drafts: Draft[] = [];
	for (const name of names) {
		if (!DEVICE_NAME.test(name)) continue;
		const draft = await readDevice(root, devicesDir, name, readers);
		if (draft !== null) drafts.push(draft);
	}

	const byName = new Map(drafts.map((draft) => [draft.kernelName, draft]));
	const withSpeed = drafts.map((draft) => ({
		draft,
		rootSpeedClass: rootSpeedClass(draft, byName),
	}));
	const preferred = withSpeed.map((item) => ({
		...item,
		key: nodeKey(
			controllerIdentity(item.draft),
			item.rootSpeedClass,
			item.draft.portPath,
		),
	}));
	const seen = new Map<string, number>();
	for (const item of preferred) {
		seen.set(item.key, (seen.get(item.key) ?? 0) + 1);
	}
	const keyByKernel = new Map<string, string>();
	for (const item of preferred) {
		const unique = (seen.get(item.key) ?? 0) === 1;
		const key = unique ? item.key : `${item.key}:${item.draft.kernelName}`;
		keyByKernel.set(item.draft.kernelName, key);
	}
	const sides = new Map<string, Set<UsbLinkClass>>();
	for (const draft of drafts) {
		if (draft.portPath !== null) continue;
		const controller = controllerIdentity(draft);
		const speeds = sides.get(controller) ?? new Set<UsbLinkClass>();
		speeds.add(draft.speedClass);
		sides.set(controller, speeds);
	}

	const nodes = new Map<string, MutableNode>();
	for (const item of preferred) {
		const key = keyByKernel.get(item.draft.kernelName);
		if (key === undefined) continue;
		const parentKernel = parentKernelName(item.draft.kernelName);
		const parentKey =
			parentKernel === null ? null : (keyByKernel.get(parentKernel) ?? null);
		const speeds = sides.get(controllerIdentity(item.draft));
		const dual = speeds?.has("usb2") === true && speeds.has("usb3");
		const { port, socketKey } = await placement(
			item.draft,
			key,
			item.rootSpeedClass,
			dual,
			profile,
			devicesDir,
			byName,
			keyByKernel,
		);
		nodes.set(key, {
			key,
			parentKey,
			kernelName: item.draft.kernelName,
			controller: item.draft.controller,
			portPath: item.draft.portPath,
			rootSpeedClass: item.rootSpeedClass,
			speedMbps: item.draft.speedMbps,
			speedClass: item.draft.speedClass,
			usbVersion: item.draft.usbVersion,
			superspeedCapable: item.draft.superspeedCapable,
			vendorId: item.draft.vendorId,
			productId: item.draft.productId,
			product: item.draft.product,
			deviceClass: item.draft.deviceClass,
			configurationCount: item.draft.configurationCount,
			maxPorts: item.draft.maxPorts,
			kind: item.draft.kind,
			drivers: item.draft.drivers,
			netNames: item.draft.netNames,
			videoNames: item.draft.videoNames,
			port,
			path: item.draft.path,
			socketKey,
			presence: "present",
			children: [],
		});
	}

	const roots: UsbTreeNode[] = [];
	for (const node of nodes.values()) {
		const parent =
			node.parentKey === null ? undefined : nodes.get(node.parentKey);
		if (parent) parent.children.push(node);
		else roots.push(node);
	}
	if (profile) {
		const occupied = new Set(
			drafts.map((draft) => `${draft.controller}:${draft.portPath}`),
		);
		const mapped = new Set(
			[...nodes.values()]
				.filter((n) => n.port.scope === "socket")
				.map((n) => n.socketKey),
		);
		roots.push(...undetectedSockets(profile, occupied, mapped));
	}
	sortNodes(roots);
	return { board, status: "ok", roots };
}

type Draft = {
	path: string | null;
	kernelName: string;
	controller: string | null;
	portPath: string | null;
	speedMbps: number | null;
	speedClass: UsbLinkClass;
	usbVersion: string | null;
	superspeedCapable: boolean | null;
	vendorId: string | null;
	productId: string | null;
	product: string | null;
	deviceClass: number | null;
	configurationCount: number | null;
	maxPorts: number | null;
	kind: UsbDeviceKind;
	drivers: string[];
	netNames: string[];
	videoNames: string[];
};

type MutableNode = Omit<UsbTreeNode, "children"> & {
	children: UsbTreeNode[];
};

async function defaultReadText(path: string): Promise<string> {
	return await readFile(path, "utf8");
}

/** A valid first capability does not excuse a malformed remainder. */
function superSpeedFromBos(bytes: Uint8Array): boolean | null {
	if (bytes.length < 5 || bytes[0] !== 5 || bytes[1] !== 0x0f) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (view.getUint16(2, true) !== bytes.length) return null;
	const count = view.getUint8(4);
	let capable = false;
	let offset = 5;
	for (let i = 0; i < count; i++) {
		const size = bytes[offset];
		if (
			size === undefined ||
			size < 3 ||
			offset + size > bytes.length ||
			bytes[offset + 1] !== 0x10
		)
			return null;
		if (
			bytes[offset + 2] === 3 &&
			size >= 10 &&
			(view.getUint16(offset + 4, true) & 8) !== 0
		)
			capable = true;
		offset += size;
	}
	return offset === bytes.length ? capable : null;
}

async function readDevice(
	root: string,
	devicesDir: string,
	kernelName: string,
	{
		readText,
		readBytes,
		routerNames,
	}: {
		readonly readText: (path: string) => Promise<string>;
		readonly readBytes: (path: string) => Promise<Uint8Array>;
		readonly routerNames: ReadonlySet<string>;
	},
): Promise<Draft | null> {
	let devicePath: string;
	try {
		devicePath = await realpath(join(devicesDir, kernelName));
	} catch {
		return null;
	}
	const attrs = await readAllowlisted(devicePath, readText);
	const bos = await readBytes(join(devicePath, BOS)).catch(() => null);
	const endpoints = await readEndpoints(devicePath, readText);
	const speedMbps = parseSpeed(attrs.speed);
	const deviceClass = parseHexByte(attrs.bDeviceClass);
	const maxPorts = parseDecimal(attrs.maxchild);
	const drivers = [...endpoints.drivers].sort((a, b) =>
		a.localeCompare(b, "en"),
	);
	return {
		kernelName,
		path: kernelName.startsWith("usb") ? null : usbDevicePath(root, devicePath),
		controller: controllerOf(relative(root, devicePath)),
		portPath: portPathOf(kernelName),
		speedMbps,
		speedClass: linkClass(speedMbps),
		usbVersion: parseVersion(attrs.version),
		superspeedCapable: bos === null ? null : superSpeedFromBos(bos),
		vendorId: parseHexId(attrs.idVendor),
		productId: parseHexId(attrs.idProduct),
		product: sanitizeUsbProduct(attrs.product),
		deviceClass,
		configurationCount: parseDecimal(attrs.bNumConfigurations),
		maxPorts,
		kind: classify({
			deviceClass,
			maxPorts,
			drivers,
			hasVideoClass: endpoints.hasVideoClass,
			router: [...endpoints.nets].some((name) => routerNames.has(name)),
			hasPhy80211: endpoints.hasPhy80211,
			hasVideo: endpoints.videos.size > 0,
		}),
		drivers,
		netNames: neutralNetNames(endpoints.nets),
		videoNames: [...endpoints.videos]
			.filter((name) => !nameLooksSecret(name))
			.sort((a, b) => a.localeCompare(b, "en")),
	};
}

function nameLooksSecret(name: string): boolean {
	return MAC_IFACE.test(name) || HEX_RUN.test(name);
}

/**
 * systemd names USB netdevs `wlx<MAC>` and `enx<MAC>`. Those names are
 * replaced with `net0`, `net1` so the MAC never leaves this module.
 * `net0` and `net1` are per-device placeholders, not identities.
 */
function neutralNetNames(names: Iterable<string>): string[] {
	const kept: string[] = [];
	const hidden: string[] = [];
	for (const name of names) {
		if (nameLooksSecret(name)) hidden.push(name);
		else if (ENDPOINT_NAME.test(name)) kept.push(name);
	}
	hidden.sort((a, b) => a.localeCompare(b, "en"));
	const replaced = hidden.map((_, index) => `net${index}`);
	return [...kept, ...replaced].sort((a, b) => a.localeCompare(b, "en"));
}

function classify(args: {
	deviceClass: number | null;
	maxPorts: number | null;
	drivers: readonly string[];
	hasPhy80211: boolean;
	hasVideo: boolean;
	hasVideoClass: boolean;
	router: boolean;
}): UsbDeviceKind {
	if (args.hasVideoClass) return "capture";
	if (args.router || args.drivers.some((driver) => MODEM_DRIVERS.has(driver)))
		return "modem";
	if (args.hasPhy80211) return "wifi";
	if (args.hasVideo || args.drivers.includes("uvcvideo")) return "capture";
	if (args.deviceClass === 0x09 || args.drivers.includes("hub")) return "hub";
	if (args.maxPorts !== null && args.maxPorts > 0) return "hub";
	return "other";
}

async function readAllowlisted(
	devicePath: string,
	readText: (path: string) => Promise<string>,
): Promise<Record<DeviceAttr, string | null>> {
	const entries = await Promise.all(
		TEXT_ATTRIBUTES.map(async (name) => [
			name,
			await readMaybe(join(devicePath, name), readText),
		]),
	);
	return Object.fromEntries(entries) as Record<DeviceAttr, string | null>;
}

async function readEndpoints(
	devicePath: string,
	readText: (path: string) => Promise<string>,
): Promise<{
	drivers: Set<string>;
	nets: Set<string>;
	videos: Set<string>;
	hasPhy80211: boolean;
	hasVideoClass: boolean;
}> {
	const drivers = new Set<string>();
	const nets = new Set<string>();
	const videos = new Set<string>();
	let hasVideoClass = false;
	let hasPhy80211 = false;
	const absorb = async (dir: string) => {
		const found = await readNetAndVideo(dir);
		for (const name of found.nets) nets.add(name);
		for (const name of found.videos) videos.add(name);
		if (found.hasPhy80211) hasPhy80211 = true;
	};
	await absorb(devicePath);
	let entries: string[] = [];
	try {
		entries = await readdir(devicePath);
	} catch {
		entries = [];
	}
	for (const entry of entries) {
		if (!INTERFACE_NAME.test(entry)) continue;
		const iface = join(devicePath, entry);
		// A userspace camera driver can claim the interface without a video node.
		const code = await readMaybe(join(iface, "bInterfaceClass"), readText);
		if (code?.toLowerCase() === "0e") hasVideoClass = true;
		const driver = await readDriverName(join(iface, "driver"));
		if (driver !== null) drivers.add(driver);
		await absorb(iface);
	}
	return { drivers, nets, videos, hasPhy80211, hasVideoClass };
}

async function readNetAndVideo(dir: string): Promise<{
	nets: string[];
	videos: string[];
	hasPhy80211: boolean;
}> {
	const nets = await listEndpointNames(join(dir, "net"));
	let hasPhy80211 = false;
	for (const name of nets) {
		if (await linkExists(join(dir, "net", name, "phy80211"))) {
			hasPhy80211 = true;
		}
	}
	const videos = await listEndpointNames(join(dir, "video4linux"));
	return { nets, videos, hasPhy80211 };
}

async function listEndpointNames(dir: string): Promise<string[]> {
	try {
		const names = await readdir(dir);
		return names.filter((name) => ENDPOINT_NAME.test(name));
	} catch {
		return [];
	}
}

async function readDriverName(path: string): Promise<string | null> {
	try {
		const name = basename(await readlink(path));
		return DRIVER_NAME.test(name) ? name : null;
	} catch {
		return null;
	}
}

async function linkExists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch {
		return false;
	}
}

async function readMaybe(
	path: string,
	readText: (path: string) => Promise<string>,
): Promise<string | null> {
	try {
		const text = await readText(path);
		const trimmed = text.trim();
		return trimmed.length === 0 ? null : trimmed;
	} catch {
		return null;
	}
}

function controllerOf(devicePath: string): string | null {
	const lower = devicePath.toLowerCase();
	const platform = lower.match(/(?:^|\/)([0-9a-f]+\.usb)(?=\/|$)/);
	if (platform?.[1]) return platform[1];
	return lower.match(PCI_CONTROLLER)?.[1] ?? null;
}

/**
 * The controller address, or the bus number when the path names no
 * controller the reader knows, so two such buses never share a socket.
 */
function controllerIdentity(draft: {
	readonly controller: string | null;
	readonly kernelName: string;
}): string {
	if (draft.controller !== null) return draft.controller;
	const bus = busNumber(draft.kernelName);
	return bus === null ? "unknown" : `bus${bus}`;
}

function undetectedSockets(
	profile: BoardProfile,
	occupied: ReadonlySet<string>,
	mapped: ReadonlySet<string>,
): UsbTreeNode[] {
	const found: UsbTreeNode[] = [];
	for (const socket of profile.ports) {
		if (
			socket.place !== "socket" ||
			!socket.nameKey ||
			mapped.has(socket.id) ||
			socket.paths.some((path) => socketOccupied(occupied, path))
		)
			continue;
		const spec = socket.paths[0];
		const port: UsbPortPlacement = {
			scope: "socket",
			nameKey: socket.nameKey,
			basicName: basicName(spec),
			side: null,
		};
		found.push({
			key: `${spec.controller}:nothing-detected:${spec.port}`,
			parentKey: null,
			kernelName: spec.controller,
			controller: spec.controller,
			portPath: spec.port,
			rootSpeedClass: "unknown",
			speedMbps: null,
			speedClass: "unknown",
			usbVersion: null,
			superspeedCapable: null,
			vendorId: null,
			productId: null,
			product: null,
			deviceClass: null,
			configurationCount: null,
			maxPorts: null,
			kind: "other",
			drivers: [],
			netNames: [],
			videoNames: [],
			port,
			socketKey: socket.id,
			path: null,
			presence: "nothing-detected",
			children: [],
		});
	}
	return found;
}

function socketOccupied(
	occupied: ReadonlySet<string>,
	spec: PortPath,
): boolean {
	const exact = `${spec.controller}:${spec.port}`;
	for (const key of occupied) {
		if (key === exact || key.startsWith(`${exact}.`)) return true;
	}
	return false;
}

async function placement(
	draft: Draft,
	nodeKey: string,
	speed: UsbLinkClass,
	dual: boolean,
	profile: BoardProfile | undefined,
	devicesDir: string,
	byName: Map<string, Draft>,
	keyByKernel: ReadonlyMap<string, string>,
): Promise<{ socketKey: string; port: UsbPortPlacement }> {
	const controller = controllerIdentity(draft);
	const number = draft.portPath;
	if (number === null)
		return {
			socketKey: `${controller}:root`,
			port: { scope: "root", basicName: controller, nameKey: null, side: null },
		};
	// Search ancestors nearest first so an external socket below an internal hub wins.
	let ancestor = number;
	while (profile && ancestor) {
		const socket = profile.ports.find((entry) =>
			entry.paths.some(
				(path) => path.controller === controller && path.port === ancestor,
			),
		);
		if (socket) {
			const suffix = number.slice(ancestor.length);
			// A built-in hub says nothing about its unlisted downstream ports.
			if (suffix && socket.place === "built-in") break;
			const first = socket.paths[0];
			return {
				socketKey: socket.id + suffix.replaceAll(".", ">hub."),
				port: {
					scope: suffix ? "hub-port" : socket.place,
					side: null,
					nameKey: suffix ? null : (socket.nameKey ?? null),
					basicName: basicName({
						controller: first.controller,
						port: first.port + suffix,
					}),
				},
			};
		}
		ancestor = ancestor.slice(0, Math.max(0, ancestor.lastIndexOf(".")));
	}
	const rootName = rootKernelName(draft.kernelName);
	const rootPort = number.split(".")[0] ?? number;
	const peer =
		rootName && (speed === "usb2" || speed === "usb3")
			? await reciprocalRootPeer(devicesDir, rootName, rootPort)
			: null;
	const other = peer ? byName.get(`usb${peer.bus}`) : undefined;
	if (
		peer &&
		other &&
		((speed === "usb2" && other.speedClass === "usb3") ||
			(speed === "usb3" && other.speedClass === "usb2"))
	) {
		// A root peer proves the socket, not the wiring of any downstream hub.
		const companion =
			number === rootPort &&
			profile?.ports.find(
				(entry) =>
					entry.place === "socket" &&
					entry.paths.some(
						(path) =>
							path.controller === other.controller && path.port === peer.port,
					),
			);
		if (companion) {
			return {
				socketKey: companion.id,
				port: {
					scope: "socket",
					side: null,
					nameKey: companion.nameKey ?? null,
					basicName: basicName(companion.paths[0]),
				},
			};
		}
		const address = speed === "usb2" ? controller : controllerIdentity(other);
		const port =
			speed === "usb2" ? number : peer.port + number.slice(rootPort.length);
		const peerKey =
			number === rootPort
				? keyByKernel.get(`${peer.bus}-${peer.port}`)
				: undefined;
		return {
			socketKey: `${address}:${port}`,
			port: {
				...(peerKey === undefined ? {} : { peerKey }),
				scope: "generic",
				basicName: basicName({ controller: address, port }),
				nameKey: null,
				side: null,
			},
		};
	}
	const side = dual && (speed === "usb2" || speed === "usb3") ? speed : null;
	return {
		// A missing root cannot prove either a side or a pairing.
		socketKey:
			side || speed === "unknown" ? nodeKey : `${controller}:${number}`,
		port: {
			scope: "generic",
			basicName: basicName({ controller, port: number }),
			nameKey: null,
			side,
		},
	};
}

async function reciprocalRootPeer(
	devicesDir: string,
	root: string,
	port: string,
) {
	const peer = await readRootPeer(devicesDir, root, port);
	if (!peer) return null;
	const back = await readRootPeer(devicesDir, `usb${peer.bus}`, peer.port);
	return back && `usb${back.bus}` === root && back.port === port ? peer : null;
}

/** `usbN-portM/peer` names the companion port. The link target is not file content. */
async function readRootPeer(
	devicesDir: string,
	rootKernel: string,
	rootPort: string,
): Promise<{ bus: string; port: string } | null> {
	const bus = rootKernel.slice(3);
	const peerPath = join(
		devicesDir,
		rootKernel,
		`${bus}-0:1.0`,
		`usb${bus}-port${rootPort}`,
		"peer",
	);
	try {
		const target = await readlink(peerPath);
		const match = /^usb(\d+)-port(\d+)$/.exec(basename(target));
		if (match?.[1] === undefined || match[2] === undefined) return null;
		return { bus: match[1], port: match[2] };
	} catch {
		return null;
	}
}

function portPathOf(kernelName: string): string | null {
	const bus = busNumber(kernelName);
	if (bus === null || kernelName.startsWith("usb")) return null;
	return kernelName.slice(bus.length + 1);
}

function parentKernelName(kernelName: string): string | null {
	const bus = busNumber(kernelName);
	if (bus === null || kernelName.startsWith("usb")) return null;
	const path = kernelName.slice(bus.length + 1);
	const dot = path.lastIndexOf(".");
	if (dot === -1) return `usb${bus}`;
	return `${bus}-${path.slice(0, dot)}`;
}

function busNumber(kernelName: string): string | null {
	const root = /^usb(\d+)$/.exec(kernelName);
	if (root?.[1]) return root[1];
	const device = /^(\d+)-\d+(?:\.\d+)*$/.exec(kernelName);
	return device?.[1] ?? null;
}

function rootKernelName(kernelName: string): string | null {
	const bus = busNumber(kernelName);
	return bus === null ? null : `usb${bus}`;
}

function rootSpeedClass(
	draft: Draft,
	byName: Map<string, Draft>,
): UsbLinkClass {
	const rootName = rootKernelName(draft.kernelName);
	const root = rootName ? byName.get(rootName) : undefined;
	return root && root.controller === draft.controller
		? root.speedClass
		: "unknown";
}

function nodeKey(
	controller: string,
	rootSpeed: UsbLinkClass,
	portPath: string | null,
): string {
	return `${controller}:${rootSpeed}:${portPath ?? "root"}`;
}

function parseSpeed(raw: string | null): number | null {
	if (raw === null || !/^\d+(?:\.\d+)?$/.test(raw)) return null;
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0 || value > 40000) return null;
	return value;
}

function linkClass(mbps: number | null): UsbLinkClass {
	if (mbps === null) return "unknown";
	if (mbps >= 5000) return "usb3";
	if (mbps >= 480) return "usb2";
	if (mbps >= 12) return "full";
	if (mbps >= 1.5) return "low";
	return "unknown";
}

function parseVersion(raw: string | null): string | null {
	if (raw === null || !/^\d+\.\d{2}$/.test(raw)) return null;
	return raw;
}

function parseHexId(raw: string | null): string | null {
	if (raw === null) return null;
	const match = /^(?:0x)?([0-9a-f]{4})$/i.exec(raw);
	return match?.[1]?.toLowerCase() ?? null;
}

function parseHexByte(raw: string | null): number | null {
	if (raw === null) return null;
	const match = /^(?:0x)?([0-9a-f]{1,2})$/i.exec(raw);
	if (match?.[1] === undefined) return null;
	return Number.parseInt(match[1], 16);
}

function parseDecimal(raw: string | null): number | null {
	if (raw === null || !/^\d+$/.test(raw)) return null;
	const value = Number(raw);
	if (!Number.isInteger(value) || value > 32) return null;
	return value;
}

function sortNodes(nodes: UsbTreeNode[]): void {
	nodes.sort((a, b) => {
		const byPort = comparePortPath(a.portPath, b.portPath);
		if (byPort !== 0) return byPort;
		return a.kernelName.localeCompare(b.kernelName, "en");
	});
	for (const node of nodes) {
		if (node.children.length > 0) {
			sortNodes(node.children as UsbTreeNode[]);
		}
	}
}

function comparePortPath(a: string | null, b: string | null): number {
	const left = portRank(a);
	const right = portRank(b);
	const count = Math.max(left.length, right.length);
	for (let index = 0; index < count; index++) {
		const av = left[index] ?? -1;
		const bv = right[index] ?? -1;
		if (av !== bv) return av - bv;
	}
	return 0;
}

function portRank(path: string | null): number[] {
	if (path === null || path.length === 0) return [];
	return path.split(".").map((part) => {
		const value = Number(part);
		return Number.isInteger(value) ? value : 0;
	});
}
