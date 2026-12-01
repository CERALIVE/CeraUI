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
	return {
		record(key: string, name: string | undefined, wifi = false) {
			const seen = names.get(key);
			// A late Wi-Fi witness replaces an earlier unclassified raw name.
			// For legacy keys a different kind may instead mean ifname reuse.
			if (!seen || seen.wifi !== wifi) {
				names.set(key, { wifi, labels: name === undefined ? [] : [name] });
			} else if (name !== undefined && seen.labels.at(-1) !== name) {
				seen.labels.push(name);
			}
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
