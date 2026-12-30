import { boardProfiles } from "@ceraui/rpc/boards";
import {
	type UsbDevicesWire,
	type UsbEventsWire,
	usbEventsWireSchema,
} from "@ceraui/rpc/schemas";
import { logger } from "../../helpers/logger.ts";
import { shouldUseMocks } from "../../mocks/mock-service.ts";
import { broadcastMsgLocal } from "../../rpc/compat.ts";
import type { UsbObserver } from "../cellular/udev-monitor.ts";
import { onUsbNetScanCommitted } from "../network/usb-net-scan-state.ts";
import {
	clearUsbDevicesWire,
	deliverUsbDevicesWire,
	getUsbDevicesWire,
	mockUsbDevicesWire,
	projectUsbDevices,
} from "./usb-devices-wire.ts";
import { UsbHistory } from "./usb-history.ts";
import { readUsbTree } from "./usb-tree.ts";

const USB_DEVICE_POLL_INTERVAL_MS = 30_000;
let stopMonitoring: (() => void) | undefined;

let observer: UsbObserver | undefined;
let events: UsbEventsWire | undefined;
export const observeUsb: UsbObserver = (signal) => observer?.(signal);
export function usbHistoryStatus() {
	return events ? { usb_events: events } : {};
}

async function snapshot(history: UsbHistory) {
	const mock = shouldUseMocks();
	const sysfsRoot = mock ? process.env.CERAUI_USB_SYSFS : "/";
	if (!sysfsRoot) return { wire: mockUsbDevicesWire() };
	const tree = await readUsbTree({
		sysfsRoot,
		...(mock
			? { profiles: [] }
			: boardProfiles.length
				? {
						onProfile(profile) {
							history.profile = profile;
						},
					}
				: {}),
	});
	return { tree, wire: projectUsbDevices(tree) };
}

function unavailable(): UsbDevicesWire {
	return {
		status: "unavailable",
		board: getUsbDevicesWire()?.board ?? null,
		nodes: [],
	};
}

function publish(wire: UsbDevicesWire) {
	deliverUsbDevicesWire(wire, (next) => {
		void sendLocal(next).catch((err) =>
			logger.warn("USB status delivery failed", { err }),
		);
	});
}

async function sendLocal(usb_devices: UsbDevicesWire) {
	await broadcastMsgLocal("status", { usb_devices });
}

/** The scan listener must never wait for sysfs or interrupt the other listeners. */
export function startUsbDeviceMonitoring(): () => void {
	if (stopMonitoring) return stopMonitoring;
	type Walk = {
		pending: boolean;
		observed: boolean;
		expired: boolean;
		start: number;
	};
	let active: Walk | undefined;
	const history = new UsbHistory();
	events = history.snapshot();
	function publishHistory() {
		const next = history.snapshot();
		if (JSON.stringify(next) === JSON.stringify(events)) return;
		events = usbEventsWireSchema.parse(next);
		broadcastMsgLocal("status", usbHistoryStatus());
	}

	observer = (signal) => {
		if (signal === "drained") {
			history.retireMatches();
			return;
		}
		if (typeof signal === "boolean") history.live = signal;
		else history.edge(signal);
		try {
			publishHistory();
		} finally {
			if (signal !== false) request();
		}
	};

	async function run(walk: Walk) {
		try {
			const { wire, tree } = await snapshot(history);
			if (active === walk && !walk.expired) {
				publish(wire);
				if (tree && wire.status === "ok") {
					try {
						history.reconcile(tree, walk.start);
						publishHistory();
					} catch (err) {
						logger.warn("USB history publication failed", { err });
					}
				}
			}
		} catch (err) {
			if (active === walk && !walk.expired) {
				logger.warn("USB device walk failed", { err });
				publish(unavailable());
			}
		} finally {
			if (active === walk) {
				active = undefined;
				if (walk.pending) request();
			}
		}
	}

	function request() {
		if (stopMonitoring !== stop) return;
		if (active) {
			active.pending = true;
			return;
		}
		active = {
			pending: false,
			observed: false,
			expired: false,
			start: history.sequence,
		};
		void run(active).catch((err) =>
			logger.warn("USB status publication failed", { err }),
		);
	}

	function stop() {
		if (stopMonitoring !== stop) return;
		stopMonitoring = undefined;
		observer = undefined;
		events = undefined;
		active = undefined;
		clearInterval(timer);
		unsubscribe();
		clearUsbDevicesWire();
	}

	const unsubscribe = onUsbNetScanCommitted(request);
	const timer = setInterval(() => {
		// A tick that starts a walk has not observed it running previously.
		if (active?.observed && !active.expired) {
			active.expired = true;
			publish(unavailable());
		}
		if (active) active.observed = true;
		request();
	}, USB_DEVICE_POLL_INTERVAL_MS);
	stopMonitoring = stop;
	request();
	return stop;
}
