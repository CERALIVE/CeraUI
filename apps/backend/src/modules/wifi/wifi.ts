/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2024-2025 CeraLive project

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

/* NetworkManager / nmcli based Wifi Manager */

import {
	canReuseWifiStationProfile,
	classifyWifiStationSecurity,
	type WifiStationSecurityKind,
	wifiStationAllowsBlankPassword,
} from "@ceraui/rpc";
import type {
	WifiAdapterCapabilities,
	WifiInterface as WifiInterfaceWire,
	WifiMessage as WifiMessageWire,
} from "@ceraui/rpc/schemas";

import { logger } from "../../helpers/logger.ts";
import { pollWithBackoff } from "../../helpers/retry.ts";
import { DEFAULT_SPAWN_TIMEOUT_MS } from "../../helpers/spawn-policy.ts";
import { extractMessage } from "../../helpers/types.ts";
import {
	getMockState,
	getScenarioConfig,
	getWifiSignal,
	mockWifiNetworks,
	mockWifiRadios,
	mockWifiUuidForSsid,
	shouldUseMocks,
} from "../../mocks/mock-service.ts";
import {
	getMockHotspotClients,
	getMockHotspotConfig,
	isMockWifiLimited,
} from "../../mocks/providers/wifi.ts";
import { getMockWifiIncarnation } from "../../mocks/providers/wifi-incarnation.ts";
import {
	captureInterface,
	type InterfaceCheck,
	InterfaceReplacedError,
	interfaceEffect,
} from "../network/interface-effect.ts";
import {
	type ConnectionUUID,
	type MacAddress,
	nmAvailableConnections,
	nmConnDelete,
	nmConnect,
	nmConnGetFields,
	nmConnSetWifiMacAddress,
	nmConnsGet,
	nmcliParseSep,
	parseNmConnActivated,
} from "../network/network-manager.ts";
import {
	addStationProfile,
	type Station,
	updateStationPassword,
} from "../network/network-manager-station.ts";
import type { ProfileWriteAdmission } from "../network/profile-write-permit.ts";
import type { MessageSocket } from "../ui/message-socket.ts";
import {
	broadcastMsg,
	broadcastMsgLocal,
	buildMsg,
	getSocketSenderId,
} from "../ui/websocket-server.ts";
import {
	wifiAdapterLockKey,
	withWifiAdapterLock,
} from "./wifi-adapter-lock.ts";
import { displayObservedWifiAdapterMode } from "./wifi-adapter-mode.ts";
import {
	getWifiCapabilitiesForInterface,
	getWifiLinkTelemetryForInterface,
	refreshWifiLinkTelemetry,
	type WifiLinkTelemetry,
} from "./wifi-capabilities.ts";
import { getWifiChannelMap } from "./wifi-channels.ts";
import {
	getWifiInterfaceByMacAddress,
	getWifiInterfacesByMacAddress,
	getWifiScanStampForDevice,
	wifiRescan,
	wifiScheduleScanRefresh,
	wifiUpdateScanResult,
} from "./wifi-connections.ts";
import { wifiHotspotStart } from "./wifi-hotspot-activation.ts";
import {
	nmDisconnectActivation,
	observeHotspotActivation,
} from "./wifi-hotspot-activity.ts";
import {
	buildHotspotClients,
	type HotspotClients,
	hotspotClientsForMessage,
	recordHotspotClientsBroadcast,
} from "./wifi-hotspot-clients.ts";
import { bindingForRow } from "./wifi-operation-binding.ts";
import { normalizeMacAddress } from "./wifi-permanent-mac.ts";

export { currentHotspotApIfnames } from "./wifi-hotspot-clients.ts";

import { isQualifiedNmManagedHybrid } from "./wifi-concurrent-interface.ts";
import { captureWifiFrameIncarnation } from "./wifi-frame-binding.ts";
import { wifiHotspotConfig, wifiHotspotStop } from "./wifi-hotspot-config.ts";
import { handleHotspotConn } from "./wifi-hotspot-discovery.ts";
import { publishHotspotOutcome } from "./wifi-hotspot-outcome.ts";
import {
	getHotspotSecurityMap,
	type HotspotBandMaxWidth,
	offeredHotspotMaxWidth,
	offeredHotspotSecurity,
} from "./wifi-hotspot-security.ts";
import { projectHotspotTransition } from "./wifi-hotspot-transition.ts";
import {
	canHotspot,
	isApMode,
	isConcurrentHotspot,
	type WifiHotspot,
	type WifiHotspotMessage,
} from "./wifi-hotspot-types.ts";
import { isWifiRowIncarnationCurrent } from "./wifi-interface-creation.ts";
import {
	type BaseWifiInterface,
	getMacAddressForWifiInterface,
	getWifiIdToMacAddress,
	type SSID,
	scheduleWifiDiscoveryRetry,
	type WifiInterface,
	type WifiInterfaceId,
} from "./wifi-interfaces.ts";
import { projectWifiModeWitness } from "./wifi-mode-witness.ts";
import {
	type ReadRadioInventory,
	wifiRadioIdentity,
} from "./wifi-radio-identity.ts";
import {
	projectWifiRadioIncarnation,
	projectWifiRadioPublication,
	setPublishedWifiIncarnationReader,
	setWifiRadioPublicationListener,
	wifiDisplayMetadata,
} from "./wifi-radio-publication.ts";
import {
	type AdmittedWifiStationJoinPlan,
	isFactorySsid,
	planOpenWifiJoin,
	planWifiStationJoin,
	resolveStationTarget,
	type StationProfilePins,
	stationActivateArgs,
	stationTargetAccepts,
	takesPassword,
	WIFI_JOIN_TIMEOUT_S,
} from "./wifi-station-security.ts";
import { isVirtualBindingCurrent } from "./wifi-virtual-binding.ts";

const errorText = (err: unknown) =>
	err instanceof Error ? err.message : String(err);

type WifiConnectMessage = {
	connect: ConnectionUUID;
};

type WifiDisconnectMessage = {
	disconnect: ConnectionUUID;
};

type WifiNewMessage = {
	new: {
		device: WifiInterfaceId;
		ssid: SSID;
		password?: string;
		security?: string;
		bssid?: string;
	};
};

type WifiForgetMessage = {
	forget: ConnectionUUID;
};

type WifiScanMessage = {
	scan: WifiInterfaceId;
};

export type WifiMessage = {
	wifi:
		| WifiConnectMessage
		| WifiDisconnectMessage
		| WifiNewMessage
		| WifiForgetMessage
		| WifiScanMessage
		| WifiHotspotMessage;
};

// 1 - 100
type WifiSignalStrength = number;

export type WifiNetwork = {
	active: boolean; // is it currently connected?
	ssid: SSID;
	bssid?: string;
	signal: WifiSignalStrength;
	security: string;
	freq: number;
};

/* Builds the WiFi status structure sent over the network from the <wd> structures */
export type WifiInterfaceResponseMessage = Pick<
	BaseWifiInterface,
	"ifname" | "hw" | "saved"
> & {
	// Empty string = no active connection (the wire convention every build path
	// uses); the real path coerces BaseWifiInterface.conn's null to "" to match.
	conn: string;
	incarnation?: WifiInterfaceWire["incarnation"];
	usb?: WifiInterfaceWire["usb"];
	addressSuffix?: WifiInterfaceWire["addressSuffix"];
	available?: Array<WifiNetwork>;
	saved_key_mgmt?: WifiInterfaceWire["saved_key_mgmt"];
	hotspot?: Pick<WifiHotspot, "name" | "password" | "channel" | "security"> & {
		available_channels: Record<string, { name: string }>;
		available_security: Record<string, { name: string }>;
		// DISPLAY ONLY — there is no configurable width in this contract.
		max_width_mhz?: HotspotBandMaxWidth;
		// Absent until the AP's own station dump has been read once; a read that
		// found nobody publishes an explicit `count: 0`.
		clients?: HotspotClients;
		warnings?: string[];
	};
	supports_hotspot?: true;
	supports_ap_sta_concurrency?: true;
	mode?: "station" | "hotspot";
	observed_mode?: WifiInterfaceWire["observed_mode"];
	leaving?: WifiInterfaceWire["leaving"];
	transition?: "activating" | "deactivating";
	degraded_reason?: BaseWifiInterface["degradedReason"];
	// Absent means NOT COMPUTED (no `iw`, an unresolvable wiphy, or a dump that
	// failed its named parser); once computed it rides EVERY tick.
	capabilities?: WifiAdapterCapabilities;
	// The STATION leg's live negotiated rate. Absent on an AP-mode radio, on a
	// station holding no connection, and until the first read has landed.
	link?: WifiLinkTelemetry;
	// This adapter's completed-scan counter and the moment it last advanced.
	// Absent until the adapter has completed one scan cycle — a consumer confirms
	// its own scan by the generation ADVANCING, never by the list changing.
	scanGeneration?: number;
	scanAt?: number;
};

/*
  Stamp the adapter's last completed scan cycle onto its wire row.

  It rides EVERY tick rather than only the tick that advanced it, so a consumer
  never has to decide whether a missing generation means "unchanged" or
  "withdrawn" — the same rule `capabilities` states directly above.
*/
function applyScanStamp(
	entry: WifiInterfaceResponseMessage,
	device: WifiInterfaceId,
): void {
	const stamp = getWifiScanStampForDevice(device);
	if (stamp === undefined) return;
	entry.scanGeneration = stamp.generation;
	entry.scanAt = stamp.at;
}

export function wifiBuildMsg() {
	return buildWifiSnapshot(true);
}

export function wifiBuildLegacyRemoteMsg() {
	return buildWifiSnapshot(true, { legacyTransitions: true });
}

type WifiStatusRows = Record<string, WifiInterfaceResponseMessage>;

const hybridStatusEvidence = new WeakMap<
	WifiInterface,
	{ readonly incarnation: string | undefined; readonly qualified: boolean }
>();

function buildWifiSnapshot(
	refreshTelemetry: boolean,
	{
		legacyTransitions,
		legacyOverrides,
	}: {
		readonly legacyTransitions?: boolean;
		readonly legacyOverrides?: WifiStatusRows;
	} = {},
): WifiStatusRows {
	// Return mock WiFi data in development mode
	if (shouldUseMocks()) {
		const config = getScenarioConfig();
		if (!config.wifi) return {};

		const state = getMockState();
		const ifs: Record<string, WifiInterfaceResponseMessage> = {};

		mockWifiRadios.forEach((radio, index) => {
			if (state.wifiModes[radio.device] === "hotspot") {
				const hotspot = getMockHotspotConfig(radio.device);
				ifs[index] = {
					ifname: radio.ifname,
					...(legacyTransitions
						? {}
						: wifiDisplayMetadata(radio.macAddress, radio.usb)),
					incarnation: getMockWifiIncarnation(radio.device),
					...(isMockWifiLimited(radio.device)
						? { degraded_reason: "permanent-mac-unresolved" as const }
						: {}),
					conn: hotspot.uuid,
					hw: radio.macAddress,
					saved: {},
					hotspot: {
						name: hotspot.name,
						password: hotspot.password,
						channel: hotspot.channel,
						available_channels: getWifiChannelMap([
							"auto",
							"auto_24",
							"auto_50",
						]),
						// A dev host proves no SAE, so the mock offers exactly what
						// the real derivation would offer for an unprovable radio.
						available_security: getHotspotSecurityMap(
							offeredHotspotSecurity(undefined),
						),
						clients: buildHotspotClients(getMockHotspotClients(radio.device)),
					},
				} satisfies WifiInterfaceResponseMessage;
				return;
			}

			const wlanState = state.wifiConnections.get(radio.device);
			const activeSsid = wlanState?.activeNetwork;
			const savedNetworks = wlanState?.savedNetworks ?? [];

			const available: WifiNetwork[] = mockWifiNetworks
				.map((network) => {
					const bssid = wifiStationAllowsBlankPassword(network.security)
						? normalizeMacAddress(network.bssid)
						: undefined;
					return {
						active: network.ssid === activeSsid,
						ssid: network.ssid,
						...(bssid ? { bssid } : {}),
						signal: Math.round(getWifiSignal(network.ssid)),
						security: network.security,
						freq: network.frequency,
					};
				})
				.sort((a, b) => b.signal - a.signal);

			const saved: Record<string, string> = {};
			const savedKeyMgmt: Record<string, string> = {};
			for (const ssid of savedNetworks) {
				const uuid = mockWifiUuidForSsid(ssid);
				saved[ssid] = uuid;
				const security = classifyWifiStationSecurity(
					mockWifiNetworks.find((network) => network.ssid === ssid)?.security,
				);
				const keyMgmt = ["", "wpa-psk", "sae", "wpa-eap"].find((value) =>
					canReuseWifiStationProfile(security, value),
				);
				if (keyMgmt !== undefined) savedKeyMgmt[uuid] = keyMgmt;
			}

			const entry: WifiInterfaceResponseMessage = {
				ifname: radio.ifname,
				...(legacyTransitions
					? {}
					: wifiDisplayMetadata(radio.macAddress, radio.usb)),
				incarnation: getMockWifiIncarnation(radio.device),
				...(isMockWifiLimited(radio.device)
					? { degraded_reason: "permanent-mac-unresolved" as const }
					: {}),
				conn: activeSsid ? mockWifiUuidForSsid(activeSsid) : "",
				hw: radio.macAddress,
				saved,
				...(Object.keys(savedKeyMgmt).length
					? { saved_key_mgmt: savedKeyMgmt }
					: {}),
				available,
				...(radio.supports_hotspot ? { supports_hotspot: true } : {}),
			};
			applyScanStamp(entry, index);
			ifs[index] = entry;
		});

		return ifs;
	}

	const ifs: WifiStatusRows = {};
	const hotspotClients = hotspotClientsForMessage(refreshTelemetry);
	// The interfaces eligible for a link read, collected as the rows are built
	// so the refresh below is driven by exactly what this build decided is a
	// connected station — never by a guess made inside the reader.
	const stationIfnames: string[] = [];
	const wifiInterfacesByMacAddress = getWifiInterfacesByMacAddress();
	for (const macAddress in wifiInterfacesByMacAddress) {
		const wifiInterface = wifiInterfacesByMacAddress[macAddress];
		// A row whose netdev changed incarnation waits for discovery, whichever await it crossed.
		if (!wifiInterface || !isWifiRowIncarnationCurrent(wifiInterface)) continue;

		const id = wifiInterface.id;

		const entry: WifiInterfaceResponseMessage = {
			ifname: wifiInterface.ifname,
			conn: wifiInterface.conn ?? "",
			hw: wifiInterface.hw,
			saved: {},
		};
		const identity = wifiRadioIdentity.state.rows.get(wifiInterface.ifname);
		const publication = legacyTransitions
			? undefined
			: projectWifiRadioPublication(wifiInterface, identity);
		const incarnation = legacyTransitions
			? projectWifiRadioIncarnation(wifiInterface, identity)
			: publication?.incarnation;
		Object.assign(entry, publication);
		if (legacyTransitions && incarnation !== undefined)
			entry.incarnation = incarnation;
		if (wifiInterface.degradedReason !== undefined) {
			entry.degraded_reason = wifiInterface.degradedReason;
		}
		if (wifiInterface.supportsApStaConcurrency === true) {
			const lifetime =
				identity?.row === wifiInterface ? identity.incarnation : undefined;
			if (refreshTelemetry) {
				hybridStatusEvidence.set(wifiInterface, {
					incarnation: lifetime,
					qualified: isQualifiedNmManagedHybrid(wifiInterface.ifname),
				});
			}
			const evidence = hybridStatusEvidence.get(wifiInterface);
			if (evidence?.qualified && evidence.incarnation === lifetime)
				entry.supports_ap_sta_concurrency = true;
		}
		ifs[id] = entry;

		if (
			isApMode(wifiInterface) ||
			(isConcurrentHotspot(wifiInterface) &&
				isVirtualBindingCurrent(wifiInterface))
		) {
			// One capability read backs both derivations, so the security the
			// device OFFERS and the width it REPORTS can never describe different
			// radios.
			const hotspotCaps = getWifiCapabilitiesForInterface(
				wifiInterface.ifname,
				refreshTelemetry,
			);
			const maxWidthMhz = offeredHotspotMaxWidth(hotspotCaps);
			// In Hybrid mode, the AP leg is the concurrent virtual
			// `clap-<parent>` netdev, not the parent station interface.
			const clients = hotspotClients.get(id);

			const hotspot: NonNullable<WifiInterfaceResponseMessage["hotspot"]> = {
				...(wifiInterface.hotspot.name !== undefined
					? { name: wifiInterface.hotspot.name }
					: {}),
				...(wifiInterface.hotspot.password !== undefined
					? { password: wifiInterface.hotspot.password }
					: {}),
				available_channels: getWifiChannelMap(
					wifiInterface.hotspot.availableChannels,
					wifiInterface.hotspot.derivedChannels ?? [],
				),
				available_security: getHotspotSecurityMap(
					offeredHotspotSecurity(hotspotCaps),
				),
				...(wifiInterface.hotspot.channel !== undefined
					? { channel: wifiInterface.hotspot.channel }
					: {}),
				...(wifiInterface.hotspot.security !== undefined
					? { security: wifiInterface.hotspot.security }
					: {}),
				...(Object.keys(maxWidthMhz).length > 0
					? { max_width_mhz: maxWidthMhz }
					: {}),
				...(clients !== undefined ? { clients } : {}),
			};

			const warnings = Object.keys(wifiInterface.hotspot.warnings);
			if (warnings.length > 0) {
				hotspot.warnings = warnings;
			}
			entry.hotspot = hotspot;
		}
		if (!isApMode(wifiInterface)) {
			entry.available = Array.from(wifiInterface.available.values());
			entry.saved = wifiInterface.saved;
			if (
				wifiInterface.savedKeyMgmt &&
				Object.keys(wifiInterface.savedKeyMgmt).length > 0
			)
				entry.saved_key_mgmt = wifiInterface.savedKeyMgmt;
			if (canHotspot(wifiInterface)) {
				entry.supports_hotspot = true;
			}
			// Only a station leg that HOLDS a connection has a negotiated rate to
			// report, and the AP branch above never reaches here — so `iw link` is
			// structurally unreachable for a hotspot radio rather than filtered
			// out of one, which is what keeps a shared-wiphy board honest.
			if (wifiInterface.conn !== null) {
				stationIfnames.push(wifiInterface.ifname);
				const link = getWifiLinkTelemetryForInterface(wifiInterface.ifname);
				if (link !== undefined) {
					entry.link = link;
				}
			}
		}

		entry.mode = isApMode(wifiInterface) ? "hotspot" : "station";
		// A stale leg's Hybrid mode is unknown until discovery re-proves it.
		entry.observed_mode =
			isConcurrentHotspot(wifiInterface) &&
			!isVirtualBindingCurrent(wifiInterface)
				? null
				: displayObservedWifiAdapterMode(wifiInterface);
		let needsLocalOverride = false;
		if (canHotspot(wifiInterface)) {
			const localTransition = projectHotspotTransition(wifiInterface);
			const rawTransition = wifiInterface.hotspot.transition;
			const transition =
				legacyTransitions || legacyOverrides ? rawTransition : localTransition;
			if (transition !== undefined) entry.transition = transition;
			const leaving = projectWifiModeWitness(wifiInterface, incarnation);
			if (leaving !== undefined) entry.leaving = leaving;
			needsLocalOverride = transition !== localTransition;
		}

		const capabilities = getWifiCapabilitiesForInterface(
			wifiInterface.ifname,
			refreshTelemetry,
		);
		if (capabilities !== undefined) {
			entry.capabilities = capabilities;
		}

		applyScanStamp(entry, id);
		if (legacyOverrides && needsLocalOverride) {
			// Keep the raw flag in its original wire order without rebuilding telemetry.
			legacyOverrides[id] = entry;
			const { transition: _rawTransition, ...local } = entry;
			ifs[id] = local;
		}
	}

	// Fire-and-forget, after the snapshot is assembled: the read is bounded by
	// its own TTL and never throws, so a broadcast is never blocked on a spawn
	// and the next build serves whatever this one produced.
	if (refreshTelemetry) void refreshWifiLinkTelemetry(stationIfnames);

	return ifs;
}

export function broadcastWifiState() {
	const legacyOverrides: WifiStatusRows = {};
	const wifi = buildWifiSnapshot(true, { legacyOverrides });
	const legacy = Object.fromEntries(
		Object.entries({ ...wifi, ...legacyOverrides }).map(
			([id, { usb: _usb, addressSuffix: _addressSuffix, ...row }]) => [id, row],
		),
	);
	broadcastMsg("status", { wifi }, 0, true, { wifi: legacy });
	recordHotspotClientsBroadcast();
}

export function broadcastWifiModeSettlement() {
	// Settlement is display-only, not another discovery or telemetry poll.
	broadcastMsgLocal("status", { wifi: buildWifiSnapshot(false) });
}

setPublishedWifiIncarnationReader((ifname, ifindex) => {
	const evidence = wifiRadioIdentity.state.rows.get(ifname);
	const row = evidence?.row;
	if (
		!row ||
		row.ifname !== ifname ||
		evidence.lifetime?.ifindex !== ifindex ||
		!Object.values(getWifiInterfacesByMacAddress()).includes(row) ||
		!isWifiRowIncarnationCurrent(row)
	)
		return undefined;
	return projectWifiRadioIncarnation(row, evidence);
});

setWifiRadioPublicationListener(() => {
	broadcastMsgLocal("status", { wifi: wifiBuildMsg() });
});

/*
  Record one saved infrastructure connection on the interface(s) it can be used
  from. A profile bound to a MAC that a present adapter reports is attributed to
  that adapter only. Any other profile — no bound MAC (created outside CeraUI:
  nmtui, `nmcli device wifi connect`, a baked image profile) or a bound MAC that
  matches no present adapter (MAC randomization / swapped adapter) — is registered
  on every adapter, mirroring the scan path where all interfaces see all networks.
  Without this fallback an active-but-unbound connection resolves no UUID and the
  UI shows "Connect" on the network the device is already connected to.

  The fallback registers only where the SSID is not already claimed (`??=`), so a
  precise MAC binding always wins over a same-SSID fallback profile regardless of
  nmcli enumeration order — a fallback profile listed after a MAC-bound one for the
  same SSID must not silently overwrite the precise adapter attribution.
*/
export function registerSavedWifiConnection(
	interfaces: Record<MacAddress, WifiInterface>,
	macAddress: MacAddress,
	ssid: SSID,
	uuid: ConnectionUUID,
): void {
	const boundInterface = macAddress ? interfaces[macAddress] : undefined;
	if (boundInterface) {
		boundInterface.saved[ssid] = uuid;
		rememberSavedUuid(boundInterface, ssid, uuid);
		return;
	}
	for (const wifiInterface of Object.values(interfaces)) {
		wifiInterface.saved[ssid] ??= uuid;
		rememberSavedUuid(wifiInterface, ssid, uuid);
	}
}

/* `saved` keeps ONE uuid per SSID; `savedAll` keeps every one, for Forget. */
function rememberSavedUuid(
	wifiInterface: WifiInterface,
	ssid: SSID,
	uuid: ConnectionUUID,
): void {
	wifiInterface.savedAll[ssid] ??= [];
	const all = wifiInterface.savedAll[ssid];
	if (!all.includes(uuid)) all.push(uuid);
}

let savedConnectionsRefresh: symbol | undefined;

export async function wifiUpdateSavedConns(
	signal?: AbortSignal,
	onCommitted?: () => void,
	permitHotspotWrite?: (uuid: string) => Promise<ProfileWriteAdmission>,
	readInventory?: ReadRadioInventory,
	incarnationCurrent?: (ifname: string) => boolean,
): Promise<void> {
	if (signal?.aborted) return;
	const refresh = Symbol();
	savedConnectionsRefresh = refresh;
	const snapshots = Object.entries(getWifiInterfacesByMacAddress()).map(
		([macAddress, original]) => {
			// Keyed by network name, which may be "constructor": inherit nothing.
			const shadow: WifiInterface = {
				...original,
				saved: Object.create(null),
				savedAll: Object.create(null),
			};
			return { macAddress, original, shadow };
		},
	);
	const savedInterfaces: Record<MacAddress, WifiInterface> = Object.fromEntries(
		snapshots.map(({ macAddress, shadow }) => [macAddress, shadow]),
	);
	const isCurrent = () => {
		const current = getWifiInterfacesByMacAddress();
		return (
			!signal?.aborted &&
			savedConnectionsRefresh === refresh &&
			Object.keys(current).length === snapshots.length &&
			snapshots.every(
				({ macAddress, original }) =>
					current[macAddress] === original &&
					(incarnationCurrent?.(original.ifname) ?? true),
			)
		);
	};

	// Retry transient nmcli connection-list failures with exponential backoff (T7).
	const connections = await pollWithBackoff(() => nmConnsGet("uuid,type"), {
		...(signal ? { signal } : {}),
		maxAttempts: 3,
		baseDelayMs: 200,
		maxDelayMs: 1000,
		emptyResultError: () =>
			new Error("nmcli connection list returned no results"),
		onExhausted: (err) =>
			logger.debug(`wifiUpdateSavedConns: list failed after retries: ${err}`),
	});
	if (
		signal?.aborted ||
		connections === undefined ||
		savedConnectionsRefresh !== refresh
	)
		return;
	let incomplete = false;
	const savedKeyMgmt = new Map<ConnectionUUID, string>();

	for (const connection of connections) {
		try {
			const [uuid, type] = nmcliParseSep(connection) as [
				ConnectionUUID,
				string,
			];

			if (type !== "802-11-wireless") continue;

			// Key management is public metadata; never request the profile secrets.
			const fields = await nmConnGetFields(
				uuid,
				[
					"802-11-wireless.mode",
					"802-11-wireless.ssid",
					"802-11-wireless.mac-address",
					"802-11-wireless-security.key-mgmt",
				] as const,
				undefined,
				false,
			);
			if (
				incarnationCurrent
					? !isCurrent()
					: signal?.aborted || savedConnectionsRefresh !== refresh
			)
				return;

			if (fields === undefined) {
				throw new Error("Failed to get connection fields");
			}

			const [mode, ssid, macTmp, keyMgmt] = fields;
			if (!ssid) {
				logger.warn("Wifi connection does not have an SSID!", { mode, uuid });
				incomplete = true;
				continue;
			}

			const macAddress = macTmp.toLowerCase();
			if (mode === "ap") {
				if (permitHotspotWrite || readInventory || incarnationCurrent)
					await handleHotspotConn(macAddress, uuid, {
						...(permitHotspotWrite ? { permitWrite: permitHotspotWrite } : {}),
						...(readInventory ? { readInventory } : {}),
						...(incarnationCurrent ? { isCurrent } : {}),
					});
				else await handleHotspotConn(macAddress, uuid);
			} else if (mode === "infrastructure") {
				registerSavedWifiConnection(savedInterfaces, macAddress, ssid, uuid);
				if (keyMgmt !== undefined) savedKeyMgmt.set(uuid, keyMgmt);
			}
		} catch (err) {
			if (err instanceof Error) {
				logger.error(
					`Error getting the nmcli connection information: ${err.message}`,
				);
			}
			incomplete = true;
		}
	}

	if (incomplete || !isCurrent()) return;
	// Keep the previous snapshot visible until every profile read has settled.
	for (const { original, shadow } of snapshots) {
		original.saved = shadow.saved;
		original.savedAll = shadow.savedAll;
		original.savedKeyMgmt = Object.fromEntries(
			Object.values(shadow.saved).flatMap((uuid) => {
				const keyMgmt = savedKeyMgmt.get(uuid);
				return keyMgmt === undefined ? [] : [[uuid, keyMgmt]];
			}),
		);
	}
	onCommitted?.();
}

/* Searches saved connections in wifiIfs by UUID */
function wifiSearchConnection(uuid: string) {
	let connFound: string | undefined;

	const wifiIdToMacAddress = getWifiIdToMacAddress();
	const wifiInterfacesByMacAddress = getWifiInterfacesByMacAddress();
	for (const id in wifiIdToMacAddress) {
		const macAddress = getMacAddressForWifiInterface(Number.parseInt(id, 10));
		if (!macAddress) continue;

		const wifiInterface = wifiInterfacesByMacAddress[macAddress];
		if (!wifiInterface) continue;

		for (const s in wifiInterface.saved) {
			if (wifiInterface.saved[s] === uuid) {
				connFound = id;
				break;
			}
		}
	}

	return connFound;
}

export async function wifiDisconnect(uuid: ConnectionUUID) {
	const candidates = Object.entries(getWifiInterfacesByMacAddress()).filter(
		([, row]) => row.conn === uuid && Object.values(row.saved).includes(uuid),
	);
	const selected = candidates.length === 1 ? candidates[0] : undefined;
	if (!selected) return { success: false, error: "generic" } as const;
	const [key, row] = selected;
	const locked = await withWifiAdapterLock(
		wifiAdapterLockKey(key),
		async () => {
			if (getWifiInterfaceByMacAddress(key) !== row || row.conn !== uuid)
				return false;
			const receipt = await observeHotspotActivation(uuid, row.ifname);
			return nmDisconnectActivation(
				uuid,
				receipt,
				undefined,
				async () =>
					getWifiInterfaceByMacAddress(key) === row && row.conn === uuid,
			);
		},
	);
	if (!locked.success) return { success: false, error: "DEVICE_BUSY" } as const;
	if (!locked.result) return { success: false, error: "generic" } as const;
	await wifiUpdateScanResult();
	wifiScheduleScanRefresh();
	return { success: true } as const;
}

/*
  Every profile the adapters hold for the SSID `uuid` belongs to — because
  "Forget" means "remove this NETWORK", and the operator's row IS the SSID.
  Deleting only `uuid` leaves a same-SSID sibling behind, which keeps the row
  reading "Saved" and is indistinguishable from a Forget that did nothing.
*/
export function wifiSiblingConnections(uuid: ConnectionUUID): ConnectionUUID[] {
	const uuids = new Set<ConnectionUUID>([uuid]);
	for (const wifiInterface of Object.values(getWifiInterfacesByMacAddress())) {
		for (const ssid in wifiInterface.saved) {
			if (wifiInterface.saved[ssid] !== uuid) continue;
			for (const sibling of wifiInterface.savedAll[ssid] ?? []) {
				uuids.add(sibling);
			}
		}
	}
	return [...uuids];
}

async function wifiForget(uuid: ConnectionUUID) {
	if (wifiSearchConnection(uuid) === undefined) return;

	let deleted = false;
	for (const target of wifiSiblingConnections(uuid)) {
		if (await nmConnDelete(target)) deleted = true;
	}

	if (deleted) {
		await wifiUpdateSavedConns();
		await wifiUpdateScanResult();
		wifiScheduleScanRefresh();
	}
}

export type NmcliRun = {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
};

export type WifiJoinNmcliRunner = (args: string[]) => Promise<NmcliRun>;

async function spawnJoinNmcli(args: string[]): Promise<NmcliRun> {
	try {
		const proc = Bun.spawn(["nmcli", ...args], {
			stdout: "pipe",
			stderr: "pipe",
		});
		// bounded-command (spawn-policy): cap a hung nmcli connect at the
		// wall-clock budget so a stuck join never leaves the request pending
		// forever.
		const killTimer = setTimeout(() => {
			try {
				proc.kill();
			} catch {
				// best-effort: the process may have already exited
			}
		}, DEFAULT_SPAWN_TIMEOUT_MS);
		const [stdout, stderr] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		const exitCode = await proc.exited;
		clearTimeout(killTimer);
		return { stdout, stderr, exitCode };
	} catch (err) {
		// A missing/unspawnable nmcli must reach the operator as a failed join
		// rather than an unhandled rejection on this `void`-dispatched path.
		return {
			stdout: "",
			stderr: err instanceof Error ? err.message : String(err),
			exitCode: 1,
		};
	}
}

let joinNmcliRunner: WifiJoinNmcliRunner = spawnJoinNmcli;

/** Test seam, mirroring `setRegdomainRunner` / `setSshServiceRunner`. */
export function setWifiJoinNmcliRunner(
	runner: WifiJoinNmcliRunner | null,
): void {
	joinNmcliRunner = runner ?? spawnJoinNmcli;
}

type WifiJoinOutcome = {
	readonly ok: boolean;
	readonly uuid?: string;
	readonly authFailed: boolean;
};

const wantedSecrets = (output: string) =>
	output.includes("Secrets were required, but not provided");

async function joinViaNmAuto(args: string[]): Promise<WifiJoinOutcome> {
	const { stdout, stderr, exitCode } = await joinNmcliRunner(args);
	if (exitCode !== 0 || /^Error:/.test(stdout)) {
		return {
			ok: false,
			authFailed: wantedSecrets(`${stdout}\n${stderr}`),
		};
	}
	const success = stdout.match(/successfully activated with '(.+)'/);
	const uuid = success?.[1];
	return uuid === undefined
		? { ok: true, authFailed: false }
		: { ok: true, uuid, authFailed: false };
}

/** A bus error can quote the submitted settings, so only its code is logged. */
async function writeStationProfile<T>(
	write: () => Promise<T>,
): Promise<T | undefined> {
	try {
		return await write();
	} catch (error) {
		if (error instanceof InterfaceReplacedError) throw error;
		logger.warn("wifiNew: NetworkManager rejected the profile write", {
			reason:
				/^org\.freedesktop\.[\w.]+/.exec(errorText(error))?.[0] ?? "no reply",
		});
		return undefined;
	}
}

async function retrySavedJoin(
	{ uuid, keyMgmt }: SavedStationProfile,
	password: string,
	ifname: string,
): Promise<WifiJoinOutcome> {
	const changed = await writeStationProfile(() =>
		updateStationPassword(uuid, password, keyMgmt),
	);
	if (!changed) return { ok: false, authFailed: false };
	const activated = await joinViaNmAuto([
		"-w",
		WIFI_JOIN_TIMEOUT_S,
		"connection",
		"up",
		"uuid",
		uuid,
		"ifname",
		ifname,
	]);
	return activated.ok ? { ...activated, uuid } : activated;
}

/**
 * An add or activation reply can fail after profile effects have occurred.
 * Retain uncertain profiles rather than inferring deletion authority from a
 * returned UUID, activation failure or timestamp.
 */
async function joinViaNewProfile(
	station: Station,
	current?: InterfaceCheck,
): Promise<WifiJoinOutcome> {
	const { plan } = station;
	const uuid = await writeStationProfile(() =>
		addStationProfile(station, current),
	);
	if (!uuid) {
		logger.warn(
			"wifiNew: NetworkManager returned no confirmed new profile UUID",
		);
		return {
			ok: false,
			authFailed: false,
		};
	}

	// Activation is name-bound even though the NetworkManager profile has a UUID.
	const args = stationActivateArgs(uuid);
	if (plan.mode === "open") args.push("ifname", plan.ifname, "ap", plan.bssid);
	if (plan.mode === "nm-auto") args.push("ifname", plan.ifname);
	const activated = await interfaceEffect(current, () => joinNmcliRunner(args));
	if (activated.exitCode !== 0 || !parseNmConnActivated(activated.stdout)) {
		// A clean exit that names no result stays ambiguous for a password join.
		if (
			plan.mode === "nm-auto" &&
			activated.exitCode === 0 &&
			!/^Error:/.test(activated.stdout)
		)
			return { ok: true, authFailed: false };
		return {
			ok: false,
			uuid,
			authFailed: wantedSecrets(`${activated.stdout}${activated.stderr}`),
		};
	}
	return {
		ok: true,
		uuid,
		authFailed: false,
	};
}

type SavedStationProfile = {
	readonly uuid: ConnectionUUID;
	readonly keyMgmt: string;
};

/** The first saved profile whose own key management and pins fit this join. */
async function findReusableProfile(
	saved: readonly ConnectionUUID[],
	security: WifiStationSecurityKind,
	fits: (pins: StationProfilePins, uuid: ConnectionUUID) => boolean,
): Promise<SavedStationProfile | undefined> {
	if (!takesPassword(security)) return undefined;
	for (const uuid of saved) {
		const [keyMgmt, bssid, band, channel, ifname, mac, port, matchIfname] =
			(await nmConnGetFields(
				uuid,
				[
					"802-11-wireless-security.key-mgmt",
					"802-11-wireless.bssid",
					"802-11-wireless.band",
					"802-11-wireless.channel",
					"connection.interface-name",
					"802-11-wireless.mac-address",
					"match.path",
					"match.interface-name",
				] as const,
				undefined,
				false,
			)) ?? [];
		if (
			keyMgmt &&
			canReuseWifiStationProfile(security, keyMgmt) &&
			fits({ bssid, band, channel, ifname, mac, port, matchIfname }, uuid)
		)
			return { uuid, keyMgmt };
	}
	return undefined;
}

/** The address and port that name this adapter in a profile's pins. */
function stationHardware(macAddress: string) {
	const row = getWifiInterfaceByMacAddress(macAddress);
	const binding = row && bindingForRow(macAddress, row);
	return {
		mac: binding?.mac ?? normalizeMacAddress(macAddress),
		port: binding?.devicePath,
	};
}

/**
 * Both the network and the stored profile must take the password before a
 * same-name UUID grants authority to replace its secret. A WPA2 request proves
 * the network's side for the profile the adapter already prefers. Otherwise the
 * access point does, which is how a WEP or mixed 802.1X network or an older
 * client still reuses its profile. A network the radio does not hear then fails
 * before any profile exists.
 *
 * A profile for another adapter keeps its password and this join gets its own.
 * `saved` also lists profiles pinned to an absent adapter, so NetworkManager says
 * which ones this radio can use, as nmcli asked it. It leaves out a network it
 * does not hear, so the preferred profile also qualifies without it when every
 * pin names exactly this adapter.
 */
async function joinWithPassword(
	plan: Extract<AdmittedWifiStationJoinPlan, { mode: "nm-auto" }>,
	{ ssid, security: requested }: WifiNewMessage["new"],
	password: string,
	saved: readonly ConnectionUUID[],
	macAddress: string,
): Promise<WifiJoinOutcome> {
	const usable = saved.length
		? await nmAvailableConnections(plan.ifname)
		: new Set<ConnectionUUID>();
	if (canReuseWifiStationProfile(plan.security, "wpa-psk")) {
		const own = stationHardware(macAddress);
		const known = await findReusableProfile(
			saved.slice(0, 1),
			plan.security,
			({ ifname, matchIfname, mac, port }, uuid) =>
				usable.has(uuid) ||
				((!ifname || ifname === plan.ifname) &&
					(!matchIfname || matchIfname === plan.ifname) &&
					(!mac || normalizeMacAddress(mac) === own.mac) &&
					(!port || port === own.port)),
		);
		if (known) return retrySavedJoin(known, password, plan.ifname);
	}
	const target = await resolveStationTarget(ssid, plan.ifname, requested);
	if (!target) return { ok: false, authFailed: false };
	const { address, ssidBytes, security } = target;
	if (!takesPassword(security))
		// nmcli never applied a password here. NM reuses or derives the profile.
		return joinViaNmAuto([
			"-w",
			WIFI_JOIN_TIMEOUT_S,
			"device",
			"wifi",
			"connect",
			address,
			"ifname",
			plan.ifname,
		]);
	const reusable = await findReusableProfile(
		saved.filter((uuid) => usable.has(uuid)),
		security,
		(pins) => stationTargetAccepts(target, pins),
	);
	return reusable
		? retrySavedJoin(reusable, password, plan.ifname)
		: joinViaNewProfile({
				plan: { ...plan, security },
				ssid,
				ssidBytes,
				password,
				...(isFactorySsid(ssidBytes) ? { bssid: address } : {}),
			});
}

function wifiNew(conn: MessageSocket, msg: WifiNewMessage["new"]) {
	// NOT `!msg.device`: `wifiIfId` starts at 0, so the first adapter on every
	// single-radio board is id 0 and a truthiness guard drops it — no nmcli ran,
	// while the procedure's mock branch still fabricated success, so dev/e2e
	// stayed green while hardware could not join a new network at all.
	if (msg.device === undefined || !msg.ssid) return;

	const senderId = getSocketSenderId(conn);
	// An unresolvable adapter is still a terminal answer the caller is owed; the
	// retired silent returns left the keyed join op pending until its TTL.
	const refuse = (
		error: NonNullable<WifiMessageWire["new"]>["error"] = "generic",
	) => {
		conn.send(
			buildMsg("wifi", { new: { error, device: msg.device } }, senderId),
		);
	};

	const macAddress = getMacAddressForWifiInterface(msg.device);
	if (!macAddress) return refuse();

	const wifiInterface = getWifiInterfaceByMacAddress(macAddress);
	if (!wifiInterface) return refuse();

	const plan = planWifiStationJoin({
		ifname: wifiInterface.ifname,
		password: msg.password,
		security: msg.security,
	});
	if (plan.mode === "refused") return refuse();
	if (plan.mode === "verify-open") {
		const ifname = wifiInterface.ifname;
		if (!isWifiRowIncarnationCurrent(wifiInterface)) {
			scheduleWifiDiscoveryRetry();
			return refuse("open-target-unverified");
		}
		const sameInterface = captureInterface(ifname);
		const current = () =>
			sameInterface() &&
			getWifiInterfaceByMacAddress(macAddress) === wifiInterface &&
			wifiInterface.ifname === ifname;
		return planOpenWifiJoin(msg.ssid, ifname, msg.bssid)
			.then((open) => {
				if (!current()) {
					scheduleWifiDiscoveryRetry();
					return refuse("open-target-unverified");
				}
				if (!open) return refuse("open-target-unverified");
				return runWifiNew(
					conn,
					msg,
					macAddress,
					open,
					senderId,
					undefined,
					current,
				);
			})
			.catch((error: unknown) => {
				if (!(error instanceof InterfaceReplacedError)) throw error;
				scheduleWifiDiscoveryRetry();
				refreshRetainedJoinProfiles();
				refuse();
			});
	}

	void runWifiNew(
		conn,
		msg,
		macAddress,
		plan,
		senderId,
		savedStationProfiles(wifiInterface, msg.ssid),
	);
}

/** The adapter's own choice first, then same-name siblings, as nmcli reused them. */
function savedStationProfiles(
	{ saved, savedAll }: WifiInterface,
	ssid: SSID,
): ConnectionUUID[] {
	// A network can be named "constructor", which every plain object inherits.
	const own = <T>(map: Record<SSID, T>) =>
		Object.hasOwn(map, ssid) ? map[ssid] : undefined;
	const primary = own(saved);
	return [
		...new Set([...(primary ? [primary] : []), ...(own(savedAll) ?? [])]),
	];
}

// Reconcile retained profiles for explicit Forget without delaying a join's
// terminal reply on profile-list transport availability.
function refreshRetainedJoinProfiles(): void {
	void wifiUpdateSavedConns(undefined, broadcastWifiState).catch((err) =>
		logger.warn(`Retained Wi-Fi profile refresh failed: ${errorText(err)}`),
	);
}

async function runWifiNew(
	conn: MessageSocket,
	msg: WifiNewMessage["new"],
	macAddress: string,
	plan: AdmittedWifiStationJoinPlan,
	senderId: ReturnType<typeof getSocketSenderId>,
	saved: readonly ConnectionUUID[] = [],
	current?: InterfaceCheck,
) {
	const { ssid, password } = msg;
	const outcome =
		plan.mode === "nm-auto" && password
			? await joinWithPassword(plan, msg, password, saved, macAddress)
			: await joinViaNewProfile({ plan, ssid, password }, current);

	if (!outcome.ok) {
		conn.send(
			buildMsg(
				"wifi",
				{
					new: {
						error: outcome.authFailed ? "auth" : "generic",
						device: msg.device,
					},
				},
				senderId,
			),
		);
		refreshRetainedJoinProfiles();
		return;
	}

	if (outcome.uuid === undefined) {
		logger.warn(
			"wifiNew: NetworkManager returned no confirmed connection UUID",
		);
		/*
		  nmcli reported no error and named no connection, so nothing here can say
		  whether the network was joined — but a bare `return` is the one answer
		  that is certainly wrong: it leaves the dialog's keyed op to expire on its
		  TTL with no explanation. `ambiguous` says exactly that much, and nothing
		  is cleaned up. Failed activation replies also leave effects uncertain;
		  automatic cleanup retains profiles without exclusive ownership proof.
		*/
		conn.send(
			buildMsg(
				"wifi",
				{ new: { error: "ambiguous", device: msg.device } },
				senderId,
			),
		);
		refreshRetainedJoinProfiles();
		return;
	}

	const uuid = outcome.uuid;
	const { mac: hardwareMac } = stationHardware(macAddress);
	if (
		hardwareMac &&
		!(await interfaceEffect(current, () =>
			nmConnSetWifiMacAddress(
				uuid,
				hardwareMac,
				...(plan.mode === "open" ? ([true] as const) : []),
			),
		))
	) {
		logger.warn(
			"Failed to set the MAC address for the newly created connection",
		);
	}

	await wifiUpdateSavedConns();
	await wifiUpdateScanResult();

	interfaceEffect(current, () =>
		conn.send(
			buildMsg(
				"wifi",
				{ new: { success: true, device: msg.device } },
				senderId,
			),
		),
	);
}

async function wifiConnect(conn: MessageSocket, uuid: ConnectionUUID) {
	const deviceId = wifiSearchConnection(uuid);
	if (deviceId === undefined) return;

	const senderId = getSocketSenderId(conn);
	const success = await nmConnect(uuid);
	await wifiUpdateScanResult();
	conn.send(buildMsg("wifi", { connect: success, device: deviceId }, senderId));
}

// `conn` is a MessageSocket, never the `ws` package's WebSocket: the only caller
// is the oRPC wifi procedure, whose `context.ws` is a Bun ServerWebSocket, and
// declaring the unrelated `ws` type here is what forced every call site to
// launder it through `as unknown as WebSocket`.
export function handleWifi(
	conn: MessageSocket,
	msg: WifiMessage["wifi"],
): Promise<void> | undefined {
	let configuration: Promise<void> | undefined;
	for (const type in msg) {
		switch (type) {
			case "connect":
				void wifiConnect(
					conn,
					extractMessage<WifiConnectMessage, typeof type>(msg, type),
				);
				break;

			case "disconnect":
				void wifiDisconnect(
					extractMessage<WifiDisconnectMessage, typeof type>(msg, type),
				);
				break;

			/*
			  The requested adapter is FORWARDED, not discarded. Dropping it made
			  every scan a device-wide one: the rescan went out with no `ifname`, so
			  a two-radio board rescanned whichever radio NetworkManager felt like,
			  and the process-wide coalescing guard then served the second adapter's
			  caller from the first one's run.
			*/
			case "scan":
				void wifiRescan(
					extractMessage<WifiScanMessage, typeof type>(msg, type),
				);
				break;

			case "new":
				configuration =
					wifiNew(
						conn,
						extractMessage<WifiNewMessage, typeof type>(msg, type),
					) ?? configuration;
				break;

			case "forget":
				void wifiForget(
					extractMessage<WifiForgetMessage, typeof type>(msg, type),
				);
				break;

			case "hotspot": {
				const hotspotMessage = extractMessage<WifiHotspotMessage, typeof type>(
					msg,
					type,
				);
				/*
				  Each transaction publishes a terminal `wifi` frame
				  on every outcome it can reach, and the `catch` arms cover the one
				  outcome it cannot (an unexpected throw), so no path on this branch
				  can leave an operator's keyed op to expire on its TTL. Configuration
				  also returns its completion so RPC cannot acknowledge it before
				  the transaction has entered and finished its adapter lock.
				*/
				if ("start" in hotspotMessage && hotspotMessage.start) {
					const { device } = hotspotMessage.start;
					void wifiHotspotStart(hotspotMessage.start).catch((err) => {
						logger.error(`hotspot start threw: ${errorText(err)}`);
						publishHotspotOutcome("start", device, {
							success: false,
							error: "activation-failed",
						});
					});
				} else if ("stop" in hotspotMessage && hotspotMessage.stop) {
					const { device } = hotspotMessage.stop;
					void wifiHotspotStop(hotspotMessage.stop).catch((err) => {
						logger.error(`hotspot stop threw: ${errorText(err)}`);
						publishHotspotOutcome("stop", device, {
							success: false,
							error: "deactivation-failed",
						});
					});
				} else if ("config" in hotspotMessage && hotspotMessage.config) {
					const { device } = hotspotMessage.config;
					const binding = captureWifiFrameIncarnation(device, "config");
					configuration = wifiHotspotConfig(conn, hotspotMessage.config).catch(
						(err) => {
							logger.error(`hotspot configure threw: ${errorText(err)}`);
							conn.send(
								buildMsg(
									"wifi",
									{
										hotspot: {
											config: { device, error: "unavailable", ...binding },
										},
									},
									getSocketSenderId(conn),
								),
							);
						},
					);
				}
				break;
			}
		}
	}
	return configuration;
}
