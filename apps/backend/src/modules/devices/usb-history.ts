import type { BoardProfile } from "@ceraui/rpc/boards";
import { USB_HISTORY_LIMIT, type UsbEventsWire } from "@ceraui/rpc/schemas";
import type { UsbEdge } from "../cellular/udev-monitor.ts";
import {
	basicName,
	genericPort,
	type UsbEventPort,
	type UsbTree,
	type UsbTreeNode,
	usbEndpoint,
} from "./usb-tree.ts";

type Row = UsbEventsWire["rows"][number];
type Place = { host: string; port: string; side: Row["side"] };
type Stamp = { at: number; seq: number };
type Visit = Place & {
	id: string;
	name: string;
	kind: Row["kind"];
	speed: number | null;
	opened: number;
	seenThrough?: number;
	add?: Stamp;
	remove?: Stamp;
	addSeq?: number;
	removeSeq?: number;
	added: boolean;
	removed: boolean;
	order: number;
};
type Total = Place &
	Stamp &
	Pick<Row, "reason" | "kind" | "count"> & {
		rates: { value: number; order: number }[];
	};
const KEEP = USB_HISTORY_LIMIT * 2;
function combine(groups: Map<string, Total>, key: string, item: Total) {
	const prev = groups.get(key);
	if (!prev) {
		groups.set(key, item);
		return;
	}
	const newest = prev.seq > item.seq ? prev : item;
	const rates = [...prev.rates, ...item.rates]
		.sort((a, b) => b.order - a.order)
		.filter((r, i, all) => all.findIndex((x) => x.value === r.value) === i)
		.slice(0, 8);
	groups.set(key, { ...newest, count: prev.count + item.count, rates });
}
function facts(v: Visit): Total[] {
	// Only the USB 2 half represents a hub, even on unrelated controllers.
	if (v.kind === "hub" && v.side === "usb3") return [];
	const { host, port, side, kind } = v;
	const rates =
		v.speed === null || kind === "hub"
			? []
			: [{ value: v.speed, order: v.order }];
	const rows: Total[] = [];
	for (const reason of ["add", "remove"] as const) {
		const stamp = v[reason];
		if (stamp)
			rows.push({ host, port, side, kind, reason, ...stamp, count: 1, rates });
	}
	return rows;
}

export class UsbHistory {
	#live = false;
	#listeningSince = 0;
	get live() {
		return this.#live;
	}
	set live(up: boolean) {
		// A new child cannot deliver adds observed before it started. Exit alone
		// is not a boundary: buffered notifications can still arrive until drain.
		if (up && !this.#live) this.#listeningSince = ++this.#seq;
		this.#live = up;
	}
	#seq = 0;
	#kernel = 0;
	#seeded = false;
	#visits: Visit[] = [];
	#folded = new Map<string, Total>();
	#ports = new Map<string, UsbEventPort>();
	constructor(public profile?: BoardProfile) {}
	get sequence() {
		return this.#seq;
	}
	get retainedCounts() {
		return {
			records: this.#visits.length,
			folded: this.#folded.size,
			ports: this.#ports.size,
		};
	}
	/** Child exit ends coverage, but its pipe can still contain matching events. */
	retireMatches() {
		for (const v of this.#visits) {
			v.added = true;
			if (v.remove) v.removed = true;
		}
	}
	#stamp() {
		return { at: Date.now(), seq: ++this.#seq };
	}
	#open(id: string, name: string, place: Place) {
		const opened = ++this.#seq;
		const v: Visit = {
			id,
			name,
			...place,
			opened,
			kind: "other",
			speed: null,
			added: false,
			removed: false,
			order: this.#kernel + opened / 2 ** 32,
		};
		this.#visits.push(v);
		return v;
	}
	edge(e: UsbEdge): void {
		const end = usbEndpoint(e.devpath);
		if (
			!end ||
			!e.devnum ||
			!e.product ||
			(e.busnum !== undefined && !end.name.startsWith(`${e.busnum}-`))
		)
			return;
		const { name, host, port } = end;
		const id = `${end.connectionHost}/${name}/${e.devnum}/${e.product}`;
		const same = this.#visits.filter((v) => v.id === id);
		if (
			e.seqnum !== undefined &&
			same.some((v) => v.addSeq === e.seqnum || v.removeSeq === e.seqnum)
		)
			return;
		const hub = e.type?.startsWith("9/");
		const endpoint = this.#ports.get(name);
		const root =
			endpoint?.hostIdentity === host
				? endpoint.endpoint?.split(":").at(-2)
				: null;
		const side = hub
			? e.type?.endsWith("/3")
				? "usb3"
				: "usb2"
			: (e.side ?? (root === "usb2" || root === "usb3" ? root : null));
		const open = () => this.#open(id, name, { host, port, side });
		this.#kernel = Math.max(this.#kernel, e.seqnum ?? 0);
		// Per-path delivery is FIFO. A walk may have seen multiple uses of the same number.
		let v: Visit;
		if (e.action === "add") {
			// A device can appear in sysfs just before its add gets SEQNUM.
			// Keep a current, open observation eligible. For older visits use
			// the kernel window, not when the monitor delivered the event.
			for (const prior of same) {
				if (prior.removed) continue;
				if (!prior.remove && prior.opened >= this.#listeningSince) break;
				const afterScan =
					e.seqnum !== undefined && prior.seenThrough !== undefined
						? e.seqnum > prior.seenThrough
						: prior.remove && prior.opened < this.#listeningSince;
				if (!afterScan) break;
				prior.removed = true;
			}
			const last = same.at(-1);
			if (last?.added && !last.removed && !last.remove) return;
			v = same.find((r) => !r.added && !r.removed) ?? open();
			v.added = true;
			if (e.seqnum !== undefined) v.addSeq = e.seqnum;
			v.order = e.seqnum ?? v.order;
			v.add ??= this.#stamp();
		} else {
			const waiting = same.find((r) => !r.removed);
			if (!waiting && same.length) return;
			v = waiting ?? open();
			v.removed = true;
			if (e.seqnum !== undefined) v.removeSeq = e.seqnum;
			v.remove ??= this.#stamp();
		}
		v.side ??= side;
		if (hub) v.kind = "hub";
		else if (/:0e[\da-f]{4}:/i.test(e.interfaces ?? "")) v.kind = "capture";
		this.#compact();
	}
	reconcile(tree: UsbTree, start: number) {
		if (tree.status !== "ok") return;
		this.#ports = new Map(tree.eventPorts);
		const unread = new Set(tree.unread);
		const seen = new Set<string>();
		const arrivals: Visit[] = [];
		const visit = (n: UsbTreeNode) => {
			n.children.forEach(visit);
			if (!n.portPath || n.presence !== "present") return;
			const name = n.kernelName;
			if (!n.devnum || !n.productId || !n.vendorId) {
				unread.add(name);
				return;
			}
			const host = n.hostIdentity ?? n.controller ?? `bus${name.split("-")[0]}`;
			const id = `${n.connectionHost ?? host}/${name}/${n.devnum}/${n.vendorId}:${n.productId}`;
			const side =
				n.speedMbps === null
					? (n.port.side ??
						(n.rootSpeedClass === "unknown"
							? null
							: n.rootSpeedClass === "usb3"
								? "usb3"
								: "usb2"))
					: n.speedMbps >= 5000
						? "usb3"
						: "usb2";
			const same = this.#visits.filter((r) => r.id === id);
			let v = same.at(-1);
			// Number reuse during a walk makes its sample ambiguous. Wait for a clean measurement, never for the events.
			if (v && same.some((r) => r !== v && r.remove && r.remove.seq > start)) {
				seen.add(id);
				return;
			}
			// A removal already emitted before enumeration rules out that
			// incarnation even when its notification arrived during the walk.
			const goneBeforeRead =
				v?.removeSeq !== undefined &&
				tree.uevent &&
				v.removeSeq <= tree.uevent.start;
			if (!v || (v.remove && (v.remove.seq <= start || goneBeforeRead))) {
				v = this.#open(id, name, { host, port: n.portPath, side });
				if (tree.uevent) v.seenThrough = tree.uevent.end;
				if (this.#seeded) arrivals.push(v);
			}
			seen.add(id);
			if (n.kind !== "other") v.kind = n.kind;
			v.side ??= side;
			v.speed ??= n.speedMbps;
		};
		tree.roots.forEach(visit);
		// An older walk cannot close a connection first learned during that walk.
		for (const v of this.#visits)
			if (
				!v.remove &&
				v.opened <= start &&
				!seen.has(v.id) &&
				!unread.has(v.name)
			)
				v.remove = this.#stamp();
		for (const v of arrivals) v.add = this.#stamp();
		this.#seeded = true;
		this.#compact();
	}
	#compact() {
		if (this.#visits.length <= KEEP) return;
		// Opening order matters for matching late events, but a long-lived
		// connection can be the most recent departure. Sort only the finish marks.
		const finished = this.#visits.flatMap((v) =>
			v.remove ? [v.remove.seq] : [],
		);
		const cutoff =
			finished.length > KEEP ? finished.sort((a, b) => b - a)[KEEP] : undefined;
		if (cutoff !== undefined)
			this.#visits = this.#visits.filter((v) => {
				if (!v.remove || v.remove.seq > cutoff) return true;
				for (const f of facts(v))
					combine(
						this.#folded,
						JSON.stringify([f.host, f.side, f.port, f.reason, f.kind]),
						f,
					);
				return false;
			});
		// Even a stalled reader cannot retain more unmatched paths than the wire tree allows.
		if (this.#visits.length > 512) {
			let overflow = this.#visits.filter((v) => !v.remove).length - 512;
			if (overflow > 0)
				this.#visits = this.#visits.filter((v) => v.remove || overflow-- <= 0);
		}
		if (this.#folded.size > USB_HISTORY_LIMIT)
			this.#folded = new Map(
				[...this.#folded]
					.sort((a, b) => b[1].seq - a[1].seq)
					.slice(0, USB_HISTORY_LIMIT),
			);
	}
	#label({ host, side, port }: Place) {
		const key = `${host}:${side ?? "unknown"}:${port}`;
		const mapped = [...this.#ports.values()].find((p) => p.endpoint === key);
		if (mapped && (mapped.paired || mapped.port.scope !== "generic"))
			return mapped;
		const board = this.profile?.ports.find((s) =>
			s.paths.some(
				(p) =>
					p.controller === host &&
					p.port === port &&
					(!p.rootSide || p.rootSide === side),
			),
		);
		if (board)
			return {
				socketKey: board.id,
				port: {
					basicName: basicName(board.paths[0]),
					nameKey: board.nameKey ?? null,
					side: null,
				},
			};
		return { socketKey: key, port: genericPort(host, port, side) };
	}
	snapshot(): UsbEventsWire {
		const groups = new Map<string, Total>();
		for (const f of [
			...this.#folded.values(),
			...this.#visits.flatMap(facts),
		]) {
			const { socketKey } = this.#label(f);
			combine(groups, JSON.stringify([socketKey, f.reason, f.kind]), f);
		}
		const rows = [...groups.values()]
			.sort((a, b) => b.seq - a.seq)
			.slice(0, USB_HISTORY_LIMIT)
			.map((f) => {
				const {
					socketKey,
					port: { basicName, nameKey, side },
				} = this.#label(f);
				const { kind, reason, at, count } = f;
				return {
					socketKey,
					basicName,
					nameKey,
					side,
					kind,
					reason,
					at,
					count,
					speeds: f.rates.map((r) => r.value),
				};
			});
		return { live: this.live, rows };
	}
}
