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
 * name. Neither interface names nor bond identities are sent.
 */

import {
	type UsbDevicesWire,
	type UsbDeviceWireNode,
	usbDevicesWireSchema,
} from "@ceraui/rpc/schemas";
import { logger } from "../../helpers/logger.ts";
import {
	sanitizeUsbProduct,
	type UsbTree,
	type UsbTreeNode,
} from "./usb-tree.ts";

/** Undefined until the first walk finishes, so the page shows "checking". */
let cached: UsbDevicesWire | undefined;

export function clearUsbDevicesWire(): void {
	cached = undefined;
}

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

export function projectUsbDevices(tree: UsbTree): UsbDevicesWire {
	try {
		return usbDevicesWireSchema.parse({
			status: tree.status,
			board: tree.board,
			nodes: flatten(tree.roots).map(toWireNode),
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
		...overrides,
	};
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

function toWireNode(node: UsbTreeNode) {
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
	};
}

function flatten(nodes: readonly UsbTreeNode[]): UsbTreeNode[] {
	const out: UsbTreeNode[] = [];
	for (const node of nodes) {
		out.push(node);
		out.push(...flatten(node.children));
	}
	return out;
}
