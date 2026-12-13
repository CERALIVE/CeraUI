/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2024-2025 CeraLive project

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

import { getConfig, saveConfig } from "../config.ts";
import type { NetdevWitness } from "./netdev-lifetime.ts";
import type { UsbNetDevice } from "./usb-net-classifier.ts";
import type {
	RouterCellularMarker,
	UsbNetMarkerSets,
} from "./usb-net-observation.ts";
import {
	type RouterCellularScanDeps,
	refreshUsbNetMarkers as refreshScan,
	scanUsbNetMarkers as scanMarkers,
} from "./usb-net-scan-state.ts";
import {
	defaultListDir,
	defaultReadAttr,
	defaultReadLinkName,
	defaultReadLinkResult,
	defaultResolveLink,
	type NetdevBus,
	readNetdevBus as readNetdevBusFromSysfs,
	readUsbNetDevice as readUsbNetDeviceFromSysfs,
} from "./usb-net-sysfs.ts";

export type {
	RouterCellularMarker,
	UsbModemNetMarker,
	UsbNetMarkerSets,
	UsbPhysicalDescriptor,
} from "./usb-net-observation.ts";
export {
	getIdentityDeadlineAt,
	getModemNetMarker,
	getRouterCellularMarker,
	getRouterCellularMarkers,
	getUsbPhysicalDescriptor,
	IDENTITY_READINESS_DEADLINE_MS,
	identityDeadlineExpired,
	invalidateUsbNetReading,
	notePublishedNetifSnapshot,
	onUsbNetReadingInvalidated,
	onUsbNetScanCommitted,
	type RouterCellularScanDeps,
	resetUsbNetMarkers,
	usbNetScanCovers,
} from "./usb-net-scan-state.ts";
export type { LinkRead, NetdevBus } from "./usb-net-sysfs.ts";

export const defaultRouterCellularScanDeps: RouterCellularScanDeps = {
	sharedSerials: {
		load: () => getConfig().usb_serial_shared ?? [],
		save: (hashes) => {
			getConfig().usb_serial_shared = hashes;
			saveConfig();
		},
	},
	sysfsRoot: "/",
	udevDataRoot: "/run/udev/data",
	listDir: defaultListDir,
	readAttr: defaultReadAttr,
	resolveLink: defaultResolveLink,
	readLinkName: defaultReadLinkName,
	readLinkResult: defaultReadLinkResult,
};

/** Parse a sysfs hex-byte attribute (`"0a"`, `"ff"`); `undefined` when unusable. */
export function readUsbNetDevice(
	ifname: string,
	deps: RouterCellularScanDeps = defaultRouterCellularScanDeps,
): Promise<(UsbNetDevice & { usbParent: string }) | undefined> {
	return readUsbNetDeviceFromSysfs(ifname, deps);
}

export function readNetdevBus(
	ifname: string,
	deps: RouterCellularScanDeps = defaultRouterCellularScanDeps,
): Promise<NetdevBus> {
	return readNetdevBusFromSysfs(ifname, deps);
}

export function scanUsbNetMarkers(
	ifnames: readonly string[],
	deps: RouterCellularScanDeps = defaultRouterCellularScanDeps,
	reads?: Map<string, { epoch: number; witness: NetdevWitness }>,
): Promise<UsbNetMarkerSets> {
	return scanMarkers(ifnames, deps, reads);
}

/** The router-mode cellular half of {@link scanUsbNetMarkers}. */
export async function scanRouterCellular(
	ifnames: readonly string[],
	deps: RouterCellularScanDeps = defaultRouterCellularScanDeps,
): Promise<Map<string, RouterCellularMarker>> {
	return (await scanUsbNetMarkers(ifnames, deps)).routerCellular;
}

export function refreshUsbNetMarkers(
	ifnames: readonly string[],
	deps: RouterCellularScanDeps = defaultRouterCellularScanDeps,
	options: {
		readonly joinInFlight?: boolean;
		readonly resample?: boolean;
	} = {},
): Promise<boolean> {
	return refreshScan(ifnames, deps, options);
}
