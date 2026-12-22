/*
	CeraUI - Mock Configuration
	Defines scenarios and mock state for development mode
*/

// Type-only import on purpose: mock-schemas imports these fixtures at runtime,
// so a value import here would create a module cycle. `satisfies` below turns
// fixture/schema drift into a compile error.
import type { DeviceModeGroup } from "@ceraui/rpc/schemas";
import type {
	MockModemConfig,
	MockWifiNetwork,
	MockWifiRadio,
} from "./mock-schemas.ts";

export type { MockModemConfig, MockWifiNetwork, MockWifiRadio };

export type MockScenario =
	| "wifi-limited"
	| "single-modem"
	| "multi-modem-wifi"
	| "streaming-active"
	| "modem-pin-locked"
	| "bt-mic-paired"
	| "caps-full"
	| "pocket3"
	| "feed-4x3"
	| "engine-starting"
	| "engine-unavailable";

// Per-scenario engine-capability profile read by getMockEngineCapabilities().
// Absent → provider keeps the default snapshot (MINIMAL_SAFE + ["srtla","rist"]).
export interface ScenarioCapabilities {
	// throws on fetch → getCapabilities() minimal floor + engineStarting flag
	engineStarting?: boolean;
	// throws on fetch → getCapabilities() serves cached/minimal + engineUnavailable
	engineUnavailable?: boolean;
	// sole gate for live-audio UI
	audioLiveSwitch?: boolean;
	// H265 + hw accel + audio-capable HDMI source, vs the TestPattern-only floor
	fullProfile?: boolean;
	// relay transports advertised (merged onto the srtla base)
	transports?: readonly string[];
	// forces a schema_version skew → schemaVersionMismatch flag (test seam only)
	schemaVersionMismatch?: boolean;
	// Per-device capture modes advertised (device_modes). Only ever set via the
	// setMockEngineCapabilities({ deviceModes }) override — the per-scenario
	// default is derived from `fullProfile` in getMockEngineDevices().
	deviceModes?: Record<string, DeviceModeGroup>;
	features?: readonly string[];
	pipewireBluetoothNode?: {
		readonly deviceAddress: string;
		readonly nodeName: string;
		readonly displayName: string;
	} | null;
}

/**
 * The Bluetooth shape a scenario simulates, read by `providers/bluetooth.ts`.
 *
 * ABSENT means the scenario simulates NO Bluetooth at all — the honest dev-host
 * floor, reported as the `emulated` cause. It is deliberately not the same as
 * `{adapter:false}` (a board that HAS the stack and no controller) or
 * `{enabled:false}` (a controller the operator switched off): those are three
 * different sentences to an operator, and the BlueZ path keeps them apart.
 */
export interface ScenarioBluetooth {
	/** Whether the board carries a controller at all. */
	adapter: boolean;
	/** The operator's persisted preference — the gate every mutation checks. */
	enabled: boolean;
	/** Seed the BT mic already paired + trusted + connected (battery 80%). */
	micPaired: boolean;
	/**
	 * Whether an `org.bluez.Agent1` is registered.
	 *
	 * Every REAL device answers `false` today (this build ships no D-Bus object
	 * server, so `agent.reason` is `exporter_unavailable`). The scenarios seed
	 * `true` so the pairing surface is reachable in dev at all; the honest gap is
	 * driven through `setMockBtAgentRegistered()`.
	 */
	agent: boolean;
}

export interface ScenarioConfig {
	limitedWifi?: boolean;
	modems: number;
	wifi: boolean;
	streaming: boolean;
	description: string;
	capabilities?: ScenarioCapabilities;
	bluetooth?: ScenarioBluetooth;
}

export const scenarios: Record<MockScenario, ScenarioConfig> = {
	"wifi-limited": {
		modems: 0,
		wifi: true,
		streaming: false,
		limitedWifi: true,
		description: "Unidentified WiFi radio with an already active hotspot",
	},
	"single-modem": {
		modems: 1,
		wifi: false,
		streaming: false,
		description: "Single LTE modem, no Wi-Fi, idle state",
	},
	"multi-modem-wifi": {
		modems: 3,
		wifi: true,
		streaming: false,
		description:
			"3 modems (4G/5G mix), Wi-Fi with hotspot capability, Bluetooth on with nothing paired",
		// Dev default resolves the FULL engine profile (H265 + hw accel +
		// audio-capable HDMI source) so the Live UI exercises every capability-gated
		// control out of the box. engine-starting / engine-unavailable keep the floor.
		capabilities: { fullProfile: true },
		// BT-present with an EMPTY registry: the dev default is the state a board
		// spends most of its life in, so the scan → discover → pair flow is what a
		// developer lands on rather than a pre-populated list nobody had to build.
		bluetooth: {
			adapter: true,
			enabled: true,
			micPaired: false,
			agent: true,
		},
	},
	"streaming-active": {
		modems: 2,
		wifi: true,
		streaming: true,
		description: "2 modems bonding, active stream with real-time stats",
		// Active-stream dev scenario also runs the full engine profile; the resolved
		// runtime encode is surfaced via getMockActiveEncode() (providers/streaming.ts).
		capabilities: { fullProfile: true },
	},
	"modem-pin-locked": {
		modems: 2,
		wifi: false,
		streaming: false,
		description:
			"2 modems, Wi-Fi off — modem 0 SIM PIN-locked (fixture PIN 0000) to exercise the SIM unlock/PUK flow in dev",
		// modem 0 seeded lock:"pin-locked" scenario-conditionally in initMockService
		// (mock-service.ts); no other scenario seeds a locked SIM (would auto-open SimUnlockDialog).
	},
	"bt-mic-paired": {
		modems: 1,
		wifi: true,
		streaming: false,
		description:
			"Bluetooth on with an HFP mic already paired, trusted and connected (battery 80%) — the steady state a source surface renders",
		// The already-bonded arm of the BT surface. It is a SEPARATE scenario rather
		// than a flag on the default one because the two exercise opposite halves:
		// multi-modem-wifi has to be scanned into existence, this one is what an
		// operator comes back to on the next boot.
		bluetooth: {
			adapter: true,
			enabled: true,
			micPaired: true,
			agent: true,
		},
	},
	"caps-full": {
		modems: 2,
		wifi: true,
		streaming: false,
		description:
			"Full engine caps: H265 + hardware accel, audio-capable source, live audio switch, SRT transport (idle)",
		capabilities: {
			fullProfile: true,
			audioLiveSwitch: true,
			transports: ["srtla", "srt"],
		},
	},
	pocket3: {
		modems: 2,
		wifi: true,
		streaming: false,
		description:
			"Full engine caps (as caps-full) plus a DJI Osmo Pocket 3 whose H.264 format captures landscape or portrait (idle)",
		capabilities: {
			fullProfile: true,
			audioLiveSwitch: true,
			transports: ["srtla", "srt"],
		},
	},
	"feed-4x3": {
		modems: 2,
		wifi: true,
		streaming: false,
		description:
			"Full engine caps (as caps-full) with a USB camera that captures 4:3 only, for the Match the feed picture shape (idle)",
		capabilities: {
			fullProfile: true,
			audioLiveSwitch: true,
			transports: ["srtla", "srt"],
		},
	},
	"engine-starting": {
		modems: 1,
		wifi: false,
		streaming: false,
		description: "Engine still booting — minimal safe floor + engineStarting",
		capabilities: { engineStarting: true },
	},
	"engine-unavailable": {
		modems: 1,
		wifi: false,
		streaming: false,
		description:
			"Engine unreachable — cached/minimal snapshot + engineUnavailable",
		capabilities: { engineUnavailable: true },
	},
};

// Mock modem definitions
export const mockModems = [
	{
		id: 0,
		model: "RM520N-GL",
		manufacturer: "Quectel",
		imei: "867034057012345",
		iccid: "89014103211118510720",
		carrier: "T-Mobile",
		// Reserved fictional range (NANP 555-01xx). A dev binary must never carry a
		// real subscriber number; the board-evidence value lives in tests only.
		ownNumber: "+15550100",
		operatorCode: "310260",
		network_type: {
			supported: ["5g", "4g", "3g"],
			active: "5g",
		},
		interfaceName: "usb0",
		ip: "10.0.0.2",
		usb_modem_net: {
			kind: "modem-net",
			vendor: "Quectel",
			model: "RM520N-GL",
			vid_pid: "2c7c:0801",
		},
	},
	{
		id: 1,
		model: "EM7455",
		manufacturer: "Sierra Wireless",
		imei: "359072060123456",
		iccid: "89012104111118512345",
		carrier: "AT&T",
		operatorCode: "310410",
		network_type: {
			supported: ["4g"],
			active: "4g",
		},
		interfaceName: "usb1",
		ip: "10.0.1.2",
		usb_modem_net: {
			kind: "modem-net",
			vendor: "Sierra Wireless",
			model: "EM7455",
			vid_pid: "1199:9071",
		},
	},
	{
		id: 2,
		model: "RM500Q-GL",
		manufacturer: "Quectel",
		imei: "867034058098765",
		iccid: "89011202212312345678",
		carrier: "Verizon",
		operatorCode: "311480",
		network_type: {
			supported: ["5g", "4g"],
			active: "5g",
		},
		interfaceName: "usb2",
		ip: "10.0.2.2",
		usb_modem_net: {
			kind: "modem-net",
			vendor: "Quectel",
			model: "RM500Q-GL",
			vid_pid: "2c7c:0800",
		},
	},
] satisfies MockModemConfig[];

// Mock WiFi radios
export const mockWifiRadios = [
	{
		device: "wlan0",
		ifname: "wlan0",
		macAddress: "dc:a6:32:12:34:57",
		usb: false,
		supports_hotspot: true,
	},
	{
		device: "wlan1",
		ifname: "wlan1",
		macAddress: "dc:a6:32:12:34:58",
		usb: true,
		supports_hotspot: true,
	},
] satisfies MockWifiRadio[];

// Mock WiFi networks
export const mockWifiNetworks = [
	{
		ssid: "HomeNetwork",
		bssid: "AA:BB:CC:DD:EE:01",
		signal: 92,
		frequency: 5180,
		security: "WPA2-Personal",
		active: true,
	},
	{
		ssid: "CoffeeShop_5G",
		bssid: "AA:BB:CC:DD:EE:02",
		signal: 68,
		frequency: 5240,
		security: "WPA2",
		active: false,
	},
	{
		ssid: "PublicWifi",
		bssid: "AA:BB:CC:DD:EE:03",
		signal: 45,
		frequency: 2437,
		security: "Open",
		active: false,
	},
	{
		ssid: "Neighbor_5G",
		bssid: "AA:BB:CC:DD:EE:04",
		signal: 35,
		frequency: 5500,
		security: "WPA3",
		active: false,
	},
	{
		ssid: "Guest_Network",
		bssid: "AA:BB:CC:DD:EE:05",
		signal: 72,
		frequency: 2462,
		security: "WPA2-Personal",
		active: false,
	},
	{
		ssid: "Office_Secure",
		bssid: "AA:BB:CC:DD:EE:06",
		signal: 88,
		frequency: 5180,
		security: "WPA2-Enterprise",
		active: false,
	},
	{
		ssid: "IoT_Network",
		bssid: "AA:BB:CC:DD:EE:07",
		signal: 55,
		frequency: 2437,
		security: "WPA2",
		active: false,
	},
	{
		ssid: "FreeWifi_Airport",
		bssid: "AA:BB:CC:DD:EE:08",
		signal: 28,
		frequency: 2412,
		security: "Open",
		active: false,
	},
	{
		ssid: "StreamingStudio",
		bssid: "AA:BB:CC:DD:EE:09",
		signal: 95,
		frequency: 5745,
		security: "WPA3-Personal",
		active: false,
	},
	{
		ssid: "Mobile_Hotspot",
		bssid: "AA:BB:CC:DD:EE:0A",
		signal: 78,
		frequency: 5200,
		security: "WPA2",
		active: false,
	},
] satisfies MockWifiNetwork[];

// Pairing fields seeded into the device config under shouldUseMocks() (wired in
// modules/config.ts loadConfig) so isPairedToManagedCloud() reads "paired" in
// dev/e2e and the managed destination enables — matching the `ceralive`
// provider metadata the mock relay catalog (providers/relays.ts) already
// carries. Never applied in production (shouldUseMocks() is false on real
// devices).
export const MOCK_CONFIG_PAIRING_DEFAULTS = {
	remote_key: "mock-pairing-key",
	remote_provider: "ceralive",
} as const;

// Active scenario state
let activeScenario: MockScenario = "multi-modem-wifi";

export function getActiveScenario(): MockScenario {
	return activeScenario;
}

export function setActiveScenario(scenario: MockScenario): void {
	if (scenarios[scenario]) {
		activeScenario = scenario;
	}
}

export function getScenarioConfig(): ScenarioConfig {
	return scenarios[activeScenario];
}

export function isDevelopment(): boolean {
	return (
		process.env.NODE_ENV === "development" || process.env.MOCK_MODE === "true"
	);
}
