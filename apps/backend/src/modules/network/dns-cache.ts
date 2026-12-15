import { isIPv4 } from "node:net";
import type { DnsCache } from "../../helpers/config-schemas.ts";

const MIXED_PREFIX = "mixed:";
const UNTYPED_PREFIX = "untyped:";
const WITNESS_PREFIX = "untyped-base:";

export function untypedKey(name: string): string {
	return `${UNTYPED_PREFIX}${name}`;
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
		if (!key.startsWith(UNTYPED_PREFIX)) continue;
		const name = key.slice(UNTYPED_PREFIX.length);
		const bare = disk[name];
		if (!bare) continue;
		// The untyped view keeps its own throttle timestamp. Bind it to the
		// exact bare entry separately, using the old reader's record schema.
		disk[key] = entry;
		disk[`${WITNESS_PREFIX}${name}`] = bare;
		delete disk[`${MIXED_PREFIX}${name}`];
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
		if (key.startsWith(UNTYPED_PREFIX)) {
			const name = key.slice(UNTYPED_PREFIX.length);
			const bare = disk[name];
			const witness = disk[`${WITNESS_PREFIX}${name}`];
			if (
				!witness ||
				bare?.ts !== witness.ts ||
				bare.results.length !== witness.results.length ||
				bare.results.some(
					(address, index) => address !== witness.results[index],
				)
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
		if (
			bare?.ts === mixed.ts &&
			ipv4.length === bare.results.length &&
			ipv4.every((address, index) => address === bare.results[index])
		) {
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
