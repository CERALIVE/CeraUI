import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import * as runner from "../helpers/run.ts";
import * as nm from "../modules/network/network-manager.ts";
import * as websocket from "../modules/ui/websocket-server.ts";
import {
	handleWifi,
	type NmcliRun,
	setWifiJoinNmcliRunner,
} from "../modules/wifi/wifi.ts";
import {
	addWifiInterface,
	removeWifiInterface,
} from "../modules/wifi/wifi-connections.ts";
import { stampWifiRowIncarnation } from "../modules/wifi/wifi-interface-creation.ts";
import {
	getWifiIdToMacAddress,
	stopWifiUpdateLoopForTest,
	type WifiInterface,
} from "../modules/wifi/wifi-interfaces.ts";
import { nmcliFieldOutput } from "./helpers/nmcli-field-output.ts";
import { mockWifiNameEvidence } from "./helpers/wifi-name-evidence.ts";

const MAC = "02:00:00:00:51:00";
const SSID = "Fixture-Network";
const SAVED = "00000000-0000-4000-8000-000000000051";
const FRESH = "00000000-0000-4000-8000-000000000052";

const PASSWORD = "fixture-correct-password";

const OPEN_AP = "02:00:00:00:51:02";
const OK: NmcliRun = { stdout: "", stderr: "", exitCode: 0 };

type Profile = {
	keyMgmt: string;
	psk?: string;
	wepKey?: string;
};

let profiles: Map<string, Profile>;
let adapter: WifiInterface;
let restore = () => {};

function join(
	ssid = SSID,
	security = "WPA2",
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
			new: { device: 0, ssid, password, security, ...(bssid ? { bssid } : {}) },
		},
	);
	return terminal.promise;
}

beforeEach(() => {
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
			deletion.mockRestore();
			broadcast.mockRestore();
			spawn.mockRestore();
		}
	};
});

afterEach(() => {
	// A replaced open-join radio schedules a real rediscovery that would run in a later file.
	stopWifiUpdateLoopForTest();
	setWifiJoinNmcliRunner(null);
	restore();
	removeWifiInterface(MAC);
	delete getWifiIdToMacAddress()[0];
});

for (const site of ["scan", "add", "activate", "bind"] as const) {
	for (const kind of [
		"steady",
		"vanish",
		"different PHY",
		"tool",
		"new ifindex",
	] as const) {
		test(`independent open ${site} / ${kind}`, async () => {
			const links: Record<
				string,
				Parameters<typeof mockWifiNameEvidence>[0][string]
			> = { wlan0: { assignment: "1", phy: 0, ifindex: 3 } };
			const evidence = mockWifiNameEvidence(links);
			stampWifiRowIncarnation(adapter);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			async function hold(here: typeof site) {
				if (site === here) {
					entered.resolve();
					await release.promise;
				}
			}
			const reads = spyOn(runner, "run").mockImplementation(
				async (_cmd, args) =>
					nmcliFieldOutput(args, (field) =>
						field === "802-11-wireless.ssid" ? SSID : "",
					),
			);
			const scan = spyOn(nm, "nmScanResults").mockImplementation(
				async (fields) => {
					if (!fields.startsWith("BSSID,")) return [""];
					await hold("scan");
					return [
						`${OPEN_AP.replaceAll(":", "\\:")}:${SSID}:Infra::(none):(none)`,
					];
				},
			);
			const namesAtActivation: string[] = [];
			const binding = spyOn(nm, "nmConnSetWifiMacAddress").mockImplementation(
				async () => {
					await hold("bind");
					return true;
				},
			);
			setWifiJoinNmcliRunner(async (args) => {
				if (args[0] === "connection" && args[1] === "add") {
					profiles.set(FRESH, { keyMgmt: "" });
					await hold("add");
					return {
						...OK,
						stdout: `Connection '${SSID}' (${FRESH}) successfully added.`,
					};
				}
				if (!args.includes("up")) throw new Error("unexpected join command");
				const selected = args[args.indexOf("ifname") + 1];
				namesAtActivation.push(`${selected}:${links.wlan0?.ifindex ?? "gone"}`);
				await hold("activate");
				return { ...OK, stdout: "Connection successfully activated" };
			});
			try {
				const flight = join(SSID, "", "", OPEN_AP);
				if (
					!(await Promise.race([
						entered.promise.then(() => true),
						flight.then(() => false),
					]))
				)
					throw new Error("open-join pause not reached");
				if (kind === "vanish") delete links.wlan0;
				if (kind === "different PHY")
					links.wlan0 = { assignment: "1", phy: 1, ifindex: 21 };
				if (kind === "tool")
					links.wlan0 = { assignment: "3", phy: 1, ifindex: 22 };
				if (kind === "new ifindex")
					links.wlan0 = { assignment: "1", phy: 0, ifindex: 23 };
				release.resolve();
				const frame = await flight;
				if (kind === "steady")
					expect(frame).toEqual({ success: true, device: 0 });
				else if (site === "scan" || site === "add") {
					expect(namesAtActivation).toEqual([]);
					expect(frame.success).toBeUndefined();
				} else {
					expect(namesAtActivation).toEqual(["wlan0:3"]);
					if (site === "activate") expect(binding).not.toHaveBeenCalled();
					expect(frame.success).toBeUndefined();
				}
			} finally {
				release.resolve();
				reads.mockRestore();
				scan.mockRestore();
				binding.mockRestore();
				for (const reader of Object.values(evidence)) reader.mockRestore();
			}
		});
	}
}
