import {
	type DbusTransport,
	type DbusValue,
	isVariant,
	variant,
} from "@ceralive/modem-control/transport";
import {
	type AdmittedWifiStationJoinPlan,
	SAE_STATION_NM_FIELDS,
} from "../wifi/wifi-station-security.ts";
import { type InterfaceCheck, interfaceEffect } from "./interface-effect.ts";
import { nmActivationBus } from "./network-manager-profile-instance.ts";

const NM = "org.freedesktop.NetworkManager";
const SETTINGS = `${NM}.Settings`;
const ROOT = "/org/freedesktop/NetworkManager/Settings";
const WIFI = "802-11-wireless";
const SECURITY = `${WIFI}-security`;
const TO_DISK = 1;
const BLOCK_AUTOCONNECT = 32;

export type Station = {
	readonly plan: AdmittedWifiStationJoinPlan;
	readonly ssid: string;
	/** What the access point broadcasts, when that is not the name's UTF-8. */
	readonly ssidBytes?: Uint8Array | undefined;
	/** The one access point this profile may join. */
	readonly bssid?: string | undefined;
	readonly password?: string | undefined;
};

function macAddressBytes(address: string): Uint8Array {
	return Buffer.from(address.replaceAll(":", ""), "hex");
}

function wepKeyFields(password: string): [string, DbusValue][] {
	return [
		["wep-key0", variant("s", password)],
		["wep-key-type", variant("u", 1)],
	];
}

function securityFields({ plan, password }: Station) {
	if (plan.mode === "open") return [];
	if (!password || password.includes("\0")) return undefined;
	const kind = plan.mode === "sae" ? "sae-only" : plan.security;
	if (kind === "wep")
		return [["key-mgmt", variant("s", "none")], ...wepKeyFields(password)];
	if (kind === "sae-only") {
		const pmf = { required: 3 };
		return [
			[
				"key-mgmt",
				variant(
					"s",
					SAE_STATION_NM_FIELDS["802-11-wireless-security.key-mgmt"],
				),
			],
			[
				"pmf",
				variant(
					"i",
					pmf[SAE_STATION_NM_FIELDS["802-11-wireless-security.pmf"]],
				),
			],
			["psk", variant("s", password)],
		];
	}
	if (kind !== "psk" && kind !== "sae-transition") return undefined;
	return [
		["key-mgmt", variant("s", "wpa-psk")],
		["auth-alg", variant("s", "open")],
		["psk", variant("s", password)],
	];
}

/** NetworkManager alone persists the profile. No credential files or child arguments. */
export async function addStationProfile(
	station: Station,
	current?: InterfaceCheck,
): Promise<string | undefined> {
	const { ssid, plan } = station;
	const security = securityFields(station);
	if (!security || ssid.includes("\0")) return undefined;
	const uuid = crypto.randomUUID();
	const settings: DbusValue[] = [
		[
			"connection",
			[
				["type", variant("s", WIFI)],
				["id", variant("s", ssid)],
				["uuid", variant("s", uuid)],
				["interface-name", variant("s", plan.ifname)],
				["autoconnect", variant("b", plan.mode !== "open")],
			],
		],
		[
			WIFI,
			[
				["mode", variant("s", "infrastructure")],
				[
					"ssid",
					variant("ay", station.ssidBytes ?? new TextEncoder().encode(ssid)),
				],
				...(station.bssid
					? [["bssid", variant("ay", macAddressBytes(station.bssid))]]
					: []),
			],
		],
	];
	if (security.length) settings.push([SECURITY, security]);
	const bus = nmActivationBus.open();
	try {
		await bus.connect();
		const reply = await interfaceEffect(current, () =>
			bus.callMethod({
				destination: NM,
				path: ROOT,
				interface: SETTINGS,
				member: "AddConnection2",
				signature: "a{sa{sv}}ua{sv}",
				args: [settings, TO_DISK | BLOCK_AUTOCONNECT, []],
				timeoutMs: 10000,
			}),
		);
		const path = reply.body[0];
		return typeof path === "string" &&
			/^\/org\/freedesktop\/NetworkManager\/Settings\/\d+$/.test(path)
			? uuid
			: undefined;
	} finally {
		await bus.disconnect();
	}
}

function entry(entries: DbusValue | undefined, name: string) {
	if (!Array.isArray(entries)) return undefined;
	return entries.find(
		(pair): pair is DbusValue[] => Array.isArray(pair) && pair[0] === name,
	)?.[1];
}

function value(entries: DbusValue | undefined, name: string) {
	const field = entry(entries, name);
	return field !== undefined && isVariant(field) ? field.value : undefined;
}

/** A settings path belongs to one daemon lifetime, not to its successor. */
async function settingsOwner(bus: DbusTransport) {
	const reply = await bus.callMethod({
		destination: "org.freedesktop.DBus",
		path: "/org/freedesktop/DBus",
		interface: "org.freedesktop.DBus",
		member: "GetNameOwner",
		signature: "s",
		args: [NM],
		timeoutMs: 1000,
	});
	return reply.body[0];
}

export async function updateStationPassword(
	uuid: string,
	password: string,
	keyMgmt: string,
): Promise<boolean> {
	if (password.includes("\0")) return false;
	const bus = nmActivationBus.open();
	try {
		await bus.connect();
		const destination = await settingsOwner(bus);
		if (typeof destination !== "string" || !destination.startsWith(":"))
			return false;
		const target = await bus.callMethod({
			destination,
			path: ROOT,
			interface: SETTINGS,
			member: "GetConnectionByUuid",
			signature: "s",
			args: [uuid],
			timeoutMs: 1000,
		});
		const path = target.body[0];
		if (typeof path !== "string" || !path.startsWith(`${ROOT}/`)) return false;
		const connection = {
			destination,
			path,
			interface: `${SETTINGS}.Connection`,
		};
		const reply = await bus.callMethod({
			...connection,
			member: "GetSettings",
			timeoutMs: 1000,
		});
		const settings = reply.body[0];
		const security = entry(settings, SECURITY);
		if (
			!Array.isArray(settings) ||
			!Array.isArray(security) ||
			value(entry(settings, "connection"), "uuid") !== uuid ||
			value(security, "key-mgmt") !== keyMgmt
		)
			return false;
		// GetSettings omits secrets. Retain the profile's unrelated settings.
		const secret: [string, DbusValue][] =
			keyMgmt === "none"
				? wepKeyFields(password)
				: [["psk", variant("s", password)]];
		const kept = security.filter(
			(pair) =>
				!secret.some(([name]) => Array.isArray(pair) && pair[0] === name),
		);
		security.splice(0, security.length, ...kept, ...secret);
		await bus.callMethod({
			...connection,
			member: "Update",
			signature: "a{sa{sv}}",
			args: [settings],
			timeoutMs: 10000,
		});
		return true;
	} finally {
		await bus.disconnect();
	}
}
