import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import * as runner from "../helpers/run.ts";
import {
	defaultNetworkIngestDeps,
	RTMP_GATEWAY_UNIT,
	refreshNetworkIngestInfo,
	resetNetworkIngestState,
	resolvePrimaryLanIp,
} from "../modules/network/network-ingest.ts";
import {
	getNetworkInterfaces,
	isBondCandidate,
	NETIF_ERR_SHAREDLAN,
	processIfconfigOutput,
	resetNetifSnapshotForTest,
} from "../modules/network/network-interfaces.ts";
import * as nm from "../modules/network/network-manager.ts";
import * as nmSecrets from "../modules/network/network-manager-secret.ts";
import { resetUsbNetMarkers } from "../modules/network/router-cellular-scan.ts";
import * as routes from "../modules/network/uplink-steering/route-manager.ts";
import { readDesiredSteeringState } from "../modules/network/uplink-steering/state-builder.ts";
import {
	rememberHotspotCredentials,
	resetHotspotCredentialsForTest,
} from "../modules/wifi/hotspot-credentials.ts";
import {
	onWifiChange,
	setWifiState,
} from "../modules/wifi/state/wifi-state.ts";
import { wifiBuildMsg, wifiUpdateSavedConns } from "../modules/wifi/wifi.ts";
import * as adapterLock from "../modules/wifi/wifi-adapter-lock.ts";
import * as capabilityApi from "../modules/wifi/wifi-ap-sta-capability.ts";
import {
	resetWifiCapabilitiesForTest,
	setWifiCapabilityDepsForTest,
} from "../modules/wifi/wifi-capabilities.ts";
import * as concurrentApi from "../modules/wifi/wifi-concurrent-interface.ts";
import { setConcurrentInterfaceDepsForTest } from "../modules/wifi/wifi-concurrent-interface-io.ts";
import {
	addWifiInterface,
	clearWifiInterfacesForTest,
	getRegisteredHybridBinding,
	getWifiInterfaceByIfname,
	wifiCancelScanRefresh,
	wifiUpdateScanResult,
} from "../modules/wifi/wifi-connections.ts";
import * as hotspotDiscovery from "../modules/wifi/wifi-hotspot-discovery.ts";
import {
	isWifiRowIncarnationCurrent,
	stampWifiRowIncarnation,
	wifiInterfaceReaders,
} from "../modules/wifi/wifi-interface-creation.ts";
import {
	captureNetdev,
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
import * as compat from "../rpc/compat.ts";
import {
	type NetdevLink,
	radioReplacementKinds,
	replacementKinds,
	replacementLink,
} from "./helpers/wifi-incarnation-replacements.ts";
import { mockWifiNameEvidence } from "./helpers/wifi-name-evidence.ts";

const mac = "02:00:00:00:00:01";
const otherMac = "02:00:00:00:00:99";
const adapterLocks = adapterLock.withWifiAdapterLocks;
const radioLink: NetdevLink = { assignment: "2", phy: 0, ifindex: 3 };
const parentLink: NetdevLink = { assignment: "2", phy: 0, ifindex: 3 };
const legLink: NetdevLink = { assignment: "3", phy: 0, ifindex: 4 };
const leg = "clap-wlan0";
const legacyAp = "legacy-ap";
const foreignAp = "foreign-ap";

type Fields = readonly string[];
const fieldValues = <T extends Fields>(
	fields: T,
	read: (field: string) => string,
) => fields.map(read) as { [K in keyof T]: string };

function stanza(ifname: string, link: NetdevLink, ip?: string): string {
	const suffix = link.ifindex.toString(16).padStart(2, "0");
	return [
		`${ifname}: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>`,
		...(ip ? [`        inet ${ip}  netmask 255.255.255.0`] : []),
		`        ether 02:00:00:00:00:${suffix}`,
	].join("\n");
}

/** One await, held once: the netdev is replaced while the operation waits there. */
function boundaryGate() {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let armed = true;
	return {
		reached: reached.promise,
		release: () => release.resolve(),
		async hold() {
			if (!armed) return;
			armed = false;
			reached.resolve();
			await release.promise;
		},
	};
}

async function crossBoundary<T>(
	run: () => Promise<T>,
	at: ReturnType<typeof boundaryGate>,
	replace: () => void,
): Promise<T> {
	const operation = run();
	const finished = operation.then(
		() => true,
		() => true,
	);
	if (await Promise.race([at.reached.then(() => false), finished]))
		throw new Error("operation finished before reaching the boundary");
	replace();
	at.release();
	return operation;
}

beforeEach(async () => {
	mockWifiNameEvidence({});
	jest.useFakeTimers();
	jest.setSystemTime(0);
	wifiRadioObservation.stop();
	await wifiRadioObservation.settled;
	wifiRadioObservation.reopenForTest();
	resetWifiInterfaceDiscoveryForTest();
	resetWifiConnectionModeCache();
	resetHotspotCredentialsForTest();
	concurrentApi.resetConcurrentInterfaceDepsForTest();
	await wifiRadioIdentity.discover([]);
	clearWifiInterfacesForTest();
	resetUsbNetMarkers();
	resetNetworkIngestState();
	onWifiChange(() => undefined);
	setWifiState({});
	setPermanentMacReaderForTest(async () => mac);
	spyOn(nm, "nmScanResults").mockResolvedValue([""]);
	spyOn(nm, "nmConnsGet").mockResolvedValue([""]);
	spyOn(runner, "run").mockRejectedValue(new Error("Unfaked command"));
	spyOn(compat, "broadcastMsg").mockImplementation(() => undefined);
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
	wifiRadioObservation.stop();
	await wifiRadioObservation.settled;
	wifiCancelScanRefresh();
	resetWifiInterfaceDiscoveryForTest();
	resetWifiConnectionModeCache();
	resetWifiCapabilitiesForTest();
	resetHotspotCredentialsForTest();
	concurrentApi.resetConcurrentInterfaceDepsForTest();
	resetNetworkIngestState();
	setPermanentMacReaderForTest(null);
	await wifiRadioIdentity.discover([]);
	clearWifiInterfacesForTest();
	resetUsbNetMarkers();
	processIfconfigOutput("");
	resetNetifSnapshotForTest();
	jest.restoreAllMocks();
	jest.useRealTimers();
});

const identityText = (hold: (path: string) => Promise<void>) =>
	spyOn(radioIdentityReaders, "readText").mockImplementation(async (path) => {
		await hold(path);
		return path.endsWith("/ifindex")
			? "3"
			: path.endsWith("/index")
				? "0"
				: mac;
	});

// ─── A station radio: every discovery await before its row is published ──────

const radioBoundaries = [
	"NM roster",
	"identity sample",
	"adapter lock wait",
	"station mode",
	"GENERAL metadata",
	"AP capability",
	"saved profiles",
	"scan results",
] as const;

function placeRadio(link: NetdevLink | undefined, ip = "192.0.2.19") {
	mockWifiNameEvidence(link ? { ra0: link } : {});
	processIfconfigOutput(link ? stanza("ra0", link, ip) : "");
}

function radioWorld(
	boundary: (typeof radioBoundaries)[number] | undefined,
	at: ReturnType<typeof boundaryGate>,
) {
	const hold = async (here: (typeof radioBoundaries)[number]) => {
		if (boundary === here) await at.hold();
	};
	spyOn(nm, "nmDevices").mockImplementation(async () => {
		await hold("NM roster");
		return ["ra0:wifi:connected:late-station"];
	});
	identityText(async (path) => {
		if (path.endsWith("/macaddress")) await hold("identity sample");
	});
	spyOn(nm, "nmConnsGet").mockResolvedValue(["saved:802-11-wireless"]);
	const profile: Record<string, string> = {
		"802-11-wireless.mode": "infrastructure",
		"802-11-wireless.ssid": "Saved network",
		"802-11-wireless.mac-address": mac,
		"802-11-wireless-security.key-mgmt": "wpa-psk",
	};
	spyOn(nm, "nmConnGetFields").mockImplementation(async (uuid, fields) => {
		if (uuid === "late-station") await hold("station mode");
		if (uuid === "saved") await hold("saved profiles");
		return fieldValues(fields, (field) => profile[field] ?? "");
	});
	spyOn(nm, "nmDeviceProp").mockImplementation(async (_ifname, props) => {
		if (!props.includes("GENERAL.VENDOR")) return [];
		await hold("GENERAL metadata");
		return ["Test", "Radio", "yes", "no", "yes"];
	});
	spyOn(concurrentApi, "isQualifiedNmManagedHybrid").mockReturnValue(true);
	spyOn(capabilityApi, "supportsApStaConcurrency").mockImplementation(
		async () => {
			await hold("AP capability");
			return true;
		},
	);
	spyOn(nm, "nmScanResults").mockImplementation(async () => {
		await hold("scan results");
		return [""];
	});
	spyOn(adapterLock, "withWifiAdapterLocks").mockImplementation(
		async (keys, run) => {
			if (Array.isArray(keys)) await hold("adapter lock wait");
			return adapterLocks(keys, run);
		},
	);
}

const radioView = () => ({
	published: Object.values(wifiBuildMsg()).some((row) => row.ifname === "ra0"),
	owner: getWifiInterfaceByIfname("ra0") !== undefined,
});

test.each(radioBoundaries)(
	"control: a radio that stays the same netdev across %s is published",
	async (boundary) => {
		placeRadio(radioLink);
		const at = boundaryGate();
		radioWorld(boundary, at);
		await crossBoundary(wifiUpdateDevices, at, () => undefined);
		expect(radioView()).toEqual({ published: true, owner: true });
	},
);

test("a radio stays published when every sysfs path later resolves to its driver", async () => {
	placeRadio(radioLink);
	const at = boundaryGate();
	radioWorld("NM roster", at);
	await crossBoundary(wifiUpdateDevices, at, () => undefined);
	// Hybrid driver fixtures resolve every path; the wiphy is read as text.
	spyOn(wifiInterfaceReaders, "realpath").mockReturnValue(
		"/sys/bus/pci/drivers/mt7925e",
	);
	expect(radioView()).toEqual({ published: true, owner: true });
});

test.each(
	radioBoundaries.flatMap((boundary) =>
		radioReplacementKinds.map((kind) => [boundary, kind] as const),
	),
)(
	"discovery never publishes a radio replaced at %s (%s)",
	async (boundary, kind) => {
		placeRadio(radioLink);
		const at = boundaryGate();
		radioWorld(boundary, at);
		const next = replacementLink(kind, radioLink);
		await crossBoundary(wifiUpdateDevices, at, () =>
			placeRadio(next, "192.0.2.88"),
		);
		expect(radioView()).toEqual({ published: false, owner: false });
		// The next discovery admits whatever radio now holds the name.
		await wifiUpdateDevices();
		expect(radioView().published).toBe(next?.assignment === "2");
	},
);

const refreshes = {
	"scan refresh": async () => {
		await wifiUpdateScanResult();
	},
	"saved-profile refresh": () => wifiUpdateSavedConns(),
} as const;

test.each(
	(Object.keys(refreshes) as (keyof typeof refreshes)[]).flatMap((refresh) =>
		radioReplacementKinds.map((kind) => [refresh, kind] as const),
	),
)(
	"a published radio replaced during a %s is not republished (%s)",
	async (refresh, kind) => {
		placeRadio(radioLink);
		radioWorld(undefined, boundaryGate());
		await wifiUpdateDevices();
		expect(radioView()).toEqual({ published: true, owner: true });
		const at = boundaryGate();
		radioWorld(
			refresh === "scan refresh" ? "scan results" : "saved profiles",
			at,
		);
		const next = replacementLink(kind, radioLink);
		await crossBoundary(refreshes[refresh], at, () =>
			placeRadio(next, "192.0.2.88"),
		);
		expect(radioView()).toEqual({ published: false, owner: false });
		await wifiUpdateDevices();
		expect(radioView().published).toBe(next?.assignment === "2");
	},
);

test.each(radioReplacementKinds)(
	"a radio replaced while its busy adapter's new connection is read is not republished (%s)",
	async (kind) => {
		placeRadio(radioLink);
		radioWorld(undefined, boundaryGate());
		await wifiUpdateDevices();
		expect(radioView()).toEqual({ published: true, owner: true });
		const at = boundaryGate();
		spyOn(nm, "nmDevices").mockResolvedValue([
			"ra0:wifi:connected:next-station",
		]);
		spyOn(nm, "nmConnGetFields").mockImplementation(async (uuid, fields) => {
			if (uuid === "next-station") await at.hold();
			return fieldValues(fields, (field) =>
				field === "802-11-wireless.mode" ? "infrastructure" : "",
			);
		});
		const busy = Promise.withResolvers<void>();
		const holder = adapterLock.withWifiAdapterLock(
			adapterLock.wifiAdapterLockKey(mac),
			() => busy.promise,
		);
		try {
			await crossBoundary(wifiUpdateDevices, at, () =>
				placeRadio(replacementLink(kind, radioLink), "192.0.2.88"),
			);
		} finally {
			busy.resolve();
			await holder;
		}
		expect(radioView()).toEqual({ published: false, owner: false });
	},
);

test.each(["disconnected", "unavailable"] as const)(
	"a %s radio that re-appears between discoveries is re-admitted on its row",
	async (state) => {
		placeRadio(radioLink);
		radioWorld(undefined, boundaryGate());
		spyOn(nm, "nmDevices").mockResolvedValue([`ra0:wifi:${state}:`]);
		await wifiUpdateDevices();
		expect(radioView()).toEqual({ published: true, owner: true });
		placeRadio(replacementLink("same netdev again", radioLink));
		expect(radioView()).toEqual({ published: false, owner: false });
		await wifiUpdateDevices();
		expect(radioView()).toEqual({ published: true, owner: true });
	},
);

test.each(radioReplacementKinds)(
	"an NM 'unmanaged' answer read before a kernel replacement the netif poll has not seen does not classify it (%s)",
	async (kind) => {
		placeRadio(radioLink);
		const at = boundaryGate();
		spyOn(nm, "nmDevices").mockImplementation(async () => {
			await at.hold();
			return ["ra0:unknown:unmanaged:"];
		});
		const next = replacementLink(kind, radioLink);
		await crossBoundary(wifiUpdateDevices, at, () =>
			mockWifiNameEvidence(next ? { ra0: next } : {}),
		);
		// Only a replacement that is still a radio candidate must hold readiness.
		expect(wifiZonesReady()).toBe(
			next === undefined || next.assignment === "3",
		);
	},
);

test("control: an NM 'ethernet' answer for a wired eth9 that stays the same netdev classifies it in one pass", async () => {
	mockWifiNameEvidence({ eth9: { assignment: "1", ifindex: 3 } });
	processIfconfigOutput(stanza("eth9", radioLink, "192.0.2.19"));
	const at = boundaryGate();
	spyOn(nm, "nmDevices").mockImplementation(async () => {
		await at.hold();
		return ["eth9:ethernet:connected:wired"];
	});
	await crossBoundary(wifiUpdateDevices, at, () => undefined);
	expect(wifiZonesReady()).toBe(true);
});

test("control: a wired eth9 present before the NM roster read schedules no follow-up discovery", async () => {
	mockWifiNameEvidence({ eth9: { assignment: "1", ifindex: 3 } });
	processIfconfigOutput(stanza("eth9", radioLink, "192.0.2.19"));
	const roster = spyOn(nm, "nmDevices").mockResolvedValue([
		"eth9:ethernet:connected:wired",
	]);
	await wifiUpdateDevices();
	jest.runOnlyPendingTimers();
	expect(roster).toHaveBeenCalledTimes(1);
});

test("an NM 'ethernet' answer for a wired eth9 does not classify the radio that replaced it", async () => {
	mockWifiNameEvidence({ eth9: { assignment: "1", ifindex: 3 } });
	processIfconfigOutput(stanza("eth9", radioLink, "192.0.2.19"));
	const at = boundaryGate();
	spyOn(nm, "nmDevices").mockImplementation(async () => {
		await at.hold();
		return ["eth9:ethernet:connected:wired"];
	});
	await crossBoundary(wifiUpdateDevices, at, () =>
		mockWifiNameEvidence({ eth9: { assignment: "2", phy: 0, ifindex: 23 } }),
	);
	expect(wifiZonesReady()).toBe(false);
});

// ─── An unregistered clap-wlan0 AP: visible and stoppable, never authority ───

const legacyBoundaries = [
	"NM roster",
	"identity sample",
	"first-discovery boot read",
	"leg AP mode",
	"NM pin",
	"profile details",
	"scan results",
] as const;

let legRoster: readonly string[] = [];

function placeLegacy(link: NetdevLink | undefined, active = legacyAp) {
	mockWifiNameEvidence({ wlan0: parentLink, ...(link ? { [leg]: link } : {}) });
	spyOn(radioIdentityReaders, "realpath").mockImplementation(
		async (path) =>
			`/sys/devices/radio/phy${link && path.includes(`/${leg}/`) ? link.phy : parentLink.phy}`,
	);

	processIfconfigOutput(
		[
			stanza("wlan0", parentLink),
			...(link ? [stanza(leg, link, "192.0.2.44")] : []),
		].join("\n\n"),
	);
	legRoster = [
		"wlan0:wifi:connected:station",
		...(link ? [`${leg}:wifi:connected:${active}`] : []),
	];
}

function legacyWorld(
	boundary: (typeof legacyBoundaries)[number] | undefined,
	at: ReturnType<typeof boundaryGate>,
) {
	const hold = async (here: (typeof legacyBoundaries)[number]) => {
		if (boundary === here) await at.hold();
	};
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
	rememberHotspotCredentials(otherMac, {
		ssid: "Other AP",
		password: "other-synthetic",
		conn: foreignAp,
		channel: "ch_11",
	});
	spyOn(nm, "nmDevices").mockImplementation(async () => {
		await hold("NM roster");
		return [...legRoster];
	});
	spyOn(radioIdentityReaders, "readText").mockImplementation(async (path) => {
		if (path.endsWith("/macaddress")) await hold("identity sample");
		if (path.endsWith("/ifindex")) return "3";
		if (path.endsWith("/index")) return "0";
		// A netdev on another PHY belongs to another radio, with its own permanent MAC.
		return path.includes(`/phy${parentLink.phy}/`) ? mac : otherMac;
	});
	spyOn(nm, "nmDeviceProp").mockResolvedValue([
		"Test",
		"Radio",
		"yes",
		"no",
		"yes",
	]);
	spyOn(nm, "nmConnsGet").mockResolvedValue([`${legacyAp}:802-11-wireless`]);
	spyOn(nm, "nmConnGetFields").mockImplementation(async (uuid, fields) => {
		const ap = uuid === legacyAp || uuid === foreignAp;
		if (ap && fields.length === 1 && fields[0] === "802-11-wireless.mode")
			await hold("leg AP mode");
		if (ap && fields.length === 1 && fields[0] === "connection.interface-name")
			await hold("NM pin");
		if (
			ap &&
			fields.includes("802-11-wireless.ssid") &&
			fields.includes("connection.interface-name")
		)
			await hold("profile details");
		return fieldValues(fields, (field) => {
			if (field === "802-11-wireless.mode") return ap ? "ap" : "infrastructure";
			if (field === "connection.interface-name") return ap ? leg : "wlan0";
			if (field === "802-11-wireless.ssid") return "Synthetic AP";
			return "";
		});
	});
	spyOn(nm, "nmScanResults").mockImplementation(async () => {
		await hold("scan results");
		return [""];
	});
	setConcurrentInterfaceDepsForTest(
		async () => {
			throw new Error("Unfaked iw command");
		},
		null,
		async () => {
			await hold("first-discovery boot read");
			return "synthetic-boot";
		},
	);
}

async function legView() {
	const links = getNetworkInterfaces();
	const desired = await readDesiredSteeringState(undefined, {
		zonesReadyBypass: true,
	});
	const entry = links[leg];
	const rows = Object.values(wifiBuildMsg());
	const parent = rows.find((row) => row.ifname === "wlan0");
	return {
		// A leg replacement never withdraws or degrades the parent radio.
		parent: parent ? (parent.degraded_reason ?? "verified") : "missing",
		visible: rows.some((row) => row.hotspot !== undefined),
		hybridMode: parent?.observed_mode === "hybrid",
		registered: getRegisteredHybridBinding(leg)?.activeConn ?? null,
		ip: resolvePrimaryLanIp(links, defaultNetworkIngestDeps.isRadioInApMode),
		zones:
			"clientZones" in desired
				? desired.clientZones.map((zone) => zone.ifname)
				: "pending",
		bond: entry ? isBondCandidate(leg, entry) : false,
	};
}

const noAuthority = {
	parent: "verified",
	registered: null,
	ip: undefined,
	zones: [],
	bond: false,
};

test.each(legacyBoundaries)(
	"control: an unregistered leg that stays the same netdev across %s stays visible without authority",
	async (boundary) => {
		placeLegacy(legLink);
		const at = boundaryGate();
		legacyWorld(boundary, at);
		await crossBoundary(wifiUpdateDevices, at, () => undefined);
		expect(await legView()).toEqual({
			visible: true,
			hybridMode: true,
			...noAuthority,
		});
	},
);

test.each(
	legacyBoundaries.flatMap((boundary) =>
		replacementKinds.map((kind) => [boundary, kind] as const),
	),
)(
	"an unregistered leg replaced at %s (%s) is neither shown nor given authority",
	async (boundary, kind) => {
		placeLegacy(legLink);
		const at = boundaryGate();
		legacyWorld(boundary, at);
		const next = replacementLink(kind, legLink);
		await crossBoundary(wifiUpdateDevices, at, () =>
			placeLegacy(next, kind === "foreign AP" ? foreignAp : legacyAp),
		);
		expect(await legView()).toEqual({
			visible: false,
			hybridMode: false,
			...noAuthority,
		});
		// Only an unregistered AP on the parent's PHY is observed again.
		await wifiUpdateDevices();
		const observedAgain =
			kind === "same netdev again" || kind === "tool-created";
		expect(await legView()).toEqual({
			visible: observedAgain,
			hybridMode: observedAgain,
			...noAuthority,
		});
	},
);

// ─── An AP-mode radio: the encoder address after every ingest await ──────────

const ingestBoundaries = [
	"device probe",
	"service probe",
	"SRT config probe",
] as const;

function placeAp(link: NetdevLink | undefined, ip = "192.0.2.19") {
	mockWifiNameEvidence(link ? { eth9: link } : {});
	processIfconfigOutput(link ? stanza("eth9", link, ip) : "");
}

async function apRadio() {
	placeAp(radioLink);
	spyOn(nm, "nmDevices").mockResolvedValue(["eth9:wifi:connected:radio-ap"]);
	spyOn(nm, "nmDeviceProp").mockResolvedValue([
		"Test",
		"Radio",
		"yes",
		"no",
		"yes",
	]);
	spyOn(nm, "nmConnGetFields").mockResolvedValue(["ap"]);
	spyOn(hotspotDiscovery, "handleHotspotConn").mockResolvedValue(undefined);
	identityText(async () => undefined);
	await wifiUpdateDevices();
}

function ingestAcross(
	boundary: (typeof ingestBoundaries)[number],
	at: ReturnType<typeof boundaryGate>,
) {
	return refreshNetworkIngestInfo({
		...defaultNetworkIngestDeps,
		shouldUseMocks: () => false,
		getSourceKinds: () => new Set(["rtmp"]),
		isRealDevice: async () => {
			if (boundary === "device probe") await at.hold();
			return true;
		},
		probeMediamtxSrt: async () => {
			if (boundary === "SRT config probe") await at.hold();
			return false;
		},
		probeServiceActive: async (unit) => {
			if (unit !== RTMP_GATEWAY_UNIT) return false;
			if (boundary === "service probe") await at.hold();
			return true;
		},
	});
}

test.each(ingestBoundaries)(
	"control: an AP radio that stays the same netdev across the %s is advertised",
	async (boundary) => {
		await apRadio();
		const at = boundaryGate();
		const info = await crossBoundary(
			() => ingestAcross(boundary, at),
			at,
			() => undefined,
		);
		expect(info.rtmp?.url).toBe("rtmp://192.0.2.19:1935/publish/live");
	},
);

const apDetailBoundaries = [
	"AP profile details",
	"AP secret readback",
] as const;

function apDetailsWorld(
	boundary: (typeof apDetailBoundaries)[number],
	at: ReturnType<typeof boundaryGate>,
) {
	placeAp(radioLink);
	spyOn(nm, "nmDevices").mockResolvedValue(["eth9:wifi:connected:radio-ap"]);
	spyOn(nm, "nmDeviceProp").mockResolvedValue([
		"Test",
		"Radio",
		"yes",
		"no",
		"yes",
	]);
	const profile: Record<string, string> = {
		"802-11-wireless.mode": "ap",
		"802-11-wireless.ssid": "Radio AP",
		"802-11-wireless-security.psk": "synthetic-only",
		"802-11-wireless-security.key-mgmt": "wpa-psk",
		"connection.interface-name": "eth9",
	};
	spyOn(nm, "nmConnGetFields").mockImplementation(async (_uuid, fields) => {
		if (
			boundary === "AP profile details" &&
			fields.includes("802-11-wireless.ssid")
		)
			await at.hold();
		return fieldValues(fields, (field) => profile[field] ?? "");
	});
	spyOn(nmSecrets, "readVerifiedNmWifiSecret").mockImplementation(async () => {
		if (boundary === "AP secret readback") await at.hold();
		return "synthetic-only";
	});
	identityText(async () => undefined);
}

const apView = () => ({
	hotspot: Object.values(wifiBuildMsg()).some(
		(row) => row.ifname === "eth9" && row.hotspot !== undefined,
	),
	ip: resolvePrimaryLanIp(
		getNetworkInterfaces(),
		defaultNetworkIngestDeps.isRadioInApMode,
	),
});

test.each(apDetailBoundaries)(
	"control: an AP radio that stays the same netdev across %s is published and advertised",
	async (boundary) => {
		const at = boundaryGate();
		apDetailsWorld(boundary, at);
		await crossBoundary(wifiUpdateDevices, at, () => undefined);
		expect(apView()).toEqual({ hotspot: true, ip: "192.0.2.19" });
	},
);

test.each(
	apDetailBoundaries.flatMap((boundary) =>
		radioReplacementKinds.map((kind) => [boundary, kind] as const),
	),
)(
	"an AP radio replaced at %s (%s) is neither published nor advertised",
	async (boundary, kind) => {
		const at = boundaryGate();
		apDetailsWorld(boundary, at);
		await crossBoundary(wifiUpdateDevices, at, () =>
			placeAp(replacementLink(kind, radioLink), "192.0.2.88"),
		);
		expect(apView()).toEqual({ hotspot: false, ip: undefined });
	},
);

test.each(
	ingestBoundaries.flatMap((boundary) =>
		radioReplacementKinds.map((kind) => [boundary, kind] as const),
	),
)(
	"ingest never advertises an AP radio replaced during the %s (%s)",
	async (boundary, kind) => {
		await apRadio();
		const at = boundaryGate();
		const info = await crossBoundary(
			() => ingestAcross(boundary, at),
			at,
			() => placeAp(replacementLink(kind, radioLink), "192.0.2.88"),
		);
		expect(info.rtmp).toEqual({
			service_active: true,
			url: null,
			unavailable_reason: "no_lan_or_hotspot_address",
		});
	},
);

// ─── Steering: a Wi-Fi uplink across route planning ─────────────────────────

const clientZone = [
	"eth1: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>",
	"        inet 198.51.100.1  netmask 255.255.255.0",
	"        ether 02:00:00:00:00:e1",
].join("\n");

async function steeredRadio(at: ReturnType<typeof boundaryGate>) {
	mockWifiNameEvidence({ ra0: radioLink });
	processIfconfigOutput(
		`${stanza("ra0", radioLink, "192.0.2.19")}\n\n${clientZone}`,
	);
	radioWorld(undefined, at);
	await wifiUpdateDevices();
	const zone = getNetworkInterfaces().eth1;
	if (!zone) throw new Error("Missing client zone");
	zone.error |= NETIF_ERR_SHAREDLAN;
	spyOn(routes, "planUplinkRoute").mockImplementation(async (candidate) => {
		await at.hold();
		return { ...candidate, table: "ra0", managed: false };
	});
}

const steer = async () => {
	const state = await readDesiredSteeringState(undefined, {
		zonesReadyBypass: true,
		hasAppliedState: true,
	});
	return "pending" in state
		? state.reason
		: state.uplinks.map(({ ifname, identity }) => `${ifname}=${identity}`);
};

test("control: a Wi-Fi uplink that stays the same netdev across route planning keeps its identity", async () => {
	const at = boundaryGate();
	await steeredRadio(at);
	expect(await crossBoundary(steer, at, () => undefined)).toEqual([
		`ra0=wifi-mac:${mac}`,
	]);
});

test.each(radioReplacementKinds)(
	"route planning never publishes a Wi-Fi uplink replaced while planning (%s)",
	async (kind) => {
		const at = boundaryGate();
		await steeredRadio(at);
		const next = replacementLink(kind, radioLink);
		expect(
			await crossBoundary(steer, at, () =>
				mockWifiNameEvidence(next ? { ra0: next } : {}),
			),
		).toBe("replaced");
	},
);

test.each(radioReplacementKinds)(
	"a Wi-Fi uplink replaced before route planning is never steered (%s)",
	async (kind) => {
		await steeredRadio(boundaryGate());
		const next = replacementLink(kind, radioLink);
		mockWifiNameEvidence(next ? { ra0: next } : {});
		expect(await steer()).toEqual([]);
	},
);

// ─── The incarnation itself: unreadable fields ──────────────────────────────

test("a PHY that was unreadable at capture never matches a PHY read later", () => {
	mockWifiNameEvidence({
		ra0: { assignment: "2", ifindex: 3, phyError: "EIO" },
	});
	const row = { ifname: "ra0" };
	stampWifiRowIncarnation(row);
	const capture = captureNetdev("ra0");
	expect([isWifiRowIncarnationCurrent(row), capture()]).toEqual([true, true]);
	mockWifiNameEvidence({ ra0: radioLink });
	expect([isWifiRowIncarnationCurrent(row), capture()]).toEqual([false, false]);
});

test("a present netdev with neither ifindex nor PHY readable never matches, not even itself", () => {
	mockWifiNameEvidence({ ra0: { assignment: "2" } });
	const row = { ifname: "ra0" };
	stampWifiRowIncarnation(row);
	expect([isWifiRowIncarnationCurrent(row), captureNetdev("ra0")()]).toEqual([
		false,
		false,
	]);
});

// ─── A name NM lists that the pre-read census did not ───────────────────────

test("a radio that appears during the NM roster read is admitted by the next pass, never from that read", async () => {
	placeRadio(undefined);
	const at = boundaryGate();
	radioWorld("NM roster", at);
	// Only sysfs sees it: the netif poll, and so the topology epoch, has not.
	await crossBoundary(wifiUpdateDevices, at, () =>
		mockWifiNameEvidence({ ra0: radioLink }),
	);
	expect(radioView()).toEqual({ published: false, owner: false });
	await wifiUpdateDevices();
	expect(radioView()).toEqual({ published: true, owner: true });
});
