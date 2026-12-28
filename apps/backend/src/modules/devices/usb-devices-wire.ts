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
 * The USB tree as it goes out on the status feed.
 *
 * net0 and net1 are per-device placeholders for a MAC-derived interface
 * name. They are not sent. A node is joined to a published link by
 * controller and port path, and only that link id is sent.
 */

import {
	type UsbDevicesWire,
	type UsbDeviceWireNode,
	usbDevicesWireSchema,
} from "@ceraui/rpc/schemas";
import { logger } from "../../helpers/logger.ts";
import { isMintedLinkId } from "../modems/physical-identity.ts";
import {
	readUsbTree,
	sanitizeUsbProduct,
	type UsbTree,
	type UsbTreeNode,
} from "./usb-tree.ts";

const LINK_ID = /^[A-Za-z0-9:._-]{1,80}$/;
const HEX_RUN = /[0-9a-f]{12}/i;
const LONG_DIGITS = /\d{14,}/;

export type XhciControllerMap = Readonly<Record<string, string>>;

export const USB_DEVICE_POLL_INTERVAL_MS = 30_000;

export type UsbLinkRef = {
	readonly controller: string;
	readonly portPath: string;
	readonly linkId: string;
};

/** Undefined until the first walk finishes, so the page shows "checking". */
let cached: UsbDevicesWire | undefined;

export function getUsbDevicesWire(): UsbDevicesWire | undefined {
	return cached;
}

/**
 * The tree a browser receives when it authenticates. Polls that find the
 * same tree do not broadcast, so this replay is the only way a later login
 * sees a walk that already finished. It is not part of `status.getStatus`.
 */
export function replayAuthenticatedUsbDevices<
	T extends Record<string, unknown>,
>(
	status: T,
): T & {
	usb_devices?: UsbDevicesWire;
} {
	return {
		...status,
		...(cached === undefined ? {} : { usb_devices: cached }),
	};
}

/** `platform-fc800000.usb-usb-0:1.2:1.0` → controller fc800000.usb, port 1.2. */
export function usbLinkRefFromIdPath(
	idPath: string | undefined,
	linkId: string | undefined,
	xhciControllers: XhciControllerMap = {},
): UsbLinkRef | null {
	if (!idPath || !linkId || !isPublishableLinkId(linkId)) return null;
	const controller = controllerFromIdPath(idPath, xhciControllers);
	const portPath = portPathFromIdPath(idPath);
	if (controller === null || portPath === null) return null;
	return { controller, portPath, linkId };
}

export async function resolveXhciController(
	name: string,
	sysfsRoot = "/",
): Promise<string | null> {
	try {
		const { realpath } = await import("node:fs/promises");
		const { join } = await import("node:path");
		const real = await realpath(
			join(sysfsRoot, "sys/bus/platform/devices", name),
		);
		return real.toLowerCase().match(/[0-9a-f]+\.usb/)?.[0] ?? null;
	} catch {
		return null;
	}
}

export async function usbLinkRefFromIdPathResolved(
	idPath: string | undefined,
	linkId: string | undefined,
	xhciControllers: XhciControllerMap = {},
	sysfsRoot = "/",
): Promise<UsbLinkRef | null> {
	const direct = usbLinkRefFromIdPath(idPath, linkId, xhciControllers);
	if (direct !== null || idPath === undefined) return direct;
	const xhci = idPath.toLowerCase().match(/xhci-hcd\.\d+\.auto/)?.[0];
	if (xhci === undefined) return null;
	const controller = await resolveXhciController(xhci, sysfsRoot);
	if (controller === null) return null;
	return usbLinkRefFromIdPath(idPath, linkId, {
		...xhciControllers,
		[xhci]: controller,
	});
}

export function projectUsbDevices(
	tree: UsbTree,
	links: readonly UsbLinkRef[],
): UsbDevicesWire {
	try {
		return usbDevicesWireSchema.parse({
			status: tree.status,
			board: tree.board,
			nodes: flatten(tree.roots).map((node) => toWireNode(node, links)),
		});
	} catch (err) {
		logger.warn("usb device tree was not published", { err });
		return { status: "unavailable", board: tree.board, nodes: [] };
	}
}

/** Synthetic local snapshot. Never enumerate the development host. */
export function mockUsbDevicesWire(): UsbDevicesWire {
	const hub = "fc400000.usb:usb2:1";
	const secondHub = "fc800000.usb:usb2:1";
	return usbDevicesWireSchema.parse({
		status: "ok",
		board: null,
		nodes: [
			mockNode("fc400000.usb", "usb2", null, "hub", null),
			mockNode("fc400000.usb", "usb2", "1", "hub", null),
			mockNode("fc400000.usb", "usb2", "1.1", "modem", "RM520N-GL", {
				parentKey: hub,
				vendorId: "2c7c",
				productId: "0801",
			}),
			mockNode(
				"fc400000.usb",
				"usb2",
				"1.2",
				"capture",
				"Studio USB capture card",
				{
					parentKey: hub,
					superspeedCapable: true,
				},
			),
			mockNode("fc800000.usb", "usb2", null, "hub", null),
			mockNode("fc800000.usb", "usb2", "1", "hub", null),
			mockNode("fc800000.usb", "usb2", "1.2", "wifi", "Archer T2U Nano", {
				parentKey: secondHub,
			}),
			mockNode("fc800000.usb", "usb2", "1.4", "modem", "DW5821e", {
				parentKey: secondHub,
			}),
			mockNode("fcd00000.usb", "usb3", null, "hub", null),
			mockNode("fcd00000.usb", "usb3", "1", "capture", "USB capture", {
				vendorId: "345f",
				productId: "2130",
				superspeedCapable: true,
			}),
		],
	});
}

function mockNode(
	controller: string,
	rootSpeedClass: "usb2" | "usb3",
	portPath: string | null,
	kind: UsbDeviceWireNode["kind"],
	product: string | null,
	overrides: Partial<UsbDeviceWireNode> = {},
): UsbDeviceWireNode {
	const rootKey = `${controller}:${rootSpeedClass}:root`;
	const platform =
		controller === "fc400000.usb"
			? "xhci-hcd.0.auto"
			: controller === "fcd00000.usb"
				? "xhci-hcd.5.auto"
				: controller;
	return {
		key:
			portPath === null
				? rootKey
				: `${controller}:${rootSpeedClass}:${portPath}`,
		controller,
		portPath,
		parentKey: portPath === null ? null : rootKey,
		kind,
		product,
		socketKey: `${controller}:${portPath ?? "root"}`,
		path: portPath === null ? null : `platform-${platform}-usb-0:${portPath}`,
		speedClass: rootSpeedClass,
		rootSpeedClass,
		scope: portPath === null ? "root" : "generic",
		nameKey: null,
		side: null,
		basicName:
			portPath === null ? controller : `USB 0-${portPath} (${controller})`,
		vendorId: null,
		productId: null,
		presence: "present",
		superspeedCapable: null,
		linkId: null,
		...overrides,
	};
}

/**
 * Read the host tree, join published links, and push one status field when it
 * changed. The tree stays on local clients and is never relayed to a remote.
 */
export async function publishUsbDevices(): Promise<void> {
	const { shouldUseMocks } = await import("../../mocks/mock-service.ts");
	if (shouldUseMocks()) {
		const { broadcastMsgLocal } = await import("../../rpc/compat.ts");
		const sysfs = process.env.CERAUI_USB_SYSFS;
		if (sysfs) {
			const tree = await readUsbTree({
				sysfsRoot: sysfs,
				profiles: [],
			});
			deliverUsbDevicesWire(projectUsbDevices(tree, []), (next) => {
				broadcastMsgLocal("status", { usb_devices: next });
			});
			return;
		}
		deliverUsbDevicesWire(mockUsbDevicesWire(), (next) => {
			broadcastMsgLocal("status", { usb_devices: next });
		});
		return;
	}
	try {
		const { publishedLinkPaths } = await import(
			"../streaming/link-registry.ts"
		);
		const tree = await readUsbTree({ sysfsRoot: "/" });
		const map = tree.xhciControllers ?? {};
		const links: UsbLinkRef[] = [];
		for (const item of publishedLinkPaths()) {
			const ref = await usbLinkRefFromIdPathResolved(
				item.idPath,
				item.linkId,
				map,
			);
			if (ref !== null) links.push(ref);
		}
		const wire = projectUsbDevices(tree, links);
		const { broadcastMsgLocal } = await import("../../rpc/compat.ts");
		deliverUsbDevicesWire(wire, (next) => {
			broadcastMsgLocal("status", { usb_devices: next });
		});
	} catch (err) {
		logger.warn("usb device tree was not published", { err });
		const { broadcastMsgLocal } = await import("../../rpc/compat.ts");
		deliverUsbDevicesWire(
			{
				status: "unavailable",
				board: cached?.board ?? null,
				nodes: [],
			},
			(next) => {
				broadcastMsgLocal("status", { usb_devices: next });
			},
		);
	}
}

/** Broadcast only when the snapshot changed. */
export function deliverUsbDevicesWire(
	next: UsbDevicesWire,
	broadcast: (wire: UsbDevicesWire) => void,
): boolean {
	if (JSON.stringify(next) === JSON.stringify(cached)) return false;
	cached = next;
	broadcast(next);
	return true;
}

function toWireNode(node: UsbTreeNode, links: readonly UsbLinkRef[]) {
	const linkId = chooseLinkId(node, links);
	return {
		key: node.key,
		parentKey: node.parentKey,
		controller: node.controller,
		portPath: node.portPath,
		socketKey: node.socketKey,
		...(node.port.peerKey === undefined ? {} : { peerKey: node.port.peerKey }),
		speedClass: node.speedClass,
		rootSpeedClass: node.rootSpeedClass,
		path: node.path,
		side: node.port.side,
		scope: node.port.scope,
		nameKey: node.port.nameKey,
		basicName: node.port.basicName,
		kind: node.kind,
		product: sanitizeUsbProduct(node.product),
		vendorId: node.vendorId,
		productId: node.productId,
		presence: node.presence,
		superspeedCapable: node.superspeedCapable,
		linkId,
	};
}

function chooseLinkId(
	node: UsbTreeNode,
	links: readonly UsbLinkRef[],
): string | null {
	if (node.controller === null || node.portPath === null) return null;
	const matches = links
		.filter(
			(link) =>
				link.controller === node.controller &&
				link.portPath === node.portPath &&
				isPublishableLinkId(link.linkId),
		)
		.map((link) => link.linkId)
		.sort((a, b) => a.localeCompare(b, "en"));
	return matches[0] ?? null;
}

function isPublishableLinkId(linkId: string): boolean {
	if (isMintedLinkId(linkId)) return true;
	if (!LINK_ID.test(linkId)) return false;
	if (HEX_RUN.test(linkId) || LONG_DIGITS.test(linkId)) return false;
	if (/serial/i.test(linkId) && /\d/.test(linkId)) return false;
	const alnum = linkId.match(/[A-Za-z0-9]/g) ?? [];
	if (alnum.length < 12) return true;
	let digits = 0;
	for (const char of alnum) {
		if (char >= "0" && char <= "9") digits += 1;
	}
	return !(digits >= 4 && alnum.length - digits >= 2);
}

function portPathFromIdPath(idPath: string): string | null {
	return idPath.match(/-usb-\d+:(\d+(?:\.\d+)*)(?::\d+\.\d+)*$/)?.[1] ?? null;
}

function controllerFromIdPath(
	idPath: string,
	xhciControllers: XhciControllerMap,
): string | null {
	const lower = idPath.toLowerCase();
	const platform = lower.match(/[0-9a-f]+\.usb/)?.[0];
	if (platform !== undefined) return platform;
	const pci = lower.match(
		/pci-([0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f])/,
	);
	if (pci?.[1] !== undefined) return pci[1];
	const xhci = lower.match(/xhci-hcd\.\d+\.auto/)?.[0];
	if (xhci !== undefined) return xhciControllers[xhci] ?? null;
	return null;
}

function flatten(nodes: readonly UsbTreeNode[]): UsbTreeNode[] {
	const out: UsbTreeNode[] = [];
	for (const node of nodes) {
		out.push(node);
		out.push(...flatten(node.children));
	}
	return out;
}
