import type {
	ConfigMessage,
	Modem,
	ModemList,
	NetifMessage,
	SensorsStatus,
	WifiStatus,
} from "@ceraui/rpc/schemas";
import { describe, expect, it, vi } from "vitest";

// `subscriptions.svelte.ts` declares module-level Svelte runes ($state) which
// would throw under the plain (non-Svelte) vitest environment. Mock it so that
// importing `hud.svelte.ts` never evaluates those runes. The HUD derivation we
// test is pure and does not call these getters.
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getIsStreaming: vi.fn(() => false),
	getConfig: vi.fn(() => undefined),
	getModems: vi.fn(() => undefined),
	getWifi: vi.fn(() => undefined),
	getNetif: vi.fn(() => undefined),
	getSensors: vi.fn(() => undefined),
	getUpdating: vi.fn(() => null),
	getIsConnected: vi.fn(() => false),
	getConnectionState: vi.fn(() => "disconnected"),
}));

import { convertBytesToKbids } from "$lib/helpers/network-speed";
import { modemSignal } from "$lib/helpers/signal";
import type { HudSources, HudTimestamps } from "$lib/types/hud";

import {
	buildBond,
	buildLinks,
	deriveHudState,
	type InterfaceFreshnessMap,
	interfaceFingerprints,
	isBondExcluded,
	isBondMember,
	isUpdateInProgress,
	MAX_LINKS,
	modemConnectionState,
	parseCurrentAmps,
	parseSensorNumber,
	parseVolts,
	STALE_THRESHOLD_MS,
	staleInterfaceIds,
	trackInterfaceFreshness,
} from "./hud.svelte";

// ============================================
// Fixtures
// ============================================

const T0 = 1_000_000;

function makeModem(overrides: Partial<Modem> = {}): Modem {
	return {
		ifname: "wwan0",
		name: "CarrierA",
		network_type: { supported: ["4g"], active: "4g" },
		status: {
			connection: "connected",
			network_type: "4G",
			signal: 80,
			roaming: false,
			network: "CarrierA",
		},
		...overrides,
	};
}

// Helper to safely get modem status (guaranteed to exist from makeModem)
function getModemStatus(modem: Modem) {
	return (
		modem.status ?? {
			connection: "connected",
			network_type: "4G",
			signal: 80,
			roaming: false,
			network: "CarrierA",
		}
	);
}

const wifiFixture: WifiStatus = {
	wlan0: {
		ifname: "wlan0",
		conn: "MyNet",
		hw: "00:11:22",
		available: [
			{ active: true, ssid: "MyNet", signal: 65, security: "WPA2", freq: 5180 },
			{
				active: false,
				ssid: "Other",
				signal: 40,
				security: "WPA2",
				freq: 2412,
			},
		],
		saved: {},
		supports_hotspot: false,
	},
};

const sensorsFixture: SensorsStatus = {
	"SoC temperature": "43.2°C",
	"SoC current": "1500 mA",
	"SoC voltage": "5.1 V",
};

const configFixture: ConfigMessage = { max_br: 6000 };

// netif keyed by ifname — the join key between links and netif entries.
// Shared fixture stays modem/wifi-only so the derivation count tests are
// unaffected; ethernet-specific cases use netifWithEthFixture below.
const netifFixture: NetifMessage = {
	wwan0: { tp: 128_000, enabled: true, ip: "10.0.0.2" },
	wlan0: { tp: 64_000, enabled: true, ip: "10.0.0.3" },
};

// eth0 (enabled + ip → link), eth1 (no ip → excluded), lo (loopback → excluded).
const netifWithEthFixture: NetifMessage = {
	...netifFixture,
	eth0: { tp: 256_000, enabled: true, ip: "10.0.0.4" },
	eth1: { tp: 0, enabled: true },
	lo: { tp: 0, enabled: true, ip: "127.0.0.1" },
};

/**
 * A netif payload that bonds every interface the given rosters name — the
 * steady state on a healthy device. Tests about signal, staleness, ordering or
 * the MAX_LINKS cap need their links to EXIST; bond membership itself has its
 * own describe block and is not what they are asserting.
 */
function bondedNetifFor(
	modems?: ModemList,
	wifi?: WifiStatus,
	extra: string[] = [],
): NetifMessage {
	const ids = [
		...Object.entries(wifi ?? {}).map(([key, iface]) => iface.ifname || key),
		...Object.entries(modems ?? {}).map(([key, modem]) => modem.ifname || key),
		...extra,
	];
	return Object.fromEntries(
		ids.map((id, index) => [
			id,
			{ tp: 0, enabled: true, ip: `10.9.0.${index + 1}` },
		]),
	);
}

function makeSources(overrides: Partial<HudSources> = {}): HudSources {
	return {
		isStreaming: true,
		isConnected: true,
		connectionState: "connected",
		config: configFixture,
		modems: { modem1: makeModem() } as ModemList,
		wifi: wifiFixture,
		netif: netifFixture,
		sensors: sensorsFixture,
		updating: false,
		...overrides,
	};
}

function makeTimestamps(
	value: number | null,
	overrides: Partial<HudTimestamps> = {},
): HudTimestamps {
	return {
		streaming: value,
		sensors: value,
		modems: value,
		wifi: value,
		connectionLostAt: null,
		...overrides,
	};
}

// ============================================
// Pure helper tests
// ============================================

describe("parseSensorNumber", () => {
	it("parses unit-suffixed strings", () => {
		expect(parseSensorNumber("43.2°C")).toBe(43.2);
		expect(parseSensorNumber("5.1 V")).toBe(5.1);
	});

	it("passes through finite numbers", () => {
		expect(parseSensorNumber(42)).toBe(42);
	});

	it("returns null for unparseable / nullish input", () => {
		expect(parseSensorNumber("n/a")).toBeNull();
		expect(parseSensorNumber(undefined)).toBeNull();
		expect(parseSensorNumber(null)).toBeNull();
		expect(parseSensorNumber(Number.NaN)).toBeNull();
	});
});

describe("parseCurrentAmps", () => {
	it("converts milliamps to amps", () => {
		expect(parseCurrentAmps("1500 mA")).toBe(1.5);
	});

	it("keeps amps as-is", () => {
		expect(parseCurrentAmps("2.0 A")).toBe(2.0);
	});

	it("returns null on failure", () => {
		expect(parseCurrentAmps(undefined)).toBeNull();
	});
});

describe("parseVolts", () => {
	it("converts millivolts to volts", () => {
		expect(parseVolts("5100 mV")).toBe(5.1);
	});

	it("keeps volts as-is", () => {
		expect(parseVolts("5.1 V")).toBe(5.1);
	});
});

describe("modemSignal", () => {
	it("returns the signal for a normal modem", () => {
		expect(
			modemSignal(
				makeModem({ status: { ...getModemStatus(makeModem()), signal: 73 } }),
			),
		).toBe(73);
	});

	it("returns null for a no-SIM modem", () => {
		expect(modemSignal(makeModem({ no_sim: true }))).toBeNull();
	});

	it("returns null for a negative/sentinel signal", () => {
		expect(
			modemSignal(
				makeModem({ status: { ...getModemStatus(makeModem()), signal: -1 } }),
			),
		).toBeNull();
	});

	it("returns null when status is missing", () => {
		expect(modemSignal(makeModem({ status: undefined }))).toBeNull();
	});
});

describe("isUpdateInProgress", () => {
	it("is false for false/null", () => {
		expect(isUpdateInProgress(false)).toBe(false);
		expect(isUpdateInProgress(null)).toBe(false);
		expect(isUpdateInProgress(undefined)).toBe(false);
	});

	it("is true for boolean true", () => {
		expect(isUpdateInProgress(true)).toBe(true);
	});

	it("is true for an in-progress object and false for a finished one", () => {
		expect(
			isUpdateInProgress({
				downloading: 1,
				unpacking: 0,
				setting_up: 0,
				total: 5,
			}),
		).toBe(true);
		expect(
			isUpdateInProgress({
				downloading: 5,
				unpacking: 5,
				setting_up: 5,
				total: 5,
				result: 0,
			}),
		).toBe(false);
	});
});

// ============================================
// Derivation
// ============================================

describe("deriveHudState — happy path", () => {
	it("populates a complete HudState from valid sources", () => {
		const state = deriveHudState(makeSources(), makeTimestamps(T0), T0);

		expect(state.isStreaming).toBe(true);
		expect(state.bitrateKbps).toBe(6000);
		expect(state.isConnected).toBe(true);
		expect(state.isFullyStale).toBe(false);

		expect(state.temperature).toBe(43.2);
		expect(state.current).toBe(1.5);
		expect(state.voltage).toBe(5.1);

		// 1 wifi + 1 modem = 2 links, none stale.
		expect(state.links).toHaveLength(2);
		expect(state.isStreamingStale).toBe(false);
		expect(state.isSensorsStale).toBe(false);
		expect(state.links.every((l) => !l.isStale)).toBe(true);

		expect(state.lastUpdatedAt.streaming).toBe(T0);
	});
});

describe("deriveHudState — staleness (cadence-aware, connection-backed)", () => {
	it("dims fast periodic sensors on age while connection-backed values stay bright (connected)", () => {
		const now = T0 + STALE_THRESHOLD_MS + 1;
		const state = deriveHudState(makeSources(), makeTimestamps(T0), now);

		// Sensors push ~every 1s, so a >5s gap is a genuine stall → stale.
		expect(state.isSensorsStale).toBe(true);

		// Bitrate (config, on-change) and links (modems ~30s / wifi on-change) are
		// connection-backed: they must NOT dim on age while the socket is up, or
		// healthy data flickers stale in the gaps between slow backend pushes.
		expect(state.isStreamingStale).toBe(false);
		expect(state.isBitrateStale).toBe(false);
		expect(state.links.every((l) => !l.isStale)).toBe(true);
		expect(state.isFullyStale).toBe(false);
	});

	it("does not mark sensors stale just under the threshold", () => {
		const now = T0 + STALE_THRESHOLD_MS - 1;
		const state = deriveHudState(makeSources(), makeTimestamps(T0), now);
		expect(state.isSensorsStale).toBe(false);
		expect(state.isStreamingStale).toBe(false);
	});
});

describe("deriveHudState — disconnect", () => {
	it("marks fully stale and preserves last-known values (no nulling)", () => {
		const now = T0 + STALE_THRESHOLD_MS + 1;
		const sources = makeSources({
			isConnected: false,
			connectionState: "disconnected",
		});
		const timestamps = makeTimestamps(T0, { connectionLostAt: T0 });

		const state = deriveHudState(sources, timestamps, now);

		expect(state.isConnected).toBe(false);
		expect(state.isFullyStale).toBe(true);

		// Last-known values are preserved, not cleared.
		expect(state.temperature).toBe(43.2);
		expect(state.bitrateKbps).toBe(6000);
		expect(state.links).toHaveLength(2);
		expect(state.links.every((l) => l.isStale)).toBe(true);
	});

	it("is not fully stale immediately after the drop (within grace window)", () => {
		const now = T0 + 100;
		const sources = makeSources({
			isConnected: false,
			connectionState: "disconnected",
		});
		const timestamps = makeTimestamps(T0, { connectionLostAt: T0 });

		const state = deriveHudState(sources, timestamps, now);
		expect(state.isFullyStale).toBe(false);
		// But last-known data is still present.
		expect(state.bitrateKbps).toBe(6000);
	});
});

describe("deriveHudState — reconnect", () => {
	it("clears stale flags once connection is restored and data is fresh", () => {
		const now = T0 + 10_000;
		// Fresh timestamps at `now`, connection back up.
		const state = deriveHudState(
			makeSources(),
			makeTimestamps(now, { connectionLostAt: null }),
			now,
		);

		expect(state.isConnected).toBe(true);
		expect(state.isFullyStale).toBe(false);
		expect(state.isStreamingStale).toBe(false);
		expect(state.isSensorsStale).toBe(false);
		expect(state.links.every((l) => !l.isStale)).toBe(true);
	});
});

describe("deriveHudState — no-SIM / null signal handling", () => {
	it("renders a no-SIM modem with null signal, without crashing", () => {
		const sources = makeSources({
			modems: {
				modem1: makeModem({ no_sim: true, status: undefined }),
			} as ModemList,
			wifi: undefined,
			netif: { wwan0: { tp: 0, enabled: true, ip: "10.9.0.1" } },
		});

		const state = deriveHudState(sources, makeTimestamps(T0), T0);
		expect(state.links).toHaveLength(1);
		const link = state.links[0];
		expect(link).toBeDefined();
		if (link) {
			expect(link.type).toBe("modem");
			expect(link.signal).toBeNull();
			expect(link.isConnected).toBe(false);
		}
	});

	it("survives entirely empty sources", () => {
		const empty: HudSources = {
			isStreaming: false,
			isConnected: false,
			connectionState: "connecting",
			config: undefined,
			modems: undefined,
			wifi: undefined,
			netif: undefined,
			sensors: undefined,
			updating: undefined,
		};
		const state = deriveHudState(empty, makeTimestamps(null), T0);
		expect(state.links).toEqual([]);
		expect(state.bitrateKbps).toBeNull();
		expect(state.temperature).toBeNull();
		expect(state.isFullyStale).toBe(false);
	});
});

describe("deriveHudState — not-streaming clears live throughput/bitrate (T6)", () => {
	it("nulls bitrateKbps when not streaming even with a configured max_br", () => {
		const state = deriveHudState(
			makeSources({ isStreaming: false }),
			makeTimestamps(T0),
			T0,
		);
		expect(state.isStreaming).toBe(false);
		expect(state.bitrateKbps).toBeNull();
	});

	it("keeps bitrateKbps while streaming", () => {
		const state = deriveHudState(
			makeSources({ isStreaming: true }),
			makeTimestamps(T0),
			T0,
		);
		expect(state.bitrateKbps).toBe(6000);
	});

	it("drops per-link throughput to 0 when not streaming, keeping identity/connectivity", () => {
		const state = deriveHudState(
			makeSources({ isStreaming: false, netif: netifWithEthFixture }),
			makeTimestamps(T0),
			T0,
		);
		expect(state.links.length).toBeGreaterThan(0);
		expect(state.links.every((l) => l.throughputKbps === 0)).toBe(true);
		// Identity + connectivity survive — only the live throughput is dropped.
		const wifi = state.links.find((l) => l.type === "wifi");
		expect(wifi?.isConnected).toBe(true);
		expect(wifi?.enabled).toBe(true);
	});

	it("retains per-link throughput while streaming", () => {
		const state = deriveHudState(
			makeSources({ isStreaming: true }),
			makeTimestamps(T0),
			T0,
		);
		expect(state.links.some((l) => l.throughputKbps > 0)).toBe(true);
	});
});

describe("buildLinks — isStreaming throughput gate (T6)", () => {
	it("zeroes throughput for every link kind when not streaming", () => {
		const links = buildLinks(
			{ modem1: makeModem() } as ModemList,
			wifiFixture,
			netifWithEthFixture,
			false,
			false,
			false,
			new Set(),
			false,
		);
		expect(links.length).toBeGreaterThan(0);
		expect(links.every((l) => l.throughputKbps === 0)).toBe(true);
	});

	it("defaults isStreaming=true (throughput shown) for existing callers", () => {
		const links = buildLinks(
			{ modem1: makeModem() } as ModemList,
			wifiFixture,
			netifFixture,
			false,
			false,
			false,
		);
		expect(links.some((l) => l.throughputKbps > 0)).toBe(true);
	});
});

// ============================================
// Multiple links + index mapping
// ============================================

describe("buildLinks — multiple links & index mapping", () => {
	it("assigns wifi linkIndex 0 then modems 1..n", () => {
		const modems: ModemList = {
			modem1: makeModem({ ifname: "wwan0", name: "CarrierA" }),
			modem2: makeModem({
				ifname: "wwan1",
				name: "CarrierB",
				status: {
					connection: "connected",
					network_type: "5G",
					signal: 55,
					roaming: false,
					network: "CarrierB",
				},
			}),
		};

		const links = buildLinks(
			modems,
			wifiFixture,
			bondedNetifFor(modems, wifiFixture),
			false,
			false,
			false,
		);

		expect(links).toHaveLength(3);
		expect(links[0]).toMatchObject({ type: "wifi", linkIndex: 0, signal: 65 });
		expect(links[1]).toMatchObject({ type: "modem", linkIndex: 1, signal: 80 });
		expect(links[2]).toMatchObject({ type: "modem", linkIndex: 2, signal: 55 });
	});

	it("caps the link list at MAX_LINKS (6)", () => {
		const modems: ModemList = {};
		for (let i = 0; i < 10; i++) {
			modems[`m${i}`] = makeModem({ ifname: `wwan${i}` });
		}
		const links = buildLinks(
			modems,
			undefined,
			bondedNetifFor(modems),
			false,
			false,
			false,
		);
		expect(links).toHaveLength(6);
		expect(links.map((l) => l.linkIndex)).toEqual([0, 1, 2, 3, 4, 5]);
	});

	it("propagates staleness flags onto links", () => {
		const modems = { modem1: makeModem() } as ModemList;
		const links = buildLinks(
			modems,
			wifiFixture,
			bondedNetifFor(modems, wifiFixture),
			true,
			false,
			false,
		);
		const modemLink = links.find((l) => l.type === "modem");
		const wifiLink = links.find((l) => l.type === "wifi");
		expect(modemLink).toBeDefined();
		expect(wifiLink).toBeDefined();
		if (modemLink && wifiLink) {
			expect(modemLink.isStale).toBe(true);
			expect(wifiLink.isStale).toBe(false);
		}
	});
});

// ============================================
// Ethernet + throughput join + enabled (Task 11)
// ============================================

describe("buildLinks — ethernet links from netif", () => {
	it("emits an ethernet link for an eth interface that is enabled with an IP", () => {
		const links = buildLinks(
			{ modem1: makeModem({ ifname: "wwan0" }) } as ModemList,
			wifiFixture,
			netifWithEthFixture,
			false,
			false,
			false,
		);
		const eth = links.filter((l) => l.type === "ethernet");
		expect(eth).toHaveLength(1);
		expect(eth[0]?.id).toBe("eth0");
		expect(eth[0]?.enabled).toBe(true);
		expect(eth[0]?.isConnected).toBe(true);
	});

	it("excludes an address-less interface, loopback, and rows a roster claims", () => {
		const links = buildLinks(
			{ modem1: makeModem({ ifname: "wwan0" }) } as ModemList,
			wifiFixture,
			netifWithEthFixture,
			false,
			false,
			false,
		);
		const ethIds = links.filter((l) => l.type === "ethernet").map((l) => l.id);
		expect(ethIds).not.toContain("eth1");
		expect(ethIds).not.toContain("lo");
		expect(ethIds).not.toContain("wwan0");
		expect(ethIds).not.toContain("wlan0");
	});

	it("excludes a disabled eth interface even when it has an IP", () => {
		const netif: NetifMessage = {
			eth0: { tp: 10, enabled: false, ip: "10.0.0.4" },
		};
		const links = buildLinks(undefined, undefined, netif, false, false, false);
		expect(links.filter((l) => l.type === "ethernet")).toHaveLength(0);
	});
});

describe("buildLinks — throughput join from netif.tp", () => {
	it("joins throughputKbps via convertBytesToKbids(tp) for modem, wifi, and ethernet", () => {
		const links = buildLinks(
			{ modem1: makeModem({ ifname: "wwan0" }) } as ModemList,
			wifiFixture,
			netifWithEthFixture,
			false,
			false,
			false,
		);
		const wifi = links.find((l) => l.type === "wifi");
		const modem = links.find((l) => l.type === "modem");
		const eth = links.find((l) => l.type === "ethernet");
		expect(wifi).toBeDefined();
		expect(modem).toBeDefined();
		expect(eth).toBeDefined();
		if (wifi && modem && eth) {
			expect(wifi.throughputKbps).toBe(convertBytesToKbids(64_000));
			expect(modem.throughputKbps).toBe(convertBytesToKbids(128_000));
			expect(eth.throughputKbps).toBe(convertBytesToKbids(256_000));
		}
	});

	it("defaults throughputKbps to convertBytesToKbids(0) when the entry reports no tp", () => {
		const links = buildLinks(
			{ modem1: makeModem({ ifname: "wwan9" }) } as ModemList,
			undefined,
			{ ...netifFixture, wwan9: { enabled: true, ip: "10.9.0.9" } },
			false,
			false,
			false,
		);
		expect(links[0]?.throughputKbps).toBe(convertBytesToKbids(0));
	});
});

describe("buildLinks — measured interface rates (ungated by streaming)", () => {
	it("derives rateTxKbps/rateRxKbps from the backend's per-second bit rates", () => {
		const netif: NetifMessage = {
			wlan0: {
				tp: 0,
				enabled: true,
				ip: "10.0.0.2",
				tx_bps: 4_200_000,
				rx_bps: 1_100_000,
			},
		};
		const links = buildLinks(
			undefined,
			wifiFixture,
			netif,
			false,
			false,
			false,
		);
		expect(links[0]?.rateTxKbps).toBe(4200);
		expect(links[0]?.rateRxKbps).toBe(1100);
	});

	it("keeps the measured rate while idle, where the stream-gated value is 0", () => {
		// The live regression: Bonded Links read 0 kbps because the only throughput
		// source was gated on an active stream.
		const netif: NetifMessage = {
			wlan0: {
				tp: 64_000,
				enabled: true,
				ip: "10.0.0.2",
				tx_bps: 2_000_000,
				rx_bps: 0,
			},
		};
		const links = buildLinks(
			undefined,
			wifiFixture,
			netif,
			false,
			false,
			false,
			new Set<string>(),
			false,
		);
		expect(links[0]?.throughputKbps).toBe(0);
		expect(links[0]?.rateTxKbps).toBe(2000);
	});

	it("reports null rates when the backend does not send per-second rates", () => {
		const links = buildLinks(
			undefined,
			wifiFixture,
			netifFixture,
			false,
			false,
			false,
		);
		expect(links[0]?.rateTxKbps).toBeNull();
		expect(links[0]?.rateRxKbps).toBeNull();
	});
});

describe("buildLinks — enabled propagation from netif", () => {
	// The enabled:false case is now covered by the exclusion block below: a
	// bond-excluded modem/wifi link is DROPPED, not carried with enabled:false. So
	// every included link carries enabled:true — this only checks the join reads it.
	it("carries enabled:true from the matching netif entry onto an included link", () => {
		const netif: NetifMessage = {
			wwan0: { tp: 0, enabled: true, ip: "10.0.0.2" },
			wlan0: { tp: 0, enabled: true, ip: "10.0.0.3" },
		};
		const links = buildLinks(
			{ modem1: makeModem({ ifname: "wwan0" }) } as ModemList,
			wifiFixture,
			netif,
			false,
			false,
			false,
		);
		expect(links.find((l) => l.type === "modem")?.enabled).toBe(true);
		expect(links.find((l) => l.type === "wifi")?.enabled).toBe(true);
	});

	it("drops a modem with no matching netif entry — no address, no bonded traffic", () => {
		const links = buildLinks(
			{ modem1: makeModem({ ifname: "wwan0" }) } as ModemList,
			undefined,
			undefined,
			false,
			false,
			false,
		);
		expect(links).toHaveLength(0);
	});
});

describe("buildLinks — excludes bond-excluded wifi/modem links", () => {
	// PRE-EXISTING BUG FIX: a link toggled to "Excluded" (bond-membership off,
	// wired via BondToggle -> network.configure({enabled:false}) -> netif.enabled)
	// must be DROPPED from the bonded-link list — not merely carry enabled:false
	// while still rendering full signal/telemetry. The ethernet loop already skips a
	// disabled interface; the wifi and modem loops did not. Only an EXPLICIT
	// enabled:false excludes; a link with no netif entry yet stays (default-enabled).
	it("excludes a modem link when its netif entry is explicitly disabled", () => {
		const netif: NetifMessage = {
			wwan0: { tp: 0, enabled: false, ip: "10.0.0.2" },
		};
		const links = buildLinks(
			{ modem1: makeModem({ ifname: "wwan0" }) } as ModemList,
			undefined,
			netif,
			false,
			false,
			false,
		);
		expect(links.filter((l) => l.type === "modem")).toHaveLength(0);
	});

	it("excludes a wifi link when its netif entry is explicitly disabled", () => {
		const netif: NetifMessage = {
			wlan0: { tp: 0, enabled: false, ip: "10.0.0.3" },
		};
		const links = buildLinks(
			undefined,
			wifiFixture,
			netif,
			false,
			false,
			false,
		);
		expect(links.filter((l) => l.type === "wifi")).toHaveLength(0);
	});

	it("also excludes a modem/wifi link with no netif entry at all", () => {
		// Todo 48 reversed todo 42's asymmetry: an operator's exclusion and a device
		// condition BOTH mean the link carries nothing, so both leave the panel.
		const links = buildLinks(
			{ modem1: makeModem({ ifname: "wwan0" }) } as ModemList,
			wifiFixture,
			undefined,
			false,
			false,
			false,
		);
		expect(links).toHaveLength(0);
	});

	it("keeps the enabled sibling while excluding a disabled modem of the same type", () => {
		const modems = {
			modem1: makeModem({ ifname: "wwan0", name: "CarrierA" }),
			modem2: makeModem({ ifname: "wwan1", name: "CarrierB" }),
		} as ModemList;
		const netif: NetifMessage = {
			wwan0: { tp: 0, enabled: false, ip: "10.0.0.4" },
			wwan1: { tp: 0, enabled: true, ip: "10.0.0.5" },
		};
		const links = buildLinks(modems, undefined, netif, false, false, false);
		expect(links.filter((l) => l.type === "modem").map((l) => l.id)).toEqual([
			"wwan1",
		]);
	});
});

describe("isBondExcluded — the device-condition half of bond membership", () => {
	// The contradiction this closes: the Bonded Links panel listed the Quectel and
	// SIMCom modems as active-looking L2/L3 entries while the Cellular section
	// below rendered both as "Excluded". Neither modem had a netif entry at all
	// (no address ⇒ no bonded traffic), and `enabledFor`'s `?? true` fallback let
	// them through unannotated.
	it("a link with no netif entry is excluded — no address means no bonded traffic", () => {
		expect(isBondExcluded(undefined)).toBe(true);
	});

	it("a link with a netif entry but no address is excluded", () => {
		expect(isBondExcluded({ tp: 0, enabled: true })).toBe(true);
	});

	it("a duplicate-IP link refused by the backend is excluded", () => {
		expect(
			isBondExcluded({
				tp: 0,
				enabled: false,
				ip: "192.168.8.100",
				error: "duplicate IPv4 addr",
			}),
		).toBe(true);
	});

	it("an addressed, error-free link is NOT excluded", () => {
		expect(isBondExcluded({ tp: 0, enabled: true, ip: "192.168.0.169" })).toBe(
			false,
		);
	});

	it("an empty error string is not an error", () => {
		expect(
			isBondExcluded({ tp: 0, enabled: true, ip: "10.0.0.2", error: "" }),
		).toBe(false);
	});
});

describe("isBondMember — the frontend mirror of genSrtlaIpList", () => {
	it("an enabled, addressed, error-free entry IS a bond member", () => {
		expect(isBondMember({ tp: 0, enabled: true, ip: "192.168.0.169" })).toBe(
			true,
		);
	});

	it("no entry at all is not a member", () => {
		expect(isBondMember(undefined)).toBe(false);
	});

	it("an operator-disabled entry is not a member even with an address", () => {
		expect(isBondMember({ tp: 0, enabled: false, ip: "10.0.0.2" })).toBe(false);
	});

	it("an addressless entry is not a member", () => {
		expect(isBondMember({ tp: 0, enabled: true })).toBe(false);
	});

	it("a dup-IP entry with enabled:false is not a member", () => {
		expect(
			isBondMember({
				tp: 0,
				enabled: false,
				ip: "192.168.8.100",
				error: "duplicate IPv4 addr",
			}),
		).toBe(false);
	});
});

describe("buildBond — binary presence over the board's real roster", () => {
	// The verbatim 2026-08-16 netif payload from 192.168.78.132, plus the wifi and
	// modem rosters that produced the four rendered rows. `enx344b50000000` is the
	// ZTE MF79U: enabled, addressed, error-free — so the BACKEND bonds it — while
	// the panel showed no entry for it at all. Its HiLink twin is named `eth1`
	// only because the pair ships one factory MAC, which is why no name rule can
	// separate these devices.
	const boardNetif: NetifMessage = {
		enx0c5b8f279a64: {
			tp: 0,
			enabled: false,
			ip: "192.168.8.100",
			error: "duplicate IPv4 addr",
		},
		enx344b50000000: { tp: 4096, enabled: true, ip: "192.168.0.169" },
		eth0: { tp: 8192, enabled: true, ip: "192.168.78.132" },
		eth1: {
			tp: 0,
			enabled: false,
			ip: "192.168.8.100",
			error: "duplicate IPv4 addr",
		},
	};
	const boardModems = {
		modem1: makeModem({ ifname: "wwan0", name: "RM530N-GL" }),
		modem2: makeModem({ ifname: "wwan1", name: "SIMCOM_SIM7600G-H" }),
	} as ModemList;

	const bond = () =>
		buildBond(boardModems, wifiFixture, boardNetif, false, false, false);

	it("renders the bonded router-mode dongle the eth* prefix filter dropped", () => {
		expect(bond().links.map((l) => l.id)).toContain("enx344b50000000");
	});

	it("renders EXACTLY the interfaces the backend bonds — no more, no less", () => {
		expect(bond().links.map((l) => l.id)).toEqual(["enx344b50000000", "eth0"]);
	});

	it("renders no ghost row for any non-carrying link", () => {
		const ids = bond().links.map((l) => l.id);
		for (const ghost of ["wlan0", "wwan0", "wwan1", "eth1", "enx0c5b8f279a64"])
			expect(ids).not.toContain(ghost);
	});

	it("counts every non-carrying link so the panel can state their absence", () => {
		expect(bond().unbondedCount).toBe(5);
	});

	it("re-indexes the survivors contiguously from L1", () => {
		expect(bond().links.map((l) => l.linkIndex)).toEqual([0, 1]);
	});

	it("never renders one interface twice when a modem also has a netif row", () => {
		const snapshot = buildBond(
			{ modem1: makeModem({ ifname: "wwan0" }) } as ModemList,
			undefined,
			{ wwan0: { tp: 0, enabled: true, ip: "10.0.0.2" } },
			false,
			false,
			false,
		);
		expect(snapshot.links.map((l) => l.id)).toEqual(["wwan0"]);
		expect(snapshot.links[0]?.type).toBe("modem");
		expect(snapshot.unbondedCount).toBe(0);
	});

	it("renders an isolated dongle's dg<N>h veth once it carries an address", () => {
		const snapshot = buildBond(
			undefined,
			undefined,
			{ dg0h: { tp: 0, enabled: true, ip: "10.208.0.1" } },
			false,
			false,
			false,
		);
		expect(snapshot.links.map((l) => l.id)).toEqual(["dg0h"]);
	});

	it("ignores loopback in both directions — never a link, never a count", () => {
		const snapshot = buildBond(
			undefined,
			undefined,
			{ lo: { tp: 0, enabled: true, ip: "127.0.0.1" } },
			false,
			false,
			false,
		);
		expect(snapshot.links).toHaveLength(0);
		expect(snapshot.unbondedCount).toBe(0);
	});
});

describe("buildLinks — linkIndex re-indexing when a link is excluded", () => {
	// PRE-EXISTING BUG FIX: this previously asserted a disabled link REMAINED with
	// a stable linkIndex, which pinned the bug (a bond-excluded modem kept showing
	// as an active bonded link). Correct behavior: an explicitly disabled link is
	// dropped and the survivors are re-indexed contiguously.
	it("drops the disabled link and re-indexes the remaining links contiguously", () => {
		const modems = {
			modem1: makeModem({ ifname: "wwan0", name: "CarrierA" }),
			modem2: makeModem({ ifname: "wwan1", name: "CarrierB" }),
		} as ModemList;

		const allEnabled: NetifMessage = {
			wlan0: { tp: 0, enabled: true, ip: "10.0.0.3" },
			wwan0: { tp: 0, enabled: true, ip: "10.0.0.4" },
			wwan1: { tp: 0, enabled: true, ip: "10.0.0.5" },
		};
		const withDisabled: NetifMessage = {
			wlan0: { tp: 0, enabled: true, ip: "10.0.0.3" },
			wwan0: { tp: 0, enabled: false, ip: "10.0.0.4" },
			wwan1: { tp: 0, enabled: true, ip: "10.0.0.5" },
		};

		const before = buildLinks(
			modems,
			wifiFixture,
			allEnabled,
			false,
			false,
			false,
		);
		const after = buildLinks(
			modems,
			wifiFixture,
			withDisabled,
			false,
			false,
			false,
		);

		expect(before.map((l) => l.id)).toEqual(["wlan0", "wwan0", "wwan1"]);
		expect(after.map((l) => l.id)).toEqual(["wlan0", "wwan1"]);
		expect(after.map((l) => l.linkIndex)).toEqual([0, 1]);
		expect(after.find((l) => l.id === "wwan0")).toBeUndefined();
	});
});

// ============================================
// S-cases — signal / connectionState / staleness (Task 20)
//
// These exercise the pure `buildLinks` / `deriveHudState` / `modemConnectionState`
// surface directly (never the reactive runes store). Each block maps to a
// documented S-case: S1 no-SIM, S2 scanning, S5 MAX_LINKS cap, S6 wifi/ethernet
// null-signal-is-valid, plus the per-modem connectionState mapping and the
// deriveHudState staleness / isFullyStale boundary.
// ============================================

describe("S1 — buildLinks includes a no_sim modem with null signal + connectionState 'no_sim'", () => {
	it("emits a modem link for a no-SIM modem (null signal, no_sim state, not connected)", () => {
		const modems: ModemList = {
			modem1: makeModem({
				ifname: "wwan0",
				name: "EmptySlot",
				no_sim: true,
				status: undefined,
			}),
		};

		const links = buildLinks(
			modems,
			undefined,
			bondedNetifFor(modems),
			false,
			false,
			false,
		);

		expect(links).toHaveLength(1);
		const link = links[0];
		expect(link).toBeDefined();
		if (link) {
			expect(link.type).toBe("modem");
			expect(link.id).toBe("wwan0");
			expect(link.signal).toBeNull();
			expect(link.connectionState).toBe("no_sim");
			expect(link.isConnected).toBe(false);
		}
	});

	it("keeps the no_sim modem alongside a healthy modem (no_sim is not filtered out)", () => {
		const modems: ModemList = {
			modem1: makeModem({ ifname: "wwan0", name: "CarrierA" }),
			modem2: makeModem({
				ifname: "wwan1",
				name: "EmptySlot",
				no_sim: true,
				status: undefined,
			}),
		};

		const links = buildLinks(
			modems,
			undefined,
			bondedNetifFor(modems),
			false,
			false,
			false,
		);

		expect(links).toHaveLength(2);
		const noSim = links.find((l) => l.id === "wwan1");
		expect(noSim).toBeDefined();
		if (noSim) {
			expect(noSim.connectionState).toBe("no_sim");
			expect(noSim.signal).toBeNull();
		}
		const healthy = links.find((l) => l.id === "wwan0");
		expect(healthy).toBeDefined();
		if (healthy) {
			expect(healthy.connectionState).toBe("connected");
			expect(healthy.signal).toBe(80);
		}
	});

	it("no_sim wins even when a stale status still reports 'connected'", () => {
		const modem = makeModem({
			no_sim: true,
			status: {
				connection: "connected",
				network_type: "4G",
				signal: 90,
				roaming: false,
			},
		});
		expect(modemConnectionState(modem)).toBe("no_sim");
		expect(modemSignal(modem)).toBeNull();
	});
});

describe("S2 — buildLinks marks a scanning modem with connectionState 'scanning'", () => {
	it("maps status.connection 'scanning' to connectionState 'scanning' (not connected)", () => {
		const modems: ModemList = {
			modem1: makeModem({
				ifname: "wwan0",
				name: "Searching",
				status: {
					connection: "scanning",
					network_type: "4G",
					signal: 0,
					roaming: false,
				},
			}),
		};

		const links = buildLinks(
			modems,
			undefined,
			bondedNetifFor(modems),
			false,
			false,
			false,
		);

		expect(links).toHaveLength(1);
		const link = links[0];
		expect(link).toBeDefined();
		if (link) {
			expect(link.connectionState).toBe("scanning");
			expect(link.isConnected).toBe(false);
		}
	});
});

describe("S5 — buildLinks caps the returned links at MAX_LINKS", () => {
	it("returns exactly MAX_LINKS links when given more modems than the cap", () => {
		const modems: ModemList = {};
		for (let i = 0; i < MAX_LINKS + 4; i++) {
			modems[`m${i}`] = makeModem({ ifname: `wwan${i}`, name: `Carrier${i}` });
		}

		const links = buildLinks(
			modems,
			undefined,
			bondedNetifFor(modems),
			false,
			false,
			false,
		);

		expect(links).toHaveLength(MAX_LINKS);
		expect(links.map((l) => l.linkIndex)).toEqual(
			Array.from({ length: MAX_LINKS }, (_, i) => i),
		);
	});

	it("respects the cap across a wifi + modem mix (wifi first, then modems up to the cap)", () => {
		const modems: ModemList = {};
		for (let i = 0; i < MAX_LINKS + 2; i++) {
			modems[`m${i}`] = makeModem({ ifname: `wwan${i}`, name: `Carrier${i}` });
		}

		const links = buildLinks(
			modems,
			wifiFixture,
			bondedNetifFor(modems, wifiFixture),
			false,
			false,
			false,
		);

		expect(links).toHaveLength(MAX_LINKS);
		// WiFi takes index 0; the remaining slots are modems.
		expect(links[0]?.type).toBe("wifi");
		expect(links.filter((l) => l.type === "modem")).toHaveLength(MAX_LINKS - 1);
	});
});

describe("S6 — wifi/ethernet null signal is valid, not an error", () => {
	it("includes a wifi link with signal null when no network is active (disconnected)", () => {
		const wifi: WifiStatus = {
			wlan0: {
				ifname: "wlan0",
				conn: "",
				hw: "00:11:22",
				available: [
					{
						active: false,
						ssid: "Other",
						signal: 40,
						security: "WPA2",
						freq: 2412,
					},
				],
				saved: {},
				supports_hotspot: false,
			},
		};

		const links = buildLinks(
			undefined,
			wifi,
			bondedNetifFor(undefined, wifi),
			false,
			false,
			false,
		);

		expect(links).toHaveLength(1);
		const link = links[0];
		expect(link).toBeDefined();
		if (link) {
			expect(link.type).toBe("wifi");
			expect(link.signal).toBeNull();
			expect(link.isConnected).toBe(false);
			expect(link.connectionState).toBe("disconnected");
			// Without an active network, the radio's own name (link-names.ts).
			expect(link.label).toBe("Wi-Fi 1");
		}
	});

	it("includes an active wifi link with signal null when the reading is non-finite (no crash)", () => {
		const wifi: WifiStatus = {
			wlan0: {
				ifname: "wlan0",
				conn: "MyNet",
				hw: "00:11:22",
				available: [
					// Active network with a sentinel/non-finite signal — must coerce to null, stay connected.
					{
						active: true,
						ssid: "MyNet",
						signal: Number.NaN,
						security: "WPA2",
						freq: 5180,
					},
				],
				saved: {},
				supports_hotspot: false,
			},
		};

		const links = buildLinks(
			undefined,
			wifi,
			bondedNetifFor(undefined, wifi),
			false,
			false,
			false,
		);

		expect(links).toHaveLength(1);
		const link = links[0];
		expect(link).toBeDefined();
		if (link) {
			expect(link.signal).toBeNull();
			expect(link.isConnected).toBe(true);
			expect(link.connectionState).toBe("connected");
		}
	});

	it("includes an ethernet link with signal null (ethernet never reports a signal)", () => {
		const netif: NetifMessage = {
			eth0: { tp: 256_000, enabled: true, ip: "10.0.0.4" },
		};

		const links = buildLinks(undefined, undefined, netif, false, false, false);

		expect(links).toHaveLength(1);
		const link = links[0];
		expect(link).toBeDefined();
		if (link) {
			expect(link.type).toBe("ethernet");
			expect(link.signal).toBeNull();
			expect(link.isConnected).toBe(true);
			expect(link.connectionState).toBe("connected");
		}
	});
});

describe("connectionState — per-modem backend mapping", () => {
	function stateFor(connection: string): string {
		const modem = makeModem({
			status: {
				connection: connection as never,
				network_type: "4G",
				signal: 70,
				roaming: false,
			},
		});
		return modemConnectionState(modem);
	}

	it("maps 'connected' to 'connected'", () => {
		expect(stateFor("connected")).toBe("connected");
	});

	it("maps 'scanning' to 'scanning'", () => {
		expect(stateFor("scanning")).toBe("scanning");
	});

	it("maps a searching modem with a signal reading to scanning", () => {
		expect(stateFor("searching")).toBe("scanning");
	});

	it("collapses 'failed' to 'disconnected'", () => {
		expect(stateFor("failed")).toBe("disconnected");
	});

	it("collapses 'registered' to 'disconnected'", () => {
		expect(stateFor("registered")).toBe("disconnected");
	});

	it("collapses 'connecting' to 'disconnected'", () => {
		expect(stateFor("connecting")).toBe("disconnected");
	});

	it("collapses a missing status to 'disconnected'", () => {
		expect(modemConnectionState(makeModem({ status: undefined }))).toBe(
			"disconnected",
		);
	});

	it("populates connectionState onto each modem link via buildLinks", () => {
		const modems: ModemList = {
			connected: makeModem({ ifname: "wwan0" }),
			scanning: makeModem({
				ifname: "wwan1",
				status: {
					connection: "scanning",
					network_type: "4G",
					signal: 0,
					roaming: false,
				},
			}),
			failed: makeModem({
				ifname: "wwan2",
				status: {
					connection: "failed",
					network_type: "4G",
					signal: 0,
					roaming: false,
				},
			}),
			registered: makeModem({
				ifname: "wwan3",
				status: {
					connection: "registered",
					network_type: "4G",
					signal: 30,
					roaming: false,
				},
			}),
			noSim: makeModem({ ifname: "wwan4", no_sim: true, status: undefined }),
		};

		const links = buildLinks(
			modems,
			undefined,
			bondedNetifFor(modems),
			false,
			false,
			false,
		);
		const byId = (id: string) => links.find((l) => l.id === id);

		const link0 = byId("wwan0");
		const link1 = byId("wwan1");
		const link2 = byId("wwan2");
		const link3 = byId("wwan3");
		const link4 = byId("wwan4");

		expect(link0).toBeDefined();
		expect(link1).toBeDefined();
		expect(link2).toBeDefined();
		expect(link3).toBeDefined();
		expect(link4).toBeDefined();

		if (link0 && link1 && link2 && link3 && link4) {
			expect(link0.connectionState).toBe("connected");
			expect(link1.connectionState).toBe("scanning");
			expect(link2.connectionState).toBe("disconnected");
			expect(link3.connectionState).toBe("disconnected");
			expect(link4.connectionState).toBe("no_sim");
		}
	});
});

describe("deriveHudState — isFullyStale staleness boundary", () => {
	it("is fully stale once the connection has been down longer than STALE_THRESHOLD_MS", () => {
		const now = T0 + STALE_THRESHOLD_MS + 1;
		const sources = makeSources({
			isConnected: false,
			connectionState: "disconnected",
		});
		const timestamps = makeTimestamps(T0, { connectionLostAt: T0 });

		const state = deriveHudState(sources, timestamps, now);

		expect(state.isFullyStale).toBe(true);
		// Fully-stale forces every link stale even when its own source timestamp is fresh.
		const fresh = deriveHudState(
			sources,
			makeTimestamps(now, { connectionLostAt: T0 }),
			now,
		);
		expect(fresh.links.every((l) => l.isStale)).toBe(true);
	});

	it("is exactly at the threshold (>=) — boundary is inclusive", () => {
		const now = T0 + STALE_THRESHOLD_MS;
		const sources = makeSources({
			isConnected: false,
			connectionState: "disconnected",
		});
		const timestamps = makeTimestamps(T0, { connectionLostAt: T0 });

		const state = deriveHudState(sources, timestamps, now);
		expect(state.isFullyStale).toBe(true);
	});

	it("is NOT fully stale one ms before the threshold (grace window)", () => {
		const now = T0 + STALE_THRESHOLD_MS - 1;
		const sources = makeSources({
			isConnected: false,
			connectionState: "disconnected",
		});
		const timestamps = makeTimestamps(T0, { connectionLostAt: T0 });

		const state = deriveHudState(sources, timestamps, now);
		expect(state.isFullyStale).toBe(false);
	});

	it("is never fully stale while still connected, regardless of age", () => {
		const now = T0 + STALE_THRESHOLD_MS * 100;
		const state = deriveHudState(
			makeSources(),
			makeTimestamps(T0, { connectionLostAt: null }),
			now,
		);
		expect(state.isConnected).toBe(true);
		expect(state.isFullyStale).toBe(false);
	});
});

describe("modemSignal — frontend defense against string wire values", () => {
	it("coerces a numeric string signal to a number (backend may emit '53')", () => {
		const modem = makeModem({
			status: {
				connection: "connected",
				network_type: "4G",
				signal: "53" as never,
				roaming: false,
			},
		});
		expect(modemSignal(modem)).toBe(53);
	});

	it("returns null for a non-numeric string signal (graceful, no NaN leak)", () => {
		const modem = makeModem({
			status: {
				connection: "connected",
				network_type: "4G",
				signal: "n/a" as never,
				roaming: false,
			},
		});
		expect(modemSignal(modem)).toBeNull();
	});
});

// ============================================
// Per-interface staleness (Task 22)
// ============================================

describe("interfaceFingerprints — keyed by ifname across sources", () => {
	it("distinguishes a fresh zero from a replay on same-address twins", () => {
		const idle = { tp: 0, enabled: true, ip: "192.168.8.100" };
		const samples = (at: number) =>
			interfaceFingerprints(undefined, undefined, {
				eth1: { ...idle, sampledAt: at },
				enx0c5b8f279a64: { ...idle, sampledAt: 0 },
			});
		const first = trackInterfaceFreshness(new Map(), samples(0), T0);
		expect(staleInterfaceIds(first, T0 + 5100).size).toBe(0);
		const next = trackInterfaceFreshness(first, samples(5000), T0 + 5100);
		expect(staleInterfaceIds(next, T0 + 11000)).toEqual(
			new Set(["enx0c5b8f279a64"]),
		);
		expect(staleInterfaceIds(next, T0 + 16100).size).toBe(2);
	});
	it("produces one entry per interface, keyed by ifname", () => {
		const fps = interfaceFingerprints(
			{ m1: makeModem({ ifname: "wwan0" }) } as ModemList,
			wifiFixture,
			netifFixture,
		);
		expect(new Set(fps.keys())).toEqual(new Set(["wwan0", "wlan0"]));
	});

	it("changes the fingerprint when a modem's signal changes", () => {
		const before = interfaceFingerprints(
			{ m1: makeModem({ ifname: "wwan0" }) } as ModemList,
			undefined,
			undefined,
		);
		const after = interfaceFingerprints(
			{
				m1: makeModem({
					ifname: "wwan0",
					status: { ...getModemStatus(makeModem()), signal: 40 },
				}),
			} as ModemList,
			undefined,
			undefined,
		);
		expect(after.get("wwan0")).not.toBe(before.get("wwan0"));
	});

	it("changes the fingerprint when a netif throughput changes", () => {
		const before = interfaceFingerprints(undefined, undefined, {
			eth0: { tp: 10, enabled: true, ip: "10.0.0.4" },
		});
		const after = interfaceFingerprints(undefined, undefined, {
			eth0: { tp: 999, enabled: true, ip: "10.0.0.4" },
		});
		expect(after.get("eth0")).not.toBe(before.get("eth0"));
	});
});

describe("trackInterfaceFreshness — stamps changes, keeps unchanged", () => {
	it("stamps every interface as changed on first sight", () => {
		const fps = new Map([
			["wwan0", "a"],
			["wlan0", "b"],
		]);
		const next = trackInterfaceFreshness(new Map(), fps, T0);
		expect(next.get("wwan0")?.lastChangedAt).toBe(T0);
		expect(next.get("wlan0")?.lastChangedAt).toBe(T0);
	});

	it("keeps lastChangedAt for an unchanged fingerprint but advances a changed one", () => {
		const prev: InterfaceFreshnessMap = new Map([
			["wwan0", { fingerprint: "a", lastChangedAt: T0 }],
			["wwan1", { fingerprint: "x", lastChangedAt: T0 }],
		]);
		const next = trackInterfaceFreshness(
			prev,
			new Map([
				["wwan0", "a"],
				["wwan1", "y"],
			]),
			T0 + 1000,
		);
		// Frozen interface keeps its original stamp; changed one advances.
		expect(next.get("wwan0")?.lastChangedAt).toBe(T0);
		expect(next.get("wwan1")?.lastChangedAt).toBe(T0 + 1000);
	});

	it("drops interfaces no longer present", () => {
		const prev: InterfaceFreshnessMap = new Map([
			["wwan0", { fingerprint: "a", lastChangedAt: T0 }],
		]);
		const next = trackInterfaceFreshness(prev, new Map(), T0 + 1000);
		expect(next.has("wwan0")).toBe(false);
	});
});

describe("staleInterfaceIds — global threshold, per interface", () => {
	it("marks only interfaces older than STALE_THRESHOLD_MS", () => {
		const map: InterfaceFreshnessMap = new Map([
			["wwan0", { fingerprint: "a", lastChangedAt: T0 }],
			["wwan1", { fingerprint: "b", lastChangedAt: T0 + STALE_THRESHOLD_MS }],
		]);
		const now = T0 + STALE_THRESHOLD_MS + 1;
		const stale = staleInterfaceIds(map, now);
		expect(stale.has("wwan0")).toBe(true);
		expect(stale.has("wwan1")).toBe(false);
	});

	it("the boundary is inclusive (>=)", () => {
		const map: InterfaceFreshnessMap = new Map([
			["wwan0", { fingerprint: "a", lastChangedAt: T0 }],
		]);
		expect(staleInterfaceIds(map, T0 + STALE_THRESHOLD_MS).has("wwan0")).toBe(
			true,
		);
		expect(
			staleInterfaceIds(map, T0 + STALE_THRESHOLD_MS - 1).has("wwan0"),
		).toBe(false);
	});
});

describe("per-interface staleness threads onto one link, not its siblings", () => {
	it("marks only the stale interface's link, leaving fresh siblings bright", () => {
		const modems: ModemList = {
			m0: makeModem({ ifname: "wwan0", name: "Fresh" }),
			m1: makeModem({ ifname: "wwan1", name: "Frozen" }),
		};
		const links = buildLinks(
			modems,
			undefined,
			bondedNetifFor(modems),
			false,
			false,
			false,
			new Set(["wwan1"]),
		);
		expect(links.find((l) => l.id === "wwan0")?.isStale).toBe(false);
		expect(links.find((l) => l.id === "wwan1")?.isStale).toBe(true);
	});

	it("deriveHudState exposes the stale interface set and threads it onto links", () => {
		const state = deriveHudState(
			makeSources(),
			makeTimestamps(T0),
			T0,
			new Set(["wwan0"]),
		);
		expect(state.staleInterfaces.has("wwan0")).toBe(true);
		// wwan0 is the modem ifname in makeSources(); its link must be stale,
		// while the wifi link (wlan0) stays fresh.
		expect(state.links.find((l) => l.id === "wwan0")?.isStale).toBe(true);
		expect(state.links.find((l) => l.id === "wlan0")?.isStale).toBe(false);
	});

	it("defaults to an empty stale set (back-compat with existing callers)", () => {
		const state = deriveHudState(makeSources(), makeTimestamps(T0), T0);
		expect(state.staleInterfaces.size).toBe(0);
		expect(state.links.every((l) => !l.isStale)).toBe(true);
	});
});

/**
 * A self-managed router dongle publishes NO ModemManager percentage — it has no
 * `status` block and never will — so `modemSignal` correctly answers `null` for
 * it. That used to be the end of the story, and the bond's indicator fell to its
 * "nothing was reported" fallback: a bare muted glyph beside a managed modem's
 * bar cluster, in one list, for one question.
 */
describe("buildLinks — a self-managed dongle's own reading reaches the bond", () => {
	function makeDongle(overrides: Partial<Modem> = {}): Modem {
		return {
			ifname: "enx344b50000000",
			name: "ZTE MF79U",
			network_type: { supported: [], active: null },
			device_class: "router-ethernet",
			availability_reason: "router_direct",
			router_admin: {
				admin_url: "http://192.168.0.1",
				reachable: true,
				signal: {
					provenance: "zte-goform",
					freshness: "live",
					bars: { state: "known", value: 4 },
					max_bars: { state: "known", value: 5 },
					dbm: { state: "known", value: -71 },
					rsrp: { state: "unknown", reason: "unsupported" },
					rsrq: { state: "unknown", reason: "unsupported" },
					snr: { state: "unknown", reason: "unsupported" },
					sinr: { state: "unknown", reason: "unsupported" },
				},
			},
			...overrides,
		} as Modem;
	}

	function tierOf(modem: Modem) {
		const modems: ModemList = { dongle: modem };
		const links = buildLinks(
			modems,
			undefined,
			bondedNetifFor(modems),
			false,
			false,
			false,
		);
		return links[0]?.signalTier;
	}

	it("carries the dongle's tier, and no fabricated percentage with it", () => {
		const modems: ModemList = { dongle: makeDongle() };
		const links = buildLinks(
			modems,
			undefined,
			bondedNetifFor(modems),
			false,
			false,
			false,
		);

		expect(links).toHaveLength(1);
		expect(links[0]?.signalTier).toBe("high");
		// The percentage stays absent: a tier is not a number, and inventing one
		// would put a fabricated figure in the row's numeric readout.
		expect(links[0]?.signal).toBeNull();
	});

	it("reports a WEAK dongle differently from a strong one", () => {
		const weak = makeDongle({
			router_admin: {
				admin_url: "http://192.168.0.1",
				reachable: true,
				signal: {
					provenance: "ufi-himiapi",
					freshness: "live",
					bars: { state: "unknown", reason: "unsupported" },
					max_bars: { state: "unknown", reason: "unsupported" },
					dbm: { state: "known", value: -96 },
					rsrp: { state: "unknown", reason: "unsupported" },
					rsrq: { state: "unknown", reason: "unsupported" },
					snr: { state: "unknown", reason: "unsupported" },
					sinr: { state: "unknown", reason: "unsupported" },
				},
			},
		} as Partial<Modem>);
		expect(tierOf(weak)).toBe("low");
	});

	it("draws NO tier when the dongle never answered", () => {
		const unreachable = makeDongle({
			router_admin: {
				admin_url: "http://192.168.0.1",
				reachable: false,
				signal: {
					provenance: "zte-goform",
					freshness: "unknown",
					bars: { state: "unknown", reason: "unreachable" },
					max_bars: { state: "unknown", reason: "unreachable" },
					dbm: { state: "unknown", reason: "unreachable" },
					rsrp: { state: "unknown", reason: "unreachable" },
					rsrq: { state: "unknown", reason: "unreachable" },
					snr: { state: "unknown", reason: "unreachable" },
					sinr: { state: "unknown", reason: "unreachable" },
				},
			},
		} as Partial<Modem>);
		expect(tierOf(unreachable)).toBeUndefined();
	});

	it("draws NO tier for an empty slot — the SIM fact outranks the radio", () => {
		expect(
			tierOf(makeDongle({ no_sim: true } as Partial<Modem>)),
		).toBeUndefined();
	});

	it("leaves a ModemManager-managed modem untouched — percentage, never tier", () => {
		const modems: ModemList = { modem1: makeModem() };
		const links = buildLinks(
			modems,
			undefined,
			bondedNetifFor(modems),
			false,
			false,
			false,
		);
		expect(links[0]?.signal).toBe(80);
		expect(links[0]?.signalTier).toBeUndefined();
	});

	it("never resurrects a tier for a modem whose percentage was suppressed", () => {
		// A no-SIM MM modem with a stale reading: `modemSignal` suppresses the
		// percentage on purpose, and the tier must not smuggle it back in.
		const modems: ModemList = {
			modem1: makeModem({
				no_sim: true,
				status: {
					connection: "connected",
					network_type: "4G",
					signal: 90,
					roaming: false,
				},
			}),
		};
		const links = buildLinks(
			modems,
			undefined,
			bondedNetifFor(modems),
			false,
			false,
			false,
		);
		expect(links[0]?.signal).toBeNull();
		expect(links[0]?.signalTier).toBeUndefined();
	});
});
