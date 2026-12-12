import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { endianness } from "node:os";

import { ID_RE } from "../../helpers/run.ts";

export type CreatedInterface = {
	readonly ifindex: string;
	readonly wdev: string;
};

function field(message: string, name: string): string | undefined {
	return message.match(new RegExp(`\\.${name} = (-?\\d+)\\b`))?.[1];
}

/** Only the NEW_INTERFACE reply to this command can confer cleanup authority. */
export function createdInterfaceReceipt(
	debug: string,
	ifname: string,
): CreatedInterface | undefined {
	const messages = debug.split(/^-- Debug: /m);
	const requests = messages.filter(
		(message) =>
			message.startsWith("Sent Message:") && field(message, "cmd") === "7",
	);
	const request = requests[0];
	if (!request || requests.length !== 1) return undefined;
	const replies = messages.filter(
		(message) =>
			message.startsWith("Received Message:") &&
			field(message, "cmd") === "7" &&
			["type", "seq", "port"].every(
				(name) =>
					field(request, name) !== undefined &&
					field(request, name) === field(message, name),
			),
	);
	const reply = replies[0];
	if (!reply || replies.length !== 1) return undefined;
	const payload = reply.match(/\[PAYLOAD\] (\d+) octets\n([\s\S]*?)^-{5}/m);
	if (!payload?.[2]) return undefined;
	const hex = payload[2]
		.split("\n")
		.map(
			(line) => line.match(/^\s{4}((?:[0-9a-f]{2}(?: |$)){1,16})/i)?.[1] ?? "",
		)
		.join("")
		.replaceAll(" ", "");
	const bytes = Buffer.from(hex, "hex");
	if (bytes.length !== Number(payload[1])) return undefined;
	const little = endianness() === "LE";
	const attributes = new Map<number, Buffer>();
	for (let offset = 0; offset < bytes.length; ) {
		if (offset + 4 > bytes.length) return undefined;
		const size = little
			? bytes.readUInt16LE(offset)
			: bytes.readUInt16BE(offset);
		const kind =
			(little
				? bytes.readUInt16LE(offset + 2)
				: bytes.readUInt16BE(offset + 2)) & 0x3fff;
		if (size < 4 || offset + size > bytes.length) return undefined;
		// Frozen nl80211 UAPI: IFINDEX=3, IFNAME=4, WDEV=153.
		if (kind === 3 || kind === 4 || kind === 153) {
			if (attributes.has(kind)) return undefined;
			attributes.set(kind, bytes.subarray(offset + 4, offset + size));
		}
		offset += (size + 3) & ~3;
		if (offset > bytes.length) return undefined;
	}
	const index = attributes.get(3);
	const name = attributes.get(4);
	const device = attributes.get(153);
	if (
		index?.length !== 4 ||
		device?.length !== 8 ||
		name?.toString() !== `${ifname}\0`
	)
		return undefined;
	const ifindex = little ? index.readUInt32LE() : index.readUInt32BE();
	const wdev = little ? device.readBigUInt64LE() : device.readBigUInt64BE();
	return ifindex > 0 && wdev > 0n
		? { ifindex: String(ifindex), wdev: `0x${wdev.toString(16)}` }
		: undefined;
}

export const wifiInterfaceReaders = {
	pathExists: existsSync,
	readText: (path: string) => readFileSync(path, "utf8"),
	readdir: (path: string) => readdirSync(path),
	realpath: (path: string) => realpathSync(path),
};

const SYS_NET = "/sys/class/net";

export function wifiNetdevExists(ifname: string): boolean {
	return (
		ID_RE.test(ifname) &&
		wifiInterfaceReaders.pathExists(`${SYS_NET}/${ifname}`)
	);
}

let blindReads = 0;

/**
 * The one incarnation every name-keyed Wi-Fi authority is checked against: the
 * kernel netdev now holding this name (sysfs presence, ifindex, cfg80211 wiphy
 * index). A vanish, a different netdev taking the name, or a PHY move changes
 * it; a kernel rename keeps it. Unreadable fields stay in the value, so an
 * unknown read never proves continuity with a known one, and a present netdev
 * with neither field readable never matches anything, not even itself.
 */
export function wifiNetdevIncarnation(ifname: string): string {
	if (!ID_RE.test(ifname)) return JSON.stringify([false, null, null]);
	const path = `${SYS_NET}/${ifname}`;
	let ifindex: string | undefined;
	let phy: string | undefined;
	try {
		ifindex = wifiInterfaceReaders.readText(`${path}/ifindex`).trim();
	} catch (error) {
		if (!(error instanceof Error)) throw error;
	}
	try {
		phy = wifiInterfaceReaders.readText(`${path}/phy80211/index`).trim();
	} catch (error) {
		if (!(error instanceof Error)) throw error;
	}
	const present = wifiNetdevExists(ifname);
	if (present && ifindex === undefined && phy === undefined)
		return JSON.stringify([true, null, null, ++blindReads]);
	return JSON.stringify([present, ifindex ?? null, phy ?? null]);
}

const rowIncarnations = new WeakMap<object, string>();

/** Registration and every discovery re-admission stamp the row's incarnation. */
export function stampWifiRowIncarnation(
	row: { readonly ifname: string },
	incarnation = wifiNetdevIncarnation(row.ifname),
): void {
	rowIncarnations.set(row, incarnation);
}

/** A re-keyed row keeps its stamp; a stale row is never relabelled current. */
export function registerWifiRowIncarnation(row: {
	readonly ifname: string;
}): void {
	if (!rowIncarnations.has(row)) stampWifiRowIncarnation(row);
}

export function isWifiRowIncarnationCurrent(row: {
	readonly ifname: string;
}): boolean {
	const stamp = rowIncarnations.get(row);
	return stamp !== undefined && stamp === wifiNetdevIncarnation(row.ifname);
}

export function wifiNameAssignType(ifname: string): number | undefined {
	try {
		const value = wifiInterfaceReaders
			.readText(`${SYS_NET}/${ifname}/name_assign_type`)
			.trim();
		return /^[0-4]$/.test(value) ? Number(value) : undefined;
	} catch {
		return undefined;
	}
}

export function wifiHasLowerIfindexPhySibling(
	ifname: string,
): boolean | undefined {
	const phyPath = (name: string) => `${SYS_NET}/${name}/phy80211`;
	const ifindex = (name: string) => {
		const value = wifiInterfaceReaders
			.readText(`${SYS_NET}/${name}/ifindex`)
			.trim();
		return /^[1-9]\d*$/.test(value) ? Number(value) : undefined;
	};
	try {
		const ownPhy = wifiInterfaceReaders.realpath(phyPath(ifname));
		const ownIndex = ifindex(ifname);
		if (ownIndex === undefined) return undefined;
		let unreadable = false;
		for (const sibling of wifiInterfaceReaders.readdir(SYS_NET)) {
			if (sibling === ifname || isConcurrentApIfname(sibling)) continue;
			let siblingPhy: string;
			try {
				siblingPhy = wifiInterfaceReaders.realpath(phyPath(sibling));
			} catch (error) {
				if (
					!(
						error instanceof Error &&
						"code" in error &&
						error.code === "ENOENT"
					)
				)
					unreadable = true;
				continue;
			}
			if (siblingPhy !== ownPhy) continue;
			try {
				const index = ifindex(sibling);
				if (index === undefined) unreadable = true;
				else if (index < ownIndex) return true;
			} catch {
				unreadable = true;
			}
		}
		return unreadable ? undefined : false;
	} catch {
		return undefined;
	}
}

/** Class evidence is independent of who named a netdev. */
export function hasWifiIfnameEvidence(ifname: string): boolean {
	return (
		ID_RE.test(ifname) &&
		(ifname.startsWith("wl") ||
			wifiInterfaceReaders.pathExists(`${SYS_NET}/${ifname}/phy80211`))
	);
}

/** Radio admission only; NetworkManager must still report type wifi. */
export function isSupportedWifiIfname(ifname: string): boolean {
	if (!ID_RE.test(ifname) || isConcurrentApIfname(ifname)) return false;
	const assignment = wifiNameAssignType(ifname);
	if (assignment === 3) return false;
	if (ifname.startsWith("wl"))
		return assignment !== 4 || wifiHasLowerIfindexPhySibling(ifname) !== true;
	return (
		hasWifiIfnameEvidence(ifname) &&
		(assignment === 1 ||
			assignment === 2 ||
			(assignment === 4 && wifiHasLowerIfindexPhySibling(ifname) === false))
	);
}

export function isWifiPhyWitnessIfname(ifname: string): boolean {
	return (
		ifname.startsWith("wl") ||
		isConcurrentApIfname(ifname) ||
		isSupportedWifiIfname(ifname)
	);
}

export function isToolCreatedWifiIfname(ifname: string): boolean {
	if (isConcurrentApIfname(ifname) || !hasWifiIfnameEvidence(ifname))
		return false;
	const assignment = wifiNameAssignType(ifname);
	return (
		assignment === 3 ||
		(assignment === 4 && wifiHasLowerIfindexPhySibling(ifname) === true)
	);
}

export function concurrentApIfname(parentIfname: string): string {
	return `clap-${parentIfname}`.slice(0, 15);
}

export function isConcurrentApIfname(ifname: string): boolean {
	return ifname.startsWith("clap-");
}

export function concurrentHotspotBindingFields(
	ifname: string,
): Record<string, string> {
	return {
		"connection.interface-name": concurrentApIfname(ifname),
		"802-11-wireless.mac-address": "",
		"802-11-wireless-security.pmf": "disable",
	};
}

export function interfaceIdentity(info: string): CreatedInterface | undefined {
	const ifindex = info.match(/^\s*ifindex\s+([1-9]\d*)\s*$/m)?.[1];
	const wdev = info.match(/^\s*wdev\s+(0x[0-9a-f]+)\s*$/im)?.[1];
	return ifindex && wdev ? { ifindex, wdev } : undefined;
}
