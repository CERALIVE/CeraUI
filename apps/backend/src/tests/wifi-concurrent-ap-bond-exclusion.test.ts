/**
 * THE CONCURRENT-AP NETDEV MUST NEVER REACH `genSrtlaIpList()`.
 *
 * This case had NO coverage, and the reason is the same shape as the SIM-less
 * dongle's: every existing hotspot bond test reasons about the PHYSICAL radio,
 * whose AP mode is flagged by walking the WiFi registry for `isApMode` adapters.
 * A hybrid radio's parent is truthfully a STATION, so that walk never reaches
 * the virtual `clap-<parent>` netdev the access point actually runs on — and
 * NetworkManager's shared mode leases that netdev `10.42.0.1`, a routable
 * address on a RUNNING, enabled, error-free interface. Every property
 * `isBondCandidate` reads said "bond me".
 *
 * The suite drives the REAL `processIfconfigOutput` and the REAL
 * `genSrtlaIpList`, because the defect lives in the WIRING: a test aimed at the
 * pure predicate alone passes on a tree where nothing ever stamps the flag.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { eligibleProbeCandidates } from "../modules/network/connectivity-candidates.ts";
import { resolvePrimaryLanIp } from "../modules/network/network-ingest.ts";
import {
	applyConcurrentApBondGate,
	getNetifErrorMsg,
	getNetworkInterfaces,
	handleNetifMonitorEvent,
	isBondCandidate,
	NETIF_ERR_HOTSPOT,
	type NetworkInterface,
	netIfBuildMsg,
	processIfconfigOutput,
	resetBondOptOut,
	resetNetifSnapshotForTest,
	setNetifDupIpSuppression,
	setQueueUpdateGwHook,
} from "../modules/network/network-interfaces.ts";
import { setNetifState } from "../modules/network/state/netif-state.ts";
import {
	setUplinkHealthEngineForTest,
	UplinkHealthEngine,
	UplinkHealthRuntime,
} from "../modules/network/uplink-health/index.ts";
import { genSrtlaIpList } from "../modules/streaming/srtla.ts";
import { stopWifiUpdateLoopForTest } from "../modules/wifi/wifi-interfaces.ts";
import { mockWifiNameEvidence } from "./helpers/wifi-name-evidence.ts";

const CONCURRENT_AP = "clap-wlan0";
const AP_ADDRESS = "10.42.0.1";

function ifconfigStanza(name: string, ip: string, mac: string): string {
	return [
		`${name}: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500`,
		`        inet ${ip}  netmask 255.255.255.0  broadcast ${ip.replace(/\.\d+$/, ".255")}`,
		`        ether ${mac}  txqueuelen 1000  (Ethernet)`,
		"        RX packets 200  bytes 20000 (20.0 KB)",
		"        TX packets 100  bytes 1000 (1.0 KB)",
	].join("\n");
}

function ifconfig(...stanzas: string[]): string {
	return stanzas.join("\n\n");
}

/**
 * A hybrid radio as the kernel really presents it: the parent still holds its
 * station lease, and the access point runs on a second netdev beside it.
 */
function hybridTopology(): string {
	return ifconfig(
		ifconfigStanza("eth0", "192.168.78.132", "aa:bb:cc:dd:ee:01"),
		ifconfigStanza("wlan0", "192.168.1.50", "aa:bb:cc:dd:ee:02"),
		ifconfigStanza(CONCURRENT_AP, AP_ADDRESS, "aa:bb:cc:dd:ee:03"),
	);
}

function iface(over: Partial<NetworkInterface> = {}): NetworkInterface {
	return {
		ip: AP_ADDRESS,
		netmask: "255.255.255.0",
		txb: 0,
		rxb: 0,
		tp: 0,
		enabled: true,
		error: 0,
		...over,
	} as NetworkInterface;
}

beforeEach(() => {
	// Also forgets the eth9 lifetime a retirement case records, which would
	// otherwise hold a later fresh eth9 row for first-sight bus identity.
	resetNetifSnapshotForTest();
	setNetifState({});
	for (const name of [CONCURRENT_AP, "wlan0", "eth0"]) {
		setNetifDupIpSuppression(name, false);
	}
	resetBondOptOut();
	setQueueUpdateGwHook(null);
});
afterEach(() => {
	mock.restore();
	// Publishing a changed Wi-Fi device list schedules a real rediscovery.
	stopWifiUpdateLoopForTest();
});

test("a reserved clap name without a Hybrid owner stays out of ingest", () => {
	const name = "clap-orphan";
	mockWifiNameEvidence({ [name]: { assignment: "3", phy: 0 } });
	processIfconfigOutput(ifconfigStanza(name, "192.0.2.19", "02:00:00:00:09"));
	const map = getNetworkInterfaces();
	expect(map[name]?.enabled).toBe(false);
	expect(map[name]?.error).toBe(NETIF_ERR_HOTSPOT);
	expect(resolvePrimaryLanIp(map, () => false)).toBeUndefined();
});

test.each([
	["eth9", true, true],
	["wlan0mon", false, true],
	["eth9", false, false],
	["eth0.100", false, false],
] as const)(
	"%s assigned by tools (has PHY: %s) excluded from network admission: %s",
	(name, phy, excluded) => {
		const ip = "192.0.2.19";
		mockWifiNameEvidence({
			[name]: { assignment: "3", ...(phy ? { phy: 0 } : {}) },
		});
		processIfconfigOutput(
			ifconfig(
				ifconfigStanza(name, ip, "02:00:00:00:00:09"),
				ifconfigStanza("eth1", "198.51.100.1", "02:00:00:00:00:01"),
			),
		);
		const links = getNetworkInterfaces();
		expect({
			admitted: links[name] !== undefined,
			directBond: isBondCandidate(name, iface({ ip })),
			bond: genSrtlaIpList().toSorted(),
			probes: eligibleProbeCandidates(links)
				.map((candidate) => candidate.name)
				.toSorted(),
			ingest: resolvePrimaryLanIp(links),
		}).toEqual({
			admitted: !excluded,
			directBond: !excluded,
			bond: excluded ? ["198.51.100.1"] : [ip, "198.51.100.1"],
			probes: excluded ? ["eth1"] : [name, "eth1"].toSorted(),
			ingest: excluded ? "198.51.100.1" : ip,
		});
	},
);

test("monitor cannot insert a tool-created eth9 that polling would exclude", () => {
	mockWifiNameEvidence({ eth9: { assignment: "3", phy: 0 } });
	for (const device of ["eth9", "eth1"])
		handleNetifMonitorEvent({
			type: "device-state",
			device,
			state: "connected",
		});
	expect(Object.keys(getNetworkInterfaces())).toEqual(["eth1"]);
});

test("monitor withdraws the address when tool-created Wi-Fi replaces a wired eth9", () => {
	mockWifiNameEvidence({});
	processIfconfigOutput(
		ifconfigStanza("eth9", "192.0.2.19", "02:00:00:00:00:09"),
	);
	expect(getNetworkInterfaces().eth9?.ip).toBe("192.0.2.19");
	mockWifiNameEvidence({ eth9: { assignment: "3", phy: 0 } });
	handleNetifMonitorEvent({
		type: "device-state",
		device: "eth9",
		state: "connected",
	});
	expect(getNetworkInterfaces().eth9).toBeUndefined();
});

test.each([true, false])(
	"publishes and probes eth9 only if it is not tool-created Wi-Fi (PHY: %s)",
	async (wireless) => {
		mockWifiNameEvidence({
			eth9: { assignment: "3", ifindex: 9, ...(wireless ? { phy: 0 } : {}) },
		});
		processIfconfigOutput(
			ifconfig(
				ifconfigStanza("eth9", "192.0.2.19", "02:00:00:00:00:09"),
				ifconfigStanza("eth1", "198.51.100.1", "02:00:00:00:00:01"),
			),
		);
		const probed: string[] = [];
		let uplinks: string[] = [];
		setUplinkHealthEngineForTest(new UplinkHealthEngine());
		const health = new UplinkHealthRuntime({
			now: () => 1,
			interfaces: getNetworkInterfaces,
			streaming: () => false,
			telemetry: () => ({ links: [], lastReadMs: 0 }),
			resolveTarget: async () => "192.0.2.1",
			probe: async (name) => {
				probed.push(name);
				return "success";
			},
			publish: (records) => {
				uplinks = records.map(({ iface }) => iface);
			},
		});
		try {
			await health.tick();
			const expected = wireless ? ["eth1"] : ["eth1", "eth9"];
			expect(probed.toSorted()).toEqual(expected);
			expect(uplinks.toSorted()).toEqual(expected);
		} finally {
			health.dispose();
			setUplinkHealthEngineForTest(null);
		}
	},
);

describe("a concurrent AP holding 10.42.0.1 never enters the bond", () => {
	test.each(["clap-wlan0", "clap-a1b2c3d4"])(
		"retained virtual name %s never gains bond eligibility",
		(name) => {
			processIfconfigOutput(
				ifconfig(
					ifconfigStanza("wlan0", "192.168.1.50", "aa:bb:cc:dd:ee:02"),
					ifconfigStanza(name, AP_ADDRESS, "aa:bb:cc:dd:ee:03"),
				),
			);
			const entry = getNetworkInterfaces()[name];
			if (!entry) throw new Error("Missing fixture netdev");
			expect(entry.error & NETIF_ERR_HOTSPOT).toBe(NETIF_ERR_HOTSPOT);
			expect(isBondCandidate(name, entry)).toBe(false);
			expect(genSrtlaIpList()).toEqual(["192.168.1.50"]);
		},
	);

	test("`genSrtlaIpList` emits no 10.42.0.x while the AP is up", () => {
		processIfconfigOutput(hybridTopology());

		const bonded = genSrtlaIpList();

		expect(bonded).not.toContain(AP_ADDRESS);
		for (const ip of bonded) {
			expect(ip.startsWith("10.42.0.")).toBe(false);
		}
		// Non-vacuity: the station leg and the wired uplink DID bond, so the list
		// is not empty for some unrelated reason.
		expect(bonded.sort()).toEqual(["192.168.1.50", "192.168.78.132"]);
	});

	test("`isBondCandidate` refuses it structurally, even error-free", () => {
		// A hand-built entry with every property that normally says "bond me".
		expect(isBondCandidate(CONCURRENT_AP, iface())).toBe(false);
		// Non-vacuity: the identical entry under an ordinary name IS a candidate.
		expect(isBondCandidate("wlan0", iface())).toBe(true);
	});

	test("it carries the hotspot exclusion in the netif map, not just in a filter", () => {
		processIfconfigOutput(hybridTopology());

		const entry = getNetworkInterfaces()[CONCURRENT_AP];
		expect(entry).toBeDefined();
		expect((entry?.error ?? 0) & NETIF_ERR_HOTSPOT).toBe(NETIF_ERR_HOTSPOT);
		expect(entry?.enabled).toBe(false);
		// The flag is what the wire, the probe-eligibility rule and the
		// same-subnet grouping all already read, so they inherit the exclusion
		// rather than each learning a second rule.
		expect(getNetifErrorMsg(entry as NetworkInterface)).toBe("WiFi hotspot");
		expect(netIfBuildMsg()[CONCURRENT_AP]?.error).toBe("WiFi hotspot");
	});

	test("the parent station is untouched — a hybrid radio still bonds", () => {
		processIfconfigOutput(hybridTopology());

		const parent = getNetworkInterfaces().wlan0;
		expect(parent?.error).toBe(0);
		expect(parent?.enabled).toBe(true);
		expect(isBondCandidate("wlan0", parent as NetworkInterface)).toBe(true);
	});

	test("the gate re-applies on a pass where NOTHING about the topology moved", () => {
		processIfconfigOutput(hybridTopology());
		// Clearing the flag by hand models the only thing that could plausibly
		// drop it between passes; a second, byte-identical read must restore it.
		const entry = getNetworkInterfaces()[CONCURRENT_AP] as NetworkInterface;
		entry.error = 0;
		entry.enabled = true;

		processIfconfigOutput(hybridTopology());

		expect(
			(getNetworkInterfaces()[CONCURRENT_AP]?.error ?? 0) & NETIF_ERR_HOTSPOT,
		).toBe(NETIF_ERR_HOTSPOT);
		expect(genSrtlaIpList()).not.toContain(AP_ADDRESS);
	});

	test("the pure gate flags every `clap-` netdev and nothing else", () => {
		const interfaces: Record<string, NetworkInterface> = {
			[CONCURRENT_AP]: iface(),
			"clap-wlan1": iface({ ip: "10.42.1.1" }),
			wlan0: iface({ ip: "192.168.1.50" }),
			eth0: iface({ ip: "192.168.78.132" }),
		};

		applyConcurrentApBondGate(interfaces);

		expect(interfaces[CONCURRENT_AP]?.error).toBe(NETIF_ERR_HOTSPOT);
		expect(interfaces["clap-wlan1"]?.error).toBe(NETIF_ERR_HOTSPOT);
		expect(interfaces.wlan0?.error).toBe(0);
		expect(interfaces.eth0?.error).toBe(0);
	});
});
