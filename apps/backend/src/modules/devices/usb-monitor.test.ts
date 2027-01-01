import { afterEach, expect, it, spyOn } from "bun:test";
import { usbEventsWireSchema } from "@ceraui/rpc/schemas";
import * as mocks from "../../mocks/mock-service.ts";
import * as rpc from "../../rpc/compat.ts";
import {
	constructedTwinDeps,
	constructedTwins,
} from "../../tests/helpers/constructed-usb-twins.ts";
import { UdevMonitorSupervisor } from "../cellular/udev-monitor.ts";
import { UdevProvisionalCache } from "../cellular/udev-provisional-cache.ts";
import * as scanner from "../network/usb-net-scan-state.ts";
import {
	onUsbNetScanCommitted,
	refreshUsbNetMarkers,
	resetUsbNetMarkers,
} from "../network/usb-net-scan-state.ts";
import {
	getUsbDevicesWire,
	replayAuthenticatedUsbDevices,
} from "./usb-devices-wire.ts";
import { UsbHistory } from "./usb-history.ts";
import * as monitorApi from "./usb-monitor.ts";
import { startUsbDeviceMonitoring } from "./usb-monitor.ts";
import * as usb from "./usb-tree.ts";

const tree = (board: string): usb.UsbTree => ({
	status: "ok",
	board,
	roots: [],
});
const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
const names = constructedTwins.map((device) => device.ifname);
const deps = constructedTwinDeps();
const scan = (ifnames: string[]) => refreshUsbNetMarkers(ifnames, deps);
const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	resetUsbNetMarkers();
});

function monitor(read: typeof usb.readUsbTree, mock = false) {
	resetUsbNetMarkers();
	const previous = process.env.CERAUI_USB_SYSFS;
	process.env.CERAUI_USB_SYSFS = "/synthetic";
	const mode = spyOn(mocks, "shouldUseMocks").mockReturnValue(mock);
	const reader = spyOn(usb, "readUsbTree").mockImplementation(read);
	const send = spyOn(rpc, "broadcastMsgLocal").mockReturnValue("");
	const intervals = spyOn(globalThis, "setInterval");
	cleanups.push(() => {
		mode.mockRestore();
		reader.mockRestore();
		send.mockRestore();
		intervals.mockRestore();
		if (previous === undefined) delete process.env.CERAUI_USB_SYSFS;
		else process.env.CERAUI_USB_SYSFS = previous;
	});
	const stop = startUsbDeviceMonitoring();
	cleanups.push(stop);
	const tick = intervals.mock.calls[0]?.[0];
	if (typeof tick !== "function") throw new Error("missing USB timer");
	return { stop, tick, reader, send, intervals };
}

const identity = {
	busnum: 1,
	devnum: 2,
	product: "0bda:0066",
	side: "usb2",
	type: "0/0/0",
	interfaces: "",
} as const;
const edge = (action: "add" | "remove", port = 1) =>
	monitorApi.observeUsb({
		...identity,
		action,
		devpath: `/devices/platform/fc400000.usb/usb1/1-${port}`,
	});
const history = () =>
	usbEventsWireSchema.parse(monitorApi.usbHistoryStatus().usb_events);
function device(
	kind: usb.UsbDeviceKind,
	speedMbps: number | null = 480,
	port = 1,
): usb.UsbTreeNode {
	const socketKey = `fc400000.usb:${port}`;
	return {
		kernelName: `1-${port}`,
		devnum: 2,
		portPath: String(port),
		socketKey,
		key: socketKey,
		parentKey: null,
		controller: "fc400000.usb",
		port: {
			scope: "generic",
			basicName: `USB 0-${port} (fc400000.usb)`,
			side: null,
			nameKey: null,
		},
		path: null,
		rootSpeedClass: "usb2",
		kind,
		speedMbps,
		speedClass: speedMbps === null ? "unknown" : "usb2",
		presence: "present",
		product: null,
		productId: "0066",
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
const snapshot = (...roots: usb.UsbTreeNode[]): usb.UsbTree => ({
	...tree("synthetic"),
	roots,
});
const groups = () => history().rows.map((r) => [r.reason, r.kind, r.count]);

for (const first of ["add", "remove"] as const) {
	it(`records both edges starting with ${first} before the first walk`, async () => {
		const held = Promise.withResolvers<usb.UsbTree>();
		const { reader, send } = monitor(() => held.promise);
		const second = first === "add" ? "remove" : "add";
		edge(first);
		edge(first);
		edge(second);
		expect(groups()).toEqual([
			[second, "other", 1],
			[first, "other", 1],
		]);
		expect(send.mock.calls.at(-1)?.[1]).toEqual({ usb_events: history() });
		reader.mockResolvedValue(
			first === "remove" ? snapshot(device("modem")) : snapshot(),
		);
		// The walk crossed an occupant change; its two devnum reads disagree.
		held.resolve(snapshot({ ...device("capture"), devnum: null }));
		await drain();
		expect(reader.mock.calls).toHaveLength(2);
		expect(groups()).toEqual([
			[second, second === "add" ? "modem" : "other", 1],
			[first, "other", 1],
		]);
	});
}

it("counts quick returns on an unchanged tree and identifies only the current attachment", async () => {
	const { reader, send } = monitor(async () => snapshot(device("modem")));
	await drain();
	expect(history()).toEqual({ live: false, rows: [] });
	monitorApi.observeUsb(true);
	await drain();
	for (let i = 0; i < 10; i++) {
		edge("remove");
		edge("add");
		await drain();
	}
	expect(groups()).toEqual([
		["add", "modem", 10],
		["remove", "modem", 10],
	]);
	expect(
		send.mock.calls.filter(([, msg]) => Object.hasOwn(msg, "usb_devices")),
	).toHaveLength(1);
	reader.mockResolvedValue(snapshot(device("other")));
	edge("remove");
	edge("add");
	await drain();
	expect(groups()[0]).toEqual(["add", "other", 1]);
	reader.mockResolvedValue(snapshot(device("capture")));
	monitorApi.observeUsb(false);
	expect(history().live).toBe(false);
	monitorApi.observeUsb(true);
	await drain();
	expect(history().live).toBe(true);
	edge("remove");
	expect(groups()).toEqual([
		["remove", "capture", 1],
		["add", "capture", 1],
		["remove", "modem", 11],
		["add", "modem", 10],
	]);
});

it("a stale walk repairs only untouched sockets; restart by itself adds no rows", async () => {
	const { reader, tick } = monitor(async () =>
		snapshot(device("modem"), device("wifi", 480, 2)),
	);
	await drain();
	const held = Promise.withResolvers<usb.UsbTree>();
	const later = Promise.withResolvers<usb.UsbTree>();
	reader
		.mockReturnValueOnce(held.promise)
		.mockReturnValueOnce(later.promise)
		.mockResolvedValue(snapshot());
	tick();
	edge("remove");
	held.resolve(snapshot(device("modem")));
	await drain();
	expect(groups()).toEqual([
		["remove", "wifi", 1],
		["remove", "modem", 1],
	]);
	later.resolve(snapshot());
	await drain();
	monitorApi.observeUsb(true);
	await drain();
	monitorApi.observeUsb(false);
	monitorApi.observeUsb(true);
	await drain();
	expect(groups()).toEqual([
		["remove", "wifi", 1],
		["remove", "modem", 1],
	]);
});

it("a repeat provisional plug does not evict a different group", () => {
	monitor(async () => snapshot());
	edge("add");
	edge("remove");
	for (let i = 2; i <= 99; i++) edge("remove", i);
	edge("add");
	expect(history().rows).toHaveLength(100);
	expect(groups()[0]).toEqual(["add", "other", 2]);
});

it("retires both path and socket state on eviction without forgetting a live device", () => {
	const log = new UsbHistory();
	const live = device("wifi", 480, 251);
	const removed = Array.from({ length: 250 }, (_, i) =>
		device("modem", 480, i + 1),
	);
	log.reconcile(snapshot(live, ...removed), log.sequence);
	const remove = (port: number) =>
		log.edge({
			...identity,
			action: "remove",
			devpath: `/devices/platform/fc400000.usb/usb1/1-${port}`,
		});
	for (let port = 1; port <= 250; port++) remove(port);
	expect(log.retainedCounts).toEqual({ records: 201, folded: 50, ports: 0 });
	// Recent departures still match duplicates. Folded totals no longer
	// identify a connection. The live WiFi device still has its own kind.
	remove(249);
	expect(log.snapshot().rows[0]?.basicName).toBe("USB 0-250 (fc400000.usb)");
	remove(1);
	expect(log.snapshot().rows[0]).toMatchObject({
		socketKey: "fc400000.usb:usb2:1",
		kind: "other",
	});
	remove(251);
	expect(log.snapshot().rows[0]).toMatchObject({
		kind: "wifi",
		reason: "remove",
	});
	expect(log.retainedCounts).toEqual({ records: 200, folded: 52, ports: 0 });
	log.reconcile(snapshot(), log.sequence);
	expect(log.retainedCounts).toEqual({ records: 200, folded: 52, ports: 0 });
});

it("replaces vacant topology and drops obsolete bus aliases for the same socket", () => {
	const log = new UsbHistory();
	const first = device("hub");
	const location = { socketKey: first.socketKey, port: first.port };
	for (let bus = 1; bus <= 5; bus++) {
		const name = `${bus}-1`;
		log.reconcile(
			{ ...snapshot(), eventPorts: new Map([[name, location]]) },
			log.sequence,
		);
		const devpath = `/devices/platform/fc400000.usb/usb${bus}/${name}`;
		log.edge({ ...identity, busnum: bus, action: "add", devpath });
		log.edge({ ...identity, busnum: bus, action: "remove", devpath });
	}
	expect(log.retainedCounts).toEqual({ records: 5, folded: 0, ports: 1 });
	expect(log.snapshot().rows.map((row) => row.count)).toEqual([5, 5]);
});

it("does not attribute an edge to a stale bus alias before the next walk", () => {
	const log = new UsbHistory();
	log.reconcile(snapshot(device("modem")), log.sequence);
	const old = "/devices/platform/fc400000.usb/usb1/1-1";
	const next = "/devices/platform/aaaa0000.usb/usb1/1-1";
	log.edge({ ...identity, action: "remove", devpath: old });
	log.edge({ ...identity, action: "add", devpath: next });
	expect(log.snapshot().rows).toMatchObject([
		{ basicName: "USB 0-1 (aaaa0000.usb)", reason: "add", kind: "other" },
		{ basicName: "USB 0-1 (fc400000.usb)", reason: "remove", kind: "modem" },
	]);
});

it("retains only the newest hundred groups, even with equal timestamps", () => {
	monitor(async () => snapshot());
	for (let i = 1; i <= 101; i++) edge("remove", i);
	const { rows } = history();
	expect(rows).toHaveLength(100);
	expect(rows[0]?.basicName).toBe("USB 0-101 (fc400000.usb)");
	expect(rows.at(-1)?.basicName).toBe("USB 0-2 (fc400000.usb)");
});

it("coalesces two changed scans during startup into one later walk", async () => {
	const held = Promise.withResolvers<usb.UsbTree>();
	const { reader, intervals, stop } = monitor(() => held.promise);
	reader.mockResolvedValue(tree("later"));
	expect(startUsbDeviceMonitoring()).toBe(stop);
	expect(intervals.mock.calls.map((c) => c[1])).toEqual([30_000]);
	expect(await scan(names)).toBe(true);
	expect(await scan([])).toBe(true);
	expect(reader.mock.calls).toHaveLength(1);
	held.resolve(tree("first"));
	await drain();
	expect(reader.mock.calls).toHaveLength(2);
	expect(getUsbDevicesWire()?.board).toBe("later");
});

it("expires only the same walk on consecutive ticks, never replays it, then repairs once", async () => {
	const stalled = Promise.withResolvers<usb.UsbTree>();
	const repair = Promise.withResolvers<usb.UsbTree>();
	const { tick, reader, send } = monitor(async () => tree("initial"));
	await drain();
	reader.mockReturnValueOnce(stalled.promise).mockReturnValue(repair.promise);
	tick();
	tick();
	expect(await scan(names)).toBe(true);
	expect(await scan([])).toBe(true);
	expect(getUsbDevicesWire()?.board).toBe("initial");
	expect(getUsbDevicesWire()?.status).toBe("ok");
	tick();
	tick();
	expect(reader.mock.calls).toHaveLength(2);
	const unavailable = {
		usb_devices: {
			status: "unavailable" as const,
			board: "initial",
			nodes: [],
		},
	};
	expect(replayAuthenticatedUsbDevices({})).toEqual(unavailable);
	stalled.resolve(tree("expired"));
	await drain();
	expect(reader.mock.calls).toHaveLength(3);
	expect(send.mock.calls.slice(1)).toEqual([["status", unavailable]]);
	expect(replayAuthenticatedUsbDevices({})).toEqual(unavailable);
	repair.resolve(tree("fresh"));
	await drain();
	expect(send.mock.calls[2]).toEqual([
		"status",
		{ usb_devices: { status: "ok", board: "fresh", nodes: [] } },
	]);
	expect(reader.mock.calls).toHaveLength(3);
	expect(send.mock.calls).toHaveLength(3);
});

it("does not transfer an observation to a walk that starts between ticks", async () => {
	const first = Promise.withResolvers<usb.UsbTree>();
	const next = Promise.withResolvers<usb.UsbTree>();
	const { tick, reader, send } = monitor(() => first.promise);
	reader.mockReturnValueOnce(next.promise).mockResolvedValue(tree("final"));
	tick();
	first.resolve(tree("first"));
	await drain();
	tick();
	expect(getUsbDevicesWire()?.status).toBe("ok");
	next.resolve(tree("next"));
	await drain();
	expect(send.mock.calls.map((c) => c[1])).toEqual(
		["first", "next", "final"].map((board) => ({
			usb_devices: { status: "ok", board, nodes: [] },
		})),
	);
});

for (const mock of [true, false]) {
	for (const sync of [true, false]) {
		it(`isolates a ${sync ? "throw" : "rejection"} from later scan listeners and recovers (mock=${mock})`, async () => {
			const { reader, tick } = monitor(async () => tree("initial"), mock);
			await drain();
			reader.mockImplementationOnce(() => {
				const error = new Error("synthetic read failure");
				if (sync) throw error;
				return Promise.reject(error);
			});
			let siblings = 0;
			cleanups.push(
				onUsbNetScanCommitted(() => {
					siblings++;
				}),
			);
			expect(await scan(names)).toBe(true);
			await drain();
			expect(siblings).toBe(1);
			expect(reader.mock.calls[1]).toEqual([
				mock
					? { sysfsRoot: "/synthetic", profiles: [] }
					: { sysfsRoot: "/", onProfile: expect.any(Function) },
			]);
			expect(getUsbDevicesWire()?.status).toBe("unavailable");
			expect(await scan(names)).toBe(false);
			await drain();
			expect(reader.mock.calls).toHaveLength(2);
			expect(siblings).toBe(1);
			tick();
			await drain();
			expect(getUsbDevicesWire()?.status).toBe("ok");
			expect(reader.mock.calls).toHaveLength(3);
		});
	}
}

it("cleans up the listener, timer, pending request and replay even across restart", async () => {
	const subscribe = scanner.onUsbNetScanCommitted;
	let subscriptions = 0;
	const registration = spyOn(
		scanner,
		"onUsbNetScanCommitted",
	).mockImplementation((listener) => {
		const unsubscribe = subscribe(listener);
		subscriptions++;
		return () => {
			subscriptions--;
			unsubscribe();
		};
	});
	const cleared = spyOn(globalThis, "clearInterval");
	cleanups.push(() => {
		registration.mockRestore();
		cleared.mockRestore();
	});
	const late = Promise.withResolvers<usb.UsbTree>();
	const { tick, reader, stop, send, intervals } = monitor(() => late.promise);
	expect(subscriptions).toBe(1);
	tick();
	stop();
	expect(subscriptions).toBe(0);
	const timer = intervals.mock.results[0]?.value;
	expect(timer).toBeDefined();
	expect(cleared.mock.calls.filter(([id]) => id === timer)).toHaveLength(1);
	tick();
	expect(await scan(names)).toBe(true);
	await drain();
	expect(reader.mock.calls).toHaveLength(1);
	expect(getUsbDevicesWire()).toBeUndefined();
	reader.mockResolvedValue(tree("restarted"));
	const again = startUsbDeviceMonitoring();
	cleanups.push(again);
	stop();
	await drain();
	late.resolve(tree("late"));
	await drain();
	expect(reader.mock.calls).toHaveLength(2);
	expect(getUsbDevicesWire()?.board).toBe("restarted");
	expect(send.mock.calls).toHaveLength(1);
	again();
	expect(subscriptions).toBe(0);
	expect(replayAuthenticatedUsbDevices({})).toEqual({});
});

it("marks the child offline before drain but still matches buffered edges to scan repairs", async () => {
	const { reader, tick } = monitor(async () => snapshot());
	await drain();
	const inventory = Promise.withResolvers<string>();
	const exit = Promise.withResolvers<number>();
	const data = ["add", "remove"]
		.map((action, index) =>
			[
				`ACTION=${action}`,
				"DEVPATH=/devices/platform/fc400000.usb/usb1/1-1",
				"SUBSYSTEM=usb",
				"DEVTYPE=usb_device",
				"BUSNUM=001",
				"DEVNUM=002",
				"PRODUCT=bda/66/4",
				"TYPE=0/0/0",
				`SEQNUM=${30 + index}`,
				"ID_USB_INTERFACES=:0e0100:",
				"ID_PATH_WITH_USB_REVISION=platform-fc400000.usb-usbv2-0:1",
			].join("\n"),
		)
		.join("\n\n");
	const delivered: string[] = [];
	const child = new UdevMonitorSupervisor(
		new UdevProvisionalCache(),
		() => ({
			stdout: (async function* () {
				yield new TextEncoder().encode(data);
			})(),
			exited: exit.promise,
			kill() {
				exit.resolve(0);
			},
		}),
		() => inventory.promise,
		(signal) => {
			if (typeof signal === "object") delivered.push(signal.action);
			monitorApi.observeUsb(signal);
		},
	);
	try {
		child.start();
		await drain();
		expect(history().live).toBe(true);
		reader.mockResolvedValueOnce(snapshot(device("capture")));
		tick();
		await drain();
		tick();
		await drain();
		expect(groups()).toEqual([
			["remove", "capture", 1],
			["add", "capture", 1],
		]);
		exit.resolve(0);
		await drain();
		expect(history().live).toBe(false);
		expect(delivered).toEqual([]);
		inventory.resolve("");
		await drain();
		expect(delivered).toEqual(["add", "remove"]);
		expect(groups()).toEqual([
			["remove", "capture", 1],
			["add", "capture", 1],
		]);
	} finally {
		inventory.resolve("");
		child.stop();
	}
});

it("publishes fresh counts and times for a short live visit after a scan-only outage visit", async () => {
	const { reader, tick } = monitor(async () => snapshot());
	await drain();
	monitorApi.observeUsb(true);
	await drain();
	monitorApi.observeUsb(false);
	monitorApi.observeUsb("drained");
	const clock = spyOn(Date, "now").mockReturnValue(1000);
	try {
		reader.mockResolvedValueOnce(snapshot(device("capture")));
		tick();
		await drain();
		clock.mockReturnValue(2000);
		monitorApi.observeUsb(true);
		await drain();
		const changes = () =>
			history().rows.map((r) => [r.reason, r.kind, r.count, r.at]);
		expect(changes()).toEqual([
			["remove", "capture", 1, 2000],
			["add", "capture", 1, 1000],
		]);
		const camera = {
			...identity,
			devpath: "/devices/platform/fc400000.usb/usb1/1-1",
			interfaces: ":0e0100:",
		};
		clock.mockReturnValue(3000);
		monitorApi.observeUsb({ ...camera, action: "add", seqnum: 501 });
		clock.mockReturnValue(3100);
		monitorApi.observeUsb({ ...camera, action: "remove", seqnum: 502 });
		const expected = [
			["remove", "capture", 2, 3100],
			["add", "capture", 2, 3000],
		];
		expect(changes()).toEqual(expected);
		await drain();
		expect(changes()).toEqual(expected);
	} finally {
		clock.mockRestore();
	}
});

it("does not report a dropout when an outage walk sees a post-restart camera before its add", async () => {
	const { reader, tick } = monitor(async () => snapshot());
	await drain();
	monitorApi.observeUsb(true);
	await drain();
	monitorApi.observeUsb(false);
	monitorApi.observeUsb("drained");
	const held = Promise.withResolvers<usb.UsbTree>();
	const occupied = snapshot(device("capture"));
	reader
		.mockReturnValueOnce(held.promise)
		.mockResolvedValue({ ...occupied, uevent: { start: 43, end: 44 } });
	tick();
	monitorApi.observeUsb(true);
	held.resolve({ ...occupied, uevent: { start: 40, end: 43 } });
	await drain();
	const before = history();
	expect(before.rows).toMatchObject([
		{ reason: "add", kind: "capture", count: 1, speeds: [480] },
	]);
	monitorApi.observeUsb({
		...identity,
		devpath: "/devices/platform/fc400000.usb/usb1/1-1",
		interfaces: ":0e0100:",
		action: "add",
		seqnum: 42,
	});
	expect(history()).toEqual(before);
	await drain();
	expect(history()).toEqual(before);
});
