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

import { isIPv6 } from "node:net";
import { logger } from "../../helpers/logger.ts";
import { run } from "../../helpers/run.ts";
import {
	hasNetdevWitness,
	type NetdevWitness,
	netdevChanged,
	netdevContinues,
	netdevMatches,
	netdevWitness,
	noteNetdevWitness,
	readNetdevWitness,
	resetNetdevLifetimesForTest,
	retireNetdev,
} from "./netdev-lifetime.ts";
import { advanceNetifTopologyGeneration } from "./netif-topology-generation.ts";
import type {
	IpAddrSelection,
	NetworkInterface,
} from "./network-interfaces.ts";
import type {
	NetdevBus,
	readNetdevBus,
	refreshUsbNetMarkers,
	usbNetScanCovers,
} from "./router-cellular-scan.ts";

const presenceEpoch = new Map<string, number>();
const polledNames = new Set<string>();
const flappingNames = new Set<string>();
export type NetdevBusEvidence = {
	readonly result: NetdevBus;
	readonly seen: number;
};
let netifSnapshotReady = false;
let netifRefreshGeneration = 0;
const scanPublicationWarnings = new Set<string>();

export function hasNetifSnapshot(): boolean {
	return netifSnapshotReady;
}

export function resetNetifAdmissionForTest(): void {
	netifSnapshotReady = false;
	netifRefreshGeneration++;
	advanceNetifTopologyGeneration();
	scanPublicationWarnings.clear();
	presenceEpoch.clear();
	polledNames.clear();
	flappingNames.clear();
	resetNetdevLifetimesForTest();
}

export function bumpPresence(name: string): void {
	presenceEpoch.set(name, advanceNetifTopologyGeneration());
}

export function getPolledNetifIncarnation(name: string): number | undefined {
	return polledNames.has(name) ? presenceEpoch.get(name) : undefined;
}

export function forgetRetiredNetif(
	name: string,
	epoch: number,
	fencePoll: boolean,
): void {
	if (fencePoll) netifRefreshGeneration++;
	presenceEpoch.set(name, epoch);
	polledNames.delete(name);
	flappingNames.delete(name);
	scanPublicationWarnings.delete(name);
}

export function isFlappingNetif(name: string): boolean {
	return flappingNames.has(name);
}

export function clearFlappingNetif(name: string): void {
	flappingNames.delete(name);
}

export function markFlappingNetif(name: string): void {
	flappingNames.add(name);
	bumpPresence(name);
}

export function adoptNetifMonitorRow(name: string): void {
	if (!polledNames.has(name)) {
		// Adopt the monitor's lifetime without invalidating its covering bus read.
		advanceNetifTopologyGeneration();
	}
}

export function markNetifPolled(name: string): void {
	polledNames.add(name);
}

export function isFreshNetdevBusEvidence(
	name: string,
	evidence: NetdevBusEvidence | undefined,
): evidence is NetdevBusEvidence {
	return (
		evidence !== undefined && evidence.seen === (presenceEpoch.get(name) ?? 0)
	);
}

export function publishNetifPresence(
	getNetworkInterfaces: NetifAdmissionPorts["getNetworkInterfaces"],
	previousIfnames: ReadonlySet<string>,
	nonRunningMacs: ReadonlyMap<string, string>,
): void {
	for (const name of Object.keys(getNetworkInterfaces())) {
		if (!previousIfnames.has(name)) bumpPresence(name);
	}
	for (const name of new Set([...previousIfnames, ...flappingNames])) {
		if (getNetworkInterfaces()[name]) continue;
		// Publication needs carrier; lifetime does not. Check even an already
		// withdrawn name so a replacement cannot inherit evidence while down.
		const live = { ...readNetdevWitness(name), mac: nonRunningMacs.get(name) };
		if (!netdevContinues(netdevWitness(name), live)) {
			retireNetdev(name);
		} else if (!flappingNames.has(name)) {
			flappingNames.add(name);
			bumpPresence(name);
		}
	}
	netifSnapshotReady = true;
}

export type IfconfigEntry = {
	readonly name: string;
	readonly block: string;
	readonly ipv6?: string;
};

export function globalIpv6Sources(output: string) {
	const sources = new Map<string, string>();
	for (const line of output.split("\n")) {
		const match =
			/^\d+:\s+([^@\s]+)(?:@\S+)?\s+inet6\s+([23][\da-f]{3}:[\da-f:]+)\/\d+\s+scope global\b/i.exec(
				line,
			);
		const name = match?.[1];
		const ip = match?.[2];
		if (
			!name ||
			!ip ||
			!isIPv6(ip) ||
			/\b(tentative|dadfailed|deprecated|(?:preferred|valid)_lft 0sec)\b/.test(
				line,
			)
		)
			continue;
		if (!sources.has(name) || !line.includes(" temporary "))
			sources.set(name, ip);
	}
	return sources;
}

// Read the current rows at the point of use; the publisher can replace them
// while the poll is waiting. None of these callbacks owns any async work.
type NetifAdmissionPorts = {
	readonly installScanSettlement: () => void;
	readonly getNetworkInterfaces: () => Readonly<
		Record<string, NetworkInterface>
	>;
	readonly isNetifRosterName: (name: string) => boolean;
	readonly readNetdevBus: typeof readNetdevBus;
	readonly refreshUsbNetMarkers: typeof refreshUsbNetMarkers;
	readonly usbNetScanCovers: typeof usbNetScanCovers;
	readonly parseIfconfigEntries: (stdout: string) => readonly IfconfigEntry[];
	readonly parseIpAddrShow: (
		stdout: string,
		ifindices: Map<string, number>,
	) => Map<string, IpAddrSelection>;
	readonly publishIfconfigEntries: (
		entries: readonly IfconfigEntry[],
		ipOverrides: Map<string, IpAddrSelection> | undefined,
		now: undefined,
		buses: ReadonlyMap<string, NetdevBusEvidence>,
		ifindices: undefined,
		pollReplacements: ReadonlySet<string>,
	) => void;
};

// ifconfig (net-tools) reports only ONE IPv4 per interface, so on a link that
// carries both an RFC-3927 link-local (169.254/16) and a real DHCP lease it can
// surface the link-local as THE address. `ip -4 addr show` lists every address
// with a `scope`, letting us prefer the routable global-scope lease. ifconfig
// still drives throughput, RUNNING flags, and the WiFi device list; a missing or
// failing `ip` degrades to ifconfig-only (the prior single-address behavior).
async function resolveIpAddrOverrides(
	ifindices: Map<string, number>,
	parseIpAddrShow: NetifAdmissionPorts["parseIpAddrShow"],
): Promise<Map<string, IpAddrSelection> | undefined> {
	try {
		return parseIpAddrShow(await run("ip", ["-4", "addr", "show"]), ifindices);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		logger.debug(`ip -4 addr show unavailable, using ifconfig IPs: ${message}`);
		return undefined;
	}
}

export async function refreshNetifFromOs(
	ports: NetifAdmissionPorts,
): Promise<void> {
	ports.installScanSettlement();
	let generation = ++netifRefreshGeneration;
	try {
		const sample =
			(await readNetifSample(ports)) ?? (await readNetifSample(ports));
		if (!sample || generation !== netifRefreshGeneration) return;
		const { entries, ipOverrides, ifnames, witnesses } = sample;
		const replaced = new Set<string>();
		for (const [name, witness] of witnesses) {
			if (observePollWitness(name, witness)) replaced.add(name);
		}
		// The retirements above belong to this sample, not a competing observer.
		generation = netifRefreshGeneration;
		const buses = new Map<string, NetdevBusEvidence>();
		const reads = new Map<string, { seen: number; promise: Promise<void> }>();
		const issue = (name: string): void => {
			buses.delete(name);
			const seen = presenceEpoch.get(name) ?? 0;
			const promise = ports.readNetdevBus(name).then(
				(result) => {
					if (reads.get(name)?.seen === seen) buses.set(name, { result, seen });
				},
				(error: unknown) => {
					if (reads.get(name)?.seen === seen)
						buses.set(name, {
							result: { kind: "unreadable", code: "UNKNOWN" },
							seen,
						});
					logger.debug("netdev bus read failed", { ifname: name, error });
				},
			);
			reads.set(name, { seen, promise });
		};
		for (const name of ifnames) {
			if (
				!ports.getNetworkInterfaces()[name]?.identitySettled &&
				!ports.getNetworkInterfaces()[name]?.usb
			)
				issue(name);
		}
		if (
			replaced.size === 0 &&
			ifnames.some((name) => !ports.usbNetScanCovers(name))
		) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			let expired = false;
			const deadline = new Promise<void>((resolve) => {
				timer = setTimeout(() => {
					expired = true;
					resolve();
				}, 2_000);
			});
			try {
				while (
					!expired &&
					generation === netifRefreshGeneration &&
					ifnames.some((name) => !ports.usbNetScanCovers(name))
				) {
					await Promise.race([ports.refreshUsbNetMarkers(ifnames), deadline]);
				}
			} finally {
				clearTimeout(timer);
			}
			if (generation !== netifRefreshGeneration) return;
			for (const name of ifnames) {
				if (
					!ports.usbNetScanCovers(name) &&
					!scanPublicationWarnings.has(name)
				) {
					scanPublicationWarnings.add(name);
					logger.debug("netif publication USB scan bound reached", {
						ifname: name,
					});
				}
			}
		}
		if (ifnames.some((name) => !ports.usbNetScanCovers(name))) {
			await new Promise<void>((resolve) => setImmediate(resolve));
			const stale = () =>
				[...reads]
					.filter(
						([name, read]) =>
							!ports.usbNetScanCovers(name) &&
							read.seen !== (presenceEpoch.get(name) ?? 0),
					)
					.map(([name]) => name);
			if (stale().length > 0) {
				let expired = false;
				let timer: ReturnType<typeof setTimeout> | undefined;
				const deadline = new Promise<void>((resolve) => {
					timer = setTimeout(() => {
						expired = true;
						resolve();
					}, 250);
				});
				try {
					let names = stale();
					while (!expired && names.length > 0) {
						for (const name of names) issue(name);
						await Promise.race([
							Promise.all(names.map((name) => reads.get(name)?.promise)),
							deadline,
						]);
						await new Promise<void>((resolve) => setImmediate(resolve));
						names = stale();
					}
				} finally {
					clearTimeout(timer);
				}
			}
			for (const [name, read] of reads) {
				if (!buses.has(name) && !ports.usbNetScanCovers(name))
					buses.set(name, {
						result: { kind: "unreadable", code: "TIMEOUT" },
						seen: read.seen,
					});
			}
		}
		if (generation !== netifRefreshGeneration) return;
		// A name whose netdev was confirmed gone or replaced during the waits is
		// withdrawn alone; the rest of the sample is still current. The recorded
		// witness supplies the last confirmed presence an unreadable sample lacks.
		const withdrawn = new Set<string>();
		for (const [name, witness] of witnesses) {
			const live = readNetdevWitness(name);
			if (
				netdevChanged(witness, live) ||
				netdevChanged(netdevWitness(name), live) ||
				netdevChanged(netdevWitness(name), witness)
			) {
				retireNetdev(name);
				withdrawn.add(name);
			}
		}
		ports.publishIfconfigEntries(
			entries.filter((entry) => !withdrawn.has(entry.name)),
			ipOverrides,
			undefined,
			buses,
			undefined,
			replaced,
		);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		logger.error(`Error getting ifconfig: ${message}`);
	}
}

async function readNetifSample(ports: NetifAdmissionPorts) {
	const before = new Map(
		[...polledNames].map((name) => [name, readNetdevWitness(name)]),
	);
	const ifindices = new Map<string, number>();
	const ipOverrides = await resolveIpAddrOverrides(
		ifindices,
		ports.parseIpAddrShow,
	);
	for (const name of ifindices.keys()) {
		if (!before.has(name)) before.set(name, readNetdevWitness(name));
	}
	const output = await run("ifconfig", []);
	const sources = /\binet6\s+[23][\da-f]{3}:/i.test(output)
		? await run("ip", ["-6", "-o", "addr", "show", "scope", "global"], {
				timeout: 1000,
			}).then(globalIpv6Sources, () => new Map<string, string>())
		: new Map<string, string>();
	const entries = ports.parseIfconfigEntries(output).map((entry) => {
		const ipv6 = sources.get(entry.name);
		return ipv6 ? { ...entry, ipv6 } : entry;
	});
	const ifnames: string[] = [];
	const witnesses = new Map<string, NetdevWitness>();
	const indexedNames = new Map(
		[...ifindices].map(([name, index]) => [index, name]),
	);
	for (const { name, block } of entries) {
		if (!ports.isNetifRosterName(name)) continue;
		ifnames.push(name);
		if (!/\bRUNNING\b/.test(block.split("\n")[0] ?? "")) continue;
		const current = readNetdevWitness(name);
		const earlier = before.get(name);
		const ifindex = ifindices.get(name);
		const knownIndex = current.ifindex ?? netdevWitness(name)?.ifindex;
		if (
			netdevChanged(earlier, current) ||
			(earlier !== undefined &&
				hasNetdevWitness(earlier) !== hasNetdevWitness(current)) ||
			(ifindex !== undefined &&
				current.ifindex !== undefined &&
				ifindex !== current.ifindex) ||
			(ifindex === undefined &&
				knownIndex !== undefined &&
				indexedNames.has(knownIndex))
		)
			return undefined;
		witnesses.set(name, {
			...current,
			ifindex: ifindex ?? current.ifindex,
			mac: block.match(/ether ([0-9a-f:]+)/)?.[1],
		});
	}
	return { entries, ipOverrides, ifnames, witnesses };
}

export function observePollWitness(
	name: string,
	witness: NetdevWitness,
): boolean {
	const previous = netdevWitness(name);
	const replaced =
		netdevChanged(previous, witness) ||
		(flappingNames.has(name) && !netdevMatches(previous, witness));
	if (replaced) retireNetdev(name);
	flappingNames.delete(name);
	noteNetdevWitness(name, witness);
	return replaced;
}
