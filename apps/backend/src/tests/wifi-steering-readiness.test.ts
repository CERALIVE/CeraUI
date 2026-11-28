import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { logger } from "../helpers/logger.ts";
import * as runner from "../helpers/run.ts";
import { getConfig } from "../modules/config.ts";
import { resolveModemPhysicalIdentity } from "../modules/modems/physical-identity-source.ts";
import {
	defaultNetworkIngestDeps,
	resolvePrimaryLanIp,
} from "../modules/network/network-ingest.ts";
import {
	applySharedLanBondGate,
	getNetworkInterfaces,
	handleNetifMonitorEvent,
	NETIF_ERR_HOTSPOT,
	parseIpAddrShow,
	processIfconfigOutput,
	resetNetifSnapshotForTest,
} from "../modules/network/network-interfaces.ts";
import * as nm from "../modules/network/network-manager.ts";
import {
	refreshUsbNetMarkers,
	resetUsbNetMarkers,
} from "../modules/network/router-cellular-scan.ts";
import { UplinkSteeringApplier } from "../modules/network/uplink-steering/applier.ts";
import type { UplinkFlowsResetEvent } from "../modules/network/uplink-steering/contracts.ts";
import { UplinkSteeringCoordinator } from "../modules/network/uplink-steering/coordinator.ts";
import * as routes from "../modules/network/uplink-steering/route-manager.ts";
import { stableUplinkMark } from "../modules/network/uplink-steering/ruleset.ts";
import { readDesiredSteeringState } from "../modules/network/uplink-steering/state-builder.ts";
import {
	getWifiState,
	onWifiChange,
	setWifiState,
} from "../modules/wifi/state/wifi-state.ts";
import { getPersistedWifiAdapterMode } from "../modules/wifi/wifi-adapter-mode-intent.ts";
import * as capabilityApi from "../modules/wifi/wifi-ap-sta-capability.ts";
import {
	resetWifiCapabilitiesForTest,
	setWifiCapabilityDepsForTest,
} from "../modules/wifi/wifi-capabilities.ts";
import * as concurrentApi from "../modules/wifi/wifi-concurrent-interface.ts";
import { concurrentApIfname } from "../modules/wifi/wifi-concurrent-interface.ts";
import * as wifiRegistry from "../modules/wifi/wifi-connections.ts";
import {
	addWifiInterface,
	clearWifiInterfacesForTest,
	getWifiInterfaceByMacAddress,
	getWifiInterfacesByMacAddress,
	wifiCancelScanRefresh,
} from "../modules/wifi/wifi-connections.ts";
import {
	defaultHotspotDeps,
	startHotspotLocked,
} from "../modules/wifi/wifi-hotspot-activation.ts";
import * as hotspotDiscovery from "../modules/wifi/wifi-hotspot-discovery.ts";
import {
	canHotspot,
	isHotspotActive,
} from "../modules/wifi/wifi-hotspot-types.ts";
import { connectionsPermitAdoption } from "../modules/wifi/wifi-hybrid-target-policy.ts";
import {
	resetWifiConnectionModeCache,
	resetWifiInterfaceDiscoveryForTest,
	wifiUpdateDevices,
	wifiZonesReady,
} from "../modules/wifi/wifi-interfaces.ts";
import { setPermanentMacReaderForTest } from "../modules/wifi/wifi-permanent-mac.ts";
import {
	radioIdentityReaders,
	wifiRadioIdentity,
} from "../modules/wifi/wifi-radio-identity.ts";
import { wifiRadioObservation } from "../modules/wifi/wifi-radio-observation.ts";
import { transitionVirtualBinding } from "../modules/wifi/wifi-virtual-binding.ts";
import * as compat from "../rpc/compat.ts";
import { constructedTwinDeps } from "./helpers/constructed-usb-twins.ts";
import { mockWifiNameEvidence } from "./helpers/wifi-name-evidence.ts";

const mac = "02:00:00:00:00:01";
const ap = "test-ap-profile";
const wifiIfnames = ["wlan0", "wlx020000000001", "wlp1s0"] as const;
const snapshot = [
	"wlan0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>",
	"        inet 10.42.0.1  netmask 255.255.255.0",
	`        ether ${mac}`,
	"",
	"wwu1c2: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>",
	"        inet 100.64.1.2  netmask 255.255.255.0",
].join("\n");
let coordinator: UplinkSteeringCoordinator | undefined;

beforeEach(async () => {
	mockWifiNameEvidence({});
	jest.useFakeTimers();
	jest.setSystemTime(0);
	wifiRadioObservation.stop();
	await wifiRadioObservation.settled;
	wifiRadioObservation.reopenForTest();
	resetWifiInterfaceDiscoveryForTest();
	resetWifiConnectionModeCache();
	await wifiRadioIdentity.discover([]);
	clearWifiInterfacesForTest();
	resetUsbNetMarkers();
	processIfconfigOutput(snapshot);
	await refreshUsbNetMarkers(["wlan0", "wwu1c2"], constructedTwinDeps());
	addWifiInterface(mac, {
		id: 0,
		ifname: "wlan0",
		conn: null,
		hw: "Test radio",
		available: new Map(),
		saved: {},
		savedAll: {},
		hotspot: { warnings: {}, availableChannels: ["auto"] },
	});
	onWifiChange(() => undefined);
	setWifiState({});
	setPermanentMacReaderForTest(async () => mac);
	spyOn(nm, "nmDevices").mockResolvedValue([`wlan0:wifi:connected:${ap}`]);
	spyOn(nm, "nmConnGetFields").mockResolvedValue(["ap"]);
	spyOn(hotspotDiscovery, "handleHotspotConn").mockResolvedValue(undefined);
	spyOn(nm, "nmScanResults").mockResolvedValue([""]);
	spyOn(nm, "nmConnsGet").mockResolvedValue([""]);
	spyOn(runner, "run").mockRejectedValue(
		new Error("Unfaked readiness command"),
	);
	spyOn(compat, "broadcastMsg").mockImplementation(() => undefined);
	spyOn(radioIdentityReaders, "readText").mockImplementation(async (path) =>
		path.endsWith("/ifindex") ? "3" : path.endsWith("/index") ? "0" : mac,
	);
	spyOn(radioIdentityReaders, "realpath").mockResolvedValue(
		"/sys/devices/radio/phy0",
	);
	setWifiCapabilityDepsForTest({
		runIw: async () => "",
		readPhyName: async () => undefined,
		pathExists: async () => false,
		readNmcliWifiProperties: async () => new Map(),
		now: () => Date.now(),
	});
});

afterEach(async () => {
	coordinator?.stop();
	coordinator = undefined;
	wifiRadioObservation.stop();
	await wifiRadioObservation.settled;
	wifiCancelScanRefresh();
	resetWifiInterfaceDiscoveryForTest();
	resetWifiConnectionModeCache();
	resetWifiCapabilitiesForTest();
	setPermanentMacReaderForTest(null);
	await wifiRadioIdentity.discover([]);
	clearWifiInterfacesForTest();
	resetUsbNetMarkers();
	processIfconfigOutput("");
	resetNetifSnapshotForTest();
	jest.restoreAllMocks();
	jest.useRealTimers();
});

async function useWifiIfname(ifname: string) {
	const wifi = getWifiInterfaceByMacAddress(mac);
	if (!wifi) throw new Error("Missing fixture radio");
	wifi.ifname = ifname;
	processIfconfigOutput(snapshot.replace("wlan0", ifname));
	await refreshUsbNetMarkers([ifname, "wwu1c2"], constructedTwinDeps());
	spyOn(nm, "nmDevices").mockResolvedValue([`${ifname}:wifi:connected:${ap}`]);
}

function recovered() {
	const identity = resolveModemPhysicalIdentity("wwu1c2").identityKey;
	const effects: string[] = [];
	const deadlines: Array<() => Promise<void>> = [];
	const canceled: boolean[] = [];
	const applier = new UplinkSteeringApplier({
		discoverRoutes: async () => [
			{
				identity,
				mark: stableUplinkMark(identity),
				ifname: "wwu1c2",
				sourceAddress: "100.64.1.2",
				table: "30001",
				managed: false,
			},
		],
		ensureRoute: async (route) => ({ route, changed: false }),
		rollbackRoute: async () => {
			effects.push("rollback");
		},
		removeRoute: async () => {
			effects.push("remove");
		},
		applyRuleset: async () => {
			effects.push("ruleset");
		},
		deactivateSharing: async () => {
			effects.push("deactivate");
		},
		flushConntrack: async () => {
			effects.push("flush");
		},
		setIpForwarding: async () => {},
		publishFlowsReset: () => {},
	});
	spyOn(routes, "planUplinkRoute").mockImplementation(async (candidate) => ({
		...candidate,
		table: "30001",
		managed: false,
	}));
	const controller = new UplinkSteeringCoordinator({
		readDesiredState: (context) => readDesiredSteeringState(undefined, context),
		apply: (previous, next) => applier.apply(previous, next),
		retryCleanup: () => applier.retryPendingCleanup(),
		publishAvailability: () => {},
		now: () => Date.now(),
		schedule: (fire, delay) => {
			expect(delay).toBe(15_000);
			const index = deadlines.length;
			canceled.push(false);
			deadlines.push(async () => {
				if (!canceled[index]) await fire();
			});
			return () => {
				canceled[index] = true;
			};
		},
	});
	coordinator = controller;
	const warn = spyOn(logger, "warn");
	const bypassWarnings = () =>
		warn.mock.calls.filter(
			(args) =>
				String(args[0]) ===
				"uplink steering Wi-Fi zones readiness deadline expired; bypassing classification",
		);
	return { controller, effects, deadlines, bypassWarnings };
}

test.each(
	wifiIfnames.flatMap((ifname) =>
		(
			[
				"nmcli failure",
				"unknown AP mode",
				"skipped device",
				"per-device error",
			] as const
		).map((failure) => ({ ifname, failure })),
	),
)(
	"$ifname recovered sharing survives $failure until the single 15 second bypass",
	async ({ ifname, failure }) => {
		await useWifiIfname(ifname);
		if (failure === "nmcli failure")
			spyOn(nm, "nmDevices").mockResolvedValue(undefined);
		if (failure === "unknown AP mode")
			spyOn(nm, "nmConnGetFields").mockResolvedValue(undefined);
		if (failure === "skipped device")
			spyOn(nm, "nmDevices").mockResolvedValue([]);
		if (failure === "per-device error")
			spyOn(nm, "nmConnGetFields").mockRejectedValue(
				new Error("mode read failed"),
			);
		const h = recovered();
		await h.controller.requestReconcile();
		await wifiUpdateDevices();
		expect(wifiZonesReady()).toBe(false);
		jest.advanceTimersByTime(14_900);
		await h.controller.requestReconcile();
		expect(h.effects).toEqual([]);
		expect(h.bypassWarnings()).toHaveLength(0);
		jest.advanceTimersByTime(100);
		await h.deadlines[0]?.();
		expect(h.bypassWarnings()).toHaveLength(1);
		expect(h.effects).toEqual(["deactivate", "flush", "remove"]);
		await h.controller.requestReconcile();
		expect(h.bypassWarnings()).toHaveLength(1);
	},
);

test.each(wifiIfnames)(
	"%s failed first refresh followed by a classified AP keeps matching routes without a bypass warning",
	async (ifname) => {
		await useWifiIfname(ifname);
		const devices = spyOn(nm, "nmDevices").mockResolvedValue(undefined);
		const h = recovered();
		await h.controller.requestReconcile();
		await wifiUpdateDevices();
		await h.controller.requestReconcile();
		devices.mockResolvedValue([`${ifname}:wifi:connected:${ap}`]);
		jest.advanceTimersByTime(10_000);
		await wifiUpdateDevices();
		expect(wifiZonesReady()).toBe(true);
		await h.controller.requestReconcile();
		expect(h.effects).toEqual(["ruleset"]);
		expect(h.controller.appliedState()?.uplinks[0]?.identity).toStartWith(
			"id-path:",
		);
		jest.advanceTimersByTime(5_000);
		await h.deadlines[0]?.();
		expect(h.bypassWarnings()).toHaveLength(0);
	},
);

test("a promise-gated Wi-Fi refresh cannot publish an empty sharing state before AP classification", async () => {
	const gate = Promise.withResolvers<string[]>();
	spyOn(nm, "nmDevices").mockReturnValue(gate.promise);
	const h = recovered();
	const refreshing = wifiUpdateDevices();
	await h.controller.requestReconcile();
	expect(h.effects).toEqual([]);
	expect(getNetworkInterfaces().wlan0?.error).toBe(0);
	gate.resolve([`wlan0:wifi:connected:${ap}`]);
	await refreshing;
	await h.controller.requestReconcile();
	expect(h.effects).toEqual(["ruleset"]);
	expect(h.bypassWarnings()).toHaveLength(0);
});

test("a completed refresh with no active connection classifies the Wi-Fi device", async () => {
	spyOn(nm, "nmDevices").mockResolvedValue(["wlan0:wifi:disconnected:"]);
	await wifiUpdateDevices();
	expect(wifiZonesReady()).toBe(true);
});

test.each(["wlan0", "wlP2p33s0"])(
	"ingest advertises %s only while the Wi-Fi registry observes AP mode",
	async (name) => {
		await useWifiIfname(name);
		await wifiUpdateDevices();
		const netif = getNetworkInterfaces();
		const radio = netif[name];
		expect([radio?.enabled, radio?.error]).toEqual([false, NETIF_ERR_HOTSPOT]);
		const resolve = () =>
			resolvePrimaryLanIp(netif, defaultNetworkIngestDeps.isRadioInApMode);
		expect(resolve()).toBe("10.42.0.1");

		spyOn(nm, "nmDevices").mockResolvedValue([
			`${name}:wifi:connected:station`,
		]);
		spyOn(nm, "nmConnGetFields").mockResolvedValue(["infrastructure"]);
		await wifiUpdateDevices();
		expect(radio?.error).toBe(NETIF_ERR_HOTSPOT);
		expect(resolve()).toBeUndefined();
	},
);

test.each(wifiIfnames)(
	"%s unclassified parent waits while its clap AP remains a client zone after the bypass",
	async (ifname) => {
		await useWifiIfname(ifname);
		const virtualIfname = concurrentApIfname(ifname);
		const parent = getWifiInterfaceByMacAddress(mac);
		if (!parent) throw new Error("Missing fixture radio");
		transitionVirtualBinding(parent, {
			kind: "set",
			ifname: virtualIfname,
			activeConn: ap,
		});
		processIfconfigOutput(
			[
				snapshot
					.replace("wlan0", ifname)
					.replace("        inet 10.42.0.1  netmask 255.255.255.0", ""),
				`${virtualIfname}: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>\n        inet 10.42.0.1  netmask 255.255.255.0`,
			].join("\n\n"),
		);
		spyOn(nm, "nmDevices").mockResolvedValue(undefined);
		const h = recovered();
		await wifiUpdateDevices();
		await h.controller.requestReconcile();
		expect(wifiZonesReady()).toBe(false);
		expect(h.effects).toEqual([]);
		jest.advanceTimersByTime(15_000);
		await h.deadlines[0]?.();
		expect(h.effects).toEqual(["ruleset"]);
		expect(h.controller.appliedState()?.clientZones).toEqual([
			{ ifname: virtualIfname, ipv4Cidr: "10.42.0.0/24" },
		]);
		expect(h.bypassWarnings()).toHaveLength(1);
	},
);

test("a clap AP without a parent netif needs no station classification and retains recovered sharing", async () => {
	const virtualIfname = concurrentApIfname("wlp1s0");
	await useWifiIfname("wlp1s0");
	const parent = getWifiInterfaceByMacAddress(mac);
	if (!parent) throw new Error("Missing fixture radio");
	transitionVirtualBinding(parent, {
		kind: "set",
		ifname: virtualIfname,
		activeConn: ap,
	});
	processIfconfigOutput(snapshot.replace("wlan0", virtualIfname));
	spyOn(nm, "nmDevices").mockResolvedValue(undefined);
	await wifiUpdateDevices();
	const h = recovered();
	await h.controller.requestReconcile();
	expect(wifiZonesReady()).toBe(true);
	expect(h.effects).toEqual(["ruleset"]);
	expect(h.controller.appliedState()?.clientZones).toEqual([
		{ ifname: virtualIfname, ipv4Cidr: "10.42.0.0/24" },
	]);
	expect(h.bypassWarnings()).toHaveLength(0);
});

test.each([
	{ ifname: "wlwg0", type: "wireguard" },
	{ ifname: "wlvendor0", type: "ethernet" },
	{ ifname: "wlp1s0.10", type: "vlan" },
])(
	"$ifname classified as $type does not delay a known AP and recovered modem route",
	async ({ ifname, type }) => {
		processIfconfigOutput(
			`${snapshot}\n\n${ifname}: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>\n        inet 172.22.0.2  netmask 255.255.255.0\n        ether 02:00:00:00:00:02`,
		);
		spyOn(nm, "nmDevices").mockResolvedValue([
			`wlan0:wifi:connected:${ap}`,
			`${ifname}:${type}:connected:other-profile`,
		]);
		const h = recovered();
		await wifiUpdateDevices();
		expect(wifiZonesReady()).toBe(true);
		await h.controller.requestReconcile();
		expect(h.effects).toEqual(["ruleset"]);
		expect(h.controller.appliedState()?.clientZones).toEqual([
			{ ifname: "wlan0", ipv4Cidr: "10.42.0.0/24" },
		]);
		expect(
			h.controller.appliedState()?.uplinks.map((entry) => entry.ifname),
		).toEqual(["wwu1c2"]);
		expect(h.deadlines).toHaveLength(0);
		expect(h.bypassWarnings()).toHaveLength(0);
	},
);

test("a known non-Wi-Fi candidate waits again while a new type listing is pending or fails", async () => {
	processIfconfigOutput(
		"wlwg0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>\n        inet 172.22.0.2  netmask 255.255.255.0",
	);
	const devices = spyOn(nm, "nmDevices").mockResolvedValue([
		"wlwg0:wireguard:connected:vpn-profile",
	]);
	await wifiUpdateDevices();
	expect(wifiZonesReady()).toBe(true);
	const gate = Promise.withResolvers<string[] | undefined>();
	devices.mockReturnValue(gate.promise);
	const refreshing = wifiUpdateDevices();
	expect(wifiZonesReady()).toBe(false);
	gate.resolve(undefined);
	await refreshing;
	expect(wifiZonesReady()).toBe(false);
});

test.each(["", "unknown"])(
	"a candidate with NM type '%s' still waits for radio classification",
	async (type) => {
		spyOn(nm, "nmDevices").mockResolvedValue([`wlan0:${type}:connected:${ap}`]);
		await wifiUpdateDevices();
		expect(wifiZonesReady()).toBe(false);
	},
);

test("discovery ignores an NM Wi-Fi device without a supported name or kernel evidence", async () => {
	processIfconfigOutput(
		`${snapshot}\n\nath0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>\n        ether 02:00:00:00:00:02`,
	);
	spyOn(nm, "nmDevices").mockResolvedValue([
		`wlan0:wifi:connected:${ap}`,
		"ath0:wifi:disconnected:",
	]);
	await wifiUpdateDevices();
	expect(
		Object.values(getWifiInterfacesByMacAddress()).map((entry) => entry.ifname),
	).toEqual(["wlan0"]);
	expect(wifiZonesReady()).toBe(true);
});

test("discovery accepts a kernel-reported radio outside wl names", async () => {
	spyOn(nm, "nmDeviceProp").mockResolvedValue([
		"Test",
		"Radio",
		"no",
		"no",
		"yes",
	]);
	mockWifiNameEvidence({ ath0: { assignment: "1", phy: 1 } });
	setPermanentMacReaderForTest(async (ifname) =>
		ifname === "ath0" ? "02:00:00:00:00:02" : mac,
	);
	// ath0 is its own radio: another ifindex, phy and permanent address.
	spyOn(radioIdentityReaders, "readText").mockImplementation(async (path) =>
		path === "/sys/class/net/ath0/ifindex"
			? "4"
			: path.endsWith("/ifindex")
				? "3"
				: path === "/sys/devices/radio/phy1/index"
					? "1"
					: path.endsWith("/index")
						? "0"
						: path.startsWith("/sys/devices/radio/phy1/")
							? "02:00:00:00:00:02"
							: mac,
	);
	spyOn(radioIdentityReaders, "realpath").mockImplementation(async (path) =>
		path.startsWith("/sys/class/net/ath0/")
			? "/sys/devices/radio/phy1"
			: "/sys/devices/radio/phy0",
	);
	processIfconfigOutput(
		`${snapshot}\n\nath0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>\n        ether 02:00:00:00:00:02`,
	);
	spyOn(nm, "nmDevices").mockResolvedValue([
		`wlan0:wifi:connected:${ap}`,
		"ath0:wifi:disconnected:",
	]);
	await wifiUpdateDevices();
	expect(
		Object.values(getWifiInterfacesByMacAddress()).map((entry) => entry.ifname),
	).toEqual(["wlan0", "ath0"]);
	expect(wifiZonesReady()).toBe(true);
});

test("a kernel-reported radio NetworkManager has not classified yet keeps readiness pending", async () => {
	mockWifiNameEvidence({ ath0: { assignment: "1", phy: 1 } });
	processIfconfigOutput(
		`${snapshot}\n\nath0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>\n        ether 02:00:00:00:00:02`,
	);
	spyOn(nm, "nmDevices").mockResolvedValue([
		`wlan0:wifi:connected:${ap}`,
		"ath0:unknown:unavailable:",
	]);
	await wifiUpdateDevices();
	expect(wifiZonesReady()).toBe(false);
});

test("a radio renamed away from a wl name stays a Wi-Fi candidate by kernel evidence", async () => {
	mockWifiNameEvidence({
		lo: {},
		eth0: {},
		radio0: { assignment: "4", phy: 0, ifindex: 3 },
	});
	spyOn(nm, "nmDeviceProp").mockResolvedValue([
		"Test",
		"Radio",
		"no",
		"no",
		"yes",
	]);
	processIfconfigOutput(snapshot.replace("wlan0", "radio0"));
	spyOn(nm, "nmDevices").mockResolvedValue([`radio0:unknown:connected:${ap}`]);
	await wifiUpdateDevices();
	expect(wifiZonesReady()).toBe(false);
	spyOn(nm, "nmDevices").mockResolvedValue([`radio0:wifi:connected:${ap}`]);
	await wifiUpdateDevices();
	expect(
		Object.values(getWifiInterfacesByMacAddress()).map((entry) => entry.ifname),
	).toEqual(["radio0"]);
	expect(wifiZonesReady()).toBe(true);
});

function fixtureStanza(ifname: string, suffix = "02"): string {
	return `${ifname}: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>\n        inet 192.0.2.19  netmask 255.255.255.0\n        ether 02:00:00:00:00:${suffix}`;
}

test("discovery does not publish a radio removed during scan readback", async () => {
	clearWifiInterfacesForTest();
	mockWifiNameEvidence({ ra0: { assignment: "2", phy: 0, ifindex: 3 } });
	processIfconfigOutput(fixtureStanza("ra0"));
	spyOn(nm, "nmDevices").mockResolvedValue(["ra0:wifi:disconnected:"]);
	spyOn(nm, "nmDeviceProp").mockResolvedValue([
		"Test",
		"Radio",
		"no",
		"no",
		"yes",
	]);
	const started = Promise.withResolvers<void>();
	const scan = Promise.withResolvers<string[]>();
	spyOn(nm, "nmScanResults").mockImplementation(() => {
		started.resolve();
		return scan.promise;
	});
	const published: string[] = [];
	onWifiChange(() => published.push(...Object.keys(getWifiState())));

	const discovery = wifiUpdateDevices();
	try {
		await Promise.race([
			started.promise,
			discovery.then(() => {
				throw new Error("Discovery finished before the scan read");
			}),
		]);
		mockWifiNameEvidence({});
		processIfconfigOutput("");
	} finally {
		scan.resolve([""]);
		await discovery;
	}

	expect(published).toEqual([]);
	expect(Object.keys(getWifiState())).toEqual([]);
});

test.each([
	["identity", "kernel"],
	["metadata", "kernel"],
	["metadata", "tool"],
	["capability", "kernel"],
	["capability", "gone"],
	["station mode", "gone"],
] as const)(
	"discovery drops a %s result if the sampled radio is replaced: %s",
	async (boundary, replacement) => {
		clearWifiInterfacesForTest();
		const name = "ra0";
		mockWifiNameEvidence({ [name]: { assignment: "2", phy: 0, ifindex: 3 } });
		processIfconfigOutput(fixtureStanza(name, "01"));
		spyOn(nm, "nmDevices").mockResolvedValue([
			`${name}:wifi:connected:late-station`,
		]);
		const started = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const lateReads: string[] = [];
		let replaced = false;
		const inserted: string[] = [];
		const insert = wifiRegistry.addWifiInterface;
		spyOn(wifiRegistry, "addWifiInterface").mockImplementation((key, row) => {
			insert(key, row);
			inserted.push(row.ifname);
		});
		const pause = async () => {
			started.resolve();
			await resume.promise;
		};
		spyOn(radioIdentityReaders, "readText").mockImplementation(async (path) => {
			if (boundary === "identity" && path.endsWith("/macaddress"))
				await pause();
			return path.endsWith("/ifindex")
				? "3"
				: path.endsWith("/index")
					? "0"
					: mac;
		});
		spyOn(nm, "nmDeviceProp").mockImplementation(async (_name, fields) => {
			if (!fields.includes("GENERAL.VENDOR")) return [];
			if (replaced) lateReads.push("metadata");
			if (boundary === "metadata") await pause();
			return ["Former", "Radio", "yes", "no", "yes"];
		});
		spyOn(concurrentApi, "isQualifiedNmManagedHybrid").mockReturnValue(true);
		spyOn(capabilityApi, "supportsApStaConcurrency").mockImplementation(
			async () => {
				if (replaced) lateReads.push("capability");
				if (boundary === "capability") await pause();
				return true;
			},
		);
		spyOn(nm, "nmConnGetFields").mockImplementation(async (uuid, fields) => {
			if (boundary === "station mode" && uuid === "late-station") await pause();
			return fields.map(() => "infrastructure") as {
				[K in keyof typeof fields]: string;
			};
		});
		const discovery = wifiUpdateDevices();
		await started.promise;
		mockWifiNameEvidence(
			replacement === "gone"
				? {}
				: {
						[name]: {
							assignment: replacement === "tool" ? "3" : "2",
							phy: 1,
							ifindex: 4,
						},
					},
		);
		processIfconfigOutput(
			replacement === "gone" ? "" : fixtureStanza(name, "0a"),
		);
		replaced = true;
		resume.resolve();
		await discovery;
		expect({
			rows: Object.keys(getWifiInterfacesByMacAddress()),
			published: Object.keys(getWifiState()),
		}).toEqual({ rows: [], published: [] });
		expect(inserted).toEqual([]);
		expect(lateReads).toEqual([]);
		if (boundary === "identity")
			expect(wifiRadioIdentity.state.rows.has(name)).toBe(false);
	},
);

test.each([
	["clap-orphan", "foreign-ap", false],
	["clap-wlan0", "foreign-ap", false],
	["clap-wlan0", "owned-ap", true],
] as const)(
	"discovery only gives a registered Hybrid profile network authority: %s / %s",
	async (leg, active, owned) => {
		const parent = getWifiInterfaceByMacAddress(mac);
		if (!parent || !canHotspot(parent)) throw new Error("Missing parent");
		parent.hotspot.conn = "owned-ap";
		mockWifiNameEvidence({
			wlan0: { assignment: "2", phy: 0, ifindex: 3 },
			[leg]: { assignment: "3", phy: 0, ifindex: 4 },
		});
		processIfconfigOutput(
			`${fixtureStanza("wlan0", "01").replace(/ {8}inet [^\n]+\n/, "")}\n\n${fixtureStanza(leg, "09")}`,
		);
		spyOn(nm, "nmDevices").mockResolvedValue([
			"wlan0:wifi:connected:station",
			`${leg}:wifi:connected:${active}`,
		]);
		spyOn(hotspotDiscovery, "handleHotspotConn").mockRestore();
		spyOn(nm, "nmConnGetFields").mockImplementation(async (uuid, fields) =>
			fields.includes("802-11-wireless.mode")
				? (fields.map(() => (uuid === active ? "ap" : "infrastructure")) as {
						[K in keyof typeof fields]: string;
					})
				: undefined,
		);
		await wifiUpdateDevices();
		const links = getNetworkInterfaces();
		const desired = await readDesiredSteeringState(undefined, {
			zonesReadyBypass: true,
		});
		expect({
			binding: getWifiInterfaceByMacAddress(mac)?.concurrentHotspot?.activeConn,
			ip: resolvePrimaryLanIp(links),
			zones:
				"clientZones" in desired
					? desired.clientZones.map((zone) => zone.ifname)
					: "pending",
		}).toEqual({
			binding: owned ? active : undefined,
			ip: owned ? "192.0.2.19" : undefined,
			zones: owned ? [leg] : [],
		});
	},
);

test.each([
	"current",
	"wrong pin",
	"repinned before details",
	"replacement during pin read",
	"replaced since first discovery",
] as const)(
	"legacy Hybrid visibility requires a current leg and an NM pin to this radio: %s",
	async (scenario) => {
		const leg = "clap-wlan0";
		const uuid = "local-legacy-ap";
		concurrentApi.resetConcurrentInterfaceDepsForTest();
		try {
			mockWifiNameEvidence({
				wlan0: { assignment: "2", phy: 0, ifindex: 3 },
				[leg]: { assignment: "3", phy: 0, ifindex: 4 },
			});
			processIfconfigOutput(
				`${fixtureStanza("wlan0", "01").replace(/ {8}inet [^\n]+\n/, "")}\n\n${fixtureStanza(leg, "09")}`,
			);
			spyOn(nm, "nmDevices").mockResolvedValue([
				"wlan0:wifi:connected:station",
				`${leg}:wifi:connected:${uuid}`,
			]);
			spyOn(nm, "nmConnsGet").mockResolvedValue([`${uuid}:802-11-wireless`]);
			if (scenario === "replaced since first discovery") {
				let legIndex = "9";
				spyOn(radioIdentityReaders, "readText").mockImplementation(
					async (path) =>
						path === `/sys/class/net/${leg}/ifindex`
							? legIndex
							: path.endsWith("/ifindex")
								? "3"
								: path.endsWith("/index")
									? "0"
									: mac,
				);
				await wifiRadioIdentity.discover([
					{ ifname: "wlan0" },
					{ ifname: leg },
				]);
				await concurrentApi.observeConcurrentInterfacesAtFirstDiscovery(
					["wlan0", leg],
					wifiRadioIdentity.state.rows,
				);
				legIndex = "4";
			}
			spyOn(hotspotDiscovery, "handleHotspotConn").mockRestore();
			spyOn(nm, "nmConnGetFields").mockImplementation(async (conn, fields) => {
				if (
					scenario === "replacement during pin read" &&
					conn === uuid &&
					fields.length === 1 &&
					fields[0] === "connection.interface-name"
				) {
					mockWifiNameEvidence({
						wlan0: { assignment: "2", phy: 0, ifindex: 3 },
						[leg]: { assignment: "3", phy: 0, ifindex: 8 },
					});
				}
				return fields.map((field) => {
					switch (field) {
						case "802-11-wireless.mode":
							return conn === uuid ? "ap" : "infrastructure";
						case "connection.interface-name":
							return scenario === "wrong pin" ||
								(scenario === "repinned before details" && fields.length > 1)
								? "clap-other"
								: leg;
						case "802-11-wireless.ssid":
							return "Local legacy AP";
						default:
							return "";
					}
				}) as { [K in keyof typeof fields]: string };
			});

			await wifiUpdateDevices();
			const row = getWifiInterfaceByMacAddress(mac);
			if (!row || !canHotspot(row)) throw new Error("Missing fixture radio");
			const desired = await readDesiredSteeringState(undefined, {
				zonesReadyBypass: true,
			});
			expect({
				visible: isHotspotActive(row),
				registered: wifiRegistry.getRegisteredHybridBinding(leg),
				ip: resolvePrimaryLanIp(getNetworkInterfaces()),
				zones: "clientZones" in desired ? desired.clientZones : "pending",
			}).toEqual({
				visible:
					scenario === "current" ||
					scenario === "replaced since first discovery",
				registered: undefined,
				ip: undefined,
				zones: [],
			});
			expect(row.concurrentHotspot?.activeConn).toBe(
				scenario === "current" || scenario === "replaced since first discovery"
					? uuid
					: undefined,
			);
			if (
				scenario === "current" ||
				scenario === "replaced since first discovery"
			) {
				expect(await connectionsPermitAdoption("wlan0", leg)).toBe(false);
				expect(await startHotspotLocked(mac, row, defaultHotspotDeps)).toEqual({
					success: false,
					error: "activation-failed",
				});
			}
		} finally {
			concurrentApi.resetConcurrentInterfaceDepsForTest();
		}
	},
);

test("saved profile readback cannot publish a row after its radio disappears", async () => {
	clearWifiInterfacesForTest();
	mockWifiNameEvidence({ ra0: { assignment: "2", phy: 0, ifindex: 3 } });
	processIfconfigOutput(fixtureStanza("ra0"));
	spyOn(nm, "nmDevices").mockResolvedValue(["ra0:wifi:disconnected:"]);
	spyOn(nm, "nmDeviceProp").mockResolvedValue([
		"Test",
		"Radio",
		"no",
		"no",
		"yes",
	]);
	spyOn(nm, "nmConnsGet").mockResolvedValue(["saved:802-11-wireless"]);
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const profile = new Map([
		["802-11-wireless.mode", "infrastructure"],
		["802-11-wireless.ssid", "Former station"],
		["802-11-wireless.mac-address", mac],
		["802-11-wireless-security.key-mgmt", "wpa-psk"],
	]);
	spyOn(nm, "nmConnGetFields").mockImplementation(async (uuid, fields) => {
		if (uuid !== "saved") return undefined;
		started.resolve();
		await release.promise;
		return fields.map((field) => profile.get(field) ?? "") as {
			[K in keyof typeof fields]: string;
		};
	});

	const discovery = wifiUpdateDevices();
	let previousRow: ReturnType<typeof getWifiInterfaceByMacAddress>;
	try {
		await Promise.race([
			started.promise,
			discovery.then(() => {
				throw new Error("Discovery finished before the saved profile read");
			}),
		]);
		previousRow = getWifiInterfaceByMacAddress(mac);
		if (!previousRow) throw new Error("Missing radio at profile readback");
		mockWifiNameEvidence({});
		processIfconfigOutput("");
	} finally {
		release.resolve();
		await discovery;
	}

	expect({
		rows: Object.keys(getWifiInterfacesByMacAddress()),
		saved: previousRow.saved,
	}).toEqual({ rows: [], saved: {} });
});

test("deferred identity reconciliation cannot rekey a row after same-name replacement", async () => {
	mockWifiNameEvidence({ wlan0: { assignment: "2", phy: 0, ifindex: 3 } });
	spyOn(nm, "nmDevices").mockResolvedValue(undefined);
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	spyOn(radioIdentityReaders, "readText").mockImplementation(async (path) => {
		if (path.endsWith("/ifindex")) return "3";
		if (path.endsWith("/index")) return "0";
		started.resolve();
		await release.promise;
		return "02:00:00:00:00:09";
	});

	await wifiUpdateDevices();
	jest.advanceTimersByTime(0);
	const deferred = wifiRadioObservation.settled;
	try {
		if (!deferred) throw new Error("Missing deferred discovery sample");
		await Promise.race([
			started.promise,
			deferred.then(() => {
				throw new Error("Deferred reconciliation did not reach identity read");
			}),
		]);
		mockWifiNameEvidence({ wlan0: { assignment: "2", phy: 1, ifindex: 4 } });
	} finally {
		release.resolve();
		await deferred;
	}

	expect(Object.keys(getWifiInterfacesByMacAddress())).toEqual([mac]);
});

test.each([
	["ra0", "unchanged"],
	["ra0", "vanishes"],
	["ra0", "tool replacement"],
	["wlan0", "vanishes"],
] as const)(
	"publishes %s only if still admitted after pending metadata: %s",
	async (name, lifecycle) => {
		clearWifiInterfacesForTest();
		mockWifiNameEvidence({ [name]: { assignment: "2", phy: 0, ifindex: 3 } });
		processIfconfigOutput(fixtureStanza(name));
		spyOn(nm, "nmDevices").mockResolvedValue([`${name}:wifi:disconnected:`]);
		const started = Promise.withResolvers<void>();
		const metadata = Promise.withResolvers<string[]>();
		spyOn(nm, "nmDeviceProp").mockImplementation((ifname, fields) => {
			if (ifname !== name || !fields.includes("GENERAL.VENDOR"))
				return Promise.resolve([]);
			started.resolve();
			return metadata.promise;
		});
		const discovery = wifiUpdateDevices();
		await started.promise;
		if (lifecycle !== "unchanged")
			mockWifiNameEvidence(
				lifecycle === "vanishes"
					? {}
					: { [name]: { assignment: "3", phy: 0, ifindex: 4 } },
			);
		metadata.resolve(["Test", "Radio", "no", "no", "yes"]);
		await discovery;
		expect(
			Object.values(getWifiInterfacesByMacAddress()).map((row) => row.ifname),
		).toEqual(lifecycle === "unchanged" ? [name] : []);
	},
);

test("saved mode resolves by permanent MAC before and after a non-wl rename", async () => {
	const config = getConfig();
	const before = config.wifi_modes;
	config.wifi_modes = { [mac]: "station" };
	try {
		mockWifiNameEvidence({ radio0: { assignment: "4", phy: 0, ifindex: 3 } });
		spyOn(nm, "nmDeviceProp").mockResolvedValue([
			"Test",
			"Radio",
			"no",
			"no",
			"yes",
		]);
		for (const ifname of ["wlan0", "radio0"]) {
			processIfconfigOutput(fixtureStanza(ifname, "01"));
			spyOn(nm, "nmDevices").mockResolvedValue([
				`${ifname}:wifi:disconnected:`,
			]);
			await wifiUpdateDevices();
			const row = getWifiInterfaceByMacAddress(mac);
			expect(row?.ifname).toBe(ifname);
			expect(
				getPersistedWifiAdapterMode(
					wifiRadioIdentity.state.rows.get(ifname)?.key,
				),
			).toBe("station");
			expect(config.wifi_modes).toEqual({ [mac]: "station" });
		}
	} finally {
		config.wifi_modes = before;
	}
});

test.each([
	["wlan0mon", "3", "wifi", "limited"],
	["mon0", "3", "wifi", "verified"],
	["mon0", "3", "unknown", "verified"],
	["eth9", "3", "unknown", "verified"],
	["radio9", "4", "wifi", "verified"],
] as const)(
	"ignores %s assignment %s as a radio/readiness obligation when NM says %s",
	async (ifname, assignment, type, classification) => {
		mockWifiNameEvidence({
			wlan0: { assignment: "1", phy: 0, ifindex: 3 },
			[ifname]: { assignment, phy: 0, ifindex: 4 },
		});
		spyOn(radioIdentityReaders, "readText").mockImplementation(async (path) =>
			path.endsWith("/ifindex")
				? path.includes(`/net/${ifname}/`)
					? "4"
					: "3"
				: path.endsWith("/index")
					? "0"
					: mac,
		);
		spyOn(nm, "nmDeviceProp").mockResolvedValue([
			"Test",
			"Radio",
			"no",
			"no",
			"yes",
		]);
		processIfconfigOutput(`${snapshot}\n\n${fixtureStanza(ifname)}`);
		spyOn(nm, "nmDevices").mockResolvedValue([
			`wlan0:wifi:connected:${ap}`,
			`${ifname}:${type}:disconnected:`,
		]);
		await wifiUpdateDevices();
		expect({
			names: Object.values(getWifiInterfacesByMacAddress()).map(
				(row) => row.ifname,
			),
			ready: wifiZonesReady(),
			classification: wifiRadioIdentity.state.rows.get("wlan0")?.classification,
		}).toEqual({ names: ["wlan0"], ready: true, classification });
	},
);

test.each(["unmanaged", "unavailable"] as const)(
	"an unknown ra0 in NM state %s does not get a row until classified",
	async (state) => {
		clearWifiInterfacesForTest();
		mockWifiNameEvidence({ ra0: { assignment: "2", phy: 0 } });
		processIfconfigOutput(fixtureStanza("ra0"));
		const devices = spyOn(nm, "nmDevices").mockResolvedValue([
			`ra0:unknown:${state}:`,
		]);
		await wifiUpdateDevices();
		expect(Object.keys(getWifiInterfacesByMacAddress())).toEqual([]);
		expect(wifiZonesReady()).toBe(state === "unmanaged");
		devices.mockResolvedValue(["ra0:wifi:disconnected:"]);
		spyOn(nm, "nmDeviceProp").mockResolvedValue([
			"Test",
			"Radio",
			"no",
			"no",
			"yes",
		]);
		await wifiUpdateDevices();
		expect(
			Object.values(getWifiInterfacesByMacAddress()).map((row) => row.ifname),
		).toEqual(["ra0"]);
		expect(wifiZonesReady()).toBe(true);
	},
);

test.each([
	["mlan0", "", "", "yes", "no", "mlan0"],
	["wlan0", "", "", "yes", "no", "wlan0"],
	["wlx020000000001", "", "", "yes", "no", "wlx020000000001"],
	["wlan0", "Vendor", "", "yes", "no", "Vendor"],
	["wlan0", "", "Product", "yes", "no", "Product"],
	["wlan0", "Vendor", "Product", "unknown", "yes", "Vendor Product"],
	["wlan0", "Vendor", "Product", "yes", "unknown", "Vendor Product"],
] as const)(
	"offers %s with vendor '%s', product '%s' and bands %s/%s",
	async (ifname, vendor, product, five, two, hw) => {
		clearWifiInterfacesForTest();
		mockWifiNameEvidence({ mlan0: { assignment: "1", phy: 0 } });
		processIfconfigOutput(fixtureStanza(ifname));
		spyOn(nm, "nmDevices").mockResolvedValue([`${ifname}:wifi:disconnected:`]);
		spyOn(nm, "nmDeviceProp").mockResolvedValue([
			vendor,
			product,
			"yes",
			five,
			two,
		]);
		await wifiUpdateDevices();
		const rows = Object.values(getWifiInterfacesByMacAddress());
		expect(rows.map((row) => [row.ifname, row.hw])).toEqual([[ifname, hw]]);
		expect(wifiZonesReady()).toBe(true);
	},
);

test.each(
	["wlwg0", "wlx020000000001"].flatMap((ifname) =>
		(["disappearance", "ifindex replacement"] as const).flatMap((replacement) =>
			[false, true].map((staleRead) => ({ ifname, replacement, staleRead })),
		),
	),
)(
	"$ifname $replacement revokes non-Wi-Fi evidence with stale read $staleRead",
	async ({ ifname, replacement, staleRead }) => {
		await useWifiIfname(ifname);
		const output = snapshot.replace("wlan0", ifname);
		processIfconfigOutput(
			output,
			undefined,
			0,
			undefined,
			new Map([[ifname, 41]]),
		);
		const oldRow = `${ifname}:wireguard:connected:old-vpn`;
		const devices = spyOn(nm, "nmDevices").mockResolvedValue([oldRow]);
		await wifiUpdateDevices();
		expect(wifiZonesReady()).toBe(true);
		const gate = Promise.withResolvers<string[]>();
		devices.mockReturnValue(gate.promise);
		const refreshing = staleRead ? wifiUpdateDevices() : undefined;
		if (staleRead) expect(wifiZonesReady()).toBe(false);
		if (replacement === "disappearance")
			processIfconfigOutput(snapshot.split("\n\n").slice(1).join("\n\n"));
		processIfconfigOutput(
			output,
			undefined,
			0,
			undefined,
			new Map([[ifname, 42]]),
		);
		if (refreshing) {
			gate.resolve([oldRow]);
			await refreshing;
		}
		const h = recovered();
		await h.controller.requestReconcile();
		expect(h.effects).toEqual([]);
		expect(wifiZonesReady()).toBe(false);
		expect(await readDesiredSteeringState()).toEqual({
			pending: true,
			netifReady: true,
			reason: "zones",
		});
		expect(h.deadlines).toHaveLength(1);
		expect(h.bypassWarnings()).toHaveLength(0);
	},
);

test.each(["wlwg0", "wlx020000000001"])(
	"%s keeps its non-Wi-Fi classification through an unchanged OS lifetime",
	async (ifname) => {
		const output = `${snapshot}\n\n${ifname}: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>\n        inet 172.22.0.2  netmask 255.255.255.0\n        ether 02:00:00:00:00:02`;
		const ifindices = new Map([[ifname, 41]]);
		processIfconfigOutput(output, undefined, 0, undefined, ifindices);
		spyOn(nm, "nmDevices").mockResolvedValue([
			`wlan0:wifi:connected:${ap}`,
			`${ifname}:wireguard:connected:current-vpn`,
		]);
		await wifiUpdateDevices();
		const h = recovered();
		processIfconfigOutput(output, undefined, 100, undefined, ifindices);
		await h.controller.requestReconcile();
		expect(wifiZonesReady()).toBe(true);
		expect(h.effects).toEqual(["ruleset"]);
		expect(h.controller.appliedState()?.clientZones).toEqual([
			{ ifname: "wlan0", ipv4Cidr: "10.42.0.0/24" },
		]);
		expect(h.deadlines).toHaveLength(0);
		expect(h.bypassWarnings()).toHaveLength(0);
	},
);

test.each(["wlwg0", "wlx020000000001"])(
	"%s replacement cannot inherit a previous Wi-Fi classification either",
	async (ifname) => {
		await useWifiIfname(ifname);
		const output = snapshot.replace("wlan0", ifname);
		await wifiUpdateDevices();
		processIfconfigOutput(snapshot.split("\n\n").slice(1).join("\n\n"));
		processIfconfigOutput(output);
		const h = recovered();
		await h.controller.requestReconcile();
		expect(h.effects).toEqual([]);
		expect(wifiZonesReady()).toBe(false);
	},
);

test("OS address parsing retains ifindices even before an interface has an address", () => {
	const ifindices = new Map<string, number>();
	const addresses = parseIpAddrShow(
		"41: wlx020000000001: <BROADCAST,UP> mtu 1500\n42: wlp1s0.10@wlp1s0: <BROADCAST,UP> mtu 1500",
		ifindices,
	);
	expect([...ifindices]).toEqual([
		["wlx020000000001", 41],
		["wlp1s0.10", 42],
	]);
	expect(addresses.size).toBe(0);
});

test.each(["wlwg0", "wlx020000000001"])(
	"%s type reads from a monitor placeholder cannot classify its first OS publication",
	async (ifname) => {
		processIfconfigOutput(snapshot.split("\n\n").slice(1).join("\n\n"));
		handleNetifMonitorEvent({
			type: "device-state",
			device: ifname,
			state: "connected",
		});
		const gate = Promise.withResolvers<string[]>();
		spyOn(nm, "nmDevices").mockReturnValue(gate.promise);
		const refreshing = wifiUpdateDevices();
		processIfconfigOutput(
			snapshot.replace("wlan0", ifname),
			undefined,
			0,
			undefined,
			new Map([[ifname, 42]]),
		);
		gate.resolve([`${ifname}:wireguard:connected:old-vpn`]);
		await refreshing;
		const h = recovered();
		await h.controller.requestReconcile();
		expect(h.effects).toEqual([]);
		expect(wifiZonesReady()).toBe(false);
	},
);

test.each([
	"unrelated witness",
	"current witness",
	"initial unknown",
	"replacement",
] as const)(
	"physical Wi-Fi steering survives classification uncertainty: %s",
	async (change) => {
		const permanent = "58:02:05:e1:79:1c";
		const replacement = "68:02:05:e1:79:1d";
		let changed = change === "initial unknown";
		clearWifiInterfacesForTest();
		addWifiInterface(permanent, {
			id: 0,
			ifname: "wlan0",
			conn: "station",
			hw: "Test radio",
			available: new Map(),
			saved: {},
			savedAll: {},
		});
		processIfconfigOutput(
			[
				"wlan0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>",
				"        inet 192.168.2.8  netmask 255.255.255.0",
				`        ether ${permanent}`,
				"",
				"eth9: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>",
				"        inet 10.42.0.1  netmask 255.255.255.0",
				"        ether 02:00:00:00:00:09",
			].join("\n"),
		);
		applySharedLanBondGate(getNetworkInterfaces(), (name) => name === "eth9");
		spyOn(nm, "nmDevices").mockResolvedValue([
			"wlan0:wifi:connected:station",
			"clap-wlan0:wifi:disconnected:",
		]);
		spyOn(nm, "nmConnGetFields").mockResolvedValue(["infrastructure"]);
		spyOn(nm, "nmDeviceProp").mockResolvedValue([
			"Test",
			"Radio",
			"no",
			"no",
			"yes",
		]);
		spyOn(radioIdentityReaders, "realpath").mockImplementation(async (path) =>
			path.includes("/net/wlan0/")
				? "/sys/devices/radio/phy0"
				: "/sys/devices/radio/phy1",
		);
		spyOn(radioIdentityReaders, "readText").mockImplementation(async (path) => {
			if (path.endsWith("/ifindex")) {
				const parent = path.includes("/net/wlan0/");
				if (
					changed &&
					((parent &&
						change !== "unrelated witness" &&
						change !== "replacement") ||
						(!parent && change === "unrelated witness"))
				)
					return undefined;
				return parent
					? changed && change === "replacement"
						? "30"
						: "3"
					: "8";
			}
			if (path.endsWith("/index")) return path.includes("/phy0/") ? "0" : "1";
			return path.includes("/phy0/")
				? changed && change === "replacement"
					? replacement
					: permanent
				: "14:ac:60:12:34:56";
		});
		setPermanentMacReaderForTest(async () =>
			changed && change === "replacement" ? replacement : permanent,
		);
		spyOn(routes, "planUplinkRoute").mockImplementation(async (candidate) => ({
			...candidate,
			table: String(30_000 + ((candidate.mark >>> 8) & 0xffff)),
			managed: true,
		}));
		const flushed: number[] = [];
		const removed: string[] = [];
		const reset: UplinkFlowsResetEvent[] = [];
		const applier = new UplinkSteeringApplier({
			discoverRoutes: async () => [],
			ensureRoute: async (route) => ({ route, changed: false }),
			rollbackRoute: async () => {},
			removeRoute: async (route) => {
				removed.push(route.table);
			},
			applyRuleset: async () => {},
			deactivateSharing: async () => {},
			flushConntrack: async (mark) => {
				flushed.push(mark);
			},
			setIpForwarding: async () => {},
			publishFlowsReset: (event) => {
				reset.push(event);
			},
		});
		coordinator = new UplinkSteeringCoordinator({
			readDesiredState: (context) =>
				readDesiredSteeringState(undefined, context),
			apply: (previous, next) => applier.apply(previous, next),
			publishAvailability: () => {},
		});
		await wifiUpdateDevices();
		await coordinator.requestReconcile();
		if (change === "initial unknown") {
			expect(await readDesiredSteeringState()).toEqual({
				pending: true,
				netifReady: true,
				reason: "identity",
			});
			expect(coordinator.appliedState()).toBeUndefined();
		} else {
			const first = coordinator.appliedState();
			expect(first?.uplinks.map((entry) => entry.identity)).toEqual([
				`wifi-mac:${permanent}`,
			]);
			expect(first?.routes.map((route) => route.table)).toEqual(["73883"]);
			const lifetime = wifiRadioIdentity.state.rows.get("wlan0")?.lifetime;
			changed = true;
			await wifiUpdateDevices();
			await coordinator.requestReconcile();
			if (change === "unrelated witness")
				expect(wifiRadioIdentity.state.rows.get("wlan0")?.lifetime).toEqual(
					lifetime,
				);
			if (change === "current witness")
				expect(
					await readDesiredSteeringState(undefined, { hasAppliedState: true }),
				).toEqual({
					pending: true,
					netifReady: true,
					reason: "identity",
				});
			expect(
				coordinator.appliedState()?.uplinks.map((entry) => entry.identity),
			).toEqual([
				`wifi-mac:${change === "replacement" ? replacement : permanent}`,
			]);
			if (change !== "replacement")
				expect(coordinator.appliedState()?.routes).toEqual(first?.routes);
		}
		expect(flushed).toEqual(change === "replacement" ? [3400231680] : []);
		expect(removed).toEqual(change === "replacement" ? ["73883"] : []);
		expect(reset.map((event) => event.iface)).toEqual(
			change === "replacement" ? ["wlan0"] : [],
		);
	},
);
