import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import * as retry from "../helpers/retry.ts";
import * as runner from "../helpers/run.ts";
import * as nm from "../modules/network/network-manager.ts";
import * as websocket from "../modules/ui/websocket-server.ts";
import {
	handleWifi,
	type NmcliRun,
	setWifiJoinNmcliRunner,
	wifiBuildMsg,
} from "../modules/wifi/wifi.ts";
import {
	addWifiInterface,
	removeWifiInterface,
	wifiUpdateScanResult,
} from "../modules/wifi/wifi-connections.ts";
import { stampWifiRowIncarnation } from "../modules/wifi/wifi-interface-creation.ts";
import {
	getWifiIdToMacAddress,
	stopWifiUpdateLoopForTest,
	type WifiInterface,
} from "../modules/wifi/wifi-interfaces.ts";
import { wifiRadioIdentity } from "../modules/wifi/wifi-radio-identity.ts";
import { nmcliFieldOutput } from "./helpers/nmcli-field-output.ts";
import { mockWifiNameEvidence } from "./helpers/wifi-name-evidence.ts";
import { fakeShadowSysfs } from "./helpers/wifi-radio-equivalence-shadow.ts";
import { stationBus, stationScanRow } from "./helpers/wifi-station-bus.ts";

const MAC = "02:00:00:00:51:00";
const SSID = "Fixture-Network";
const SAVED = "00000000-0000-4000-8000-000000000051";
const FRESH = "00000000-0000-4000-8000-000000000052";
const FIRST = "00000000-0000-4000-8000-000000000053";
const SECOND = "00000000-0000-4000-8000-000000000054";
const PASSWORD = "fixture-correct-password";
const SECURED_AP = "02:00:00:00:51:01";
const OPEN_AP = "02:00:00:00:51:02";
/** Where `fakeShadowSysfs` puts phy 1. */
const OWN_PORT = "platform-equivalence-phy1";
const OK: NmcliRun = { stdout: "", stderr: "", exitCode: 0 };
const REFUSED: NmcliRun = {
	stdout: "",
	stderr: "Error: Secrets were required, but not provided.",
	exitCode: 4,
};

type Profile = {
	keyMgmt: string;
	psk?: string;
	wepKey?: string;
};

let profiles: Map<string, Profile>;
let adapter: WifiInterface;
let restore = () => {};
let bus: ReturnType<typeof stationBus>;

function activate(uuid: string, security: string): NmcliRun {
	const profile = profiles.get(uuid);
	const compatible =
		security === "WEP"
			? profile?.keyMgmt === "none" && profile.wepKey === PASSWORD
			: profile?.keyMgmt === "wpa-psk" && profile.psk === PASSWORD;
	return compatible
		? {
				...OK,
				stdout: "Connection successfully activated",
			}
		: REFUSED;
}

function useTransport(security: string) {
	spyOn(nm, "nmScanResults").mockResolvedValue([
		stationScanRow(SSID, security, { bssid: SECURED_AP }),
	]);
	bus.written = async (fields) => {
		const uuid = fields["connection.uuid"];
		const keyMgmt = fields["802-11-wireless-security.key-mgmt"];
		const psk = fields["802-11-wireless-security.psk"];
		const wepKey = fields["802-11-wireless-security.wep-key0"];
		if (typeof uuid !== "string" || typeof keyMgmt !== "string")
			throw new Error("Missing secured profile");
		profiles.set(uuid, {
			keyMgmt,
			...(typeof psk === "string" ? { psk } : {}),
			...(typeof wepKey === "string" ? { wepKey } : {}),
		});
	};
	setWifiJoinNmcliRunner(async (args) => {
		if (args.includes("connect")) return REFUSED;
		if (args.includes("up")) {
			const uuid =
				args[args.indexOf(args.includes("uuid") ? "uuid" : "up") + 1];
			if (!uuid) throw new Error("Missing fixture UUID");
			return activate(uuid, security);
		}
		throw new Error("Unexpected join command");
	});
}

function join(
	ssid = SSID,
	/** `null` sends no label, as older clients do. */
	security: string | null = "WPA2",
	password = PASSWORD,
	bssid?: string,
) {
	const terminal = Promise.withResolvers<{
		success?: boolean;
		error?: string;
		device: number;
	}>();
	void handleWifi(
		{ send: (frame) => terminal.resolve(JSON.parse(frame).wifi.new) },
		{
			new: {
				device: 0,
				ssid,
				password,
				...(security === null ? {} : { security }),
				...(bssid ? { bssid } : {}),
			},
		},
	);
	return terminal.promise;
}

/** Join and wait until the saved list has been read again. */
async function joinAndRefresh(security: string | null, password: string) {
	const refreshed = Promise.withResolvers<void>();
	spyOn(websocket, "broadcastMsg").mockImplementation(() =>
		refreshed.resolve(),
	);
	const outcome = await join(SSID, security, password);
	await refreshed.promise;
	return outcome;
}

/**
 * Answer nmcli's reads from `profiles`: SAVED carries these pins, every later
 * profile belongs to this adapter. NetworkManager lists a profile as available
 * only where its pins match, and only while it hears the network or the profile
 * says it is hidden.
 */
function pinSavedProfile(pins: Readonly<Record<string, string>>) {
	spyOn(nm, "nmAvailableConnections").mockRestore();
	const field = (uuid: string, name: string) => {
		const values: Readonly<Record<string, string>> = {
			"802-11-wireless.mode": "infrastructure",
			"802-11-wireless.ssid": SSID,
			"802-11-wireless-security.key-mgmt": profiles.get(uuid)?.keyMgmt ?? "",
			...(uuid === SAVED
				? pins
				: {
						"802-11-wireless.mac-address": MAC,
						"connection.interface-name": "wlan0",
					}),
		};
		return values[name] ?? "";
	};
	return spyOn(runner, "run").mockImplementation(async (command, args) => {
		if (command !== "nmcli") throw new Error("Unexpected native command");
		if (!args.includes("device"))
			return nmcliFieldOutput(args, (name) => field(args.at(-1) ?? "", name));
		const heard = (await nm.nmScanResults("SSID", "wlan0"))?.length;
		return [...profiles.keys()]
			.filter(
				(uuid) =>
					(heard || field(uuid, "802-11-wireless.hidden") === "yes") &&
					["", MAC].includes(field(uuid, "802-11-wireless.mac-address")) &&
					["", "wlan0"].includes(field(uuid, "connection.interface-name")) &&
					["", "wlan0"].includes(field(uuid, "match.interface-name")) &&
					["", "*", OWN_PORT].includes(field(uuid, "match.path")),
			)
			.map(
				(uuid, index) =>
					`CONNECTIONS.AVAILABLE-CONNECTIONS[${index + 1}]:${uuid} | ${SSID}`,
			)
			.join("\n");
	});
}

beforeEach(() => {
	bus = stationBus(FRESH, SSID);
	bus.savedKeyMgmt = (uuid) => profiles.get(uuid)?.keyMgmt ?? "";
	profiles = new Map();
	adapter = {
		id: 0,
		ifname: "wlan0",
		conn: null,
		hw: "Fixture Adapter",
		available: new Map(),
		saved: { [SSID]: SAVED },
		savedAll: { [SSID]: [SAVED] },
	};
	addWifiInterface(MAC, adapter);
	getWifiIdToMacAddress()[0] = MAC;
	const binding = spyOn(nm, "nmConnSetWifiMacAddress").mockResolvedValue(true);
	const listing = spyOn(nm, "nmConnsGet").mockResolvedValue([""]);
	const scan = spyOn(nm, "nmScanResults").mockResolvedValue([""]);
	const usable = spyOn(nm, "nmAvailableConnections").mockImplementation(
		async () => new Set(profiles.keys()),
	);
	const deletion = spyOn(nm, "nmConnDelete").mockImplementation(async (uuid) =>
		profiles.delete(uuid),
	);
	const broadcast = spyOn(websocket, "broadcastMsg").mockImplementation(
		() => {},
	);
	const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
		throw new Error("Unexpected native command");
	});
	restore = () => {
		try {
			expect(spawn).not.toHaveBeenCalled();
		} finally {
			binding.mockRestore();
			listing.mockRestore();
			scan.mockRestore();
			usable.mockRestore();
			deletion.mockRestore();
			broadcast.mockRestore();
			spawn.mockRestore();
		}
	};
});

afterEach(() => {
	bus.restore();
	// A replaced open-join radio schedules a real rediscovery that would run in a later file.
	stopWifiUpdateLoopForTest();
	setWifiJoinNmcliRunner(null);
	restore();
	removeWifiInterface(MAC);
	delete getWifiIdToMacAddress()[0];
});

test.each(["missing BSSID", "conflicting BSSID", "Suite B flags"] as const)(
	"an open join with %s never activates or binds a same-name secured profile",
	async (evidence) => {
		profiles.set(SAVED, { keyMgmt: "wpa-psk", psk: PASSWORD });
		const escapeBssid = (bssid: string) => bssid.replaceAll(":", "\\:");
		const openBssid = evidence === "missing BSSID" ? "" : OPEN_AP;
		const securedBssid =
			evidence === "conflicting BSSID" ? OPEN_AP : SECURED_AP;
		const ordered = [
			{ bssid: securedBssid, uuid: SAVED },
			{ bssid: openBssid, uuid: FRESH },
		];
		const openFlags =
			evidence === "Suite B flags" ? "wpa-eap-suite-b-192" : "(none)";
		const scan = spyOn(nm, "nmScanResults").mockImplementation(
			async (fields) =>
				fields.startsWith("IN-USE")
					? [
							`:${escapeBssid(openBssid)}:${SSID}:Infra:1:54 Mbit/s:90:bars:`,
							`:${escapeBssid(securedBssid)}:${SSID}:Infra:1:54 Mbit/s:40:bars:WPA2`,
						]
					: [
							`${escapeBssid(openBssid)}:${SSID}:Infra::(none):${openFlags}`,
							`${escapeBssid(securedBssid)}:${SSID}:Infra:WPA2:(none):psk`,
						],
		);
		const binding = spyOn(nm, "nmConnSetWifiMacAddress").mockResolvedValue(
			true,
		);
		const activations: string[] = [];
		setWifiJoinNmcliRunner(async (args) => {
			const target = args[args.indexOf("connect") + 1];
			const ap = ordered.find((row) => target === SSID || target === row.bssid);
			if (!ap) throw new Error("Unexpected join command");
			activations.push(ap.uuid);
			return {
				...OK,
				stdout: `Device 'wlan0' successfully activated with '${ap.uuid}'.`,
			};
		});
		try {
			await wifiUpdateScanResult();
			expect(adapter.available.get(SSID)).toMatchObject({
				security: "",
				signal: 90,
			});
			const terminal = await join(SSID, "", "", OPEN_AP);
			expect({ activations, bindings: binding.mock.calls, terminal }).toEqual({
				activations: [],
				bindings: [],
				terminal: { error: "open-target-unverified", device: 0 },
			});
			expect(profiles.get(SAVED)).toEqual({
				keyMgmt: "wpa-psk",
				psk: PASSWORD,
			});
		} finally {
			scan.mockRestore();
			binding.mockRestore();
		}
	},
);

test.each([
	"replaced",
	"secured",
	"omitted",
	"lost after verification",
] as const)(
	"an open join tracks the selected AP when its identity is %s",
	async (scenario) => {
		const replacement = "02:00:00:00:51:03";
		const selectedBssid = scenario === "omitted" ? undefined : OPEN_AP;
		const observedBssid = scenario === "replaced" ? replacement : OPEN_AP;
		const escaped = observedBssid.replaceAll(":", "\\:");
		const security =
			scenario === "secured" ? "WPA2:(none):psk" : ":(none):(none)";
		const scan = spyOn(nm, "nmScanResults").mockImplementation(
			async (fields) =>
				fields.startsWith("IN-USE")
					? [`:02\\:00\\:00\\:00\\:51\\:02:${SSID}:Infra:1:54 Mbit/s:90:bars:`]
					: [`${escaped}:${SSID}:Infra:${security}`],
		);
		const binding = spyOn(nm, "nmConnSetWifiMacAddress").mockResolvedValue(
			true,
		);
		const profileAdds = bus.writes;
		const activations: string[][] = [];
		const otherMutations: string[][] = [];
		const frames: { success?: boolean; error?: string; device: number }[] = [];
		const terminal = Promise.withResolvers<void>();
		setWifiJoinNmcliRunner(async (args) => {
			if (args.includes("up")) {
				activations.push(args);
				return scenario === "lost after verification"
					? { ...REFUSED, stderr: "Error: access point not found." }
					: { ...OK, stdout: "Connection successfully activated" };
			}
			otherMutations.push(args);
			return REFUSED;
		});
		try {
			await wifiUpdateScanResult();
			expect(adapter.available.get(SSID)).toMatchObject({
				security: "",
				signal: 90,
			});
			const request = {
				device: 0,
				ssid: SSID,
				password: "",
				security: "",
				...(selectedBssid ? { bssid: selectedBssid } : {}),
			};
			await handleWifi(
				{
					send: (frame) => {
						frames.push(JSON.parse(frame).wifi.new);
						terminal.resolve();
					},
				},
				{ new: request },
			);
			await terminal.promise;

			if (scenario === "lost after verification") {
				expect(profileAdds).toHaveLength(1);
				expect(activations.flat()).not.toContain(SSID);
				expect(profileAdds[0]?.["connection.autoconnect"]).toBe(false);
				expect(activations).toEqual([
					["-w", "15", "conn", "up", FRESH, "ifname", "wlan0", "ap", OPEN_AP],
				]);
				expect(frames).toEqual([{ error: "generic", device: 0 }]);
			} else {
				expect({
					profileAdds,
					activations,
					binding: binding.mock.calls,
					frames,
				}).toEqual({
					profileAdds: [],
					activations: [],
					binding: [],
					frames: [{ error: "open-target-unverified", device: 0 }],
				});
			}
			expect(binding).not.toHaveBeenCalled();
			expect(otherMutations).toEqual([]);
			expect(frames.filter((frame) => frame.success)).toEqual([]);
			expect(adapter.available.get(SSID)?.bssid).toBe(OPEN_AP);
		} finally {
			scan.mockRestore();
			binding.mockRestore();
		}
	},
);

test("an open join writes no secret and pins activation to its verified AP", async () => {
	const wpa2 = { keyMgmt: "wpa-psk", psk: "fixture-wpa2-password" };
	const sae = { keyMgmt: "sae", psk: "fixture-sae-password" };
	profiles.set(SAVED, { ...wpa2 });
	profiles.set(FIRST, { ...sae });
	const listing = spyOn(nm, "nmConnsGet").mockImplementation(async () =>
		[...profiles.keys()].map((uuid) => `${uuid}:802-11-wireless`),
	);
	const reads = spyOn(runner, "run").mockImplementation(
		async (command, args) => {
			const profile = profiles.get(args.at(-1) ?? "");
			if (command !== "nmcli" || !profile)
				throw new Error("Expected a NetworkManager profile read");
			if (args.includes("--show-secrets"))
				throw new Error("Station discovery must not read secrets");
			const fields: Readonly<Record<string, string>> = {
				"802-11-wireless.mode": "infrastructure",
				"802-11-wireless.ssid": SSID,
				"802-11-wireless.mac-address": MAC,
				"802-11-wireless-security.key-mgmt": profile.keyMgmt,
			};
			return nmcliFieldOutput(args, (field) => fields[field]);
		},
	);
	const scan = spyOn(nm, "nmScanResults").mockImplementation(
		async (fields, ifname) => {
			if (!fields.startsWith("BSSID,")) return [""];
			if (ifname !== adapter.ifname)
				throw new Error("Expected the selected radio");
			return [
				`02\\:00\\:00\\:00\\:51\\:02:${SSID}:Infra::(none):(none)`,
				`02\\:00\\:00\\:00\\:51\\:01:${SSID}:Infra:WPA2:(none):psk`,
			];
		},
	);
	const binding = spyOn(nm, "nmConnSetWifiMacAddress").mockResolvedValue(true);
	const activations: { uuid: string; bssid: string }[] = [];
	bus.written = async (fields) => {
		expect(fields["connection.autoconnect"]).toBe(false);
		expect(fields["802-11-wireless.ssid"]).toEqual(
			new TextEncoder().encode(SSID),
		);
		expect(
			Object.keys(fields).some((key) =>
				key.startsWith("802-11-wireless-security."),
			),
		).toBe(false);
		profiles.set(FRESH, { keyMgmt: "" });
	};
	setWifiJoinNmcliRunner(async (args) => {
		if (args.includes("connect")) {
			activations.push({ uuid: SAVED, bssid: SECURED_AP });
			return {
				...OK,
				stdout: `Device 'wlan0' successfully activated with '${SAVED}'.`,
			};
		}
		const uuid = args[args.indexOf("up") + 1];
		const bssid = args[args.indexOf("ap") + 1];
		if (uuid !== FRESH || bssid !== OPEN_AP || !profiles.has(FRESH))
			return REFUSED;
		activations.push({ uuid, bssid });
		return { ...OK, stdout: "Connection successfully activated" };
	});
	try {
		expect(await join(SSID, "", "", OPEN_AP)).toEqual({
			success: true,
			device: 0,
		});
		expect(activations).toEqual([{ uuid: FRESH, bssid: OPEN_AP }]);
		expect(binding.mock.calls).toEqual([[FRESH, MAC, true]]);
		expect([...profiles]).toEqual([
			[SAVED, wpa2],
			[FIRST, sae],
			[FRESH, { keyMgmt: "" }],
		]);
		expect(wifiBuildMsg()["0"]).toMatchObject({
			saved: { [SSID]: FRESH },
			saved_key_mgmt: { [FRESH]: "" },
		});
	} finally {
		listing.mockRestore();
		reads.mockRestore();
		scan.mockRestore();
		binding.mockRestore();
	}
});

test("an open join never activates on a radio that took the name while the profile was added", async () => {
	const links: Record<
		string,
		Parameters<typeof mockWifiNameEvidence>[0][string]
	> = {
		wlan0: { assignment: "1", phy: 0, ifindex: 3 },
	};
	const evidence = mockWifiNameEvidence(links);
	stampWifiRowIncarnation(adapter);
	const reads = spyOn(runner, "run").mockImplementation(async (_cmd, args) =>
		nmcliFieldOutput(args, (field) =>
			field === "802-11-wireless.ssid" ? SSID : "",
		),
	);
	const scan = spyOn(nm, "nmScanResults").mockImplementation(async (fields) =>
		fields.startsWith("BSSID,")
			? [`02\\:00\\:00\\:00\\:51\\:02:${SSID}:Infra::(none):(none)`]
			: [""],
	);
	const activations: string[][] = [];
	bus.written = async () => {
		links.wlan0 = { assignment: "1", phy: 1, ifindex: 23 };
		profiles.set(FRESH, { keyMgmt: "" });
	};
	setWifiJoinNmcliRunner(async (args) => {
		activations.push(args);
		return { ...OK, stdout: "Connection successfully activated" };
	});
	try {
		expect(await join(SSID, "", "", OPEN_AP)).toEqual({
			error: "generic",
			device: 0,
		});
		expect(activations).toEqual([]);
		expect(wifiBuildMsg()["0"]).toBeUndefined();
	} finally {
		reads.mockRestore();
		scan.mockRestore();
		for (const reader of Object.values(evidence)) reader.mockRestore();
	}
});

test("the backend handler refuses blank secured credentials without touching NM", async () => {
	const transport = spyOn(nm, "nmConnsGet");
	const failure = { ...REFUSED, stdout: "", stderr: "" };
	const invocations: string[][] = [];
	setWifiJoinNmcliRunner(async (args) => {
		invocations.push(args);
		return failure;
	});
	try {
		expect(await join(SSID, "SAE", "")).toEqual({
			error: "generic",
			device: 0,
		});
		expect(invocations).toEqual([]);
		expect(transport).not.toHaveBeenCalled();
	} finally {
		transport.mockRestore();
	}
});

test.each([
	["WPA2", "sae"],
	["WPA2", "wpa-eap"],
	["WPA2 802.1X", "wpa-psk"],
	["WPA3-Enterprise", "wpa-psk"],
	["WEP", "wpa-psk"],
	["", "wpa-psk"],
	["WPA2", undefined],
] as const)(
	"a %s join leaves incompatible saved %s credentials untouched",
	async (security, keyMgmt) => {
		const original = {
			keyMgmt: keyMgmt ?? "unknown",
			psk: "fixture-original-password",
		};
		profiles.set(SAVED, { ...original });
		const fields = spyOn(nm, "nmConnGetFields").mockResolvedValue(
			keyMgmt === undefined ? undefined : [keyMgmt],
		);
		useTransport(security);
		try {
			const result = await join(SSID, security);
			expect(profiles.get(SAVED)).toEqual(original);
			const provisioned = !/802\.1X|ENTERPRISE|^$/i.test(security);
			// A password for an open network is refused before NetworkManager is asked.
			expect(result).toEqual(
				provisioned
					? { success: true, device: 0 }
					: { error: security === "" ? "generic" : "auth", device: 0 },
			);
			expect(profiles.has(FRESH)).toBe(provisioned);
		} finally {
			fields.mockRestore();
		}
	},
);

test("a WEP password retry repairs the effective key without writing PSK", async () => {
	profiles.set(SAVED, { keyMgmt: "none", wepKey: "fixture-old-wep-key" });
	const fields = spyOn(nm, "nmConnGetFields").mockResolvedValue(["none"]);
	useTransport("WEP");
	try {
		const result = await join(SSID, "WEP");
		expect(result).toEqual({ success: true, device: 0 });
		expect([...profiles.values()].every((profile) => !profile.psk)).toBe(true);
		expect(
			[...profiles.values()].some((profile) => profile.wepKey === PASSWORD),
		).toBe(true);
	} finally {
		fields.mockRestore();
	}
});

test.each(["WPA1 WPA2", "WPA2", "WPA2-Personal", "WPA2 WPA3"])(
	"a compatible %s password retry repairs the retained UUID",
	async (security) => {
		profiles.set(SAVED, { keyMgmt: "wpa-psk", psk: "fixture-wrong-password" });
		const fields = spyOn(nm, "nmConnGetFields").mockResolvedValue(["wpa-psk"]);
		useTransport(security);
		try {
			expect(await join(SSID, security)).toEqual({ success: true, device: 0 });
			expect([...profiles]).toEqual([
				[SAVED, { keyMgmt: "wpa-psk", psk: PASSWORD }],
			]);
		} finally {
			fields.mockRestore();
		}
	},
);

test("a retry finds the password profile saved beside an enterprise one", async () => {
	const enterprise = { keyMgmt: "wpa-eap" };
	profiles.set(SAVED, { ...enterprise });
	profiles.set(FIRST, { keyMgmt: "wpa-psk", psk: "fixture-wrong-password" });
	adapter.savedAll = { [SSID]: [SAVED, FIRST] };
	const fields = spyOn(nm, "nmConnGetFields").mockImplementation(
		async (uuid) => [profiles.get(uuid)?.keyMgmt ?? ""] as never,
	);
	useTransport("WPA2");
	try {
		expect(await join()).toEqual({ success: true, device: 0 });
		expect([...profiles]).toEqual([
			[SAVED, enterprise],
			[FIRST, { keyMgmt: "wpa-psk", psk: PASSWORD }],
		]);
	} finally {
		fields.mockRestore();
	}
});

test.each([
	[SECURED_AP, [SAVED]],
	["02:00:00:00:51:09", [SAVED, FRESH]],
] as const)(
	"a profile tied to one router serves only that router, now at %s",
	async (bssid, kept) => {
		profiles.set(SAVED, { keyMgmt: "none", wepKey: "fixture-old-wep-key" });
		const fields = spyOn(nm, "nmConnGetFields").mockImplementation(
			async (uuid) =>
				[
					profiles.get(uuid)?.keyMgmt ?? "",
					uuid === SAVED ? SECURED_AP : "",
				] as never,
		);
		useTransport("WEP");
		spyOn(nm, "nmScanResults").mockResolvedValue([
			stationScanRow(SSID, "WEP", { bssid }),
		]);
		try {
			expect(await join(SSID, "WEP")).toEqual({ success: true, device: 0 });
			expect([...profiles.keys()]).toEqual([...kept]);
			expect(profiles.get(kept.at(-1) ?? "")?.wepKey).toBe(PASSWORD);
		} finally {
			fields.mockRestore();
		}
	},
);

test.each([
	["WPA2 802.1X", "pair_ccmp psk 802.1X", "psk"],
	["WPA3-Enterprise", "pair_ccmp psk 802.1X", "psk"],
	["WEP", "(none)", "wepKey"],
] as const)(
	"a wrong password, the right one and a rejoin on %s share one profile",
	async (security, rsn, secret) => {
		adapter.saved = {};
		adapter.savedAll = {};
		bus.random
			.mockReturnValueOnce(FIRST)
			.mockReturnValueOnce(SECOND)
			.mockReturnValueOnce(FRESH);
		useTransport(security);
		spyOn(nm, "nmScanResults").mockResolvedValue([
			stationScanRow(SSID, security, { rsn }),
		]);
		spyOn(nm, "nmConnsGet").mockImplementation(async () =>
			[...profiles.keys()].map((uuid) => `${uuid}:802-11-wireless`),
		);
		const fields = spyOn(nm, "nmConnGetFields").mockImplementation(
			async (uuid, names) => {
				const values: Readonly<Record<string, string>> = {
					"802-11-wireless.mode": "infrastructure",
					"802-11-wireless.ssid": SSID,
					"802-11-wireless.mac-address": MAC,
					"802-11-wireless-security.key-mgmt":
						profiles.get(uuid)?.keyMgmt ?? "",
				};
				return names.map((name) => values[name] ?? "") as never;
			},
		);
		const attempt = (password: string) => joinAndRefresh(security, password);
		try {
			expect(await attempt("fixture-wrong-password")).toEqual({
				error: "auth",
				device: 0,
			});
			expect(adapter.saved[SSID]).toBe(FIRST);
			expect(await attempt(PASSWORD)).toEqual({ success: true, device: 0 });
			expect(await attempt(PASSWORD)).toEqual({ success: true, device: 0 });
			expect([...profiles.keys()]).toEqual([FIRST]);
			expect(profiles.get(FIRST)?.[secret]).toBe(PASSWORD);
		} finally {
			fields.mockRestore();
		}
	},
);

const ELSEWHERE = [
	["an absent adapter", "802-11-wireless.mac-address", "02:11:22:33:44:55"],
	["another interface", "connection.interface-name", "wlan1"],
	["another interface rule", "match.interface-name", "wlan1"],
	["another port", "match.path", "platform-equivalence-phy2"],
] as const;

describe.each([
	["an unlabelled", null, "WPA2", "pair_ccmp psk"],
	["a WEP", "WEP", "WEP", "(none)"],
	["a mixed 802.1X", "WPA2 802.1X", "WPA2 802.1X", "pair_ccmp psk 802.1X"],
	["a WPA2", "WPA2", "WPA2", "pair_ccmp psk"],
] as const)("%s join", (_, security, onAir, rsn) => {
	const profile = (password: string): Profile =>
		onAir === "WEP"
			? { keyMgmt: "none", wepKey: password }
			: { keyMgmt: "wpa-psk", psk: password };

	test.each(ELSEWHERE)(
		"leaves the password saved for %s alone and keeps one profile of its own",
		async (_place, pin, value) => {
			const original = profile("fixture-original-password");
			profiles.set(SAVED, { ...original });
			bus.random.mockReturnValueOnce(FRESH).mockReturnValueOnce(SECOND);
			useTransport(onAir);
			spyOn(nm, "nmScanResults").mockResolvedValue([
				stationScanRow(SSID, onAir, { rsn }),
			]);
			spyOn(nm, "nmConnsGet").mockImplementation(async () =>
				[...profiles.keys()].map((uuid) => `${uuid}:802-11-wireless`),
			);
			const reads = pinSavedProfile({ [pin]: value });
			try {
				expect(
					await joinAndRefresh(security, "fixture-wrong-password"),
				).toEqual({ error: "auth", device: 0 });
				expect(await joinAndRefresh(security, PASSWORD)).toEqual({
					success: true,
					device: 0,
				});
				expect([...profiles]).toEqual([
					[SAVED, original],
					[FRESH, profile(PASSWORD)],
				]);
			} finally {
				reads.mockRestore();
			}
		},
	);
});

test.each([
	["its own port", true, { "match.path": OWN_PORT }],
	["its own interface rule", true, { "match.interface-name": "wlan0" }],
	[
		"any port, for a hidden network",
		true,
		{ "match.path": "*", "802-11-wireless.hidden": "yes" },
	],
	["another port", false, { "match.path": "platform-equivalence-phy2" }],
	["another interface rule", false, { "match.interface-name": "wlan1" }],
] as const)(
	"a WPA2 retry the scan misses reuses a profile pinned to %s: %p",
	async (_, reused, pins) => {
		const original = { keyMgmt: "wpa-psk", psk: "fixture-original-password" };
		profiles.set(SAVED, { ...original });
		useTransport("WPA2");
		spyOn(nm, "nmScanResults").mockResolvedValue([]);
		const restoreSysfs = await fakeShadowSysfs(() => [
			{
				ifname: "wlan0",
				operational: MAC,
				permanent: MAC,
				ifindex: 10,
				phy: 1,
				state: "disconnected",
			},
		]);
		await wifiRadioIdentity.discover([{ ifname: "wlan0", row: adapter }]);
		const reads = pinSavedProfile(pins);
		try {
			expect(await join()).toEqual(
				reused ? { success: true, device: 0 } : { error: "generic", device: 0 },
			);
			expect([...profiles]).toEqual([
				[SAVED, reused ? { ...original, psk: PASSWORD } : original],
			]);
		} finally {
			reads.mockRestore();
			await restoreSysfs();
		}
	},
);

test.each([
	["band", "a", false],
	["channel", "36", false],
	["band", "bg", true],
	["channel", "6", true],
] as const)(
	"a profile locked to %s %s serves a 2.4 GHz access point: %p",
	async (setting, value, reused) => {
		const original = { keyMgmt: "wpa-psk", psk: "fixture-original-password" };
		profiles.set(SAVED, { ...original });
		useTransport("WPA2");
		// A weaker 5 GHz twin is why NetworkManager still lists the profile.
		spyOn(nm, "nmScanResults").mockResolvedValue([
			stationScanRow(SSID, "WPA2", { bssid: SECURED_AP }),
			stationScanRow(SSID, "WPA2", { channel: "36", freq: "5180 MHz" }),
		]);
		const reads = pinSavedProfile({ [`802-11-wireless.${setting}`]: value });
		try {
			expect(await join(SSID, null)).toEqual({ success: true, device: 0 });
			const joined = { keyMgmt: "wpa-psk", psk: PASSWORD };
			expect([...profiles]).toEqual(
				reused
					? [[SAVED, joined]]
					: [
							[SAVED, original],
							[FRESH, joined],
						],
			);
		} finally {
			reads.mockRestore();
		}
	},
);

test.each(["available", "unavailable", "throwing"] as const)(
	"overlapping failed joins retain staged and pending profiles through %s listing",
	async (availability) => {
		const firstStarted = Promise.withResolvers<void>();
		const secondStarted = Promise.withResolvers<void>();
		const firstReply = Promise.withResolvers<NmcliRun>();
		const secondReply = Promise.withResolvers<NmcliRun>();
		const firstRefresh = Promise.withResolvers<void>();
		const secondRefresh = Promise.withResolvers<void>();
		const events: (
			| { readonly reply: string; readonly value: unknown }
			| { readonly refresh: "published" | "exhausted" }
		)[] = [];
		let refreshes = 0;
		const finishRefresh = (result: "published" | "exhausted") => {
			events.push({ refresh: result });
			(refreshes++ === 0 ? firstRefresh : secondRefresh).resolve();
		};
		const broadcast = spyOn(websocket, "broadcastMsg").mockImplementation(() =>
			finishRefresh("published"),
		);
		const poll = retry.pollWithBackoff;
		const inventory = spyOn(retry, "pollWithBackoff").mockImplementation(
			<T>(
				read: () => Promise<T | null | undefined>,
				options: Parameters<typeof poll<T>>[1],
			) =>
				poll(read, {
					...options,
					onExhausted: (error) => {
						options.onExhausted?.(error);
						finishRefresh("exhausted");
					},
				}),
		);
		const deletion = spyOn(nm, "nmConnDelete").mockImplementation(
			async (uuid) => {
				if (availability === "throwing")
					throw new Error("Fixture delete transport unavailable");
				return profiles.delete(uuid);
			},
		);
		profiles.set(SAVED, { keyMgmt: "wpa-psk", psk: "fixture-staged" });
		const listing = spyOn(nm, "nmConnsGet").mockImplementation(
			async (fields) => {
				const names = fields.split(",");
				const fieldSet = [...names].sort().join(",");
				if (fieldSet !== "type,uuid" && fieldSet !== "timestamp,type,uuid")
					throw new Error("Unexpected profile listing fields");
				if (availability === "throwing")
					throw new Error("Fixture list transport unavailable");
				return availability === "available"
					? [...profiles.keys()].map((uuid) => {
							const values: Readonly<Record<string, string>> = {
								uuid,
								type: "802-11-wireless",
								timestamp: "0",
							};
							return names.map((name) => values[name]).join(":");
						})
					: undefined;
			},
		);
		const fields = spyOn(nm, "nmConnGetFields").mockResolvedValue([
			"infrastructure",
			SSID,
			MAC,
		]);
		bus.random.mockReturnValueOnce(FIRST).mockReturnValueOnce(SECOND);
		spyOn(nm, "nmScanResults").mockResolvedValue([
			stationScanRow("Fixture-First", "WPA2"),
			stationScanRow("Fixture-Second", "WPA2"),
		]);
		bus.written = async (fields) => {
			const id = fields["connection.uuid"];
			if (id !== FIRST && id !== SECOND) throw new Error("Unexpected add");
			expect(fields["connection.id"]).toBe(
				id === FIRST ? "Fixture-First" : "Fixture-Second",
			);
			profiles.set(id, { keyMgmt: "wpa-psk" });
		};
		setWifiJoinNmcliRunner(async (args) => {
			const uuid = args[args.indexOf("up") + 1];
			if (uuid === FIRST) {
				firstStarted.resolve();
				return firstReply.promise;
			}
			if (uuid !== SECOND) throw new Error("Unexpected join");
			secondStarted.resolve();
			return secondReply.promise;
		});
		const startJoin = (ssid: string) => {
			const terminal = Promise.withResolvers<void>();
			// Secured joins dispatch without returning a completion promise.
			void handleWifi(
				{
					send: (frame) => {
						events.push({ reply: ssid, value: JSON.parse(frame).wifi.new });
						terminal.resolve();
					},
				},
				{ new: { device: 0, ssid, password: PASSWORD, security: "WPA2" } },
			);
			return terminal.promise;
		};
		try {
			const first = startJoin("Fixture-First");
			await firstStarted.promise;
			const second = startJoin("Fixture-Second");
			await secondStarted.promise;
			firstReply.resolve(REFUSED);
			await Promise.all([first, firstRefresh.promise]);
			const whileSecondPending = [...profiles.keys()];
			const firstListAttempts = listing.mock.calls.length;
			secondReply.resolve(REFUSED);
			await Promise.all([second, secondRefresh.promise]);
			await Promise.all(inventory.mock.results.map((result) => result.value));

			expect(whileSecondPending).toEqual([SAVED, FIRST, SECOND]);
			expect([...profiles.keys()]).toEqual([SAVED, FIRST, SECOND]);
			// Check calls observed through the reply and refresh receipts,
			// not work that might be scheduled after those receipts.
			const cleanupQueries = listing.mock.calls
				.map(([fields]) => fields)
				.filter((fields) =>
					fields
						.split(",")
						.some((field) => field.trim().toLowerCase() === "timestamp"),
				);
			expect(cleanupQueries).toEqual([]);
			expect(deletion).not.toHaveBeenCalled();
			const available = availability === "available";
			const auth = { error: "auth", device: 0 };
			const refresh = {
				refresh: available ? "published" : "exhausted",
			} as const;
			expect(events).toEqual([
				{ reply: "Fixture-First", value: auth },
				refresh,
				{ reply: "Fixture-Second", value: auth },
				refresh,
			]);
			expect(inventory).toHaveBeenCalledTimes(2);
			if (available) {
				expect(listing).toHaveBeenCalledTimes(2);
			} else {
				expect(firstListAttempts).toBeGreaterThan(1);
				expect(listing.mock.calls.length - firstListAttempts).toBeGreaterThan(
					1,
				);
			}
			expect(broadcast).toHaveBeenCalledTimes(available ? 2 : 0);
			expect(wifiBuildMsg()["0"]?.saved).toEqual({
				[SSID]: available ? SECOND : SAVED,
			});
			expect(adapter.savedAll).toEqual({
				[SSID]: available ? [SAVED, FIRST, SECOND] : [SAVED],
			});
		} finally {
			firstReply.resolve(REFUSED);
			secondReply.resolve(REFUSED);
			deletion.mockRestore();
			listing.mockRestore();
			fields.mockRestore();
			broadcast.mockRestore();
			inventory.mockRestore();
		}
	},
);
