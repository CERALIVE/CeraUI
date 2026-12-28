import { isIP } from "node:net";

export const INVALID_ADDRESS = "Invalid SRTLA address";

/** Reject pasted URLs before DNS or persistence, without echoing credentials. */
export function manualAddress(input: string): string | undefined {
	const host = input.trim();
	if (!host || /[/\s?@]/.test(host)) return undefined;
	// An IPv6 literal can start with what looks like a URI scheme.
	if (/^[a-z][a-z0-9+.-]*:/i.test(host) && isIP(host) !== 6) return undefined;
	return host;
}
