import { wifiNetdevIncarnation } from "./wifi-interface-creation.ts";

export type RegisteredVirtualHotspotBinding = {
	readonly ifname: string;
	readonly activeConn: string | null;
	readonly authority?: "registered";
};

export type VirtualHotspotBinding =
	| RegisteredVirtualHotspotBinding
	| {
			readonly ifname: string;
			readonly activeConn: string | null;
			readonly authority: "legacy-stop" | "foreign-observed";
	  };

/** Leg and parent incarnations, captured before the caller's asynchronous proof. */
export type VirtualBindingIncarnation = {
	readonly leg: string;
	readonly parent: string;
};

type BindingOwner = {
	ifname?: string;
	concurrentHotspot?: VirtualHotspotBinding;
	hotspot?: { conn?: string };
	activeConn?: string | null;
	activeMode?: string;
};

type BindingChange =
	| ({
			readonly kind: "set";
			readonly incarnation?: VirtualBindingIncarnation;
	  } & VirtualHotspotBinding)
	| { readonly kind: "pending"; readonly ifname: string }
	| { readonly kind: "associate" }
	| { readonly kind: "clear" }
	| { readonly kind: "retire"; readonly parentConn?: string | null }
	| { readonly kind: "discard"; readonly parentConn?: string | null }
	| {
			readonly kind: "parent";
			readonly connection: string | null;
			readonly mode: string;
	  };

const associatedProfiles = new WeakMap<VirtualHotspotBinding, string>();
const bindingIncarnations = new WeakMap<VirtualHotspotBinding, string>();

function liveIncarnation(
	row: BindingOwner,
	leg: string,
): VirtualBindingIncarnation {
	return {
		leg: wifiNetdevIncarnation(leg),
		parent: wifiNetdevIncarnation(row.ifname ?? ""),
	};
}

const stampKey = ({ leg, parent }: VirtualBindingIncarnation) =>
	JSON.stringify([leg, parent]);

/**
 * Discovery's pre-await capture is the witness of a binding that reached a row
 * without this module; every writer here stamps at registration.
 */
export function witnessVirtualBinding(
	row: BindingOwner,
	incarnation: VirtualBindingIncarnation,
): void {
	const binding = row.concurrentHotspot;
	if (binding && !bindingIncarnations.has(binding))
		bindingIncarnations.set(binding, stampKey(incarnation));
}

/** Missing evidence is never current: every binding is stamped when written. */
export function isVirtualBindingCurrent(row: BindingOwner): boolean {
	const binding = row.concurrentHotspot;
	if (!binding) return false;
	const stamp = bindingIncarnations.get(binding);
	return (
		stamp !== undefined &&
		stamp === stampKey(liveIncarnation(row, binding.ifname))
	);
}
// Retired Stop authority does not erase a reusable inactive profile hint.
const retiredTargets = new WeakMap<BindingOwner, string>();

export function registeredVirtualProfile(
	binding: VirtualHotspotBinding,
): string | null {
	return !isRegisteredVirtualBinding(binding)
		? null
		: (associatedProfiles.get(binding) ?? binding.activeConn);
}

/** An observed leg's profile must name that leg or its parent radio, never another netdev. */
export function pinsObservedLeg(
	pin: string | undefined,
	leg: string,
	parent: string,
): boolean {
	return pin === leg || pin === parent;
}

export function isRegisteredVirtualBinding(
	binding: VirtualHotspotBinding,
): binding is RegisteredVirtualHotspotBinding {
	return binding.authority === undefined || binding.authority === "registered";
}

/** The only writer of virtual bindings and their associated Stop target. */
export function transitionVirtualBinding(
	row: BindingOwner,
	change: BindingChange,
): boolean {
	const previous = row.concurrentHotspot;
	const associated = previous
		? (associatedProfiles.get(previous) ?? previous.activeConn)
		: undefined;
	const cached = row.hotspot?.conn;
	const observedOnly = previous && !isRegisteredVirtualBinding(previous);
	const retire = (
		parentConn: string | null | undefined,
		discard = false,
	): boolean => {
		if (
			!associated ||
			cached !== associated ||
			!row.hotspot ||
			parentConn === cached
		)
			return false;
		const changed = retiredTargets.get(row) !== associated;
		retiredTargets.set(row, associated);
		if (discard || observedOnly) {
			delete row.hotspot.conn;
			retiredTargets.delete(row);
		}
		return changed || discard || Boolean(observedOnly);
	};
	switch (change.kind) {
		case "associate":
			if (previous && isRegisteredVirtualBinding(previous) && cached)
				associatedProfiles.set(previous, cached);
			return false;
		case "pending": {
			if (previous && previous.ifname !== change.ifname) retire(row.activeConn);
			const next = { ifname: change.ifname, activeConn: null };
			const profile = observedOnly
				? undefined
				: (row.hotspot?.conn ?? associated);
			if (profile) associatedProfiles.set(next, profile);
			// Registration: Start has just selected this leg on this parent.
			bindingIncarnations.set(
				next,
				stampKey(liveIncarnation(row, change.ifname)),
			);
			row.concurrentHotspot = next;
			return true;
		}
		case "parent": {
			if (!cached || !row.hotspot) return false;
			const priorParent = row.activeMode === "ap" && row.activeConn === cached;
			const virtualTarget =
				associated === cached || retiredTargets.get(row) === cached;
			if (change.mode === "ap" && change.connection === cached) {
				retiredTargets.delete(row);
				return false;
			}
			if (change.mode === "ap" && (priorParent || virtualTarget)) {
				delete row.hotspot.conn;
				retiredTargets.delete(row);
				return true;
			}
			if (priorParent) retiredTargets.set(row, cached);
			return false;
		}
		case "set": {
			const same =
				previous?.ifname === change.ifname &&
				previous.activeConn === change.activeConn &&
				(previous.authority ?? "registered") ===
					(change.authority ?? "registered");
			const invalidated =
				previous?.ifname !== change.ifname ||
				(change.activeConn !== null && associated !== change.activeConn) ||
				change.activeConn === null;
			const retired = previous && invalidated ? retire(row.activeConn) : false;
			const next: VirtualHotspotBinding =
				same && previous
					? previous
					: !isRegisteredVirtualBinding(change)
						? {
								ifname: change.ifname,
								activeConn: change.activeConn,
								authority: change.authority,
							}
						: { ifname: change.ifname, activeConn: change.activeConn };
			const profile = !isRegisteredVirtualBinding(next)
				? undefined
				: (change.activeConn ?? registeredVirtualProfile(previous ?? next));
			if (profile) associatedProfiles.set(next, profile);
			// A continuing leg keeps the incarnation it was registered on.
			const stamp =
				change.incarnation !== undefined
					? stampKey(change.incarnation)
					: previous?.ifname === change.ifname
						? bindingIncarnations.get(previous)
						: undefined;
			if (stamp !== undefined) bindingIncarnations.set(next, stamp);
			else if (!bindingIncarnations.has(next))
				bindingIncarnations.set(
					next,
					stampKey(liveIncarnation(row, change.ifname)),
				);
			if (change.activeConn && retiredTargets.get(row) === change.activeConn)
				retiredTargets.delete(row);
			row.concurrentHotspot = next;
			return !same || retired;
		}
		case "clear": {
			if (!previous) return false;
			const retired = retire(row.activeConn);
			// An observed leg stays observed when it goes idle; it never becomes registered.
			const next: VirtualHotspotBinding = isRegisteredVirtualBinding(previous)
				? { ifname: previous.ifname, activeConn: null }
				: {
						ifname: previous.ifname,
						activeConn: null,
						authority: previous.authority,
					};
			if (associated && isRegisteredVirtualBinding(next))
				associatedProfiles.set(next, associated);
			bindingIncarnations.set(
				next,
				bindingIncarnations.get(previous) ??
					stampKey(liveIncarnation(row, previous.ifname)),
			);
			row.concurrentHotspot = next;
			return previous.activeConn !== null || retired;
		}
		case "discard":
		case "retire": {
			const retired = retire(
				"parentConn" in change ? change.parentConn : row.activeConn,
				change.kind === "discard",
			);
			if (previous) associatedProfiles.delete(previous);
			delete row.concurrentHotspot;
			return previous !== undefined || retired;
		}
	}
}
