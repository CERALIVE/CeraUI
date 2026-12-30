import { existsSync, readdirSync, realpathSync } from "node:fs";
import type { CaptureDevice } from "@ceraui/rpc/schemas";
import type { RuntimeConfig } from "../../helpers/config-schemas.ts";
import { getConfig } from "../config.ts";

/** Not `setup.usb_device_dir`: the packaged `setup.json` sets that to `/dev`. */
const USB_DEVICES = "/sys/bus/usb/devices";
let usbDevices = USB_DEVICES;

/** The last port read under each of the engine's names, see `deviceStableId`. */
const portsRead = new Map<string, string>();

/** Test seam: another directory laid out like the kernel's (`null` restores). */
export function setUsbDevicesForTest(directory: string | null): void {
	usbDevices = directory ?? USB_DEVICES;
	portsRead.clear();
}

/**
 * The USB port of a listed device by a name that still means that port after a
 * reboot: the address of its USB controller and the ports behind it, for example
 * `fc880000.usb-1`. The engine's `usb:5-1` starts with a bus number, and the kernel
 * hands those out anew at every boot. So it does with `xhci-hcd.9.auto`. None for
 * a device that is not plugged in any more.
 */
export function usbPort(groupId: string | undefined): string | undefined {
	const [key, name, ports] = groupId?.match(/^usb:(\d+-([\d.]+))$/) ?? [];
	if (key === undefined || name === undefined) return undefined;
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
	if (!controller) return undefined;
	const port = `${controller}-${ports}`;
	portsRead.set(key, port);
	return port;
}

/**
 * The USB device that has a `/dev/video` number now, from the kernel, by the name the
 * engine gives it: `usb:5-1`. None for a number that no USB device has.
 */
export function usbDeviceOfNumber(id: string): string | undefined {
	const number = id.slice(id.lastIndexOf("/") + 1);
	let interfaces: string[];
	try {
		interfaces = readdirSync(usbDevices).filter((name) => name.includes(":"));
	} catch {
		return undefined;
	}
	const [device] =
		interfaces
			.find((name) => existsSync(`${usbDevices}/${name}/video4linux/${number}`))
			?.split(":") ?? [];
	return device && `usb:${device}`;
}

/**
 * The USB port of the camera behind a `/dev/video` number. The kernel has a camera
 * before the engine lists it.
 */
export const usbPortOfNumber = (id: string): string | undefined =>
	usbPort(usbDeviceOfNumber(id));

/**
 * Whether the kernel has a listed camera under another number than `id`, or no longer at
 * all. One that the engine has open, or closed a moment ago, has no number, which says
 * nothing against `id`. Nor does an unknown port, or one of the numbers the engine has
 * `listed` there: a USB device can have a second input.
 */
export function hasOtherNumber(
	id: string,
	groupId: string | undefined,
	listed: readonly string[],
): boolean {
	const device = groupId?.match(/^usb:(\d+-[\d.]+)$/)?.[1];
	const number = id.slice(id.lastIndexOf("/") + 1);
	if (device === undefined || !/^video\d+$/.test(number)) return false;
	let names: string[];
	try {
		names = readdirSync(usbDevices);
	} catch {
		return false;
	}
	if (!names.includes(device)) return true;
	const inputs = names
		.filter((name) => name.startsWith(`${device}:`))
		.map((name) => `${usbDevices}/${name}/video4linux`)
		.filter((input) => existsSync(input));
	const has = (input: string, other: string) =>
		existsSync(`${input}/${other.slice(other.lastIndexOf("/") + 1)}`);
	return (
		!inputs.some((input) => has(input, number)) &&
		inputs.some((input) => !listed.some((other) => has(input, other)))
	);
}

/**
 * The identity a camera has now that was saved as `stableId`, possibly before
 * CeraUI met another camera with the same one (see `tellTwinsApart`).
 */
export function currentStableId(stableId: string): string {
	const port = getConfig().twin_cameras?.[stableId];
	return port === undefined ? stableId : `${stableId}@${port}`;
}

/** Whether CeraUI has met two cameras that report the identity behind this one. */
export function hasTwin(stableId: string): boolean {
	return Object.keys(getConfig().twin_cameras ?? {}).some((id) =>
		stableId.startsWith(`${id}@`),
	);
}

/** What the identity says about the camera itself, for one that has its USB port in it. */
export function withoutPort(stableId: string | undefined): string | undefined {
	return stableId?.match(/^(.+)@.+$/)?.[1];
}

/**
 * Whether a camera on air is the one that was lost, also when it is in another USB port
 * now. The port is part of the identity of a camera without a serial, and of one with a
 * twin. The two of a layout are two cameras, and so are two that were ever plugged in at
 * the same time. When CeraUI knows of a twin but not which one it is, nothing tells.
 */
export function isSameCamera(
	lost: string | undefined,
	live: string | undefined,
): boolean {
	if (lost === undefined || live === undefined) return false;
	const [was, now] = [currentStableId(lost), currentStableId(live)];
	if (was === now) return true;
	const camera = withoutPort(was);
	if (camera === undefined || camera !== withoutPort(now)) return false;
	const { source_stable_id, composition, last_seen_devices } = getConfig();
	const chosen = [source_stable_id, composition?.secondary_stable_id].map(
		(id) => id && currentStableId(id),
	);
	if (chosen.includes(was) && chosen.includes(now)) return false;
	const others = (id: string) =>
		last_seen_devices?.find(({ stableId }) => stableId === id)?.pluggedInWith ??
		[];
	if (others(was).includes(now) || others(now).includes(was)) return false;
	return !hasTwin(was) || others(was).length + others(now).length > 0;
}

/**
 * The layout of these settings once this camera is their main one. When it had the second
 * place, the main one from before gets that, as in the engine. Undefined when no identity
 * tells whether it had: another camera can have the number of either by now.
 */
export function layoutWithMain(
	{
		source,
		source_stable_id: main,
		composition,
	}: Pick<RuntimeConfig, "source" | "source_stable_id" | "composition">,
	stableId: string | undefined,
): Pick<RuntimeConfig, "composition"> | undefined {
	if (composition === undefined) return {};
	const second = composition.secondary_stable_id;
	if (!stableId || !second || second.startsWith("unplugged:")) return undefined;
	if (!isSameCamera(second, stableId)) return { composition };
	if (!source || !main) return undefined;
	return {
		composition: {
			...composition,
			secondary_input_id: source,
			secondary_stable_id: main,
		},
	};
}

/**
 * The identity of a listed camera; none for one with a twin on an unknown port. A
 * camera pulled from a stream is still listed for some seconds, on the port it had.
 */
export function deviceStableId({
	stable_id: id,
	physical_group_id: groupId,
}: CaptureDevice): string | undefined {
	if (!id || getConfig().twin_cameras?.[id] === undefined) return id;
	const port = usbPort(groupId) ?? (groupId && portsRead.get(groupId));
	return port && `${id}@${port}`;
}
