import type { BoardProfile } from "@ceraui/rpc/boards";
import { USB_HISTORY_LIMIT, type UsbEventsWire } from "@ceraui/rpc/schemas";
import type { UsbEdge } from "../cellular/udev-monitor.ts";
import {
	type UsbDeviceKind,
	type UsbEventPort,
	type UsbTree,
	type UsbTreeNode,
	usbEventPort,
} from "./usb-tree.ts";

type Row = UsbEventsWire["rows"][number];
type Socket = {
	location: UsbEventPort;
	lastName: string;
	present: Map<string, UsbDeviceKind>;
	speed: number | null;
	pending?: Row;
};

function label({
	socketKey,
	port: { basicName, side, nameKey },
}: UsbEventPort) {
	return { socketKey, basicName, side, nameKey };
}

function socket(location: UsbEventPort, lastName: string): Socket {
	return { location, lastName, present: new Map(), speed: null };
}

/** Keep a provisional plug separate internally until it is classified or leaves.
 * Grouping it for display must not relabel earlier, unidentified attachments. */
function grouped(rows: readonly Row[], pending: ReadonlySet<Row>) {
	const result: Row[] = [];
	const latest = new Map<string, Row>();
	const groups = new Set<string>();
	for (const row of rows) {
		const key = JSON.stringify([row.socketKey, row.reason, row.kind]);
		const previous = latest.get(key);
		if (previous) {
			previous.count += row.count;
		} else if (groups.has(key) || groups.size < USB_HISTORY_LIMIT) {
			groups.add(key);
			const copy = pending.has(row) ? row : { ...row };
			result.push(copy);
			if (!pending.has(row)) latest.set(key, copy);
		}
	}
	return result;
}

export class UsbHistory {
	live = false;
	#seeded = false;
	#ports = new Map<string, UsbEventPort>();
	#rootPorts = new Set<string>();
	#sockets = new Map<string, Socket>();
	#rows: Row[] = [];
	constructor(public profile?: BoardProfile) {}

	/** In-memory footprint, including sockets without a visible change. */
	get retainedCounts() {
		return { ports: this.#ports.size, sockets: this.#sockets.size };
	}

	snapshot(): UsbEventsWire {
		return { live: this.live, rows: grouped(this.#rows, new Set()) };
	}

	#compact() {
		const pending = new Set<Row>();
		for (const state of this.#sockets.values())
			if (state.pending) pending.add(state.pending);
		this.#rows = grouped(this.#rows, pending);
		const retained = new Set(this.#rows.map((row) => row.socketKey));
		for (const [key, state] of this.#sockets) {
			if (!state.present.size && !retained.has(key)) this.#sockets.delete(key);
			if (state.pending && !this.#rows.includes(state.pending))
				delete state.pending;
		}
		// Keep the current root topology even when vacant. Outside it, only
		// live paths and one return path per retained socket are needed.
		for (const [name, location] of this.#ports) {
			if (this.#rootPorts.has(name)) continue;
			const state = this.#sockets.get(location.socketKey);
			if (!state?.present.has(name) && state?.lastName !== name)
				this.#ports.delete(name);
		}
	}

	#record(state: Socket, reason: "add" | "remove", kind: UsbDeviceKind) {
		const row = {
			...label(state.location),
			at: Date.now(),
			count: 1,
			kind,
			reason,
		};
		this.#rows.unshift(row);
		if (reason === "add" && kind === "other") state.pending = row;
		else delete state.pending;
	}

	edge({ action, devpath }: UsbEdge) {
		const end = usbEventPort(devpath, this.profile);
		if (!end) return;
		const { name } = end;
		const alias = this.#ports.get(name);
		let location: UsbEventPort =
			alias &&
			(!alias.hostIdentity || alias.hostIdentity === end.location.hostIdentity)
				? alias
				: end.location;
		// A temporary key may already label history for a different host.
		const owner = this.#sockets.get(location.socketKey)?.location.hostIdentity;
		if (
			location.socketKey === name &&
			owner &&
			owner !== end.location.hostIdentity
		)
			location = {
				...end.location,
				socketKey: `${end.location.hostIdentity}:${name}`,
			};
		this.#ports.set(name, location);
		const previous = this.#sockets.get(location.socketKey);
		const state = previous ?? socket(location, name);
		this.#sockets.set(location.socketKey, state);
		if (action === "add") {
			if (!state.present.size) this.#record(state, "add", "other");
			if (!state.present.has(name)) state.present.set(name, "other");
		} else {
			const kind = state.present.get(name) ?? "other";
			if ((state.present.delete(name) || !previous) && !state.present.size) {
				state.lastName = name;
				this.#record(state, "remove", kind);
			}
		}
		this.#compact();
		return name;
	}

	/** Only the still-attached plug can acquire its first measured socket.
	 * Earlier visits to the provisional address are not evidence of pairing. */
	#confirmPlug(
		name: string,
		provisional: UsbEventPort,
		location: UsbEventPort,
	) {
		const source = this.#sockets.get(provisional.socketKey);
		if (!source?.present.delete(name)) return;
		const target =
			this.#sockets.get(location.socketKey) ?? socket(location, name);
		target.present.set(name, "other");
		if (source.pending) {
			Object.assign(source.pending, label(location));
			target.pending = source.pending;
			delete source.pending;
		}
		this.#sockets.set(location.socketKey, target);
	}

	reconcile(tree: UsbTree, touched: ReadonlySet<string>) {
		if (tree.status !== "ok") return;
		// A vacant port is a route for future events, never a reason to move
		// an attachment or rewrite history. Pin each occupied controller/side/path
		// through changes in companion evidence, independently of bus numbering.
		const occupied = new Map<string, UsbEventPort>();
		for (const [name, location] of this.#ports) {
			if (!this.#sockets.get(location.socketKey)?.present.has(name)) continue;
			occupied.set(
				location.endpoint ?? `${location.hostIdentity}/${name}`,
				location,
			);
		}
		// A walk that predates an edge cannot change its route either. Protect
		// both the observed socket and the one suggested by the stale scan.
		const skip = new Set(
			[...touched].map((name) => this.#ports.get(name)?.socketKey),
		);
		const bind = (name: string, location: UsbEventPort) => {
			if (touched.has(name)) skip.add(location.socketKey);
			else this.#ports.set(name, location);
		};
		const found = new Map<string, UsbTreeNode[]>();
		this.#rootPorts = new Set(tree.eventPorts?.keys());
		for (const [name, location] of tree.eventPorts ?? []) bind(name, location);
		const visit = (node: UsbTreeNode) => {
			if (node.portPath && node.presence === "present") {
				const hostIdentity = node.hostIdentity ?? node.controller ?? node.key;
				const active = occupied.get(node.key);
				const provisional = occupied.get(`${hostIdentity}/${node.kernelName}`);
				// A common mapped ancestor is not proof that hub outlets are paired.
				const key =
					active?.socketKey ??
					(node.port.scope === "hub-port" ? node.key : node.socketKey);
				const location = {
					socketKey: key,
					port: active?.port ?? node.port,
					hostIdentity,
					endpoint: node.key,
				};
				if (provisional && (skip.has(provisional.socketKey) || skip.has(key))) {
					// A newer edge on either half also defers the route change.
					skip.add(provisional.socketKey);
					skip.add(key);
					bind(node.kernelName, provisional);
				} else {
					if (provisional && provisional.socketKey !== key)
						this.#confirmPlug(node.kernelName, provisional, location);
					bind(node.kernelName, location);
				}
				const group = found.get(key) ?? [];
				group.push(node);
				found.set(key, group);
			}
			node.children.forEach(visit);
		};
		tree.roots.forEach(visit);
		for (const key of new Set([...found.keys(), ...this.#sockets.keys()])) {
			if (skip.has(key)) continue;
			const nodes = found.get(key) ?? [];
			const first = nodes[0];
			const old = this.#sockets.get(key);
			if (!first) {
				if (old?.present.size) {
					this.#record(
						old,
						"remove",
						old.present.values().next().value ?? "other",
					);
					old.present.clear();
				}
				continue;
			}
			const state =
				old ?? socket({ socketKey: key, port: first.port }, first.kernelName);
			state.lastName = first.kernelName;
			this.#sockets.set(key, state);
			const present = new Map<string, UsbDeviceKind>();
			for (const node of nodes) {
				present.set(
					node.kernelName,
					node.kind === "other"
						? (state.present.get(node.kernelName) ?? "other")
						: node.kind,
				);
			}
			const kind = [...present.values()].find((k) => k !== "other") ?? "other";
			if (!state.present.size && (old || this.#seeded))
				this.#record(state, "add", kind);
			state.present = present;
			if (state.pending && kind !== "other") {
				state.pending.kind = kind;
				delete state.pending;
			}
			const speed = first.speedMbps;
			if (nodes.length === 1 && speed !== null) {
				if (state.speed !== null && state.speed !== speed) {
					this.#rows.unshift({
						...label(state.location),
						at: Date.now(),
						kind,
						count: 1,
						reason: "speed",
						fromMbps: state.speed,
						toMbps: speed,
					});
				}
				state.speed = speed;
			}
		}
		this.#seeded = true;
		this.#compact();
	}
}
