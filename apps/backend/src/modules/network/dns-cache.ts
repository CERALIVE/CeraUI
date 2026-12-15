import { isIPv4 } from "node:net";
import type { DnsCache } from "../../helpers/config-schemas.ts";

const MIXED_PREFIX = "mixed:";
const UNTYPED_PREFIX = "untyped:";
const AAAA_PREFIX = "aaaa:";
const WITNESS_PREFIX = "untyped-base:";

export function untypedKey(name: string): string {
	return `${UNTYPED_PREFIX}${name}`;
}

// Only carried AAAA (ts 0) depends on the bare record. A separately
// validated AAAA answer has its own lifetime.
function boundHostname(key: string, ts: number): string | undefined {
	if (key.startsWith(UNTYPED_PREFIX)) return key.slice(UNTYPED_PREFIX.length);
	if (ts === 0 && key.startsWith(AAAA_PREFIX))
		return key.slice(AAAA_PREFIX.length);
	return undefined;
}

export function sameAddressOrder(
	first: readonly string[],
	second: readonly string[],
): boolean {
	return (
		first.length === second.length &&
		first.every((address, index) => address === second[index])
	);
}

// The previous release reads only the bare hostname, even for an A lookup.
export function splitLegacyMixedEntries(disk: DnsCache): DnsCache {
	const compatible = { ...disk };
	for (const [name, entry] of Object.entries(disk)) {
		if (name.includes(":")) continue;
		const ipv4 = entry.results.filter(isIPv4);
		if (ipv4.length === 0 || ipv4.length === entry.results.length) continue;
		compatible[name] = { ts: entry.ts, results: ipv4 };
		compatible[`${MIXED_PREFIX}${name}`] = entry;
		// A bare mixed result was written by the old reader, not this writer.
		delete compatible[untypedKey(name)];
		delete compatible[`${WITNESS_PREFIX}${name}`];
	}
	return compatible;
}

export function encodeDnsCache(cache: DnsCache): DnsCache {
	const disk = splitLegacyMixedEntries(cache);
	for (const [key, entry] of Object.entries(cache)) {
		const name = boundHostname(key, entry.ts);
		if (name === undefined) continue;
		const bare = disk[name];
		if (!bare) continue;
		// Both companions can share the same exact bare record as their witness.
		disk[key] = entry;
		disk[`${WITNESS_PREFIX}${name}`] = bare;
		if (key.startsWith(UNTYPED_PREFIX)) delete disk[`${MIXED_PREFIX}${name}`];
	}
	return disk;
}

export function decodeDnsCache(disk: DnsCache): DnsCache {
	const cache = { ...disk };
	for (const [key, mixed] of Object.entries(disk)) {
		if (key.startsWith(WITNESS_PREFIX)) {
			delete cache[key];
			continue;
		}
		const bound = boundHostname(key, mixed.ts);
		if (bound !== undefined) {
			const bare = disk[bound];
			const witness = disk[`${WITNESS_PREFIX}${bound}`];
			if (
				!witness ||
				bare?.ts !== witness.ts ||
				!sameAddressOrder(bare.results, witness.results)
			) {
				delete cache[key];
			}
			continue;
		}
		if (!key.startsWith(MIXED_PREFIX)) continue;
		delete cache[key];
		const name = key.slice(MIXED_PREFIX.length);
		const bare = disk[name];
		const ipv4 = mixed.results.filter(isIPv4);
		// A rollback can replace the bare entry without touching the companion.
		if (bare?.ts === mixed.ts && sameAddressOrder(ipv4, bare.results)) {
			cache[name] = mixed;
		}
	}
	return cache;
}

export function haveSameElements(
	first: readonly string[],
	second: readonly string[],
): boolean {
	const firstValues = new Set(first);
	const secondValues = new Set(second);
	return (
		first.every((value) => secondValues.has(value)) &&
		second.every((value) => firstValues.has(value))
	);
}
