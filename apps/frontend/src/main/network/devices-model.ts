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

/**
 * Read-only grouping for Settings › Devices.
 *
 * A socket whose controller never started a host bus is `presence:
 * "nothing-detected"`. That row is empty. Its kind stays "other" on the
 * wire, and rendering the kind would call an empty USB-C port an unknown
 * device.
 */
import type { UsbDevicesWire, UsbDeviceWireNode } from "@ceraui/rpc/schemas";

export type DeviceRowState = "on" | "empty";

export type DeviceRow = {
	readonly key: string;
	/** Levels below the port heading: 0 is the device on the socket. */
	readonly depth: number;
	/** The last row among its siblings, so its tree line ends at its dot. */
	readonly lastChild: boolean;
	/** Rows below it hang off this row, so its line runs on to them. */
	readonly hasChildren: boolean;
	/**
	 * One entry per ancestor level from 1 to depth - 1: true when that
	 * ancestor has a later sibling, so its tree line passes this row.
	 */
	readonly guides: readonly boolean[];
	readonly state: DeviceRowState;
	readonly kind: UsbDeviceWireNode["kind"] | null;
	readonly product: string | null;
	readonly hint: "capture-usb2" | null;
	readonly speedClass: UsbDeviceWireNode["speedClass"];
	readonly portClass: UsbDeviceWireNode["portClass"];
	readonly controller: string | null;
	readonly portPath: string | null;
	readonly place: string | null;
	readonly vendorId: string | null;
	readonly productId: string | null;
	readonly linkId: string | null;
	readonly slot: string | null;
	readonly scope: UsbDeviceWireNode["scope"];
	readonly title: string | null;
};

export type DevicePortGroup = {
	readonly id: string;
	readonly name: string;
	readonly label: string | null;
	readonly portClass: UsbDeviceWireNode["portClass"];
	readonly builtIn: boolean;
	readonly rows: readonly DeviceRow[];
	/**
	 * Host controllers and the onboard hub live in the Built in disclosure.
	 */
	readonly internals: readonly DeviceRow[];
};

export type DevicesPageModel =
	| { readonly status: "checking" }
	| { readonly status: "unavailable" }
	| {
			readonly status: "ok";
			readonly groups: readonly DevicePortGroup[];
			readonly summary: DevicesSummary;
	  };

export type DevicesSummary = {
	readonly devices: number;
	readonly hubs: number;
	readonly ports: number;
};

const ROCK_LABEL_ORDER = [
	"A3-top",
	"A3-bot",
	"A2-top",
	"A2-bot",
	"C",
	"M2B",
	"BT",
] as const;

/**
 * A USB root hub, an xHCI/EHCI/OHCI controller, or the onboard hub that
 * only ties sockets together. A Bluetooth radio or other device with no
 * socket stays a visible Built in row. An external hub on a port does not.
 */
export function isBoardInternal(node: {
	readonly scope: UsbDeviceWireNode["scope"];
	readonly kind: UsbDeviceWireNode["kind"];
}): boolean {
	if (node.scope === "root") return true;
	return node.scope === "built-in" && node.kind === "hub";
}

export function devicesPageModel(
	wire: UsbDevicesWire | undefined,
): DevicesPageModel {
	if (wire === undefined) return { status: "checking" };
	if (wire.status !== "ok") return { status: "unavailable" };
	const byKey = new Map(wire.nodes.map((node) => [node.key, node]));
	const groups = new Map<string, UsbDeviceWireNode[]>();
	const internalNodes: UsbDeviceWireNode[] = [];
	for (const node of wire.nodes) {
		if (isBoardInternal(node)) {
			internalNodes.push(node);
			continue;
		}
		const id = groupId(node, byKey);
		const list = groups.get(id) ?? [];
		list.push(node);
		groups.set(id, list);
	}
	const built: DevicePortGroup[] = [];
	for (const [id, nodes] of groups) {
		const anchor = nodes.find((node) => node.socketKey === id) ?? nodes[0];
		if (anchor === undefined) continue;
		const builtIn = anchor.scope === "built-in" || id === "built-in";
		const rows = treeOrder(nodes, anchor, byKey).map((entry) => ({
			...toRow(
				entry.node,
				byKey,
				anchor.key,
				builtIn ? null : socketLabel(anchor),
				entry.lastChild,
			),
			depth: entry.depth,
			hasChildren: entry.hasChildren,
			guides: entry.guides,
		}));
		built.push({
			id,
			name: builtIn ? "" : anchor.name,
			label: builtIn ? null : socketLabel(anchor),
			// A built-in group is not a socket and has no single speed.
			portClass: builtIn ? null : anchor.portClass,
			builtIn,
			rows,
			internals: [],
		});
	}
	if (internalNodes.length > 0) {
		const internals = internalNodes
			.slice()
			.sort((a, b) => compareInternal(a, b))
			.map((node) => ({
				...toRow(node, byKey, node.key, null, false),
				depth: 0,
				lastChild: false,
				hasChildren: false,
				guides: [],
			}));
		const index = built.findIndex((group) => group.builtIn);
		if (index === -1) {
			built.push({
				id: "built-in",
				name: "",
				label: null,
				portClass: null,
				builtIn: true,
				rows: [],
				internals,
			});
		} else {
			const group = built[index];
			if (group !== undefined) {
				built[index] = { ...group, internals };
			}
		}
	}
	built.sort(
		(a, b) => groupRank(a) - groupRank(b) || a.id.localeCompare(b.id, "en"),
	);
	return {
		status: "ok",
		groups: built,
		summary: summarize(built),
	};
}

function summarize(groups: readonly DevicePortGroup[]): DevicesSummary {
	const rows = groups.flatMap((group) =>
		group.builtIn ? [] : group.rows.map((row) => row),
	);
	const counted = (row: DeviceRow) =>
		row.scope !== "root" && row.state !== "empty";
	const devices = rows.filter(
		(row) => row.kind !== "hub" && row.kind !== null && counted(row),
	).length;
	const hubs = rows.filter(
		(row) => row.kind === "hub" && row.scope !== "root",
	).length;
	const ports = groups.filter(
		(group) => !group.builtIn && group.rows.some(counted),
	).length;
	return { devices, hubs, ports };
}

/** A board socket such as A2-top or M2B. A hub port and a generic port are not. */
function isMappedPhysicalSocket(node: UsbDeviceWireNode): boolean {
	return (
		node.scope === "socket" &&
		node.label !== null &&
		!node.label.startsWith(">")
	);
}

function groupId(
	node: UsbDeviceWireNode,
	byKey: Map<string, UsbDeviceWireNode>,
): string {
	let current = node;
	const seen = new Set<string>();
	// A mapped socket is its own heading. Climbing through it put A2-top and
	// M2B under the onboard hub. Generic hubs have no such label, so their
	// children still walk up to the root port.
	while (!isMappedPhysicalSocket(current)) {
		if (current.parentKey === null || seen.has(current.parentKey)) break;
		const parent = byKey.get(current.parentKey);
		if (parent === undefined) break;
		seen.add(current.parentKey);
		if (parent.scope === "root" || parent.portPath === null) break;
		current = parent;
	}
	if (current.scope === "built-in") return "built-in";
	const cut = current.socketKey.indexOf(">");
	return cut === -1 ? current.socketKey : current.socketKey.slice(0, cut);
}

function socketLabel(node: UsbDeviceWireNode): string | null {
	if (node.label === null || node.label.startsWith(">hub.")) return null;
	return node.label;
}

function groupRank(group: DevicePortGroup): number {
	if (group.builtIn) return 1000;
	const label = group.label ?? group.id;
	const index = ROCK_LABEL_ORDER.indexOf(
		label as (typeof ROCK_LABEL_ORDER)[number],
	);
	return index === -1 ? 500 : index;
}

function compareInternal(a: UsbDeviceWireNode, b: UsbDeviceWireNode): number {
	const controller = (a.controller ?? "").localeCompare(
		b.controller ?? "",
		"en",
	);
	if (controller !== 0) return controller;
	const path = (a.portPath ?? "").localeCompare(b.portPath ?? "", "en");
	if (path !== 0) return path;
	return a.key.localeCompare(b.key, "en");
}

function compareNodes(
	a: UsbDeviceWireNode,
	b: UsbDeviceWireNode,
	byKey: Map<string, UsbDeviceWireNode>,
): number {
	const depth = depthOf(a, byKey) - depthOf(b, byKey);
	if (depth !== 0) return depth;
	return (a.portPath ?? "").localeCompare(b.portPath ?? "", "en");
}

type TreeEntry = {
	readonly node: UsbDeviceWireNode;
	readonly depth: number;
	readonly lastChild: boolean;
	readonly hasChildren: boolean;
	readonly guides: readonly boolean[];
};

/**
 * Rows in tree order: each device directly under its parent, children in
 * port order. A node whose parent is not in this group (the USB 2 and USB 3
 * views of one socket sit under different controllers) starts its own branch
 * at depth 0: depth counts only parents that are rows here.
 */
function treeOrder(
	nodes: readonly UsbDeviceWireNode[],
	anchor: UsbDeviceWireNode,
	byKey: Map<string, UsbDeviceWireNode>,
): TreeEntry[] {
	const inGroup = new Set(nodes.map((node) => node.key));
	const children = new Map<string, UsbDeviceWireNode[]>();
	const tops: UsbDeviceWireNode[] = [];
	for (const node of nodes) {
		const parent = node.key === anchor.key ? null : node.parentKey;
		if (parent !== null && inGroup.has(parent)) {
			const list = children.get(parent) ?? [];
			list.push(node);
			children.set(parent, list);
		} else {
			tops.push(node);
		}
	}
	const byPort = (a: UsbDeviceWireNode, b: UsbDeviceWireNode) =>
		compareNodes(a, b, byKey);
	const out: TreeEntry[] = [];
	const seen = new Set<string>();
	const walk = (
		node: UsbDeviceWireNode,
		depth: number,
		lastChild: boolean,
		guides: readonly boolean[],
	) => {
		if (seen.has(node.key)) return;
		seen.add(node.key);
		const kids = (children.get(node.key) ?? []).slice().sort(byPort);
		out.push({ node, depth, lastChild, hasChildren: kids.length > 0, guides });
		// A child at depth + 1 sees this row's line when this row has a later sibling.
		const next = depth >= 1 ? [...guides, !lastChild] : guides;
		kids.forEach((kid, index) => {
			walk(kid, depth + 1, index === kids.length - 1, next);
		});
	};
	const sortedTops = tops.slice().sort(byPort);
	for (const node of sortedTops) walk(node, 0, false, []);
	return out;
}

function depthOf(
	node: UsbDeviceWireNode,
	byKey: Map<string, UsbDeviceWireNode>,
): number {
	let depth = 0;
	const seen = new Set<string>();
	let parentKey = node.parentKey;
	while (parentKey !== null && !seen.has(parentKey)) {
		seen.add(parentKey);
		depth += 1;
		parentKey = byKey.get(parentKey)?.parentKey ?? null;
	}
	return depth;
}

function toRow(
	node: UsbDeviceWireNode,
	byKey: Map<string, UsbDeviceWireNode>,
	anchorKey: string,
	groupLabel: string | null,
	last: boolean,
): DeviceRow {
	const empty = node.presence === "nothing-detected";
	const hubLabel = node.label?.startsWith(">") ? node.label.slice(1) : null;
	const place =
		hubLabel !== null && groupLabel !== null
			? `${groupLabel} › ${hubLabel}`
			: groupLabel;
	return {
		key: node.key,
		depth: depthInGroup(node, anchorKey, byKey),
		lastChild: last && node.key !== anchorKey,
		hasChildren: false,
		guides: [],
		state: empty ? "empty" : "on",
		kind: empty ? null : node.kind,
		product: empty ? null : node.product,
		hint:
			!empty &&
			node.kind === "capture" &&
			node.speedClass === "usb2" &&
			node.superspeedCapable
				? "capture-usb2"
				: null,
		speedClass: node.speedClass,
		portClass: node.portClass,
		controller: node.controller,
		portPath: node.portPath,
		place,
		vendorId: node.vendorId,
		productId: node.productId,
		linkId: node.linkId,
		slot: node.scope === "hub-port" ? node.name : null,
		scope: node.scope,
		title: node.scope === "built-in" ? node.name : null,
	};
}

function depthInGroup(
	node: UsbDeviceWireNode,
	anchorKey: string,
	byKey: Map<string, UsbDeviceWireNode>,
): number {
	if (node.key === anchorKey) return 0;
	let depth = 0;
	const seen = new Set<string>();
	let parentKey = node.parentKey;
	while (parentKey !== null && !seen.has(parentKey)) {
		seen.add(parentKey);
		depth += 1;
		if (parentKey === anchorKey) return depth;
		parentKey = byKey.get(parentKey)?.parentKey ?? null;
	}
	return depth;
}
