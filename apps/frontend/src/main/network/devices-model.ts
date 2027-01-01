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
import {
	portLabelFromIdPath,
	type UsbDevicesWire,
	type UsbDeviceWireNode,
} from "@ceraui/rpc/schemas";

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
	readonly controller: string | null;
	readonly portPath: string | null;
	readonly place: string | null;
	readonly side: UsbDeviceWireNode["side"];
	readonly vendorId: string | null;
	readonly productId: string | null;
	readonly scope: UsbDeviceWireNode["scope"];
	readonly title: string | null;
};

export type DevicePortGroup = {
	readonly id: string;
	readonly basicName: string;
	readonly nameKey: string | null;
	readonly side: UsbDeviceWireNode["side"];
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
			readonly board: string | null;
			readonly groups: readonly DevicePortGroup[];
			readonly summary: DevicesSummary;
	  };

export type DevicesSummary = {
	readonly devices: number;
	readonly hubs: number;
	readonly ports: number;
};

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
		const visible = foldSocketHub(nodes, id, byKey, wire.board !== null);
		const anchor = visible.find((node) => node.socketKey === id) ?? visible[0];
		if (anchor === undefined) continue;
		const builtIn = anchor.scope === "built-in" || id === "built-in";
		const sharedPaths = new Set<string>();
		if (visible.length < nodes.length) {
			const seen = new Set<string>();
			for (const { portPath } of visible) {
				if (!portPath) continue;
				if (seen.has(portPath)) sharedPaths.add(portPath);
				seen.add(portPath);
			}
		}
		const rows = treeOrder(visible, anchor, byKey).map((entry) => ({
			...toRow(entry.node, sharedPaths.has(entry.node.portPath ?? "")),
			lastChild: entry.lastChild,
			depth: entry.depth,
			hasChildren: entry.hasChildren,
			guides: entry.guides,
		}));
		built.push({
			id,
			basicName: builtIn ? "" : anchor.basicName,
			nameKey: builtIn ? null : anchor.nameKey,
			side: builtIn ? null : anchor.side,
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
				...toRow(node),
				depth: 0,
				lastChild: false,
				hasChildren: false,
				guides: [],
			}));
		const index = built.findIndex((group) => group.builtIn);
		if (index === -1) {
			built.push({
				id: "built-in",
				basicName: "",
				nameKey: null,
				side: null,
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
		(a, b) =>
			Number(a.builtIn) - Number(b.builtIn) || a.id.localeCompare(b.id, "en"),
	);
	return {
		status: "ok",
		board: wire.board,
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

function groupId(
	node: UsbDeviceWireNode,
	byKey: Map<string, UsbDeviceWireNode>,
): string {
	let current = node;
	const seen = new Set<string>();
	// Even unnamed sockets downstream of a built-in hub are separate groups.
	while (current.scope !== "socket" && current.scope !== "built-in") {
		if (current.parentKey === null || seen.has(current.parentKey)) break;
		const parent = byKey.get(current.parentKey);
		if (parent === undefined) break;
		seen.add(current.parentKey);
		if (
			parent.scope === "root" ||
			parent.scope === "built-in" ||
			parent.portPath === null
		)
			break;
		current = parent;
	}
	if (current.scope === "built-in") return "built-in";
	return current.socketKey;
}

function hasKnownRoot(
	node: UsbDeviceWireNode,
	byKey: ReadonlyMap<string, UsbDeviceWireNode>,
): boolean {
	let current = node;
	const seen = new Set<string>();
	while (current.parentKey !== null) {
		const parent = byKey.get(current.parentKey);
		if (!parent || seen.has(parent.key)) return false;
		seen.add(parent.key);
		current = parent;
	}
	return (
		current.scope === "root" &&
		current.speedClass === node.rootSpeedClass &&
		current.controller === node.controller
	);
}

/** Only the socket itself is paired. Matching downstream port numbers prove nothing. */
function foldSocketHub(
	nodes: UsbDeviceWireNode[],
	id: string,
	byKey: ReadonlyMap<string, UsbDeviceWireNode>,
	mapped: boolean,
) {
	const ends = nodes.filter((n) => n.socketKey === id);
	if (
		ends.length !== 2 ||
		ends.some((n) => n.kind !== "hub" || n.presence !== "present")
	)
		return nodes;
	const slow = ends.find((n) => n.rootSpeedClass === "usb2");
	const fast = ends.find((n) => n.rootSpeedClass === "usb3");
	if (
		!slow ||
		!fast ||
		!hasKnownRoot(slow, byKey) ||
		!hasKnownRoot(fast, byKey)
	)
		return nodes;
	const profile = mapped && slow.scope === "socket" && fast.scope === "socket";
	const peers = slow.peerKey === fast.key && fast.peerKey === slow.key;
	if (!profile && !peers) return nodes;
	return nodes
		.filter((n) => n !== slow)
		.map((n) => (n.parentKey === slow.key ? { ...n, parentKey: fast.key } : n));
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
	return (
		(a.portPath ?? "").localeCompare(b.portPath ?? "", "en") ||
		a.key.localeCompare(b.key, "en")
	);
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

function toRow(node: UsbDeviceWireNode, sharedPath = false) {
	const empty = node.presence === "nothing-detected";
	// A numeric chain can label this row without identifying the device.
	const displayPath =
		node.path === null &&
		!empty &&
		node.scope !== "root" &&
		node.portPath !== null &&
		/^\d+(?:\.\d+)*$/.test(node.portPath)
			? `-usb-0:${node.portPath}`
			: (node.path ?? undefined);
	const place = portLabelFromIdPath(displayPath) ?? null;
	return {
		key: node.key,
		state: empty ? "empty" : "on",
		kind: empty ? null : node.kind,
		product: empty ? null : node.product,
		hint:
			!empty &&
			node.kind === "capture" &&
			(node.speedClass === "usb2" ||
				node.speedClass === "full" ||
				node.speedClass === "low") &&
			node.superspeedCapable === true
				? "capture-usb2"
				: null,
		speedClass: node.speedClass,
		controller: node.controller,
		portPath: node.portPath,
		place,
		side:
			sharedPath &&
			(node.rootSpeedClass === "usb2" || node.rootSpeedClass === "usb3")
				? node.rootSpeedClass
				: null,
		vendorId: node.vendorId,
		productId: node.productId,
		scope: node.scope,
		title: node.scope === "built-in" ? node.nameKey : null,
	} as const;
}
