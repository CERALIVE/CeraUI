import { expect, it, spyOn } from "bun:test";
import { UsbHistory } from "./usb-history.ts";
import type { UsbTree, UsbTreeNode } from "./usb-tree.ts";

const host = "fc880000.usb";
function unit(
	name: string,
	devnum: number,
	kind: UsbTreeNode["kind"] = "capture",
	speedMbps: number | null = 480,
	controller = host,
): UsbTreeNode {
	const portPath = name.slice(name.indexOf("-") + 1);
	const side = speedMbps === 5000 ? "usb3" : "usb2";
	const key = `${controller}:${side}:${portPath}`;
	return {
		kernelName: name,
		devnum,
		kind,
		controller,
		key,
		portPath,
		socketKey: key,
		parentKey: null,
		port: {
			scope: "generic",
			basicName: `USB 0-${portPath} (${controller})`,
			side,
			nameKey: null,
		},
		path: null,
		rootSpeedClass: side,
		speedMbps,
		speedClass: side,
		presence: "present",
		product: null,
		productId: kind === "hub" ? "5411" : kind === "modem" ? "14dc" : "0066",
		vendorId: "0bda",
		superspeedCapable: null,
		usbVersion: null,
		deviceClass: null,
		configurationCount: null,
		maxPorts: null,
		drivers: [],
		netNames: [],
		videoNames: [],
		children: [],
	};
}
function event(n: UsbTreeNode, action: "add" | "remove", seqnum: number) {
	const busnum = Number(n.kernelName.split("-")[0]);
	return {
		devpath: `/devices/platform/${n.controller}/usb${busnum}/${n.kernelName}`,
		action,
		busnum,
		devnum: n.devnum,
		seqnum,
		product: `${n.vendorId}:${n.productId}`,
		type:
			n.kind === "hub" ? `9/0/${n.rootSpeedClass === "usb3" ? 3 : 2}` : "0/0/0",
		side: n.port.side,
		interfaces: n.kind === "capture" ? ":0e0100:" : "",
	};
}
const tree = (...roots: UsbTreeNode[]): UsbTree => ({
	status: "ok",
	board: null,
	roots,
});

it("counts physical visits under delayed per-path FIFO, interrupted walks, independent hub halves and reused numbers", () => {
	for (let seed = 1; seed <= 2000; seed++) {
		let state = seed;
		const pick = (max: number) => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return (state >>> 8) % max;
		};
		const log = new UsbHistory();
		log.live = true;
		const active = new Map<string, UsbTreeNode>();
		// Long runs keep one startup occupant while unrelated connections age out.
		const pressure = seed % 40 === 0;
		const camera = unit("5-2", 2);
		if (pressure) active.set(camera.kernelName, camera);
		const waiting = new Map<string, ReturnType<typeof event>[]>();
		let held: (() => void) | undefined;
		const expected = { add: 0, remove: 0 };

		let kernel = 0;
		const start = () => {
			const begin = kernel;
			const mark = log.sequence;
			const snap = tree(...active.values());
			return () =>
				log.reconcile({ ...snap, uevent: { start: begin, end: kernel } }, mark);
		};
		start()();
		const deliver = (name: string) => {
			const next = waiting.get(name)?.shift();
			if (next) {
				log.edge(next);
			}
		};
		let bus = 6;
		for (let i = 1; i <= (pressure ? 720 : 48); i++) {
			const roll = pick(10);
			if (roll < 2) {
				if (held) {
					held();
					held = undefined;
				} else held = start();
				continue;
			}
			if (roll === 2) {
				for (const name of waiting.keys()) deliver(name);
				continue;
			}
			const name =
				["1-1.2", "2-1.2", "1-4", "2-7", `${bus}-1`][pick(5)] ?? "1-4";
			const old = active.get(name);
			const n =
				old ??
				unit(
					name,
					2 + pick(3),
					name.endsWith(".2") || name.endsWith("-1") ? "capture" : "hub",
					name.startsWith("2-") ? 5000 : 480,
				);
			const action = old ? "remove" : "add";
			if (old) active.delete(name);
			else active.set(name, n);
			if (name !== "2-7") expected[action]++;
			const q = waiting.get(name) ?? [];
			kernel = i;
			q.push(event(n, action, i));
			waiting.set(name, q);
			if (roll < 7) deliver(name);
			if (old && name === `${bus}-1` && pick(2)) bus++;
		}
		held?.();
		if (pressure) log.live = false;
		for (const [name, q] of waiting) while (q.length) deliver(name);
		start()();
		if (pressure) {
			expect(log.retainedCounts.folded).toBeGreaterThan(0);
			log.retireMatches();
			log.live = true;
			const stale = start();
			kernel = 721;
			active.delete(camera.kernelName);
			expected.remove++;
			if (pick(2)) {
				log.edge(event(camera, "remove", 721));
				stale();
			} else {
				start()();
				log.edge(event(camera, "remove", 721));
			}
		}
		start()();

		if (seed % 5 === 0) {
			// A scan sees a visit after the old child has drained. Reuse every
			// identity field for a second visit with both live events observed.
			log.live = false;
			log.retireMatches();
			kernel = 799;
			const n = unit("4-6", 2 + pick(3));
			active.set(n.kernelName, n);
			expected.add++;
			start()();
			const departure = pick(3);
			kernel = 800;
			active.delete(n.kernelName);
			expected.remove++;
			if (departure === 0) start()();
			log.live = true;
			start()();
			if (departure === 2) log.edge(event(n, "remove", 800));
			kernel = 801;
			active.set(n.kernelName, n);
			expected.add++;
			if (pick(2)) start()();
			const add = event(n, "add", 801);
			const late = pick(2);
			if (!late) log.edge(add);
			kernel = 802;
			active.delete(n.kernelName);
			expected.remove++;
			if (pick(2)) start()();
			if (late) log.edge(add);
			log.edge(event(n, "remove", 802));
			start()();
		}
		const actual = { add: 0, remove: 0 };
		for (const row of log.snapshot().rows) actual[row.reason] += row.count;
		expect({ seed, ...actual }).toEqual({ seed, ...expected });
	}
});

const scan = (h: UsbHistory, ...nodes: UsbTreeNode[]) =>
	h.reconcile(tree(...nodes), h.sequence);
it("repairs a swap or identical replug before late notifications without blaming the next occupant", () => {
	for (const kind of ["modem", "capture"] as const) {
		const h = new UsbHistory();
		h.live = true;
		scan(h);
		const old = unit("6-1", 36, "modem"),
			next = unit("6-1", 37, kind, kind === "capture" ? 5000 : 480);
		scan(h, old);
		h.live = false;
		h.live = true;
		scan(h, next);
		const rows = h.snapshot().rows;
		expect(rows.filter((r) => r.reason === "remove")).toMatchObject([
			{ kind: "modem", count: 1, speeds: [480] },
		]);
		expect(
			rows.filter((r) => r.reason === "add").reduce((s, r) => s + r.count, 0),
		).toBe(2);
		h.edge(event(old, "remove", 2));
		h.edge(event(next, "add", 3));
		scan(h, next);
		expect(h.snapshot()).toEqual({ live: true, rows });
	}
});
it("enriches a completed short visit when the held walk measured that exact connection", () => {
	const h = new UsbHistory();
	const n = unit("1-4", 2);
	const mark = h.sequence;
	h.edge({ ...event(n, "add", 1), interfaces: "" });
	h.edge({ ...event(n, "remove", 2), interfaces: "" });
	h.reconcile(tree(n), mark);
	expect(h.snapshot().rows).toMatchObject([
		{ reason: "remove", kind: "capture", speeds: [480] },
		{ reason: "add", kind: "capture", speeds: [480] },
	]);
});
it("keeps an unreadable listed occupant; a delayed visit after two scans is not another visit", () => {
	const h = new UsbHistory(),
		n = unit("6-1.2", 2);
	scan(h);
	scan(h, n);
	h.reconcile({ ...tree(), unread: new Set([n.kernelName]) }, h.sequence);
	scan(h, { ...n, devnum: null });
	scan(h, n);
	expect(h.snapshot().rows).toMatchObject([{ reason: "add", count: 1 }]);
	scan(h);
	const before = h.snapshot();
	h.edge(event(n, "add", 1));
	h.edge(event(n, "remove", 2));
	expect(h.snapshot()).toEqual(before);
});
it("keeps short outlet visits across renumbering, unknown speed and an overtaken empty scan", () => {
	const h = new UsbHistory(),
		first = unit("1-1.2", 2),
		next = unit("3-1.2", 2);
	scan(h);
	const mark = h.sequence;
	h.edge(event(first, "add", 1));
	h.edge(event(first, "remove", 2));
	h.edge(event(next, "add", 3));
	h.reconcile(tree(), mark);
	scan(h, { ...next, speedMbps: null, rootSpeedClass: "unknown" });
	scan(h, next);
	expect(h.snapshot().rows).toMatchObject([
		{ reason: "add", kind: "capture", count: 2, speeds: [480] },
		{ reason: "remove", kind: "capture", count: 1, speeds: [] },
	]);
});
it("counts staggered ROCK hub halves once and preserves independent child and parent losses", () => {
	const h = new UsbHistory(),
		a = unit("6-1", 36, "hub"),
		b = unit("8-1", 2, "hub", 5000, "fcd00000.usb");
	const children = [1, 2, 3, 4].map((i) =>
		unit(`6-1.${i}`, 36 + i, i < 3 ? "other" : "hub"),
	);
	scan(h);
	scan(h, b);
	expect(h.snapshot().rows).toEqual([]);
	scan(h, a, b, ...children);
	scan(h, a, ...children);
	// ROCK uptime and SEQNUM; DEVNUM was not collected, so the fixture supplies it.
	const clock = spyOn(Date, "now");
	try {
		for (const [index, at, seq] of [
			[0, 552601162, 44835],
			[1, 552601255, 44852],
			[2, 552601261, 44856],
			[3, 552601268, 44860],
		] as const) {
			const child = children[index];
			if (!child) throw new Error("missing outlet");
			clock.mockReturnValue(at);
			h.edge(event(child, "remove", seq));
		}
		expect(
			h
				.snapshot()
				.rows.slice(0, 4)
				.map((r) => r.at),
		).toEqual([552601268, 552601261, 552601255, 552601162]);
	} finally {
		clock.mockRestore();
	}
	scan(h, a);
	scan(h);
	expect(h.snapshot().rows.map((r) => [r.reason, r.kind, r.count])).toEqual([
		...["hub", "hub", "hub", "other", "other"].map((k) => ["remove", k, 1]),
		...["hub", "hub", "other", "other", "hub"].map((k) => ["add", k, 1]),
	]);
});
it("keeps exact counts and rates through 1025 edges without a walk, including another outlet", () => {
	const h = new UsbHistory();
	scan(h);
	const n = unit("1-1", 2);
	h.edge(event(n, "add", 1));
	scan(h, n);
	for (let i = 2; i <= 1026; i++)
		h.edge(
			event(
				{ ...n, devnum: 2 + (Math.floor((i - 1) / 2) % 126) },
				i % 2 ? "add" : "remove",
				i,
			),
		);
	expect(h.snapshot().rows).toMatchObject([
		{ reason: "remove", count: 513, speeds: [480] },
		{ reason: "add", count: 513, speeds: [480] },
	]);
	h.edge(event(unit("6-2", 3), "remove", 1027));
	expect(
		h.snapshot().rows.map((r) => [r.basicName, r.reason, r.count]),
	).toEqual([
		["USB 0-2 (fc880000.usb)", "remove", 1],
		["USB 0-1 (fc880000.usb)", "remove", 513],
		["USB 0-1 (fc880000.usb)", "add", 513],
	]);
	expect(h.retainedCounts.records).toBe(200);
});
it("bounds unmatched names even if the scan never finishes", () => {
	const h = new UsbHistory();
	for (let i = 1; i <= 1025; i++) h.edge(event(unit(`6-${i}`, 2), "add", i));
	expect(h.snapshot().rows).toHaveLength(100);
	expect(h.retainedCounts.records).toBeLessThanOrEqual(512);
});

it("keeps equal outlet numbers on different sides separate before discovery", () => {
	const h = new UsbHistory();
	let seq = 0;
	for (const n of [unit("1-1.2", 2), unit("2-1.2", 2, "capture", 5000)]) {
		h.edge(event(n, "add", ++seq));
		h.edge(event(n, "remove", ++seq));
	}
	expect(h.snapshot().rows.map((r) => [r.side, r.reason, r.count])).toEqual([
		["usb3", "remove", 1],
		["usb3", "add", 1],
		["usb2", "remove", 1],
		["usb2", "add", 1],
	]);
});
it("does not replay an already closed add or remove with the same kernel sequence", () => {
	const h = new UsbHistory(),
		n = unit("6-1", 2);
	for (let i = 0; i < 2; i++) {
		h.edge(event(n, "add", 31));
		h.edge(event(n, "remove", 32));
	}
	expect(h.snapshot().rows.map((r) => [r.reason, r.count])).toEqual([
		["remove", 1],
		["add", 1],
	]);
});
it("does not give a reused number a measurement from before its return", () => {
	const h = new UsbHistory(),
		old = unit("1-1", 2, "capture", 480),
		next = unit("1-1", 2, "capture", 12);
	h.edge(event(old, "add", 1));
	const start = h.sequence;
	h.edge(event(old, "remove", 2));
	h.edge(event(next, "add", 3));
	h.reconcile(tree(old), start);
	scan(h, next);
	expect(h.snapshot().rows[0]).toMatchObject({
		reason: "add",
		count: 2,
		speeds: [12],
	});
	expect(h.snapshot().rows[1]).toMatchObject({
		reason: "remove",
		count: 1,
		speeds: [],
	});
});
it("orders measured speeds by kernel sequence across delayed companion events", () => {
	const h = new UsbHistory(),
		fast = unit("2-7", 2, "capture", 5000),
		slow = unit("1-4", 2);
	const mapping = new Map(
		[fast, slow].map((n) => [
			n.kernelName,
			{ endpoint: n.key, paired: true, port: slow.port, socketKey: "paired" },
		]),
	);
	scan(h);
	scan(h, fast);
	scan(h, slow);
	h.edge(event(slow, "add", 6));
	h.edge(event(fast, "add", 4));
	h.edge(event(fast, "remove", 5));
	h.reconcile({ ...tree(slow), eventPorts: mapping }, h.sequence);
	expect(h.snapshot().rows).toMatchObject([
		{ reason: "add", kind: "capture", speeds: [480, 5000], count: 2 },
		{ reason: "remove", speeds: [5000], count: 1 },
	]);
});

it("keeps the first removal on a vanished bus and a different controller's later plug independent", () => {
	const h = new UsbHistory();
	h.live = true;
	const old = unit("6-1", 2),
		next = unit("6-1", 2, "modem", 480, "fc400000.usb");
	h.edge(event(old, "remove", 1));
	expect(h.snapshot().rows).toMatchObject([
		{ reason: "remove", kind: "capture", count: 1, speeds: [] },
	]);
	scan(h);
	scan(h, next);
	expect(h.snapshot().rows).toMatchObject([
		{ reason: "add", kind: "modem", count: 1, speeds: [480] },
		{ reason: "remove", kind: "capture", count: 1, speeds: [] },
	]);
});
it("swaps controller bus numbers during a walk without closing either return", () => {
	const h = new UsbHistory(),
		old = unit("2-7", 3, "capture", 5000),
		other = unit("1-4", 2, "other"),
		fast = unit("1-7", 2, "capture", 5000),
		slow = unit("2-4", 3, "other");
	scan(h, old, other);
	const mark = h.sequence;
	h.edge(event(old, "remove", 1));
	h.edge(event(other, "remove", 2));
	h.edge(event(fast, "add", 3));
	h.edge(event(slow, "add", 4));
	h.reconcile(tree(old, other), mark);
	scan(h, fast, slow);
	expect(h.snapshot().rows.map((r) => [r.reason, r.kind, r.speeds])).toEqual([
		["add", "other", [480]],
		["add", "capture", [5000]],
		["remove", "other", [480]],
		["remove", "capture", [5000]],
	]);
});
it("records a repair during an outage with no speed and enriches it after the root recovers", () => {
	const h = new UsbHistory(),
		n = unit("3-1", 2);
	h.live = true;
	scan(h);
	h.live = false;
	scan(h, {
		...n,
		speedMbps: null,
		rootSpeedClass: "unknown",
		port: { ...n.port, side: null },
	});
	expect(h.snapshot()).toMatchObject({
		live: false,
		rows: [{ reason: "add", count: 1, speeds: [] }],
	});
	h.live = true;
	scan(h, n);
	expect(h.snapshot().rows).toMatchObject([
		{ reason: "add", count: 1, speeds: [480] },
	]);
});
it("ignores a superspeed hub half arriving and leaving while the USB 2 half stays attached", () => {
	const h = new UsbHistory(),
		a = unit("1-4", 2, "hub"),
		b = unit("2-7", 2, "hub", 5000);
	scan(h, a);
	h.edge(event(b, "add", 1));
	scan(h, a, b);
	h.edge(event(b, "remove", 2));
	scan(h, a);
	expect(h.snapshot().rows).toEqual([]);
});
it("keeps 513 vacant topology replacements from displacing live history", () => {
	const h = new UsbHistory(),
		n = unit("1-1", 2);
	scan(h, n);
	for (let i = 1; i <= 513; i++)
		h.reconcile(
			{
				...tree(n),
				eventPorts: new Map([
					[`${i}-4`, { socketKey: "pair", port: n.port }],
					[`${i + 1}-7`, { socketKey: "pair", port: n.port }],
				]),
			},
			h.sequence,
		);
	expect(h.retainedCounts).toEqual({ records: 1, folded: 0, ports: 2 });
	h.edge(event(n, "remove", 1));
	expect(h.snapshot().rows).toMatchObject([
		{ reason: "remove", kind: "capture", count: 1, speeds: [480] },
	]);
});

for (const sequence of ["late removal", "stale walk"] as const) {
	it(`keeps a startup camera's newest departure after 200 other finishes: ${sequence}`, () => {
		const h = new UsbHistory();
		h.live = true;
		const camera = unit("1-4", 2);
		scan(h, camera);
		for (let i = 0; i < 200; i++) {
			const other = unit("2-7", 2 + (i % 126), "other");
			h.edge(event(other, "add", 2 * i + 1));
			h.edge(event(other, "remove", 2 * i + 2));
		}
		const start = h.sequence;
		if (sequence === "late removal") scan(h);
		h.edge(event(camera, "remove", 401));
		if (sequence === "stale walk") h.reconcile(tree(camera), start);
		scan(h);
		expect(
			h.snapshot().rows.map((r) => [r.kind, r.reason, r.count, r.speeds]),
		).toEqual([
			["capture", "remove", 1, [480]],
			["other", "remove", 200, []],
			["other", "add", 200, []],
		]);
	});
}

for (const phase of [
	"outage walk still running",
	"restart walk still running",
] as const) {
	it(`keeps the new visit when a number is reused with the ${phase}`, () => {
		const h = new UsbHistory();
		const n = unit("1-4", 2);
		h.live = true;
		scan(h);
		h.live = false;
		h.retireMatches();
		const mark = h.sequence;
		const first = { ...tree(n), uevent: { start: 38, end: 40 } };
		if (phase === "restart walk still running") h.reconcile(first, mark);
		h.live = true;
		if (phase === "outage walk still running") {
			h.reconcile(first, mark);
			scan(h);
		}
		const restart = h.sequence;
		h.edge(event(n, "add", 42));
		if (phase === "restart walk still running")
			expect(h.snapshot().rows.some((r) => r.reason === "remove")).toBe(false);
		h.edge(event(n, "remove", 43));
		h.reconcile(tree(), restart);
		scan(h);
		expect(h.snapshot().rows.map((r) => [r.reason, r.count])).toEqual([
			["remove", 2],
			["add", 2],
		]);
	});
}

// Keep the physical order within each stream. The USB device list is read
// somewhere between the kernel sequence samples, not at walk creation.
function* interleave(
	a: readonly string[],
	b: readonly string[],
): Generator<string[]> {
	if (!a.length || !b.length) {
		yield [...a, ...b];
		return;
	}
	for (const rest of interleave(a.slice(1), b)) yield [a[0] ?? "", ...rest];
	for (const rest of interleave(a, b.slice(1))) yield [b[0] ?? "", ...rest];
}

it("counts one continuous attachment at every scan placement around exit, restart and delayed delivery", () => {
	let schedules = 0;
	for (const timeline of interleave(
		["exit", "drain", "restart"],
		["connect", "deliver"],
	)) {
		const at = (step: string) => timeline.indexOf(step);
		// No child can receive new events while down. Only the old child's
		// pre-exit events can still be delivered from its pipe before drain.
		if (
			at("deliver") < at("restart") &&
			(at("deliver") > at("drain") || at("connect") > at("exit"))
		)
			continue;
		for (const steps of interleave(timeline, ["begin", "read", "finish"])) {
			++schedules;
			const h = new UsbHistory();
			h.live = true;
			scan(h);
			const camera = unit("1-4", 2);
			let start = 0,
				mark = 0,
				seq = 41;
			let snapshot = tree();
			for (const step of steps) {
				switch (step) {
					case "exit":
						h.live = false;
						break;
					case "drain":
						h.retireMatches();
						break;
					case "restart":
						h.live = true;
						break;
					case "connect":
						seq = 42;
						break;
					case "deliver":
						h.edge(event(camera, "add", 42));
						break;
					case "begin":
						start = seq;
						mark = h.sequence;
						break;
					case "read":
						snapshot = seq === 42 ? tree(camera) : tree();
						break;
					case "finish":
						h.reconcile({ ...snapshot, uevent: { start, end: seq } }, mark);
						break;
				}
				if (
					step === "deliver" ||
					(step === "finish" &&
						steps.indexOf("deliver") < steps.indexOf("finish"))
				)
					expect(h.snapshot().rows, steps.join(" ")).toMatchObject([
						{ reason: "add", count: 1 },
					]);
			}
			scan(h, camera);
			expect(h.snapshot().rows, steps.join(" ")).toMatchObject([
				{ reason: "add", count: 1, kind: "capture", speeds: [480] },
			]);
		}
	}
	expect(schedules).toBe(336);
});

it("a removal emitted before the walk cannot own a later sample with the same number", () => {
	const h = new UsbHistory(),
		n = unit("1-4", 2);
	scan(h, n);
	const mark = h.sequence;
	h.edge(event(n, "remove", 41));
	h.reconcile(
		{ ...tree({ ...n, speedMbps: 12 }), uevent: { start: 41, end: 42 } },
		mark,
	);
	expect(h.snapshot().rows).toMatchObject([
		{ reason: "add", count: 1, speeds: [12] },
		{ reason: "remove", count: 1, speeds: [480] },
	]);
	h.edge(event(n, "add", 42));
	expect(h.snapshot().rows.map((r) => r.count)).toEqual([1, 1]);
});

it("does not split a continuously visible device when sysfs precedes allocation of its add sequence", () => {
	const h = new UsbHistory();
	h.live = true;
	scan(h);
	h.live = false;
	h.retireMatches();
	const mark = h.sequence;
	h.live = true;
	const camera = unit("1-4", 2);
	h.reconcile({ ...tree(camera), uevent: { start: 41, end: 41 } }, mark);
	h.edge(event(camera, "add", 42));
	h.reconcile({ ...tree(camera), uevent: { start: 42, end: 42 } }, h.sequence);
	expect(h.snapshot().rows).toMatchObject([{ reason: "add", count: 1 }]);
	h.edge(event(camera, "remove", 43));
	scan(h);
	expect(h.snapshot().rows.map((r) => [r.reason, r.count])).toEqual([
		["remove", 1],
		["add", 1],
	]);
});
