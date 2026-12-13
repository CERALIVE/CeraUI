/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2024-2025 CeraLive project

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.
*/

import { argMatch, ID_RE } from "../../helpers/run.ts";
import {
	nmConnsGet,
	nmcliParseSep,
	nmDeviceProp,
} from "../network/network-manager.ts";
import { deriveApChannels, parseRegulatoryDomain } from "./regdomain.ts";
import {
	fittingApStaCombination,
	isQualifiedNmManagedHybrid,
} from "./wifi-ap-sta-capability.ts";
import { parseInterfaceCombination } from "./wifi-capabilities.ts";
import { runConcurrentInterface as interfaceRunner } from "./wifi-concurrent-interface-io.ts";
import { observeHotspotActivation } from "./wifi-hotspot-activity.ts";
import {
	type HybridChannelEvidence,
	type HybridChannelRefusal,
	type HybridQualificationFailure,
	hybridFrequencyBand,
} from "./wifi-hybrid-target-diagnostics.ts";
import { sameLifetime } from "./wifi-hybrid-target-record.ts";
import { sampleWifiOperationRadio } from "./wifi-operation-binding.ts";
import {
	type RadioLifetime,
	radioIdentityReaders,
	wifiRadioIdentity,
} from "./wifi-radio-identity.ts";
import { sampleRadio } from "./wifi-radio-read-budget.ts";
import { parseRegulatoryRules, rulesForPhy } from "./wifi-regulatory-rules.ts";

export const HYBRID_CHANNEL_REFUSAL = "hybrid-channel-not-permitted";
export const HOTSPOT_RADIO_NOT_IDLE = "hotspot-radio-not-idle";

export type HybridStationChannel = {
	readonly identity: string;
	readonly frequency: number;
	readonly sameChannelOnly: boolean;
	readonly fields: Record<string, string>;
};

function parentInterfaceType(
	info: string,
	parent: string,
	lifetime: RadioLifetime,
): string | undefined {
	return /^\s*Interface\s+(\S+)\s*$/m.exec(info)?.[1] === parent &&
		Number(/^\s*ifindex\s+(\d+)\s*$/m.exec(info)?.[1]) === lifetime.ifindex &&
		Number(/^\s*wiphy\s+(\d+)\s*$/m.exec(info)?.[1]) === lifetime.wiphy
		? /^\s*type\s+(\S+)\s*$/m.exec(info)?.[1]
		: undefined;
}

const IW_DISCONNECTED = "Not connected.";

export async function confirmPlainParentHotspot(
	parent: string,
	uuid: string,
): Promise<boolean> {
	try {
		const radio = wifiRadioIdentity.state.rows.get(parent);
		const before = await sampleWifiOperationRadio(parent);
		if (!before || !sameLifetime(before.lifetime, radio?.lifetime))
			return false;
		const info = await interfaceRunner("iw", ["dev", parent, "info"]);
		if (parentInterfaceType(info, parent, before.lifetime) !== "AP")
			return false;
		const after = await sampleWifiOperationRadio(parent);
		const active = await observeHotspotActivation(uuid, parent);
		return (
			active?.connected === true &&
			sameLifetime(after?.lifetime, before.lifetime) &&
			wifiRadioIdentity.state.rows.get(parent)?.incarnation ===
				radio?.incarnation
		);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return false;
	}
}

/** An exclusive fallback needs positive idle evidence, not failure to read a channel. */
export async function readIdleHybridParent(parent: string): Promise<boolean> {
	try {
		const radio = wifiRadioIdentity.state.rows.get(parent);
		const before = await sampleWifiOperationRadio(parent);
		if (!before || !sameLifetime(before.lifetime, radio?.lifetime))
			return false;
		const info = await interfaceRunner("iw", ["dev", parent, "info"]);
		if (parentInterfaceType(info, parent, before.lifetime) !== "managed")
			return false;
		const link = await interfaceRunner("iw", ["dev", parent, "link"]);
		if (link.trim() !== IW_DISCONNECTED) return false;
		// The device's current activation does not include NM's separately queued request.
		const profiles = await nmConnsGet("type,device,state");
		const absent = (value: string | undefined) =>
			value === "" || value === "--";
		if (!profiles?.length) return false;
		for (const raw of profiles) {
			if (raw === "") continue;
			const fields = nmcliParseSep(raw);
			const [type, devices, state] = fields;
			if (
				fields.length !== 3 ||
				!type ||
				type === "--" ||
				devices === undefined ||
				state === undefined
			)
				return false;
			if (state === "deactivated" || state === "deactivating") continue;
			if (absent(state) && absent(devices)) continue;
			// A failed or unreadable device association cannot prove the join is elsewhere.
			if (
				(state !== "activating" && state !== "activated") ||
				devices.split(",").includes(parent) ||
				(absent(devices) && (type === "802-11-wireless" || type === "wifi"))
			)
				return false;
		}
		const after = await sampleWifiOperationRadio(parent);
		const nm = await nmDeviceProp(
			parent,
			"GENERAL.STATE,GENERAL.NM-MANAGED,GENERAL.CON-UUID,GENERAL.CON-PATH",
		);
		return (
			nm?.length === 4 &&
			nm[0] === "30 (disconnected)" &&
			nm[1] === "yes" &&
			absent(nm[2]) &&
			absent(nm[3]) &&
			sameLifetime(after?.lifetime, before.lifetime) &&
			wifiRadioIdentity.state.rows.get(parent)?.incarnation ===
				radio?.incarnation
		);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return false;
	}
}

/** Fresh association and exact-phy legality; cached scan/country data cannot admit up. */
export async function readHybridStationChannel(
	ifname: string,
	onRefusal?: (evidence: HybridChannelRefusal) => void,
): Promise<HybridStationChannel | undefined> {
	const evidence: HybridChannelEvidence = {
		stationAssociated: null,
		frequencyBand: null,
		channelPermitted: null,
	};
	const refuse = (subReason: HybridChannelRefusal["subReason"]): undefined => {
		onRefusal?.({ ...evidence, subReason });
		return undefined;
	};
	try {
		const parent = argMatch(ID_RE, ifname);
		const before = await sampleRadio(parent, radioIdentityReaders, undefined);
		if (!before) return refuse("parent-sample-unavailable");
		const radio = wifiRadioIdentity.state.rows.get(parent);
		if (!radio?.lifetime || !sameLifetime(before.lifetime, radio.lifetime))
			return refuse("parent-identity-mismatch");
		const uuid = (await nmDeviceProp(parent, "GENERAL.CON-UUID"))?.[0];
		const info = await interfaceRunner("iw", ["dev", parent, "info"]);
		const link = await interfaceRunner("iw", ["dev", parent, "link"]);
		const bssid =
			/^Connected to\s+([0-9a-f]{2}(?::[0-9a-f]{2}){5})\s+\(on\s+(\S+)\)/im.exec(
				link,
			);
		const frequency = Number(
			/^\s*freq:\s*(\d+(?:\.\d+)?)\s*$/m.exec(link)?.[1],
		);
		const disconnected = link.trim() === IW_DISCONNECTED;
		evidence.stationAssociated = bssid
			? bssid[2] === parent
			: disconnected
				? false
				: null;
		evidence.frequencyBand = hybridFrequencyBand(frequency);
		const channelInfo = /^\s*channel\s+(\d+)\s+\((\d+(?:\.\d+)?) MHz\)/m.exec(
			info,
		);
		const managed =
			parentInterfaceType(info, parent, before.lifetime) === "managed";
		if (disconnected && managed) return refuse("not-associated");
		if (!bssid) return refuse("station-link-mismatch");
		if (!uuid || uuid === "--") return refuse("station-connection-unavailable");
		if (
			!managed ||
			bssid[2] !== parent ||
			Number(channelInfo?.[2]) !== frequency
		)
			return refuse("station-link-mismatch");
		const phy = `phy${before.lifetime.wiphy}`;
		const phyDump = await interfaceRunner("iw", ["phy", phy, "info"]);
		const combination = fittingApStaCombination(
			phyDump,
			{
				managed: 1,
				ap: 1,
				"p2p-device": 1,
			},
			{ managed: 2, ap: 0, "p2p-device": 1 },
		);
		if (!combination) return refuse("interface-combination-refused");
		const capability = parseInterfaceCombination(combination);
		if (!capability.supported) return refuse("interface-combination-refused");
		const regulatory = await interfaceRunner("iw", ["reg", "get"]);
		if (!parseRegulatoryDomain(regulatory))
			return refuse("regulatory-evidence-unavailable");
		const rules = rulesForPhy(parseRegulatoryRules(regulatory), phy);
		const coveringRules = rules.filter(
			(rule) =>
				rule.startMhz <= frequency - 10 && rule.endMhz >= frequency + 10,
		);
		if (
			!coveringRules.some(
				(rule) =>
					!rule.flags.some((flag) =>
						["no ir", "passive scan", "no ibss", "dfs"].includes(flag),
					),
			)
		) {
			evidence.channelPermitted = false;
			return refuse(
				coveringRules.length ? "dfs-or-no-ir" : "no-permitting-regulatory-rule",
			);
		}
		const derived = deriveApChannels(phyDump, phy, regulatory).find(
			(entry) => entry.freqMhz === frequency,
		);
		if (!derived || derived.channel !== Number(channelInfo?.[1])) {
			evidence.channelPermitted = false;
			return refuse("ap-channel-unavailable");
		}
		evidence.channelPermitted = true;
		let qualificationFailure: HybridQualificationFailure = "unclassified";
		if (
			!isQualifiedNmManagedHybrid(parent, frequency, (reason) => {
				qualificationFailure = reason;
			})
		)
			return refuse(qualificationFailure);
		const after = await sampleRadio(parent, radioIdentityReaders, undefined);
		if (
			!sameLifetime(after?.lifetime, before.lifetime) ||
			wifiRadioIdentity.state.rows.get(parent)?.incarnation !==
				radio.incarnation ||
			(await nmDeviceProp(parent, "GENERAL.CON-UUID"))?.[0] !== uuid
		)
			return refuse("station-identity-changed");
		return {
			identity: JSON.stringify([
				radio.incarnation,
				before.lifetime,
				uuid,
				bssid[1]?.toLowerCase(),
				frequency,
			]),
			frequency,
			sameChannelOnly: capability.sameChannelOnly,
			fields: capability.sameChannelOnly
				? {
						"802-11-wireless.band": derived.band,
						"802-11-wireless.channel": String(derived.channel),
					}
				: {},
		};
	} catch {
		return refuse("channel-read-failed");
	}
}

export async function revalidateHybridStationChannel(
	ifname: string,
	channel: HybridStationChannel,
): Promise<boolean> {
	return (
		(await readHybridStationChannel(ifname))?.identity === channel.identity
	);
}

/** NM's terminal connected AP and the actual SCC frequency must agree. */
export async function confirmHybridActivation(
	parentIfname: string,
	targetIfname: string,
	uuid: string,
	channel: HybridStationChannel,
	receipt?: import("./wifi-hotspot-activity.ts").NmActivationReceipt,
): Promise<boolean> {
	if (!(await revalidateHybridStationChannel(parentIfname, channel)))
		return false;
	const info = await interfaceRunner("iw", [
		"dev",
		argMatch(ID_RE, targetIfname),
		"info",
	]).catch(() => "");
	const props = await nmDeviceProp(
		targetIfname,
		receipt
			? "GENERAL.STATE,GENERAL.NM-MANAGED,GENERAL.CON-UUID,GENERAL.CON-PATH"
			: "GENERAL.STATE,GENERAL.NM-MANAGED,GENERAL.CON-UUID",
	);
	return (
		props?.[0] === "100 (connected)" &&
		props[1] === "yes" &&
		props[2] === uuid &&
		(!receipt ||
			(receipt.ifname === targetIfname && props[3] === receipt.path)) &&
		/^\s*type\s+AP\s*$/m.test(info) &&
		(!channel.sameChannelOnly ||
			Number(/^\s*channel\s+\d+\s+\((\d+(?:\.\d+)?) MHz\)/m.exec(info)?.[1]) ===
				channel.frequency)
	);
}
