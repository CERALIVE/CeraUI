import { getConfig, saveConfig } from "../config.ts";
import {
	listPresentPhysicalDevices,
	type PhysicalBondKeys,
} from "../modems/physical-identity.ts";
import { resolveBondPhysicalIdentity } from "../streaming/bond-entry.ts";
import { onNetdevRetired } from "./netdev-lifetime.ts";

const sessionOptOut = new Set<string>();

onNetdevRetired((ifname) => sessionOptOut.delete(ifname));

export function bondPhysicalId(ifname: string): string | undefined {
	const identity = resolveBondPhysicalIdentity(ifname);
	if (identity === undefined || identity.anchor === "ifname") return undefined;
	return identity.linkId;
}

/**
 * Read-only view of the exclusion change a disable would make. A stable key
 * can exclude multiple live rows; deleting a legacy key can also admit a row
 * whose exclusion is not migrated to an observed exact identity.
 */
export function previewBondOptOut(
	target: string,
	identity: PhysicalBondKeys | undefined,
) {
	const stored = getConfig().bond_opt_out;
	const next =
		identity === undefined || identity.anchor === "ifname"
			? stored
			: transitionExactOptOut(
					stored,
					{
						exact: identity.linkId,
						legacy: identity.legacyLinkId,
						optOut: true,
					},
					listPresentPhysicalDevices(),
				);
	return (
		name: string,
		peer: PhysicalBondKeys | undefined,
		phase: "before" | "after",
		bus: BondBusEvidence,
	) => {
		if (sessionOptOut.has(name) || (phase === "after" && name === target))
			return true;
		return hasStoredOptOut(peer, phase === "after" ? next : stored, bus);
	};
}

export type BondBusEvidence = "non-usb" | "maybe-usb" | "unreadable";

type ExactOptOut = NonNullable<ReturnType<typeof getConfig>["bond_opt_out"]>;

function hasSavedExclusion(stored: ExactOptOut | undefined): boolean {
	return Object.values(stored ?? {}).some((value) => value === true);
}

export function hasSavedBondExclusion(): boolean {
	return hasSavedExclusion(getConfig().bond_opt_out);
}

function hasStoredOptOut(
	identity: PhysicalBondKeys | undefined,
	stored: ExactOptOut | undefined,
	bus: BondBusEvidence,
): boolean {
	if (heldBySavedExclusion(identity, stored, bus)) return true;
	if (identity === undefined || identity.anchor === "ifname") return false;
	return (
		stored?.[identity.linkId] === true ||
		(identity.legacyLinkId !== undefined &&
			stored?.[identity.legacyLinkId] === true)
	);
}

function heldBySavedExclusion(
	identity: PhysicalBondKeys | undefined,
	stored: ExactOptOut | undefined,
	bus: BondBusEvidence,
): boolean {
	return (
		(bus === "unreadable" ||
			(bus === "maybe-usb" &&
				(identity === undefined || identity.anchor === "ifname"))) &&
		hasSavedExclusion(stored)
	);
}

export function wouldRemainHeldOnInclude(
	identity: PhysicalBondKeys | undefined,
	bus: BondBusEvidence,
): boolean {
	const stored = getConfig().bond_opt_out;
	if (!heldBySavedExclusion(identity, stored, bus)) return false;
	const next =
		identity === undefined || identity.anchor === "ifname"
			? stored
			: transitionExactOptOut(
					stored,
					{
						exact: identity.linkId,
						legacy: identity.legacyLinkId,
						optOut: false,
					},
					listPresentPhysicalDevices(),
				);
	return heldBySavedExclusion(identity, next, bus);
}

function transitionExactOptOut(
	stored: ExactOptOut | undefined,
	{
		exact,
		legacy,
		optOut,
	}: {
		readonly exact: string;
		readonly legacy: string | undefined;
		readonly optOut: boolean;
	},
	presentDevices: readonly PhysicalBondKeys[],
): ExactOptOut {
	const next = { ...stored };
	if (legacy !== undefined && next[legacy] === true) {
		for (const present of presentDevices) {
			if (present.legacyLinkId === legacy && present.anchor !== "ifname") {
				next[present.linkId] = true;
			}
		}
	}
	if (optOut) next[exact] = true;
	else delete next[exact];
	// Legacy deletion wins even when both identities use the same key.
	if (legacy !== undefined) delete next[legacy];
	return next;
}

export function isBondOptedOut(
	ifname: string,
	bus: BondBusEvidence = "non-usb",
): boolean {
	if (sessionOptOut.has(ifname)) return true;
	const identity = resolveBondPhysicalIdentity(ifname);
	const stored = getConfig().bond_opt_out;
	return hasStoredOptOut(identity, stored, bus);
}

export function setPersistentBondOptOut(
	ifname: string,
	optOut: boolean,
): string | undefined {
	if (optOut) sessionOptOut.add(ifname);
	else sessionOptOut.delete(ifname);
	const physicalId = bondPhysicalId(ifname);
	if (physicalId === undefined) return undefined;

	const stored = getConfig().bond_opt_out;
	const identity = resolveBondPhysicalIdentity(ifname);
	const legacy = identity?.legacyLinkId;
	const next = transitionExactOptOut(
		stored,
		{ exact: physicalId, legacy, optOut },
		listPresentPhysicalDevices(),
	);
	getConfig().bond_opt_out = Object.keys(next).length === 0 ? undefined : next;
	saveConfig();
	return physicalId;
}

export function resetPersistentBondOptOutForTest(): void {
	sessionOptOut.clear();
	getConfig().bond_opt_out = undefined;
}

export function resetSessionBondOptOutForTest(): void {
	sessionOptOut.clear();
}
