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

import {
	canonicalModemIdPath,
	deriveModemStableKey,
} from "@ceraui/rpc/schemas";

import { logger } from "../../helpers/logger.ts";
import { mintLinkId, usableUsbSerial } from "../modems/physical-identity.ts";
import {
	classifyUsbNetDevice,
	modelLabel,
	type UsbNetClass,
	type UsbNetClassification,
	type UsbNetDevice,
	unitDiscriminator,
	vendorLabel,
	vidPidOf,
} from "./usb-net-classifier.ts";
import { readUsbNetDevice, type UsbNetSysfsDeps } from "./usb-net-sysfs.ts";

/**
 * Internal classification of a router-mode cellular dongle. The `netif` wire
 * projection selects its public metadata and excludes the serial.
 */
export type RouterCellularMarker = {
	vendor: string;
	model: string;
	/** Lowercase `xxxx:xxxx` — the SKU discriminator, shown to the operator. */
	vid_pid: string;
	kind: "router-cellular";
	/**
	 * Another classified router-cellular device on this host reports the SAME
	 * `vid_pid`. Same model ⇒ same factory LAN subnet and same factory DHCP
	 * offer, so the two hand the host colliding addresses — proven on this bench
	 * by two physically distinct Huawei HiLink units both leasing 192.168.8.100.
	 * This is a MEASURED fact about the devices present, never a guess about the
	 * model, so it is `false` for a lone dongle.
	 */
	duplicate_model: boolean;
	/**
	 * The device's own serial, retained internally only while `duplicate_model`
	 * is true. A device that publishes none simply has no entry here.
	 * `applyRouterCellularProjection` never sends this serial to UI clients.
	 */
	serial?: string;
};

/**
 * The subset of a ModemManager-manageable USB device that reaches the wire.
 *
 * This is the SAME device the Cellular section already owns — the classifier
 * answered `mm-managed`, i.e. the device carries a recognized MBIM/QMI/AT
 * control port. The marker exists so the Ethernet section can recognise a net
 * interface as that modem's own data function instead of rendering it as an
 * unexplained second adapter for one physical device.
 */
export type UsbModemNetMarker = {
	vendor: string;
	model: string;
	/** Lowercase `xxxx:xxxx` — the SKU discriminator, shown to the operator. */
	vid_pid: string;
	kind: "modem-net";
};

/**
 * The physical facts this sweep read about a USB network device, for the ONE
 * identity resolver (`modems/physical-identity.ts`).
 *
 * It is produced for EVERY classified USB net device — router-cellular AND
 * mm-managed alike — because the same physical stick answers to different
 * adapters in its two USB compositions, and an identity that only covered one of
 * them would break at exactly the moment it is needed. Nothing here reaches the
 * `netif` wire; the two marker types above are unchanged.
 */
export type UsbPhysicalDescriptor = {
	ifname: string;
	vid: string;
	pid: string;
	vendor: string;
	model: string;
	deviceClass: UsbNetClass;
	serial?: string;
	legacyLinkId?: string;
	/** Resolved sysfs USB parent; grouping only, never a stable_key override. */
	usbParent: string;
	idPath?: string;
	hwdbVendor?: string;
	hwdbModel?: string;
};

/** Everything one sysfs sweep produces, each map keyed by interface name. */
export type UsbNetMarkerSets = {
	routerCellular: Map<string, RouterCellularMarker>;
	modemNet: Map<string, UsbModemNetMarker>;
	physical: Map<string, UsbPhysicalDescriptor>;
	duplicateSerialKeys: Set<string>;
};

/**
 * Classify every supplied interface and return the markers its class earns.
 *
 * ONE sweep answers both questions because both read the same descriptors off
 * the same parent USB device: a control-port-less cellular tether is a
 * `router-cellular` dongle, and a device carrying a recognized control port is
 * `mm-managed` — ModemManager's, and therefore the Cellular section's.
 *
 * `duplicate_model` is resolved ACROSS the result set, after every device has
 * been classified — it is a statement about what is plugged into this host right
 * now, so it cannot be decided one interface at a time.
 */
export async function collectUsbNetMarkers(
	ifnames: readonly string[],
	deps: UsbNetSysfsDeps,
	noteRead?: (ifname: string) => void,
): Promise<UsbNetMarkerSets> {
	const found: Array<{ ifname: string; device: UsbNetDevice }> = [];
	const modemNet = new Map<string, UsbModemNetMarker>();
	const physical = new Map<string, UsbPhysicalDescriptor>();

	for (const ifname of ifnames) {
		try {
			noteRead?.(ifname);
			const device = await readUsbNetDevice(ifname, deps);
			if (device === undefined) continue;
			const verdict = classifyUsbNetDevice(device);
			physical.set(ifname, physicalDescriptor(ifname, device, verdict));
			if (verdict.deviceClass === "mm-managed") {
				modemNet.set(ifname, {
					vendor: vendorLabel(device),
					model: modelLabel(device),
					vid_pid: vidPidOf(device),
					kind: "modem-net",
				});
				continue;
			}
			if (verdict.deviceClass !== "router-cellular") continue;
			found.push({ ifname, device });
		} catch (err) {
			// One unreadable interface must never cost the others their markers.
			logger.debug("usb-net scan skipped an interface", {
				ifname,
				err,
			});
		}
	}

	const perSku = new Map<string, number>();
	for (const { device } of found) {
		const sku = vidPidOf(device);
		perSku.set(sku, (perSku.get(sku) ?? 0) + 1);
	}

	const routerCellular = new Map<string, RouterCellularMarker>();
	for (const { ifname, device } of found) {
		const sku = vidPidOf(device);
		const duplicate = (perSku.get(sku) ?? 0) > 1;
		const serial = duplicate ? unitDiscriminator(device) : undefined;
		routerCellular.set(ifname, {
			vendor: vendorLabel(device),
			model: modelLabel(device),
			vid_pid: sku,
			kind: "router-cellular",
			duplicate_model: duplicate,
			...(serial !== undefined ? { serial } : {}),
		});
	}
	const duplicateSerialKeys = noteRead
		? new Set<string>()
		: resolveSharedSerials(physical);
	return { routerCellular, modemNet, physical, duplicateSerialKeys };
}

export function resolveSharedSerials(
	physical: ReadonlyMap<string, UsbPhysicalDescriptor>,
): Set<string> {
	const parentsBySerial = new Map<string, Set<string>>();
	for (const descriptor of physical.values()) {
		const serial = usableUsbSerial(descriptor.serial);
		const parent = deriveModemStableKey(
			canonicalModemIdPath(descriptor.idPath ?? descriptor.usbParent),
		);
		if (serial === undefined || parent === undefined) continue;
		const key = `${descriptor.vid.toLowerCase()}:${serial}`;
		const parents = parentsBySerial.get(key) ?? new Set<string>();
		parents.add(parent);
		parentsBySerial.set(key, parents);
	}
	const duplicateSerialKeys = new Set(
		[...parentsBySerial]
			.filter(([, parents]) => parents.size > 1)
			.map(([key]) => serialDigest(key)),
	);
	for (const descriptor of physical.values()) {
		rejectSharedSerial(descriptor, duplicateSerialKeys);
	}
	return duplicateSerialKeys;
}

function serialDigest(key: string): string {
	return new Bun.CryptoHasher("sha256").update(key).digest("hex");
}

export function rejectSharedSerial(
	descriptor: UsbPhysicalDescriptor,
	hashes: ReadonlySet<string>,
): void {
	const serial = descriptor.serial?.trim();
	if (
		serial === undefined ||
		!hashes.has(serialDigest(`${descriptor.vid.toLowerCase()}:${serial}`))
	)
		return;
	descriptor.legacyLinkId = mintLinkId(
		`usb-serial:${descriptor.vid.toLowerCase()}:${serial}`,
	);
	delete descriptor.serial;
}

/**
 * The identity resolver's view of one device.
 *
 * The serial is carried UNCONDITIONALLY here, unlike the internal classification
 * marker's twin discriminator. An identity anchor is needed by a lone device
 * just as much as by a twin. Neither serial enters the `netif` wire projection.
 */
function physicalDescriptor(
	ifname: string,
	device: UsbNetDevice & { usbParent: string },
	verdict: UsbNetClassification,
): UsbPhysicalDescriptor {
	return {
		ifname,
		vid: device.vendorId,
		pid: device.productId,
		vendor: vendorLabel(device),
		model: modelLabel(device),
		deviceClass: verdict.deviceClass,
		usbParent: device.usbParent,
		...(device.serialNumber !== undefined
			? { serial: device.serialNumber }
			: {}),
		...(device.idPath !== undefined ? { idPath: device.idPath } : {}),
		...(device.databaseVendor !== undefined
			? { hwdbVendor: device.databaseVendor }
			: {}),
		...(device.databaseModel !== undefined
			? { hwdbModel: device.databaseModel }
			: {}),
	};
}

/** The router-mode cellular half of {@link scanUsbNetMarkers}. */
