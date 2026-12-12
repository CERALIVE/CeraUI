import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as runner from "../helpers/run.ts";
import {
	getConfigFilePath,
	loadConfig,
	setConfigFilePath,
} from "../modules/config.ts";
import * as nm from "../modules/network/network-manager.ts";
import {
	getHotspotCredentials,
	initHotspotCredentials,
} from "../modules/wifi/hotspot-credentials.ts";
import * as wifi from "../modules/wifi/wifi.ts";
import { notifyWifiAdapterModeDiscovery } from "../modules/wifi/wifi-adapter-mode-events.ts";
import { startWifiAdapterModeRestore } from "../modules/wifi/wifi-adapter-mode-restore.ts";
import { cancelWifiAdapterReconciliation } from "../modules/wifi/wifi-adapter-reconcile-retry.ts";
import { setApStaCapabilityRunnerForTest } from "../modules/wifi/wifi-ap-sta-capability.ts";
import * as capabilities from "../modules/wifi/wifi-capabilities.ts";
import { observeConcurrentInterfacesAtFirstDiscovery } from "../modules/wifi/wifi-concurrent-interface.ts";
import * as connections from "../modules/wifi/wifi-connections.ts";
import * as deviceList from "../modules/wifi/wifi-device-list.ts";
import {
	defaultHotspotDeps,
	wifiHotspotStart,
} from "../modules/wifi/wifi-hotspot-activation.ts";
import { wifiNameAssignType } from "../modules/wifi/wifi-interface-creation.ts";
import { wifiUpdateDevices } from "../modules/wifi/wifi-interfaces.ts";
import {
	radioIdentityReaders,
	wifiRadioIdentity,
} from "../modules/wifi/wifi-radio-identity.ts";
import {
	nmcliFieldNames,
	nmcliFieldOutput,
} from "./helpers/nmcli-field-output.ts";
import { hybridFixture, MAC } from "./helpers/wifi-hybrid-start.ts";
import { mockWifiNameEvidence } from "./helpers/wifi-name-evidence.ts";
import { savedProfileKeyfile } from "./helpers/wifi-saved-profile-keyfile.ts";

const RADIO = "wlP2p33s0";
const OLD_LEG = "clap-wlan0";
const LEG = "clap-wlP2p33s0";
const PORT = "pci-0000:02:00.0";
const SAVED = {
	conn: "test-ap",
	ssid: "Original AP",
	password: "original-password",
};

async function withRenamedRadio(portPinned: boolean) {
	const sysfs: Record<
		string,
		{ assignment: string; ifindex: number; phy: number }
	> = { [RADIO]: { assignment: "2", ifindex: 4, phy: 0 } };
	mockWifiNameEvidence(sysfs);
	const f = await hybridFixture(false, false, true, RADIO);
	delete f.row.hotspot.conn;
	delete f.row.hotspot.name;
	delete f.row.hotspot.password;
	f.target.objects.delete(LEG);
	spyOn(radioIdentityReaders, "readDevicePath").mockImplementation(
		async (name) => (name === RADIO ? PORT : undefined),
	);
	spyOn(radioIdentityReaders, "listInterfaces").mockImplementation(async () => [
		...f.target.objects.keys(),
	]);
	await f.target.observeParent();
	await observeConcurrentInterfacesAtFirstDiscovery(
		[...f.target.objects.keys()],
		wifiRadioIdentity.state.rows,
	);
	const root = await mkdtemp(join(tmpdir(), "hybrid-rename-"));
	const previousPath = getConfigFilePath();
	const configPath = join(root, "config.json");
	const credentialsPath = join(root, "hotspot_credentials.json");
	await writeFile(
		configPath,
		JSON.stringify({ wifi_modes: { [MAC]: "hybrid" } }),
	);
	setConfigFilePath(configPath);
	await loadConfig();
	await writeFile(
		credentialsPath,
		JSON.stringify({ version: 2, adapters: { [MAC]: SAVED } }),
	);
	await initHotspotCredentials(credentialsPath);
	const profile: Record<string, string> = {
		"match.path": portPinned ? PORT : "",
		"connection.interface-name": OLD_LEG,
		"802-11-wireless.mode": "ap",
		"802-11-wireless.mac-address": MAC,
		"802-11-wireless.ssid": SAVED.ssid,
		"802-11-wireless-security.psk": SAVED.password,
	};
	f.target.bindings.set(SAVED.conn, OLD_LEG);
	f.useSavedProfileForUp((uuid) => (uuid === SAVED.conn ? profile : undefined));
	spyOn(runner, "run").mockImplementation(async (binary, args) => {
		if (binary === "nmcli" && args && nmcliFieldNames(args).length > 0) {
			const uuid = args.at(-1);
			if (uuid === SAVED.conn)
				return nmcliFieldOutput(args, (field) => profile[field] ?? "");
			if (uuid === "station-uuid")
				return nmcliFieldOutput(args, (field) =>
					field === "802-11-wireless.mode" ? "infrastructure" : "",
				);
		}
		throw new Error(`Unexpected command in renamed radio fixture: ${binary}`);
	});
	const keyfile = savedProfileKeyfile(SAVED.conn, profile);
	capabilities.setWifiCapabilityDepsForTest({
		runIw: async (args) =>
			args[0] === "phy"
				? Bun.file(
						new URL(
							"./fixtures/wifi/iw-phy-mt7925-nm-hybrid.txt",
							import.meta.url,
						),
					).text()
				: ((await f.target.run("iw", args)) ?? ""),
		readPhyName: async () => "phy0",
		pathExists: async () => true,
		readNmcliWifiProperties: async () => undefined,
	});
	await capabilities.refreshWifiCapabilities([RADIO]);
	spyOn(defaultHotspotDeps, "nmConnect").mockImplementation(
		f.activationDeps.nmConnect,
	);
	spyOn(defaultHotspotDeps, "nmApConnAdd").mockImplementation(
		f.activationDeps.nmApConnAdd,
	);
	spyOn(defaultHotspotDeps, "nmDisconnect").mockImplementation(
		f.activationDeps.nmDisconnect,
	);
	spyOn(defaultHotspotDeps, "readProfileInstance").mockResolvedValue(undefined);
	spyOn(defaultHotspotDeps, "pruneHotspotConns").mockResolvedValue(undefined);
	spyOn(defaultHotspotDeps, "wifiUpdateSavedConns").mockResolvedValue(
		undefined,
	);
	spyOn(defaultHotspotDeps, "nmConnSetFields").mockImplementation(
		async (uuid, fields) => {
			const result = await f.activationDeps.nmConnSetFields(uuid, fields);
			if (uuid === SAVED.conn && result) {
				Object.assign(profile, fields);
				f.target.bindings.set(uuid, profile["connection.interface-name"] ?? "");
			}
			return result;
		},
	);
	const alloc = defaultHotspotDeps.ensureConcurrentInterface;
	spyOn(defaultHotspotDeps, "ensureConcurrentInterface").mockImplementation(
		async (...args) => {
			const result = await alloc?.(...args);
			const leg = f.target.objects.get(LEG);
			if (leg) sysfs[LEG] = { assignment: "3", ifindex: leg.ifindex, phy: 0 };
			return result;
		},
	);
	spyOn(nm, "nmDevices").mockImplementation(async () => [
		`${RADIO}:wifi:connected:station-uuid`,
		...(f.target.objects.get(LEG)?.type === "AP"
			? [`${LEG}:wifi:connected:${SAVED.conn}`]
			: []),
	]);
	spyOn(deviceList, "wifiDeviceListGetMacAddress").mockImplementation((name) =>
		name === RADIO || name === LEG ? MAC : "",
	);
	spyOn(deviceList, "wifiDeviceListGetInetAddress").mockReturnValue(
		"192.0.2.1",
	);
	spyOn(connections, "wifiUpdateScanResult").mockResolvedValue(true);
	spyOn(connections, "wifiScheduleScanRefresh").mockImplementation(
		() => undefined,
	);
	spyOn(wifi, "wifiUpdateSavedConns").mockResolvedValue(undefined);
	setApStaCapabilityRunnerForTest(
		async (binary, args) => (await f.target.run(binary, args)) ?? "",
	);
	return {
		...f,
		profile,
		removeKeyfileSecret: keyfile.removeSecret,
		boot: async () => {
			const stop = startWifiAdapterModeRestore();
			try {
				await notifyWifiAdapterModeDiscovery();
			} finally {
				stop();
			}
		},
		operatorStart: () => wifiHotspotStart({ device: f.row.id }),
		close: async () => {
			cancelWifiAdapterReconciliation();
			// Undo this test's config redirect before the fixture undoes its own.
			await writeFile(configPath, "{}");
			await loadConfig();
			setConfigFilePath(previousPath);
			await f.restore();
			capabilities.resetWifiCapabilitiesForTest();
			keyfile.close();
			await rm(root, { recursive: true, force: true });
		},
	};
}

async function expectSavedAp(f: Awaited<ReturnType<typeof withRenamedRadio>>) {
	expect(await nm.nmDeviceProp(LEG, "GENERAL.STATE,GENERAL.CON-UUID")).toEqual([
		"100 (connected)",
		SAVED.conn,
	]);
	expect(wifiNameAssignType(LEG)).toBe(3);
	expect(f.profile["connection.interface-name"]).toBe(LEG);
	expect(f.profile["802-11-wireless.ssid"]).toBe(SAVED.ssid);
	expect(f.profile["802-11-wireless-security.psk"]).toBe(SAVED.password);
	expect(getHotspotCredentials(MAC)).toMatchObject(SAVED);
	const previous = wifiRadioIdentity.publishedObservation;
	await wifiUpdateDevices();
	expect(wifiRadioIdentity.publishedObservation).not.toBe(previous);
	expect(wifiRadioIdentity.state.rows.get(RADIO)?.classification).toBe(
		"verified",
	);
	const row = connections.getWifiInterfacesByMacAddress()[MAC];
	expect([
		row?.conn,
		row?.concurrentHotspot?.activeConn,
		row?.concurrentHotspot?.ifname,
	]).toEqual(["station-uuid", SAVED.conn, LEG]);
}

test("renamed Hybrid radio restores the port-pinned profile at boot without changing its credentials", async () => {
	const f = await withRenamedRadio(true);
	try {
		await f.boot();
		await expectSavedAp(f);
		expect(f.profile["match.path"]).toBe(PORT);
	} finally {
		await f.close();
	}
});

test("renamed Hybrid radio leaves an unpinned profile alone at boot and reuses it on operator Start", async () => {
	const f = await withRenamedRadio(false);
	try {
		const before = { ...f.profile };
		await f.boot();
		expect(f.profile).toEqual(before);
		expect(f.effects).toEqual([]);
		expect(
			f.target.calls.filter(
				([binary, ...args]) =>
					binary === "nmcli" || args.includes("add") || args.at(-1) === "del",
			),
		).toEqual([]);
		expect(f.target.objects.has(LEG)).toBe(false);
		expect(f.row.hotspot.conn).toBeUndefined();
		expect(f.row.hotspot.name).toBeUndefined();
		expect(f.row.hotspot.password).toBeUndefined();
		expect(await f.operatorStart()).toEqual({ success: true });
		await expectSavedAp(f);
	} finally {
		await f.close();
	}
});

test("operator Start rejects a displayed password absent from the saved Hybrid keyfile", async () => {
	const f = await withRenamedRadio(false);
	try {
		await f.removeKeyfileSecret();
		expect(await f.operatorStart()).toEqual({
			success: false,
			error: "activation-failed",
		});
		expect(f.effects).toEqual([]);
		expect(f.profile["connection.interface-name"]).toBe(OLD_LEG);
	} finally {
		await f.close();
	}
});
