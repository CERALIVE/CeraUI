import type { SrtlaEndpoint } from "@ceralive/control-protocol/schemas";
import type { SenderStats } from "@ceraui/srtla-send/control";
import { run } from "../../helpers/run.ts";
import {
	getNetworkInterfaces,
	isBondCandidate,
} from "../network/network-interfaces.ts";
import { type BondEntry, isMappableEntry } from "./bind-map.ts";
import { describeBondEntry } from "./bond-entry.ts";

export function sourceOptions() {
	const rows: BondEntry[] = [];
	for (const [iface, link] of Object.entries(getNetworkInterfaces())) {
		for (const ip of [link.ip, link.ipv6]) {
			if (!ip || !isBondCandidate(iface, { ...link, ip })) continue;
			const entry = describeBondEntry(iface, ip);
			if (isMappableEntry(entry)) rows.push(entry);
		}
	}
	return rows;
}

const isIpv6 = (entry: BondEntry) => entry.ip.includes(":");

async function routed(entry: BondEntry, destination: string) {
	try {
		const route = await run(
			"ip",
			[
				isIpv6(entry) ? "-6" : "-4",
				"route",
				"get",
				destination,
				"from",
				entry.ip,
				"oif",
				entry.iface,
			],
			{ timeout: 1000 },
		);
		return route.match(/\bdev\s+(\S+)/)?.[1] === entry.iface;
	} catch {
		return false;
	}
}

// One owner per launch. A failed registration may switch a physical link once;
// later roster refreshes retain the incumbent while its route still exists.
export class PairedBond {
	refresh?: (() => void) | undefined;
	private selected = new Map<string, BondEntry>();
	private readonly retried = new Set<string>();
	private readonly failed = new Set<string>();
	private readonly maps = new Set<number>();
	/** What those maps said about each link, from which one on. */
	private readonly history = new Map<
		string,
		{ readonly from: number; readonly entry: BondEntry | undefined }[]
	>();

	async choose(endpoint: SrtlaEndpoint, options: BondEntry[], route = routed) {
		const available = await Promise.all(
			options.map(async (entry) => {
				const destination = isIpv6(entry) ? endpoint.hostIpv6 : endpoint.host;
				return destination && (await route(entry, destination))
					? entry
					: undefined;
			}),
		);
		const chosen = new Map<string, BondEntry>();
		for (const entry of available) {
			if (!entry?.linkId) continue;
			const id = entry.linkId;
			const previous = this.selected.get(id);
			const wanted = this.failed.has(id)
				? previous && isIpv6(previous) !== isIpv6(entry)
				: previous?.ip === entry.ip && previous.iface === entry.iface;
			if (!chosen.has(id) || wanted) chosen.set(id, entry);
		}
		return [...chosen.values()];
	}

	published(entries: readonly BondEntry[], generation: number) {
		const next = new Map<string, BondEntry>();
		for (const entry of entries) {
			const id = entry.linkId;
			if (!id) continue;
			const before = this.selected.get(id);
			if (before?.ip !== entry.ip || before.iface !== entry.iface) {
				this.note(id, generation, entry);
				// Only a change of family spends the one retry.
				if (
					this.failed.delete(id) &&
					before &&
					isIpv6(before) !== isIpv6(entry)
				)
					this.retried.add(id);
			}
			next.set(id, entry);
		}
		for (const id of this.selected.keys())
			if (!next.has(id)) this.note(id, generation, undefined);
		this.selected = next;
		this.maps.add(generation);
	}

	private note(id: string, from: number, entry: BondEntry | undefined) {
		const said = this.history.get(id) ?? [];
		said.push({ from, entry });
		this.history.set(id, said);
	}

	/** A new sender process has not timed out, or switched, anything yet. */
	spawned() {
		this.retried.clear();
		this.failed.clear();
	}

	family(id: string, iface: string, birth: string | undefined) {
		const entry = this.selected.get(id);
		const map = Number(birth);
		// A socket keeps what its own map said, and a map can be replaced before
		// the sender reads it. So the two are compared, not counted.
		const opened = this.history
			.get(id)
			?.filter(({ from }) => from <= map)
			.at(-1)?.entry;
		if (
			entry?.iface !== iface ||
			!this.maps.has(map) ||
			opened?.iface !== iface ||
			opened.ip !== entry.ip
		)
			return;
		return isIpv6(entry) ? ("IPv6" as const) : ("IPv4" as const);
	}

	observe(stats: SenderStats) {
		let retry = false;
		for (const row of stats.links) {
			const id = row.link_id;
			if (
				!id ||
				!row.iface ||
				this.retried.has(id) ||
				!this.family(id, row.iface, row.bind_observation?.birth_map)
			)
				continue;
			if (!row.timed_out) this.failed.delete(id);
			else if (!this.failed.has(id)) {
				this.failed.add(id);
				retry = true;
			}
		}
		if (retry) this.refresh?.();
		return retry;
	}
}
