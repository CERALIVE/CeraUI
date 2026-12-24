import { realpathSync } from "node:fs";
import type { CaptureDevice } from "@ceraui/rpc/schemas";
import { getConfig } from "../config.ts";

/** Not `setup.usb_device_dir`: the packaged `setup.json` sets that to `/dev`. */
const USB_DEVICES = "/sys/bus/usb/devices";
let usbDevices = USB_DEVICES;

/** Test seam: another directory laid out like the kernel's (`null` restores). */
export function setUsbDevicesForTest(directory: string | null): void {
	usbDevices = directory ?? USB_DEVICES;
}

/**
 * The USB port of a listed device by a name that still means that port after a
 * reboot: the address of its USB controller and the ports behind it, for example
 * `fc880000.usb-1`. The engine's `usb:5-1` starts with a bus number, and the kernel
 * hands those out anew at every boot. So it does with `xhci-hcd.9.auto`. None for
 * a device that is not plugged in any more.
 */
export function usbPort(groupId: string | undefined): string | undefined {
	const [, name, ports] = groupId?.match(/^usb:(\d+-([\d.]+))$/) ?? [];
	if (name === undefined) return undefined;
	let path: string[];
	try {
		path = realpathSync(`${usbDevices}/${name}`).split("/");
	} catch {
		return undefined;
	}
	const controller = path
		.slice(0, Math.max(0, path.indexOf(`usb${name.split("-")[0]}`)))
		.filter((directory) => !directory.endsWith(".auto"))
		.at(-1);
	return controller ? `${controller}-${ports}` : undefined;
}

/**
 * The identity a camera has now that was saved as `stableId`, possibly before
 * CeraUI met another camera with the same one (see `tellTwinsApart`).
 */
export function currentStableId(stableId: string): string {
	const port = getConfig().twin_cameras?.[stableId];
	return port === undefined ? stableId : `${stableId}@${port}`;
}

/** The identity of a listed camera; none for one with a twin on an unknown port. */
export function deviceStableId({
	stable_id: id,
	physical_group_id: groupId,
}: CaptureDevice): string | undefined {
	if (!id || getConfig().twin_cameras?.[id] === undefined) return id;
	const port = usbPort(groupId);
	return port && `${id}@${port}`;
}
