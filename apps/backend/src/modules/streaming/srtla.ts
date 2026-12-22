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

import { isSameSubnet } from "../../helpers/ip-addresses.ts";
import { logger } from "../../helpers/logger.ts";

import { dnsCacheResolve, dnsCacheValidate } from "../network/dns.ts";
import { queueUpdateGw } from "../network/gateways.ts";
import {
	captureInterface,
	coalesceInterfaceReread,
	type InterfaceCheck,
	InterfaceReplacedError,
	interfaceEffect,
} from "../network/interface-effect.ts";
import {
	getNetworkInterfaces,
	isBondCandidate,
	isBondIdentityPending,
	isDupIpOnly,
	NETIF_ERR_HOTSPOT,
	type NetworkInterface,
	updateNetif,
} from "../network/network-interfaces.ts";
import { setup } from "../setup.ts";
import {
	isConcurrentApIfname,
	isToolCreatedWifiIfname,
} from "../wifi/wifi-interface-creation.ts";
import { adapterCaptureHook } from "./adapter-leases.ts";
import type { BondEntry } from "./bind-map.ts";
import {
	type BindMapPublication,
	defaultBindMapWriterDeps,
	defaultSidecarPath,
	publishBondMapping,
} from "./bind-map-writer.ts";
import {
	describeBondEntry,
	isBondLinkMappable,
	setBondIdentityResolverForTest,
} from "./bond-entry.ts";
import { registerSrtlaBond } from "./link-telemetry.ts";
import { captureSenderReload } from "./stream-launch-ownership.ts";

export { isBondLinkMappable, setBondIdentityResolverForTest };

export async function resolveSrtla(addr: string) {
	let srtlaAddr = addr;

	let addrs: string[] | undefined;
	let fromCache: boolean | undefined;
	try {
		const res = await dnsCacheResolve(addr, "a");
		addrs = res.addrs;
		fromCache = res.fromCache;
	} catch (_err) {
		queueUpdateGw();
		throw `Failed to resolve SRTLA addr ${addr}`;
	}

	if (fromCache) {
		const cachedAddr = addrs[Math.floor(Math.random() * addrs.length)];
		if (cachedAddr) srtlaAddr = cachedAddr;
		queueUpdateGw();
	} else {
		/* At the moment we don't check that the SRTLA connection was established before
       validating the DNS result. The caching DNS resolver checks for invalid
       results from captive portals, etc, so all results *should* be good already */
		void dnsCacheValidate(addr, "a");
	}

	return srtlaAddr;
}

export function srtlaBindMapPath(): string {
	return setup.bind_map_file ?? defaultSidecarPath(setup.ips_file ?? "");
}

/**
 * A duplicate-IP link joins the bond ONLY when it can be described.
 *
 * Without a row the sender cannot tell it from its twin, so admitting it would
 * put a second identical line in the IP list that the legacy path silently
 * collapses — the exact silent loss this contract exists to end.
 */
function admitEntry(int: NetworkInterface, entry: BondEntry): boolean {
	return !isDupIpOnly(int) || isBondLinkMappable(entry.iface, entry.ip);
}

function collectBondEntries(
	accept: (name: string, int: NetworkInterface) => boolean,
	requireMappableDuplicate: boolean,
): BondEntry[] {
	const entries: BondEntry[] = [];
	const networkInterfaces = getNetworkInterfaces();
	for (const name in networkInterfaces) {
		const networkInterface = networkInterfaces[name];
		if (
			!networkInterface?.ip ||
			isConcurrentApIfname(name) ||
			isToolCreatedWifiIfname(name) ||
			(networkInterface.error & NETIF_ERR_HOTSPOT) !== 0
		)
			continue;
		if (isBondIdentityPending(name, networkInterface)) continue;
		if (!accept(name, networkInterface)) continue;
		const entry = describeBondEntry(name, networkInterface.ip);
		if (requireMappableDuplicate && !admitEntry(networkInterface, entry))
			continue;
		entries.push(entry);
	}
	return entries;
}

export function genSrtlaBondEntries(): BondEntry[] {
	return collectBondEntries(isBondCandidate, false);
}

/**
 * The local-subnet variant, now equally interface-aware.
 *
 * It deliberately keeps its own membership rule — reaching a receiver on the
 * LAN is a routing question, not a bonding one, so it does not consult the
 * bond toggle — but it must still describe each link, or a same-subnet pair of
 * twins would collapse exactly as the bonded pair used to.
 */
export function genSrtlaBondEntriesForLocalIpAddress(
	ipAddress: string,
): BondEntry[] {
	return collectBondEntries(
		(_name, int) =>
			int.netmask !== undefined &&
			int.ip !== undefined &&
			isSameSubnet(ipAddress, int.ip, int.netmask),
		true,
	);
}

export function genSrtlaIpList(): string[] {
	return genSrtlaBondEntries().map((entry) => entry.ip);
}

export function genSrtlaIpListForLocalIpAddress(ipAddress: string): string[] {
	return genSrtlaBondEntriesForLocalIpAddress(ipAddress).map(
		(entry) => entry.ip,
	);
}

/**
 * Publish the IP list and its sidecar, then keep the telemetry registry in step.
 *
 * ADR-003 §5.1 publication order lives in `publishBondMapping`; the SIGHUP is
 * the caller's, because only the caller knows whether a sender is running.
 */
export async function publishSrtlaBond(
	entries: readonly BondEntry[],
	current = captureBond(entries),
): Promise<BindMapPublication> {
	try {
		const publication = await publishBondMapping(
			entries,
			{
				...defaultBindMapWriterDeps(setup.ips_file ?? "", srtlaBindMapPath()),
				captureAdapterProof: adapterCaptureHook(),
			},
			current,
		);
		// Keys the telemetry registry on the ids just published, so a rendered row
		// follows its PHYSICAL device across a reload rather than a file position,
		// and keeps the legacy conn_id -> interface fallback in step with it.
		interfaceEffect(current, () => {
			registerSrtlaBond(entries);
			lastBond = { entries: [...entries], publication, current };
		});
		return publication;
	} catch (error) {
		if (error instanceof InterfaceReplacedError) requestBondReread();
		throw error;
	}
}

/**
 * What the writer last put on disk.
 *
 * The spawn path needs BOTH halves: whether a usable sidecar exists (so it may
 * pass `--bind-map`) and exactly which rows were published (so it can name the
 * collision group when it may not).
 */
export function captureBond(
	entries: readonly BondEntry[],
	eligible: () => readonly BondEntry[] = genSrtlaBondEntries,
): InterfaceCheck {
	const witnesses = entries.map(({ iface, ip }) => {
		return captureInterface(iface, () => {
			const row = getNetworkInterfaces()[iface];
			return row?.ip === ip || row?.ipv6 === ip;
		});
	});
	return () => {
		if (!witnesses.every((current) => current())) return false;
		const current = eligible();
		return entries.every((entry) => {
			return current.some(
				(live) =>
					live.iface === entry.iface &&
					live.ip === entry.ip &&
					live.linkId === entry.linkId &&
					live.identityState === entry.identityState,
			);
		});
	};
}

export interface PublishedBond {
	readonly current?: InterfaceCheck;
	readonly entries: readonly BondEntry[];
	readonly publication: BindMapPublication;
}

let lastBond: PublishedBond | undefined;

export function getLastPublishedBond(): PublishedBond | undefined {
	return lastBond;
}

export function resetPublishedBond(): void {
	lastBond = undefined;
}

export async function setSrtlaIpList(
	entries: readonly BondEntry[],
): Promise<BindMapPublication> {
	return publishSrtlaBond(entries);
}

const requestBondReread = coalesceInterfaceReread(async () => {
	try {
		await updateNetif();
	} catch (error) {
		logger.warn("Failed to reread the bond interfaces", { error });
	}
}, 100);

export function runWithCurrentBond<T>(
	bond: PublishedBond | undefined,
	effect: () => T,
): T {
	try {
		return interfaceEffect(
			bond && (() => bond === lastBond && bond.current?.() !== false),
			effect,
		);
	} catch (error) {
		if (error instanceof InterfaceReplacedError) requestBondReread();
		throw error;
	}
}

export function restartSrtla(reload: () => void = captureSenderReload()) {
	runWithCurrentBond(lastBond, reload);
}
