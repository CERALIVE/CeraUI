import type { UsbDevicesWire } from "@ceraui/rpc/schemas";
import { logger } from "../../helpers/logger.ts";
import { shouldUseMocks } from "../../mocks/mock-service.ts";
import { broadcastMsgLocal } from "../../rpc/compat.ts";
import { onUsbNetScanCommitted } from "../network/usb-net-scan-state.ts";
import {
	clearUsbDevicesWire,
	deliverUsbDevicesWire,
	getUsbDevicesWire,
	mockUsbDevicesWire,
	projectUsbDevices,
} from "./usb-devices-wire.ts";
import { readUsbTree } from "./usb-tree.ts";

const USB_DEVICE_POLL_INTERVAL_MS = 30_000;
let stopMonitoring: (() => void) | undefined;

async function snapshot(): Promise<UsbDevicesWire> {
	if (!shouldUseMocks())
		return projectUsbDevices(await readUsbTree({ sysfsRoot: "/" }));
	const sysfsRoot = process.env.CERAUI_USB_SYSFS;
	if (!sysfsRoot) return mockUsbDevicesWire();
	return projectUsbDevices(await readUsbTree({ sysfsRoot, profiles: [] }));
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
	type Walk = { pending: boolean; observed: boolean; expired: boolean };
	let active: Walk | undefined;

	async function run(walk: Walk) {
		try {
			const result = await snapshot();
			if (active === walk && !walk.expired) publish(result);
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
		active = { pending: false, observed: false, expired: false };
		void run(active).catch((err) =>
			logger.warn("USB status publication failed", { err }),
		);
	}

	function stop() {
		if (stopMonitoring !== stop) return;
		stopMonitoring = undefined;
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
