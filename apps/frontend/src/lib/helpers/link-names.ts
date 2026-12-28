import { m } from "@ceraui/i18n/svelte";
import type {
	Modem,
	ModemList,
	UpdateTransportUplinkKind,
	UplinkKind,
	WifiStatus,
} from "@ceraui/rpc/schemas";
import { wifiLinkNames } from "./wifi-link-names";

const MAC_NAMED = /^(wl|en|ww)x[0-9a-f]{12}$/;
const INDEXED = /^(wlan|eth|wwan|usb)(\d+)$/;

/** Four hex digits are a display hint, not a unique adapter identifier. */
export function interfaceLabel(
	ifname: string,
	kind?: UplinkKind,
	mode?: "proved",
): string {
	const mac = MAC_NAMED.exec(ifname);
	const indexed = mac ? null : INDEXED.exec(ifname);
	const family = mac?.[1] ?? indexed?.[1];
	const suffix = mac
		? ` (${ifname.slice(-4)})`
		: indexed
			? ` ${Number(indexed[2]) + 1}`
			: "";
	if (mode === "proved") {
		if (kind === "ethernet" && family !== "en" && family !== "eth")
			return `${m["networking.types.ethernet"]()} · ${ifname}`;
		if (kind === "cellular" && family !== "ww" && family !== "wwan")
			return `${m["networking.types.modem"]()} · ${ifname}`;
	}
	switch (family) {
		case "wl":
		case "wlan":
			return kind === undefined || kind === "wifi"
				? m["networking.types.wifi"]() + suffix
				: ifname;
		case "en":
		case "eth":
			return m["networking.types.ethernet"]() + suffix;
		case "ww":
		case "wwan":
			return m["networking.types.modem"]() + suffix;
		case "usb":
			return m["hud.linkName.usbTether"]({ iface: ifname });
		default:
			return ifname;
	}
}

export function modemCarrier(modem: Modem): string | undefined {
	return (
		modem.status?.network?.trim() || modem.sim_network?.trim() || undefined
	);
}

const DONGLE_SLOT = /^dongle(\d+)$/;

/**
 * An isolated (netns) router dongle reports no model; its only name is the
 * backend's `dongle<N>` slot token, a machine token. It is named by its class
 * and slot number instead, on every surface that names it.
 */
export function isolatedDongleLabel(modem: Modem): string | undefined {
	if (modem.device_class !== "router-ethernet" || modem.model?.trim()) {
		return undefined;
	}
	const slot = DONGLE_SLOT.exec(modem.slot_label?.trim() ?? "");
	return slot
		? `${m["network.cellular.class.routerEthernet"]()} ${Number(slot[1]) + 1}`
		: undefined;
}

function modemModel(modem: Modem): string {
	const isolated = isolatedDongleLabel(modem);
	if (isolated) return isolated;
	// Legacy descriptors carry “model - serial” in name, not in a separate field.
	const model = modem.model?.trim() || modem.name?.trim();
	return (
		model?.split(" - ", 1)[0]?.replace(/^(RM\d{3}[A-Z])-[A-Z]{2}$/i, "$1") ||
		modem.slot_label?.trim() ||
		m["networking.types.modem"]()
	);
}

interface InventoryName {
	readonly ifname: string;
	readonly base: string;
	readonly hint: string;
	readonly key: string;
	readonly wasTwin: boolean;
}

export interface LinkNames {
	readonly label: (ifname: string, kind?: UplinkKind) => string;
	readonly inventoryKind?: (ifname: string) => "wifi" | "cellular" | undefined;
	readonly wifiIncarnation?: (ifname: string) => string | undefined;
	readonly wifiRadioLabel?: (ifname: string) => string | undefined;
	/** Visible correlation is needed even when the primary label has a port hint. */
	readonly correlation: (ifname: string) => string | undefined;
}

/** A current radio can supply a hint, but it can't classify a retained row. */
export function wifiObservationLabel(
	kind: "wifi",
	ifname: string,
	radioLabel?: LinkNames["wifiRadioLabel"],
): string;
export function wifiObservationLabel(
	kind: UplinkKind | UpdateTransportUplinkKind | undefined,
	ifname: string,
	radioLabel?: LinkNames["wifiRadioLabel"],
): string | undefined;
export function wifiObservationLabel(
	kind: UplinkKind | UpdateTransportUplinkKind | undefined,
	ifname: string,
	radioLabel?: LinkNames["wifiRadioLabel"],
): string | undefined {
	if (kind !== "wifi") return undefined;
	return radioLabel?.(ifname) ?? m["networking.types.wifi"]();
}

export interface LinkNameSources {
	readonly modems?: ModemList | undefined;
	readonly wifi?: WifiStatus | undefined;
}

const MAX_ABSENT_TWINS = 256;

/** Keep the displayed discriminator when a modem's collision group shrinks. */
export function createLinkNameProjection() {
	// null remembers the ifname *fallback*, not the old ifname after a rename.
	const knownTwins = new Map<string, string | null>();
	return ({ modems, wifi }: LinkNameSources): LinkNames => {
		const groups = new Map<string, InventoryName[]>();
		function add(row: InventoryName) {
			const group = groups.get(row.base);
			if (group) group.push(row);
			else groups.set(row.base, [row]);
		}

		const wifiNames = wifiLinkNames(Object.values(wifi ?? {}));
		const incarnations = new Map<string, string | undefined>();
		for (const { ifname, incarnation } of Object.values(wifi ?? {})) {
			incarnations.set(
				ifname,
				incarnations.has(ifname) ? undefined : incarnation,
			);
		}

		for (const modem of Object.values(modems ?? {})) {
			const { ifname } = modem;
			if (!ifname) continue;
			const model = modemModel(modem);
			const carrier = modem.no_sim ? undefined : modemCarrier(modem);
			const base = carrier ? `${carrier} · ${model}` : model;
			const anchor = modem.stable_key;
			const key = JSON.stringify([
				base,
				anchor === undefined ? "iface" : "port",
				anchor ?? ifname,
			]);
			const remembered = knownTwins.get(key);
			add({
				ifname,
				base,
				hint:
					remembered === null
						? ifname
						: (remembered ?? (modem.port_label?.trim() || ifname)),
				key,
				wasTwin: remembered !== undefined,
			});
		}

		const labels = new Map<string, string>();
		const correlation = new Set<string>();
		const presentTwins = new Set<string>();
		for (const [base, group] of groups) {
			const hints = new Map<string, number>();
			for (const { hint } of group) hints.set(hint, (hints.get(hint) ?? 0) + 1);
			for (const row of group) {
				const { key, wasTwin, hint, ifname } = row;
				const qualified = group.length > 1 || wasTwin;
				const distinctHint = hints.get(hint) === 1 ? hint : ifname;
				if (qualified) {
					// Refresh even a lone survivor, to preserve recency after it leaves.
					knownTwins.delete(key);
					knownTwins.set(key, distinctHint === ifname ? null : distinctHint);
					presentTwins.add(key);
					correlation.add(ifname);
				}
				labels.set(ifname, qualified ? `${base} · ${distinctHint}` : base);
			}
		}
		let absentTwins = knownTwins.size - presentTwins.size;
		for (const key of knownTwins.keys()) {
			if (absentTwins <= MAX_ABSENT_TWINS) break;
			if (presentTwins.has(key)) continue;
			knownTwins.delete(key);
			absentTwins--;
		}
		return {
			label: (ifname, kind) => {
				if (kind === "wifi") {
					return wifiObservationLabel(kind, ifname, (name) =>
						wifiNames.links.get(name),
					);
				}
				return (
					(kind === undefined ? wifiNames.links.get(ifname) : undefined) ??
					(kind === undefined || kind === "cellular"
						? labels.get(ifname)
						: undefined) ??
					interfaceLabel(ifname, kind)
				);
			},
			inventoryKind: (ifname) =>
				wifiNames.links.has(ifname)
					? "wifi"
					: labels.has(ifname)
						? "cellular"
						: undefined,
			wifiRadioLabel: (ifname) => wifiNames.radios.get(ifname),
			wifiIncarnation: (ifname) => incarnations.get(ifname),
			correlation: (ifname) =>
				!wifiNames.links.has(ifname) && correlation.has(ifname)
					? ifname
					: undefined,
		};
	};
}
