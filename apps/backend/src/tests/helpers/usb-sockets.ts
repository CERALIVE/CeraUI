import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setUsbDevicesForTest } from "../../modules/streaming/camera-identity.ts";

/**
 * `/sys/bus/usb/devices` as the kernel lays it out: one link for each USB device,
 * named by bus number and port, to its place under the controller it is behind.
 * `paths` are those places, for example `platform/fc880000.usb/usb5/5-1`. A camera's
 * first interface has a link as well, with its `/dev/video` number below it.
 */
export function usbSockets() {
	const root = mkdtempSync(join(tmpdir(), "usb-sockets-"));
	const links = join(root, "bus/usb/devices");
	setUsbDevicesForTest(links);
	return {
		plug(
			paths: readonly string[],
			numbers: ReadonlyMap<string, string> = new Map(),
		): void {
			for (const directory of ["bus", "devices"])
				rmSync(join(root, directory), { recursive: true, force: true });
			mkdirSync(links, { recursive: true });
			for (const path of new Set(paths)) {
				const place = join(root, "devices", path);
				mkdirSync(place, { recursive: true });
				symlinkSync(place, join(links, basename(place)));
				const number = numbers.get(path);
				if (number === undefined) continue;
				const name = `${basename(place)}:1.0`;
				mkdirSync(join(place, name, "video4linux", number), {
					recursive: true,
				});
				symlinkSync(join(place, name), join(links, name));
			}
		},
		close(): void {
			setUsbDevicesForTest(null);
			rmSync(root, { recursive: true, force: true });
		},
	};
}
