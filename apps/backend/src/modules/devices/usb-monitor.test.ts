import { afterEach, expect, it, spyOn } from "bun:test";
import * as mocks from "../../mocks/mock-service.ts";
import * as rpc from "../../rpc/compat.ts";
import {
	constructedTwinDeps,
	constructedTwins,
} from "../../tests/helpers/constructed-usb-twins.ts";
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
				mock ? { sysfsRoot: "/synthetic", profiles: [] } : { sysfsRoot: "/" },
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
