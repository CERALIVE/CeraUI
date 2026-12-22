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

/*
  Station security and profile selection. Only activation uses nmcli argv.

  The RULE — which networks need `sae` — is `@ceraui/rpc`
  `capabilities/wifi-station-security.ts`, shared verbatim with the frontend's
  offering so the two cannot disagree. This module only maps its verdict onto
  NetworkManager's vocabulary, exactly as `wifi-hotspot-security.ts` does for
  the AP side.

  SAE MANDATES PMF, SO THE TWO FIELDS MOVE TOGETHER. This is the same landmine
  `hotspotSecurityFields` documents on the AP side: a `sae` profile left on
  `pmf: disable` is refused by NetworkManager at activation. They are written as
  one record here so neither can be added without the other.

  NOTE the deliberate asymmetry with the hotspot table: `nmPmfObserved` has no
  counterpart here. That field exists because `handleHotspotConn` re-READS a
  profile it owns and must not flag it as externally modified; a station profile
  is never re-read for drift, so there is nothing to compare against.
*/

import {
	classifyWifiStationSecurity,
	requiresSaeKeyMgmt,
	type WifiStationSecurityKind,
	wifiStationAllowsBlankPassword,
} from "@ceraui/rpc";

import { argMatch, ID_RE } from "../../helpers/run.ts";
import { nmcliParseSep, nmScanResults } from "../network/network-manager.ts";
import type { SSID } from "./wifi-interfaces.ts";
import { normalizeMacAddress } from "./wifi-permanent-mac.ts";

/**
 * The nmcli key-mgmt/pmf pair for a WPA3-SAE station profile.
 *
 * NetworkManager stores the SAE password in `psk`, the same property WPA2 uses
 * — there is no separate `sae-password` setting — so only these two differ from
 * an ordinary personal profile.
 */
export const SAE_STATION_NM_FIELDS = {
	"802-11-wireless-security.key-mgmt": "sae",
	"802-11-wireless-security.pmf": "required",
} as const;

/**
 * The security fields a station profile for this network must carry, or `{}`
 * when NetworkManager's own negotiation is the right answer.
 *
 * Empty for open, WPA2, enterprise AND transition-mode networks: a WPA2/WPA3
 * transition AP accepts a plain WPA2 association, so pinning `sae` there would
 * refuse the leg a SAE-incapable adapter actually uses.
 */
export function stationSecurityFields(
	security: string | undefined,
): Record<string, string> {
	return requiresSaeKeyMgmt(security) ? { ...SAE_STATION_NM_FIELDS } : {};
}

/** Keep private settings separate from activation arguments. */
type WifiStationJoinPlan =
	| { readonly mode: "refused" }
	| { readonly mode: "verify-open" }
	| AdmittedWifiStationJoinPlan;

export type AdmittedWifiStationJoinPlan =
	| {
			readonly mode: "nm-auto";
			readonly ifname: string;
			readonly security: WifiStationSecurityKind;
	  }
	| { readonly mode: "sae"; readonly ifname: string }
	| {
			readonly mode: "open";
			readonly ifname: string;
			readonly bssid: string;
	  };

/** Read the chosen radio, not the shared, SSID-deduplicated presentation list. */
export async function planOpenWifiJoin(
	ssid: SSID,
	ifname: string,
	selectedBssid: string | undefined,
) {
	const bssid = normalizeMacAddress(selectedBssid);
	if (!bssid) return undefined;
	const lines = await nmScanResults(
		"BSSID,SSID,MODE,SECURITY,WPA-FLAGS,RSN-FLAGS",
		ifname,
	);
	let verified = false;
	for (const line of lines ?? []) {
		const [rawBssid, name, mode, security, wpa, rsn] = nmcliParseSep(line);
		if (normalizeMacAddress(rawBssid) !== bssid) continue;
		// The summary label can omit AKMs (e.g. Suite B). Require both raw
		// flag sets to be empty and refuse contradictory evidence for one AP.
		const open =
			name === ssid &&
			mode === "Infra" &&
			wifiStationAllowsBlankPassword(security) &&
			wpa === "(none)" &&
			rsn === "(none)";
		if (!open) return undefined;
		verified = true;
	}
	if (!verified) return undefined;
	// Never ask NM to pick a saved profile. An explicit open profile also
	// prevents a changed AP from making NM select a secured UUID after the read.
	return {
		mode: "open",
		ifname,
		bssid,
	} as const satisfies {
		mode: "open";
		ifname: string;
		bssid: string;
	};
}

export type WifiStationJoinRequest = {
	readonly ifname: string;
	readonly password?: string | undefined;
	readonly security?: string | undefined;
};

/** Wall-clock cap handed to nmcli for the connecting steps, in seconds. */
export const WIFI_JOIN_TIMEOUT_S = "15";

/** Networks whose profile holds the operator's password itself. */
export type PasswordSecurity = Extract<
	WifiStationSecurityKind,
	"psk" | "sae-transition" | "sae-only" | "wep"
>;

export function takesPassword(
	security: WifiStationSecurityKind,
): security is PasswordSecurity {
	return (
		security === "psk" ||
		security === "sae-transition" ||
		security === "sae-only" ||
		security === "wep"
	);
}

/**
 * The access point a password join will use, as the selected radio hears it.
 *
 * `nmcli device wifi connect` took the name and the security from the access
 * point, not from its caller, so a profile built here must do the same. The
 * displayed name is a decoded copy: a router that broadcasts Latin-1 is only
 * matched by its own bytes. A PSK leg wins on a mixed network, as it does in NM.
 *
 * Several access points can share a name. The requested security picks among
 * them, then any that takes a password. The label alone cannot tell a mixed
 * 802.1X network from a pure one, so of two rows that match it, the one that
 * takes a password wins.
 *
 * An open access point is never a target: a password was meant for something
 * else. A type this build does not know, such as OWE, takes no password either.
 * A request reaches it by naming the same label. An older client that names none
 * reaches OWE last, as it did through nmcli, but not "OWE-TM": that is the
 * unencrypted half of a transition network.
 */
export async function resolveStationTarget(
	ssid: SSID,
	ifname: string,
	requested: string | undefined,
) {
	const rows = await nmScanResults(
		"BSSID,SSID,SSID-HEX,SECURITY,WPA-FLAGS,RSN-FLAGS,CHAN,FREQ",
		ifname,
	);
	const heard = (rows ?? []).flatMap((row) => {
		const [address, name, hex, label, wpa, rsn, channel, freq] =
			nmcliParseSep(row);
		if (name !== ssid || !address || !hex || label === undefined) return [];
		const labelled = classifyWifiStationSecurity(label);
		const security: WifiStationSecurityKind = `${wpa} ${rsn}`
			.split(" ")
			.includes("psk")
			? "psk"
			: labelled;
		if (security === "open" || !normalizeMacAddress(address)) return [];
		// nmcli matches an address by exact text, so it goes back unchanged.
		const ssidBytes = Buffer.from(hex, "hex");
		const mhz = Number.parseInt(freq ?? "", 10);
		return [{ address, ssidBytes, security, label, labelled, channel, mhz }];
	});
	const kind = classifyWifiStationSecurity(requested);
	const wanted = kind === "sae-transition" ? "psk" : kind;
	const matching = heard.filter(({ security, label, labelled }) =>
		wanted === "other"
			? label === requested
			: security === wanted || labelled === wanted,
	);
	return (
		matching.find(({ security }) => takesPassword(security)) ??
		matching[0] ??
		heard.find(({ security }) => takesPassword(security)) ??
		heard.find(({ security }) => security === "enterprise") ??
		(requested === undefined
			? heard.find(({ label }) => label.split(" ").includes("OWE"))
			: undefined)
	);
}

/** What ties a saved profile to one adapter or access point; empty means any. */
export type StationProfilePins = {
	readonly bssid: string | undefined;
	readonly band: string | undefined;
	readonly channel: string | undefined;
	readonly ifname: string | undefined;
	readonly mac: string | undefined;
	readonly port: string | undefined;
	readonly matchIfname: string | undefined;
};

/** The checks nmcli made between a saved profile and the chosen access point. */
export function stationTargetAccepts(
	target: NonNullable<Awaited<ReturnType<typeof resolveStationTarget>>>,
	{ bssid, band, channel }: StationProfilePins,
): boolean {
	if (
		bssid &&
		normalizeMacAddress(bssid) !== normalizeMacAddress(target.address)
	)
		return false;
	if (band === "bg" && !(target.mhz >= 2412 && target.mhz <= 2484))
		return false;
	if (band === "a" && !(target.mhz >= 4915 && target.mhz <= 5825)) return false;
	return !Number(channel) || channel === target.channel;
}

/** NetworkManager's own list of names that routers ship with. */
const FACTORY_SSIDS = new Set([
	"linksys",
	"linksys-a",
	"linksys-g",
	"default",
	"belkin54g",
	"NETGEAR",
	"o2DSL",
	"WLAN",
	"ALICE-WLAN",
	"Speedport W 501V",
	"TURBONETT",
]);

/**
 * `nmcli device wifi connect` had NetworkManager tie a new profile for one of
 * these names to the access point it joined, so that a neighbour's router with
 * the same name is never tried.
 */
export function isFactorySsid(ssidBytes: Uint8Array): boolean {
	return FACTORY_SSIDS.has(Buffer.from(ssidBytes).toString("latin1"));
}

/** Argv for activating a profile this module just built. */
export function stationActivateArgs(uuid: string): string[] {
	return ["-w", WIFI_JOIN_TIMEOUT_S, "conn", "up", argMatch(ID_RE, uuid)];
}

/**
 * Resolve how this join runs.
 *
 * Only an explicitly open target can join without a password, and only without
 * one. An internal caller that missed RPC validation must not dispatch a
 * malformed join.
 */
export function planWifiStationJoin(
	request: WifiStationJoinRequest,
): WifiStationJoinPlan {
	const security = classifyWifiStationSecurity(request.security);
	// A password for an open network contradicts itself, so neither is trusted.
	if (security === "open")
		return { mode: request.password ? "refused" : "verify-open" };
	if (!request.password) return { mode: "refused" };
	if (security === "sae-only") {
		return { mode: "sae", ifname: request.ifname };
	}
	return { mode: "nm-auto", ifname: request.ifname, security };
}
