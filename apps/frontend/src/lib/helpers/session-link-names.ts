/**
 * Every name each link carried during one streaming session, in the order the
 * names were seen. IngestStats records names alongside fresh telemetry.
 *
 * Keyed by a Map: an interface may be called anything, including an inherited
 * object property such as `constructor`. Plain data on purpose: nothing renders
 * from it until the session ends, and `snapshot()` hands out a copy.
 */
export interface SessionLinkName {
	readonly wifi: boolean;
	readonly labels: readonly string[];
}

export function createSessionLinkNames() {
	const names = new Map<string, { wifi: boolean; labels: string[] }>();
	const unprovenWifi = new Set<string>();
	const attestedWifi = new Set<string>();
	function record(key: string, name: string | undefined, wifi: boolean) {
		const seen = names.get(key);
		// A late Wi-Fi witness replaces an earlier unclassified raw name.
		if (!seen || seen.wifi !== wifi) {
			names.set(key, { wifi, labels: name === undefined ? [] : [name] });
		} else if (name !== undefined && seen.labels.at(-1) !== name) {
			seen.labels.push(name);
		}
	}
	return {
		requireWifiProof() {
			for (const key of unprovenWifi) names.delete(key);
			unprovenWifi.clear();
		},
		record(
			key: string,
			name: string | undefined,
			wifi = false,
			provedNonWifiLabel?: string,
		) {
			if (provedNonWifiLabel !== undefined) {
				attestedWifi.delete(key);
				unprovenWifi.delete(key);
				record(key, provedNonWifiLabel, false);
				return;
			}
			if (attestedWifi.has(key)) return;
			record(key, name, wifi);
			if (wifi) unprovenWifi.add(key);
			else unprovenWifi.delete(key);
		},
		recordAttestedWifi(key: string, name: string) {
			if (unprovenWifi.delete(key)) names.delete(key);
			attestedWifi.add(key);
			record(key, name, true);
		},
		snapshot(): ReadonlyMap<string, SessionLinkName> {
			return new Map(
				[...names].map(([key, { wifi, labels }]) => [
					key,
					{ wifi, labels: [...labels] },
				]),
			);
		},
	};
}
