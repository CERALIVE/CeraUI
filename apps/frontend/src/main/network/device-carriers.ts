import {
	cleanUsbName,
	type Modem,
	type ModemList,
	type UsbDeviceWireNode,
} from "@ceraui/rpc/schemas";

import { modemCarrier } from "$lib/helpers/link-names";

/** Join full paths, never display labels. Count both sides before reading any name. */
export function deviceCarriers(
	nodes: readonly UsbDeviceWireNode[],
	modems: ModemList | undefined,
): Map<string, string> {
	const devices = new Map<string, string | null>();
	for (const { key, path, kind, presence } of nodes) {
		if (presence !== "present" || kind !== "modem" || !path?.trim()) continue;
		devices.set(path, devices.has(path) ? null : key);
	}
	const rows = new Map<string, Modem | null>();
	for (const modem of Object.values(modems ?? {})) {
		const path = modem.stable_key;
		if (!modem.ifname?.trim() || !path || !devices.get(path)) continue;
		rows.set(path, rows.has(path) ? null : modem);
	}
	const carriers = new Map<string, string>();
	for (const [path, key] of devices) {
		const modem = rows.get(path);
		if (!key || !modem || modem.no_sim) continue;
		const name = cleanUsbName(modemCarrier(modem) ?? "");
		if (name) carriers.set(key, name);
	}
	return carriers;
}
