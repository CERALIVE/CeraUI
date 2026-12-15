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

import { logger } from "../../helpers/logger.ts";
import { getms } from "../../helpers/time.ts";
import {
	getNetifTopologyGeneration,
	getNetworkInterfaceIncarnation,
	getNetworkInterfaces,
	NETIF_ERR_HOTSPOT,
	setNetifHotspot,
	triggerNetworkInterfacesChange,
} from "../network/network-interfaces.ts";
import {
	type ConnectionUUID,
	type MacAddress,
	nmConnGetFields,
	nmcliParseSep,
	nmDeviceProp,
	nmDevices,
} from "../network/network-manager.ts";
import {
	logParseError,
	type ParseResult,
	parseFail,
	parseOk,
} from "../system/cli-parse.ts";
import {
	getHotspotCredentialOwners,
	getHotspotCredentials,
	getPendingHotspotCreation,
} from "./hotspot-credentials.ts";
import { getDerivedApChannels, refreshHotspotChannels } from "./regdomain.ts";
import {
	broadcastWifiState,
	type WifiNetwork,
	wifiUpdateSavedConns,
} from "./wifi.ts";
import {
	wifiAdapterLockKey,
	withWifiAdapterLock,
	withWifiAdapterLocks,
} from "./wifi-adapter-lock.ts";
import {
	notifyWifiAdapterModeDiscovery,
	observeWifiHotspotLoss,
} from "./wifi-adapter-mode-events.ts";
import {
	cancelWifiAdapterReconciliation,
	clearWifiAdapterReconcile,
} from "./wifi-adapter-reconcile-retry.ts";
import { retryWifiAdapterReconcile } from "./wifi-adapter-reconciler.ts";
import { supportsApStaConcurrency } from "./wifi-ap-sta-capability.ts";
import { quiesceHotspotAutoconnect } from "./wifi-autoconnect-policy.ts";
import { refreshWifiCapabilities } from "./wifi-capabilities.ts";
import type { AutoWifiChannel } from "./wifi-channels.ts";
import {
	concurrentApIfname,
	isConcurrentApIfname,
	isQualifiedNmManagedHybrid,
	isSupportedWifiIfname,
	isWifiPhyWitnessIfname,
	observeConcurrentInterfacesAtFirstDiscovery,
	resetConcurrentDiscoveryWitnessForTest,
} from "./wifi-concurrent-interface.ts";
import {
	addWifiInterface,
	getWifiInterfaceByMacAddress,
	getWifiInterfacesByMacAddress,
	removeWifiInterface,
	resetWifiScanRefreshForTest,
	terminateWifiScanRefresh,
	wifiScheduleScanRefresh,
	wifiUpdateScanResult,
} from "./wifi-connections.ts";
import {
	wifiDeviceListGetInetAddress,
	wifiDeviceListGetMacAddress,
} from "./wifi-device-list.ts";
import { reconcileHybridStationChannel } from "./wifi-hotspot-config.ts";
import {
	handleHotspotConn,
	isObservedForeignHotspot,
	profileMatchesPort,
} from "./wifi-hotspot-discovery.ts";
import { retireReplacedHotspotTransition } from "./wifi-hotspot-transition.ts";
import {
	canHotspot,
	isApMode,
	isConcurrentHotspot,
	type WifiHotspot,
	type WifiInterfaceWithHotspot,
} from "./wifi-hotspot-types.ts";
import {
	isToolCreatedWifiIfname,
	isWifiRowIncarnationCurrent,
	stampWifiRowIncarnation,
	wifiInterfaceReaders,
	wifiNetdevExists,
	wifiNetdevIncarnation,
} from "./wifi-interface-creation.ts";
import { wifiAdapterKeyPort } from "./wifi-permanent-mac.ts";
import {
	type RadioIdentity,
	type ReadRadioInventory,
	radioInventoryFor,
	recordWifiRadioShadowFailure,
	sameRadioLifetime,
	wifiRadioIdentity,
} from "./wifi-radio-identity.ts";
import { wifiRadioObservation } from "./wifi-radio-observation.ts";
import {
	captureWifiRadioPublication,
	invalidateWifiRadioRow,
	notifyWifiRadioPublication,
} from "./wifi-radio-publication.ts";
import {
	isRegisteredVirtualBinding,
	isVirtualBindingCurrent,
	pinsObservedLeg,
	registeredVirtualProfile,
	transitionVirtualBinding,
	type VirtualHotspotBinding,
	witnessVirtualBinding,
} from "./wifi-virtual-binding.ts";

export type SSID = string;
export type WifiInterfaceId = number;

export type WifiActiveMode = "ap" | "infrastructure" | "unknown";

export type WifiAdapterDegradedReason =
	| "unavailable"
	| "operational-mac-missing"
	| "permanent-mac-unresolved";

export type BaseWifiInterface = {
	id: WifiInterfaceId; // numeric id for the adapter - temporary for each CeraLive execution
	ifname: string;
	conn: ConnectionUUID | null; // the active connection, gated on the radio holding an IP
	/*
	  NM's active connection WITHOUT the `conn` IP gate. The gate is right for
	  bonding (a client link with no lease is unusable) but must never decide
	  AP-vs-client: a hotspot whose IP the ifconfig poll had not yet cached
	  collapsed to "station", rendering a broadcasting radio as
	  "Connected · <ssid>" with Connect/In-Bond controls one tick and
	  "Disconnected" the next.
	*/
	activeConn?: ConnectionUUID | null;
	activeMode?: WifiActiveMode;
	virtualModeUnresolved?: boolean;
	hw: string; // the name of the wifi adapter hardware
	available: Map<SSID, WifiNetwork>;
	saved: Record<SSID, ConnectionUUID>;
	savedKeyMgmt?: Record<ConnectionUUID, string>;
	/*
	  EVERY profile this adapter has for an SSID, not just the one `saved` names.
	  NetworkManager happily holds several — a CeraUI-created profile plus one an
	  image baked in, or two an operator made under different names — and `saved`
	  is keyed by SSID, so it can only ever surface ONE of them.

	  That is invisible until Forget: the operator forgets the network, exactly
	  one profile is deleted, the sibling keeps the SSID in this map, and the row
	  still reads "Saved". Board-observed on a Rock 5B+ (2026-08-19), where
	  `4G-UFI-611A` and `ufi-recovery` were two NM profiles for the ONE SSID
	  `4G-UFI-611A`: the delete succeeded and the UI was indistinguishable from a
	  Forget that had done nothing.

	  It stays OFF the wire. The frontend acts on one uuid and the schema is
	  unchanged; only `wifiForget` reads this, because only Forget means "remove
	  this network", where connect/disconnect mean "act on this connection".
	*/
	savedAll: Record<SSID, ConnectionUUID[]>;
	removed?: true;
	supportsApStaConcurrency?: boolean;
	concurrentHotspot?: VirtualHotspotBinding;
	degradedReason?: WifiAdapterDegradedReason;
};

export type WifiInterface = BaseWifiInterface | WifiInterfaceWithHotspot;

export type WifiDeviceProperties = {
	readonly hw: string;
	readonly supportsAp: boolean;
	readonly supports5Ghz: boolean;
	readonly supports2Ghz: boolean;
};

function parseNmcliBoolean(value: string | undefined): boolean | undefined {
	if (value === "yes") return true;
	if (value === "no") return false;
	return undefined;
}

export function parseWifiDeviceProperties(
	prop: readonly string[] | undefined,
): ParseResult<WifiDeviceProperties> {
	if (prop === undefined || prop.length < 5) {
		return parseFail(
			"parseWifiDeviceProperties",
			"expected 5 fields from nmcli device properties",
			JSON.stringify(prop ?? null),
		);
	}

	const [vendorRaw, productRaw, apRaw, fiveGhzRaw, twoGhzRaw] = prop;
	const supportsAp = parseNmcliBoolean(apRaw);
	const supports5Ghz = parseNmcliBoolean(fiveGhzRaw);
	const supports2Ghz = parseNmcliBoolean(twoGhzRaw);
	if (
		supportsAp === undefined ||
		(supports5Ghz === undefined && fiveGhzRaw !== "unknown") ||
		(supports2Ghz === undefined && twoGhzRaw !== "unknown")
	) {
		return parseFail(
			"parseWifiDeviceProperties",
			"expected yes/no AP and yes/no/unknown band capability fields",
			JSON.stringify(prop),
		);
	}

	const vendor = (vendorRaw ?? "").replace("Corporation", "").trim();
	const productCandidate =
		productRaw?.match(/[[(](.+)[\])]/)?.[1] ?? productRaw;
	const product = productCandidate?.trim();
	return parseOk({
		hw: [vendor, product].filter(Boolean).join(" "),
		supportsAp,
		supports5Ghz: supports5Ghz === true,
		supports2Ghz: supports2Ghz === true,
	});
}

const wifiIdToMacAddress: Record<WifiInterfaceId, MacAddress> = {};

export function getWifiIdToMacAddress() {
	return wifiIdToMacAddress;
}

export function getMacAddressForWifiInterface(id: WifiInterfaceId) {
	return wifiIdToMacAddress[id];
}

let unavailableDeviceRetryExpiry = 0;
let wifiIfId = 0;
const wifiUpdateTimers = new Set<ReturnType<typeof setTimeout>>();
let wifiDiscoveryRetryTimer: ReturnType<typeof setTimeout> | undefined;
let discoveryController = new AbortController();
let wifiDeviceRefreshCompleted = false;
const classifiedWifiIfnames = new Map<string, number>();
const nonWifiIfnames = new Map<string, number>();

// The destination is addressable before discovery has finished both AP legs.
const pendingPortHandoffs = new WeakSet<WifiInterface>();

export function isWifiModeTargetPending(row: WifiInterface): boolean {
	return pendingPortHandoffs.has(row);
}

/** Only a completed device refresh can classify the current netif snapshot. */
export function wifiZonesReady(): boolean {
	for (const [name, incarnation] of nonWifiIfnames) {
		if (getNetworkInterfaceIncarnation(name) !== incarnation)
			nonWifiIfnames.delete(name);
	}
	const names = Object.keys(getNetworkInterfaces()).filter(
		(name) => isSupportedWifiIfname(name) && !nonWifiIfnames.has(name),
	);
	if (names.length === 0) return true;
	if (!wifiDeviceRefreshCompleted) return false;
	const wifi = Object.values(getWifiInterfacesByMacAddress());
	return names.every((ifname) => {
		const incarnation = getNetworkInterfaceIncarnation(ifname);
		return (
			incarnation !== undefined &&
			classifiedWifiIfnames.get(ifname) === incarnation &&
			wifi.some(
				(entry) =>
					entry.ifname === ifname &&
					!entry.removed &&
					(entry.activeConn === null ||
						entry.activeMode === "ap" ||
						entry.activeMode === "infrastructure"),
			)
		);
	});
}

export function scheduleWifiUpdate(
	delayMs: number,
): ReturnType<typeof setTimeout> | undefined {
	if (discoveryController.signal.aborted) return;
	const timer = setTimeout(() => {
		wifiUpdateTimers.delete(timer);
		if (wifiDiscoveryRetryTimer === timer) wifiDiscoveryRetryTimer = undefined;
		void wifiUpdateDevices();
	}, delayMs).unref();
	wifiUpdateTimers.add(timer);
	return timer;
}

export function scheduleWifiDiscoveryRetry(): void {
	if (unavailableDeviceRetryExpiry === 0)
		unavailableDeviceRetryExpiry = getms() + 5 * 60 * 1_000;
	if (getms() < unavailableDeviceRetryExpiry && wifiUpdateTimers.size === 0)
		wifiDiscoveryRetryTimer = scheduleWifiUpdate(3_000);
}

export function clearWifiDiscoveryRetry(): void {
	if (
		Object.values(getWifiInterfacesByMacAddress()).some(
			(row) => row.degradedReason === "unavailable",
		)
	)
		return;
	if (wifiDiscoveryRetryTimer !== undefined) {
		clearTimeout(wifiDiscoveryRetryTimer);
		wifiUpdateTimers.delete(wifiDiscoveryRetryTimer);
		wifiDiscoveryRetryTimer = undefined;
	}
}

function cancelWifiUpdateTimers(): void {
	for (const timer of wifiUpdateTimers) clearTimeout(timer);
	wifiUpdateTimers.clear();
	wifiDiscoveryRetryTimer = undefined;
	unavailableDeviceRetryExpiry = 0;
	cancelWifiAdapterReconciliation();
}

export function stopWifiUpdateLoopForTest(): void {
	cancelWifiUpdateTimers();
}

export function resetWifiInterfaceDiscoveryForTest(): void {
	cancelWifiUpdateTimers();
	discoveryController.abort();
	discoveryController = new AbortController();
	resetWifiScanRefreshForTest();
	wifiRadioIdentity.resetCollisionHistoryForTest();
	// Stopping keeps discovery's last sampled radios for the next partial sample.
	wifiRadioObservation.reopenForTest();
	resetConcurrentDiscoveryWitnessForTest();
	wifiIfId = 0;
	wifiDeviceRefreshCompleted = false;
	classifiedWifiIfnames.clear();
	nonWifiIfnames.clear();
}

export function recordDegradedWifiInterface(
	ifname: string,
	reason: WifiAdapterDegradedReason,
	registryKey?: string,
): WifiInterface {
	const entries = Object.entries(getWifiInterfacesByMacAddress());
	const previous =
		(registryKey === undefined
			? undefined
			: entries.find(([key]) => key === registryKey)) ??
		entries.find(([, wifiInterface]) => wifiInterface?.ifname === ifname);
	const existing = previous?.[1];
	if (
		existing &&
		(registryKey === undefined || registryKey === previous?.[0])
	) {
		delete existing.removed;
		existing.ifname = ifname;
		existing.degradedReason = reason;
		return existing;
	}
	if (previous) removeWifiInterface(previous[0]);
	const degraded: WifiInterface = {
		id: existing?.id ?? wifiIfId++,
		ifname,
		conn: null,
		hw: ifname,
		available: new Map(),
		saved: {},
		savedAll: {},
		degradedReason: reason,
	};
	addWifiInterface(registryKey ?? `degraded:${ifname}`, degraded);
	return degraded;
}

const connectionModeCache = new Map<ConnectionUUID, WifiActiveMode>();

export function resetWifiConnectionModeCache() {
	connectionModeCache.clear();
}

export function parseWifiConnectionMode(
	raw: string | undefined,
): WifiActiveMode {
	if (raw === "ap") return "ap";
	if (raw === "infrastructure") return "infrastructure";
	return "unknown";
}

// An `unknown` result is NOT cached: it means the nmcli read failed, and caching
// it would permanently pin an AP radio to the client-mode UI.
async function resolveConnectionMode(
	uuid: ConnectionUUID,
): Promise<WifiActiveMode> {
	const cached = connectionModeCache.get(uuid);
	if (cached !== undefined) return cached;

	const fields = await nmConnGetFields(uuid, ["802-11-wireless.mode"] as const);
	const mode = parseWifiConnectionMode(fields?.[0]);
	if (mode !== "unknown") connectionModeCache.set(uuid, mode);
	return mode;
}

function hotspotObservation(row: WifiInterface): string | undefined {
	return canHotspot(row)
		? JSON.stringify([
				row.hotspot.conn,
				row.hotspot.name,
				row.hotspot.password,
				row.hotspot.channel,
				row.hotspot.security,
			])
		: undefined;
}

function contradictoryVirtual(
	row: WifiInterface,
	identities: ReadonlyMap<string, RadioIdentity>,
	ifname = row.concurrentHotspot?.ifname ?? concurrentApIfname(row.ifname),
	captures?: ReadonlyMap<string, NetdevCapture>,
): boolean {
	const parent = identities.get(row.ifname)?.lifetime;
	const virtual = identities.get(ifname)?.lifetime;
	const parentPhy = captures?.get(row.ifname)?.phy;
	const legPhy = captures?.get(ifname)?.phy;
	return (
		(parent !== undefined &&
			virtual !== undefined &&
			(parent.phyPath !== virtual.phyPath || parent.wiphy !== virtual.wiphy)) ||
		// The captured incarnation proves the PHY even before identity sampling sees the leg.
		(Boolean(parentPhy) && Boolean(legPhy) && parentPhy !== legPhy)
	);
}

function observeActiveConnection(
	row: WifiInterface,
	activeConn: ConnectionUUID | null,
	mode: WifiActiveMode,
): boolean {
	const previousConn = row.activeConn ?? null;
	const previousMode = row.activeMode;
	const retired = transitionVirtualBinding(row, {
		kind: "parent",
		connection: activeConn,
		mode,
	});
	row.activeConn = activeConn;
	if (activeConn === null) delete row.activeMode;
	else row.activeMode = mode;
	return (
		retired || previousConn !== activeConn || previousMode !== row.activeMode
	);
}

async function syncActiveConnection(
	wifiInterface: WifiInterface,
	macAddress: MacAddress,
	activeConn: ConnectionUUID | null,
	readInventory: ReadRadioInventory,
	isCurrent: () => boolean,
	mode: WifiActiveMode,
): Promise<boolean> {
	const detailsBefore = hotspotObservation(wifiInterface);
	if (!isCurrent()) return false;
	const changed = observeActiveConnection(wifiInterface, activeConn, mode);
	if (
		activeConn !== null &&
		mode === "ap" &&
		canHotspot(wifiInterface) &&
		(wifiInterface.hotspot.conn !== activeConn ||
			wifiInterface.degradedReason === "permanent-mac-unresolved")
	) {
		await handleHotspotConn(macAddress, activeConn, {
			active: true,
			readInventory,
			isCurrent,
		});
	}
	return changed || detailsBefore !== hotspotObservation(wifiInterface);
}

let activeDiscovery: Promise<boolean | undefined> | undefined;
type DiscoveryActivity = {
	disconnected: Set<string>;
	listed: Map<string | undefined, ConnectionUUID | null>;
};
let discoveryActivity: DiscoveryActivity | undefined;

export function noteWifiDeviceDisconnect(ifname: string): void {
	discoveryActivity?.disconnected.add(ifname);
	if (discoveryActivity?.listed.has(ifname))
		discoveryActivity.listed.set(ifname, null);
}
let queuedDiscovery:
	| ReturnType<typeof Promise.withResolvers<boolean | undefined>>
	| undefined;

type NetdevCapture = (() => boolean) & {
	readonly incarnation: string;
	readonly phy: string | null;
};

/**
 * Captured before a pass's first await. The pass stays current only while the
 * kernel incarnation and the netif presence epoch both hold; the incarnation
 * alone is what admitted rows and bindings are stamped with.
 */
export function captureNetdev(ifname: string): NetdevCapture {
	const incarnation = wifiNetdevIncarnation(ifname);
	const epoch = getNetworkInterfaceIncarnation(ifname);
	const [, , phy] = JSON.parse(incarnation) as [
		boolean,
		string | null,
		string | null,
	];
	return Object.assign(
		() =>
			getNetworkInterfaceIncarnation(ifname) === epoch &&
			wifiNetdevIncarnation(ifname) === incarnation,
		{ incarnation, phy },
	);
}

async function reconcileSampledWifiRegistry(): Promise<boolean> {
	const observation = wifiRadioIdentity.publishedObservation;
	const readInventory = radioInventoryFor();
	const activeConnections = new Map<string, string | null>();
	const lifetimes = new Map<string, NetdevCapture>();
	for (const row of Object.values(getWifiInterfacesByMacAddress())) {
		lifetimes.set(row.ifname, captureNetdev(row.ifname));
		activeConnections.set(row.ifname, row.activeConn ?? row.conn);
		if (row.concurrentHotspot)
			activeConnections.set(
				row.concurrentHotspot.ifname,
				row.concurrentHotspot.activeConn,
			);
	}
	if (
		!(await quiesceHotspotAutoconnect(
			wifiRadioIdentity.state.rows,
			activeConnections,
			readInventory,
			() => [...lifetimes.values()].every((isCurrent) => isCurrent()),
		))
	) {
		return false;
	}
	if (
		discoveryController.signal.aborted ||
		observation !== wifiRadioIdentity.publishedObservation
	)
		return false;
	const registry = getWifiInterfacesByMacAddress();
	for (const [key, row] of Object.entries(registry)) {
		const next = wifiRadioIdentity.state.rows.get(row.ifname);
		if (next && next.row === row && next.key !== key && registry[next.key]) {
			// The next full discovery can resolve both sides of a port swap.
			scheduleWifiUpdate(0);
			return false;
		}
	}
	let statusChange = false;
	for (const [key, row] of Object.entries(registry)) {
		const identity = wifiRadioIdentity.state.rows.get(row.ifname);
		if (identity?.row !== row) continue;
		const checked = await withWifiAdapterLock(
			wifiAdapterLockKey(key),
			async () => {
				const current = () =>
					!discoveryController.signal.aborted &&
					observation === wifiRadioIdentity.publishedObservation &&
					registry[key] === row &&
					lifetimes.get(row.ifname)?.() === true &&
					isSupportedWifiIfname(row.ifname);
				if (!current()) return;
				const active = activeConnections.get(row.ifname) ?? null;
				if ((row.activeConn ?? row.conn) !== active) {
					const mode =
						active === null ? "unknown" : await resolveConnectionMode(active);
					if (!current()) return;
					if (active === null) row.conn = null;
					if (
						await syncActiveConnection(
							row,
							key,
							active,
							readInventory,
							current,
							mode,
						)
					)
						statusChange = true;
					if (!current()) return;
				}
				if (
					row.concurrentHotspot?.activeConn &&
					activeConnections.get(row.concurrentHotspot.ifname) === null
				)
					if (transitionVirtualBinding(row, { kind: "retire" }))
						statusChange = true;
				if (key !== identity.key) {
					const activeAp =
						isApMode(row) || Boolean(row.concurrentHotspot?.activeConn);
					if (
						(key.includes("@") || identity.key.includes("@")) &&
						!activeAp &&
						canHotspot(row)
					) {
						const {
							conn: _conn,
							name: _name,
							password: _password,
							channel: _channel,
							security: _security,
							transition: _transition,
							...idle
						} = row.hotspot;
						row.hotspot = idle;
						retireReplacedHotspotTransition(row);
					}
					removeWifiInterface(key, "transfer");
					addWifiInterface(identity.key, row);
					wifiIdToMacAddress[row.id] = identity.key;
				}
				if (identity.degradedReason === undefined) delete row.degradedReason;
				else row.degradedReason = identity.degradedReason;
			},
		);
		if (!checked.success) {
			retryWifiAdapterReconcile(
				wifiAdapterLockKey(key),
				undefined,
				"discovery",
			);
			return false;
		}
	}
	if (statusChange) broadcastWifiState();
	for (const key of Object.keys(getWifiInterfacesByMacAddress()))
		clearWifiAdapterReconcile(wifiAdapterLockKey(key), "discovery");
	queueMicrotask(() => {
		if (!discoveryController.signal.aborted)
			void notifyWifiAdapterModeDiscovery();
	});
	return true;
}

export function terminateWifiDiscovery(): void {
	discoveryController.abort();
	cancelWifiUpdateTimers();
	terminateWifiScanRefresh();
	// Undefined already means discovery produced no update; do not strand waiters.
	queuedDiscovery?.resolve(undefined);
	queuedDiscovery = undefined;
}

export function wifiUpdateDevices(): Promise<boolean | undefined> {
	if (discoveryController.signal.aborted) return Promise.resolve(undefined);
	if (activeDiscovery) {
		queuedDiscovery ??= Promise.withResolvers<boolean | undefined>();
		return queuedDiscovery.promise;
	}

	const activity: DiscoveryActivity = {
		disconnected: new Set(),
		listed: new Map(),
	};
	discoveryActivity = activity;
	const run = discoverWifiDevices(activity);
	activeDiscovery = run;
	const finish = () => {
		activeDiscovery = undefined;
		discoveryActivity = undefined;
		const queued = queuedDiscovery;
		queuedDiscovery = undefined;
		if (queued) wifiUpdateDevices().then(queued.resolve, queued.reject);
	};
	// A queued caller needs a read begun after its call, even if this run fails.
	void run.then(finish, finish);
	return run;
}

async function discoverWifiDevices({
	disconnected,
	listed,
}: DiscoveryActivity) {
	wifiDeviceRefreshCompleted = false;
	classifiedWifiIfnames.clear();
	nonWifiIfnames.clear();
	let classificationComplete = true;
	const signal = discoveryController.signal;
	const previousIdentities = wifiRadioIdentity.state.rows;
	const activeBefore = Object.values(getWifiInterfacesByMacAddress()).filter(
		(row) => isApMode(row) || isConcurrentHotspot(row),
	);
	const activityBefore = new Map(
		Object.values(getWifiInterfacesByMacAddress()).map((row) => [
			row,
			{
				conn: row.conn,
				activeConn: row.activeConn,
				activeMode: row.activeMode,
			},
		]),
	);
	const publicationChanged = captureWifiRadioPublication(
		Object.values(getWifiInterfacesByMacAddress()),
		previousIdentities,
	);
	let observation: number | undefined;
	try {
		wifiRadioObservation.stop();
		observation = wifiRadioIdentity.captureObservation();
	} catch {
		recordWifiRadioShadowFailure();
	}
	for (const row of Object.values(getWifiInterfacesByMacAddress())) {
		invalidateWifiRadioRow(row, observation);
	}
	let newDevices = false;
	let statusChange = false;
	let unavailableDevices = false;

	const topologyGeneration = getNetifTopologyGeneration();
	const lifetimes = new Map<string, NetdevCapture>();
	// Every netdev is captured, so a name NM classifies after the read still has a pre-read witness.
	const captureListed = (names: Iterable<string>) => {
		for (const name of names)
			if (name && !lifetimes.has(name))
				lifetimes.set(name, captureNetdev(name));
	};
	captureListed(Object.keys(getNetworkInterfaces()));
	captureListed(
		Object.values(getWifiInterfacesByMacAddress()).flatMap((row) => [
			row.ifname,
			...(row.concurrentHotspot ? [row.concurrentHotspot.ifname] : []),
		]),
	);
	try {
		captureListed(wifiInterfaceReaders.readdir("/sys/class/net"));
	} catch (error) {
		if (!(error instanceof Error)) throw error;
	}
	for (const row of Object.values(getWifiInterfacesByMacAddress())) {
		const leg =
			row.concurrentHotspot && lifetimes.get(row.concurrentHotspot.ifname);
		const parent = lifetimes.get(row.ifname);
		if (leg && parent)
			witnessVirtualBinding(row, {
				leg: leg.incarnation,
				parent: parent.incarnation,
			});
	}
	const current = (ifname: string) =>
		!signal.aborted && lifetimes.get(ifname)?.() === true;
	const admitted = (ifname: string) =>
		current(ifname) && isSupportedWifiIfname(ifname);
	const networkDevices = await nmDevices("device,type,state,con-uuid");
	if (signal.aborted) return;
	if (topologyGeneration !== getNetifTopologyGeneration()) {
		scheduleWifiUpdate(0);
		return;
	}
	const complete = networkDevices?.every((raw) => {
		if (!raw.trim()) return true;
		const fields = nmcliParseSep(raw);
		return (
			fields.length === 4 &&
			fields[0] !== "" &&
			fields[1] !== "" &&
			fields[2] !== ""
		);
	});
	if (!networkDevices || !complete) {
		if (observation !== undefined) {
			try {
				wifiRadioObservation.enqueue(
					Object.values(getWifiInterfacesByMacAddress()).map((row) => ({
						ifname: row.ifname,
						isCurrent: () => current(row.ifname),
						row,
						...(row.degradedReason
							? { degradedReason: row.degradedReason }
							: {}),
					})),
					observation,
					reconcileSampledWifiRegistry,
					topologyGeneration,
				);
			} catch {
				recordWifiRadioShadowFailure();
			}
		}
		return;
	}

	// sorts the results alphabetically by interface name
	networkDevices.sort();
	// A name NM lists that already exists appeared during the read, so its
	// verdict may describe a predecessor: the next pass captures it first.
	let appearedDuringRead = false;
	for (const raw of networkDevices) {
		const name = nmcliParseSep(raw)[0] ?? "";
		if (!name || lifetimes.has(name)) continue;
		if (!wifiNetdevExists(name)) {
			lifetimes.set(name, captureNetdev(name));
			continue;
		}
		lifetimes.set(
			name,
			Object.assign(() => false, { incarnation: "", phy: null }),
		);
		appearedDuringRead = true;
	}
	if (appearedDuringRead) scheduleWifiUpdate(0);

	const sampledNames: string[] = [];
	if (observation !== undefined) {
		try {
			const sampled = await wifiRadioObservation.sample(
				networkDevices.flatMap((raw) => {
					const [ifname, type, state] = nmcliParseSep(raw);
					if (
						!ifname ||
						type !== "wifi" ||
						!isWifiPhyWitnessIfname(ifname) ||
						!current(ifname)
					)
						return [];
					const degradedReason: WifiAdapterDegradedReason | undefined =
						state === "unavailable"
							? "unavailable"
							: !wifiDeviceListGetMacAddress(ifname)
								? "operational-mac-missing"
								: undefined;
					sampledNames.push(ifname);
					return [
						{
							ifname,
							isCurrent: () => current(ifname),
							...(degradedReason ? { degradedReason } : {}),
						},
					];
				}),
				observation,
				reconcileSampledWifiRegistry,
				topologyGeneration,
			);
			if (!sampled) return;
		} catch {
			recordWifiRadioShadowFailure();
		}
	}
	if (signal.aborted) return;
	// A sample refused for a replaced netdev is retried whole, never read as degraded radios.
	if (
		observation !== undefined &&
		wifiRadioIdentity.publishedObservation !== observation &&
		sampledNames.some((name) => !current(name))
	) {
		scheduleWifiUpdate(0);
		return;
	}
	const identities =
		wifiRadioIdentity.publishedObservation === observation
			? wifiRadioIdentity.state.rows
			: new Map<string, RadioIdentity>();
	await observeConcurrentInterfacesAtFirstDiscovery(
		networkDevices
			.filter((raw) => raw.trim())
			.map((raw) => nmcliParseSep(raw)[0] ?? "")
			.filter(current),
		identities,
	);
	if (signal.aborted) return;
	for (const raw of networkDevices) {
		if (!raw.trim()) continue;
		const [ifname, , , uuid] = nmcliParseSep(raw);
		listed.set(
			ifname,
			ifname && !disconnected.has(ifname) ? uuid || null : null,
		);
	}
	const listedConnection = (ifname: string) => listed.get(ifname) ?? null;
	const replaced = (ifname: string): boolean => {
		const before = previousIdentities.get(ifname)?.lifetime;
		const after = identities.get(ifname)?.lifetime;
		return (
			before !== undefined &&
			after !== undefined &&
			(before.ifindex !== after.ifindex ||
				before.wiphy !== after.wiphy ||
				before.phyPath !== after.phyPath)
		);
	};
	const observeBusyAdapter = async (
		key: string,
		row: WifiInterface,
	): Promise<void> => {
		const before = activityBefore.get(row);
		const active = listedConnection(row.ifname);
		if (
			!before ||
			!admitted(row.ifname) ||
			key !== identities.get(row.ifname)?.key ||
			replaced(row.ifname) ||
			active === before.activeConn
		)
			return;
		const mode =
			active === null ? "unknown" : await resolveConnectionMode(active);
		if (
			!admitted(row.ifname) ||
			disconnected.has(row.ifname) ||
			observation !== wifiRadioIdentity.publishedObservation ||
			getWifiInterfacesByMacAddress()[key] !== row ||
			row.conn !== before.conn ||
			row.activeConn !== before.activeConn ||
			row.activeMode !== before.activeMode ||
			(active !== null && mode === "unknown")
		)
			return;
		// Observations remain current during an operation; policy and identity transfer wait.
		row.conn =
			active !== null && wifiDeviceListGetInetAddress(row.ifname)
				? active
				: null;
		observeActiveConnection(row, active, mode);
	};
	let operationPending = false;
	for (const [key, row] of Object.entries(getWifiInterfacesByMacAddress())) {
		const probe = await withWifiAdapterLock(
			wifiAdapterLockKey(key),
			async () => true,
		);
		if (probe.success) continue;
		await observeBusyAdapter(key, row);
		retryWifiAdapterReconcile(wifiAdapterLockKey(key), undefined, "discovery");
		operationPending = true;
	}
	if (operationPending) return;
	const readInventory = radioInventoryFor(identities);
	if (
		!(await quiesceHotspotAutoconnect(
			identities,
			listed,
			readInventory,
			() => !signal.aborted && [...identities.keys()].every(current),
		))
	) {
		return;
	}
	if (signal.aborted) return;
	// A replacement that only supplies identity evidence cannot inherit the old row.
	for (const [key, row] of Object.entries(getWifiInterfacesByMacAddress())) {
		if (!isToolCreatedWifiIfname(row.ifname)) continue;
		removeWifiInterface(key);
		statusChange = true;
	}
	// Evaluate absence against the complete roster, before adopting any parent AP.
	for (const row of Object.values(getWifiInterfacesByMacAddress())) {
		const binding = row.concurrentHotspot;
		if (
			binding &&
			(!listed.has(row.ifname) ||
				!listed.has(binding.ifname) ||
				contradictoryVirtual(row, identities, undefined, lifetimes) ||
				replaced(row.ifname) ||
				replaced(binding.ifname))
		) {
			if (
				transitionVirtualBinding(row, {
					kind: "discard",
					parentConn: listedConnection(row.ifname),
				})
			)
				statusChange = true;
		}
	}

	const seenIfnames: string[] = [];
	const presentKeys = new Set<string>();
	const concurrentDevices = new Map<string, ConnectionUUID | null>();
	const observedKeys = new Set(
		Array.from(identities.values(), ({ key }) => key),
	);
	const registry = getWifiInterfacesByMacAddress();
	const swapLocks = new Set<string>();
	for (const [key, row] of Object.entries(registry)) {
		const next = identities.get(row.ifname)?.key;
		if (next && next !== key && registry[next]) {
			swapLocks.add(wifiAdapterLockKey(key));
			swapLocks.add(wifiAdapterLockKey(next));
		}
	}
	// Once a row moves, a busy adapter cannot leave the roster half-transferred.
	if (swapLocks.size) {
		for (const key of [...Object.keys(registry), ...observedKeys])
			swapLocks.add(wifiAdapterLockKey(key));
	}

	const transferRoster = async () => {
		if (!swapLocks.size)
			for (const id of Object.keys(wifiIdToMacAddress))
				delete wifiIdToMacAddress[Number(id)];
		for (const networkDevice of networkDevices) {
			try {
				const [ifname, type, state] = nmcliParseSep(networkDevice) as [
					string,
					string,
					string,
					string,
				];

				if (type !== "wifi") {
					const incarnation = getNetworkInterfaceIncarnation(ifname);
					if (
						type &&
						(type !== "unknown" || state === "unmanaged") &&
						incarnation !== undefined &&
						topologyGeneration === getNetifTopologyGeneration() &&
						current(ifname)
					)
						nonWifiIfnames.set(ifname, incarnation);
					else if (type === "unknown") nonWifiIfnames.delete(ifname);
					continue;
				}
				nonWifiIfnames.delete(ifname);
				if (isConcurrentApIfname(ifname)) {
					const active = listedConnection(ifname);
					concurrentDevices.set(
						ifname,
						state.startsWith("connected") && active && active !== "--"
							? active
							: null,
					);
					continue;
				}
				if (!admitted(ifname)) continue;
				const stillAdmitted = () => admitted(ifname);
				const previous = Object.entries(getWifiInterfacesByMacAddress()).find(
					([, row]) => row.ifname === ifname,
				);
				const owner =
					previous?.[0] ?? identities.get(ifname)?.key ?? `degraded:${ifname}`;
				const checked = await withWifiAdapterLocks(
					[wifiAdapterLockKey(owner)],
					async () => {
						if (!stillAdmitted()) return;
						if (state === "unavailable") {
							classificationComplete = false;
							unavailableDevices = true;
							seenIfnames.push(ifname);
							const existed = Object.values(
								getWifiInterfacesByMacAddress(),
							).some((wifiInterface) => wifiInterface?.ifname === ifname);
							const row = recordDegradedWifiInterface(
								ifname,
								"unavailable",
								identities.get(ifname)?.key ?? `degraded:${ifname}`,
							);
							stampWifiRowIncarnation(row, lifetimes.get(ifname)?.incarnation);
							presentKeys.add(
								identities.get(ifname)?.key ?? `degraded:${ifname}`,
							);
							transitionVirtualBinding(row, {
								kind: "parent",
								connection: null,
								mode: "unknown",
							});
							row.conn = null;
							row.activeConn = null;
							delete row.activeMode;
							invalidateWifiRadioRow(row, observation);
							if (observation !== undefined)
								wifiRadioIdentity.associateRows([row], observation);
							if (existed) statusChange = true;
							else newDevices = true;
							return;
						}

						const activeConn = listedConnection(ifname);
						const connectionWithAddress = () =>
							wifiDeviceListGetInetAddress(ifname)
								? listedConnection(ifname)
								: null;
						const currentMac = wifiDeviceListGetMacAddress(ifname);
						if (!currentMac) {
							classificationComplete = false;
							seenIfnames.push(ifname);
							const existed = Object.values(
								getWifiInterfacesByMacAddress(),
							).some((wifiInterface) => wifiInterface?.ifname === ifname);
							const row = recordDegradedWifiInterface(
								ifname,
								"operational-mac-missing",
								identities.get(ifname)?.key ?? `degraded:${ifname}`,
							);
							stampWifiRowIncarnation(row, lifetimes.get(ifname)?.incarnation);
							presentKeys.add(
								identities.get(ifname)?.key ?? `degraded:${ifname}`,
							);
							transitionVirtualBinding(row, {
								kind: "parent",
								connection: null,
								mode: "unknown",
							});
							row.conn = null;
							row.activeConn = null;
							delete row.activeMode;
							invalidateWifiRadioRow(row, observation);
							if (observation !== undefined)
								wifiRadioIdentity.associateRows([row], observation);
							if (existed) statusChange = true;
							else newDevices = true;
							return;
						}

						const identity = identities.get(ifname);
						const macAddress = identity?.key ?? `degraded:${ifname}`;
						const permanentMacResolved =
							identity?.classification === "verified";
						const before = previousIdentities.get(ifname);
						const samePortRadio =
							identity &&
							before &&
							sameRadioLifetime(before.lifetime, identity.lifetime) &&
							(before.key.includes("@") || identity.key.includes("@"));
						const portHandoff = samePortRadio && before.key !== macAddress;
						const mode =
							activeConn === null || portHandoff
								? "unknown"
								: await resolveConnectionMode(activeConn);
						if (!stillAdmitted()) return;
						let wifiInterface = getWifiInterfaceByMacAddress(macAddress);
						const priorRow = previous?.[1];
						const priorBinding = priorRow?.concurrentHotspot;
						if (
							!wifiInterface &&
							previous &&
							priorRow &&
							priorBinding &&
							isRegisteredVirtualBinding(priorBinding) &&
							current(priorBinding.ifname) &&
							!observedKeys.has(previous[0]) &&
							!replaced(ifname) &&
							!replaced(priorBinding.ifname) &&
							isWifiRowIncarnationCurrent(priorRow) &&
							isVirtualBindingCurrent(priorRow)
						) {
							removeWifiInterface(previous[0], "transfer");
							addWifiInterface(macAddress, priorRow);
							wifiInterface = priorRow;
							statusChange = true;
						}

						if (wifiInterface) {
							invalidateWifiRadioRow(wifiInterface, observation);
							// the interface is still available
							delete wifiInterface.removed;
							if (permanentMacResolved) delete wifiInterface.degradedReason;
							else wifiInterface.degradedReason = "permanent-mac-unresolved";

							if (ifname !== wifiInterface.ifname) {
								wifiInterface.ifname = ifname;
								statusChange = true;
							}
							const conn = connectionWithAddress();
							if (conn !== wifiInterface.conn) {
								wifiInterface.conn = conn;
								statusChange = true;
							}
						} else {
							const parsedProps = parseWifiDeviceProperties(
								await nmDeviceProp(
									ifname,
									"GENERAL.VENDOR,GENERAL.PRODUCT,WIFI-PROPERTIES.AP,WIFI-PROPERTIES.5GHZ,WIFI-PROPERTIES.2GHZ",
								),
							);
							if (signal.aborted || !stillAdmitted()) return;
							if (!parsedProps.ok) {
								classificationComplete = false;
								logParseError(parsedProps);
								return;
							}

							const supportsConcurrency =
								parsedProps.value.supportsAp &&
								isQualifiedNmManagedHybrid(ifname) &&
								(await supportsApStaConcurrency(ifname));
							if (signal.aborted || !stillAdmitted()) return;

							// A stale metadata reply must not transfer the predecessor's row or ID.
							const predecessor = Object.entries(
								getWifiInterfacesByMacAddress(),
							).find(
								([key, candidate]) =>
									key !== macAddress &&
									candidate.ifname === ifname &&
									(candidate.degradedReason !== undefined ||
										(samePortRadio && !observedKeys.has(key))),
							);
							if (predecessor) removeWifiInterface(predecessor[0]);
							const newInterface: WifiInterface = {
								id: predecessor?.[1].id ?? wifiIfId++,
								ifname,
								hw: parsedProps.value.hw || ifname,
								conn: connectionWithAddress(),
								available: new Map(),
								saved: {},
								savedAll: {},
								...(!permanentMacResolved
									? { degradedReason: "permanent-mac-unresolved" as const }
									: {}),
							};
							invalidateWifiRadioRow(newInterface, observation);

							if (parsedProps.value.supportsAp) {
								newInterface.supportsApStaConcurrency = supportsConcurrency;

								const bandCapability: AutoWifiChannel[] = ["auto"];
								if (parsedProps.value.supports5Ghz)
									bandCapability.push("auto_50");
								if (parsedProps.value.supports2Ghz)
									bandCapability.push("auto_24");

								const hotspot: WifiHotspot = {
									warnings: {},
									bandCapability,
									availableChannels: [...bandCapability],
								};
								// Fold in the concrete channels the kernel currently permits, and
								// retire any band its regulatory rules forbid initiating on.
								refreshHotspotChannels(hotspot, getDerivedApChannels());
								(newInterface as WifiInterfaceWithHotspot).hotspot = hotspot;
							}
							newDevices = true;
							statusChange = true;
							addWifiInterface(macAddress, newInterface);
						}

						seenIfnames.push(ifname);
						const updatedInterface = getWifiInterfaceByMacAddress(macAddress);
						if (updatedInterface) {
							stampWifiRowIncarnation(
								updatedInterface,
								lifetimes.get(ifname)?.incarnation,
							);
							if (
								previous &&
								previous[0] !== macAddress &&
								(wifiAdapterKeyPort(previous[0]) ||
									wifiAdapterKeyPort(macAddress))
							)
								pendingPortHandoffs.add(updatedInterface);
							presentKeys.add(macAddress);
							invalidateWifiRadioRow(updatedInterface, observation);
							wifiIdToMacAddress[updatedInterface.id] = macAddress;
							if (observation !== undefined)
								wifiRadioIdentity.associateRows(
									[updatedInterface],
									observation,
								);
							// Stop can join a verified port handoff by its pending ID while
							// discovery completes the destination's live-connection read.
							const activeMode =
								portHandoff && activeConn !== null
									? await resolveConnectionMode(activeConn)
									: mode;
							if (!stillAdmitted()) return;
							const currentConn = listedConnection(ifname);
							if (currentConn === null && updatedInterface.conn !== null) {
								updatedInterface.conn = null;
								statusChange = true;
							}
							if (
								await syncActiveConnection(
									updatedInterface,
									macAddress,
									currentConn,
									readInventory,
									() =>
										stillAdmitted() && currentConn === listedConnection(ifname),
									currentConn === null ? "unknown" : activeMode,
								)
							) {
								statusChange = true;
							}
							if (!stillAdmitted()) return;
							const incarnation = getNetworkInterfaceIncarnation(ifname);
							if (
								incarnation !== undefined &&
								topologyGeneration === getNetifTopologyGeneration()
							)
								classifiedWifiIfnames.set(ifname, incarnation);
							if (
								listedConnection(ifname) !== null &&
								updatedInterface.activeMode !== "ap" &&
								updatedInterface.activeMode !== "infrastructure"
							)
								classificationComplete = false;
						}
					},
				);
				if (!checked.success) {
					if (previous) await observeBusyAdapter(previous[0], previous[1]);
					retryWifiAdapterReconcile(
						wifiAdapterLockKey(owner),
						undefined,
						"discovery",
					);
					return false;
				}
			} catch (err) {
				classificationComplete = false;
				if (err instanceof Error) {
					logger.error(
						`Error getting the nmcli WiFi device information: ${err.message}`,
					);
				}
			}
			if (signal.aborted) return false;
		}
		for (const id of Object.keys(wifiIdToMacAddress).map(Number)) {
			const key = wifiIdToMacAddress[id];
			if (key && !presentKeys.has(key)) delete wifiIdToMacAddress[id];
		}
		return true;
	};
	const transferred = await withWifiAdapterLocks(swapLocks, transferRoster);
	if (!transferred.success) {
		for (const key of swapLocks)
			retryWifiAdapterReconcile(key, undefined, "discovery");
		return;
	}
	if (!transferred.result) return;

	for (const [registryKey, wifiInterface] of Object.entries(
		getWifiInterfacesByMacAddress(),
	)) {
		const identity = identities.get(wifiInterface.ifname);
		if (
			!presentKeys.has(registryKey) ||
			!admitted(wifiInterface.ifname) ||
			!canHotspot(wifiInterface) ||
			identity?.key !== registryKey
		)
			continue;
		const expected = concurrentApIfname(wifiInterface.ifname);
		const binding = wifiInterface.concurrentHotspot;
		const stored =
			identity.classification === "verified"
				? getHotspotCredentials(registryKey)
				: undefined;
		const knownProfiles = new Set([
			...((binding && !isRegisteredVirtualBinding(binding)) ||
			isObservedForeignHotspot(wifiInterface.hotspot, registryKey)
				? []
				: [wifiInterface.hotspot.conn]),
			stored?.conn,
			...(stored?.previousConns ?? []),
			getPendingHotspotCreation(registryKey),
		]);
		const candidates: VirtualHotspotBinding[] = [];
		const unresolvedLegs = new Set<string>();
		for (const [ifname, activeConn] of concurrentDevices) {
			if (!current(ifname) || disconnected.has(ifname)) continue;
			if (contradictoryVirtual(wifiInterface, identities, ifname, lifetimes))
				continue;
			// A binding from another incarnation is no proof; the leg must re-prove its profile.
			const registered =
				binding?.ifname === ifname && isVirtualBindingCurrent(wifiInterface)
					? binding
					: undefined;
			if (activeConn !== null) {
				let owned =
					(registered && registeredVirtualProfile(registered) === activeConn) ||
					knownProfiles.has(activeConn);
				const owners = getHotspotCredentialOwners(activeConn);
				const port =
					identity.classification === "verified" &&
					!wifiAdapterKeyPort(registryKey)
						? identity.devicePath
						: undefined;
				const leg = identities.get(ifname)?.lifetime;
				const samePhy =
					leg !== undefined &&
					leg.phyPath === identity.lifetime?.phyPath &&
					leg.wiphy === identity.lifetime?.wiphy;
				if (
					!owned &&
					port &&
					owners.length === 1 &&
					owners[0] === `${registryKey}@${port}` &&
					samePhy
				) {
					owned = await profileMatchesPort(activeConn, port);
					if (!admitted(wifiInterface.ifname)) break;
					if (!current(ifname)) continue;
					const liveOwners = getHotspotCredentialOwners(activeConn);
					owned &&= liveOwners.length === 1 && liveOwners[0] === owners[0];
				}
				const observationAuthority =
					owned ||
					ifname !== expected ||
					wifiAdapterKeyPort(registryKey) ||
					!samePhy
						? undefined
						: owners.length > 0
							? "foreign-observed"
							: "legacy-stop";
				if (!owned && !observationAuthority) continue;
				const mode = await resolveConnectionMode(activeConn);
				if (!admitted(wifiInterface.ifname)) break;
				if (!current(ifname)) continue;
				if (mode === "unknown") unresolvedLegs.add(ifname);
				if (mode !== "ap") continue;
				if (observationAuthority) {
					const pin = await nmConnGetFields(activeConn, [
						"connection.interface-name",
					] as const);
					if (!admitted(wifiInterface.ifname)) break;
					// An unreadable pin keeps only the same current observation; it grants nothing new.
					const continuing =
						registered !== undefined &&
						!isRegisteredVirtualBinding(registered) &&
						registered.authority === observationAuthority &&
						registered.activeConn === activeConn &&
						isVirtualBindingCurrent(wifiInterface);
					if (
						!current(ifname) ||
						!(pin === undefined
							? continuing
							: pinsObservedLeg(pin[0], ifname, wifiInterface.ifname)) ||
						(observationAuthority === "legacy-stop" &&
							getHotspotCredentialOwners(activeConn).length !== 0)
					)
						continue;
					candidates.push({
						ifname,
						activeConn,
						authority: observationAuthority,
					});
				} else candidates.push({ ifname, activeConn });
			} else if (registered && isRegisteredVirtualBinding(registered))
				candidates.push({ ifname, activeConn });
		}
		if (signal.aborted) return;
		if (!admitted(wifiInterface.ifname)) continue;
		if (getWifiInterfaceByMacAddress(registryKey) !== wifiInterface) continue;
		const registered = wifiInterface.concurrentHotspot;
		if (
			registered &&
			disconnected.has(registered.ifname) &&
			concurrentDevices.has(registered.ifname) &&
			current(registered.ifname) &&
			isRegisteredVirtualBinding(registered) &&
			isVirtualBindingCurrent(wifiInterface) &&
			!contradictoryVirtual(
				wifiInterface,
				identities,
				registered.ifname,
				lifetimes,
			)
		)
			candidates.push({ ifname: registered.ifname, activeConn: null });
		const unresolvedVirtual = [...unresolvedLegs].some(
			(ifname) => !disconnected.has(ifname),
		);
		if ((wifiInterface.virtualModeUnresolved === true) !== unresolvedVirtual) {
			wifiInterface.virtualModeUnresolved = unresolvedVirtual;
			statusChange = true;
		}
		const stopTargetKnown =
			(wifiInterface.activeConn === null ||
				wifiInterface.activeMode === "ap" ||
				wifiInterface.activeMode === "infrastructure") &&
			!unresolvedVirtual;
		const active = candidates.filter(
			(candidate) =>
				candidate.activeConn !== null && !disconnected.has(candidate.ifname),
		);
		const chosen =
			active.find(
				(candidate) => candidate.activeConn === wifiInterface.hotspot.conn,
			) ??
			(active.length === 1
				? active[0]
				: active.length === 0
					? (candidates.find(
							(candidate) =>
								candidate.activeConn === null &&
								candidate.ifname === wifiInterface.concurrentHotspot?.ifname,
						) ??
						candidates.find(
							(candidate) =>
								candidate.activeConn === null && candidate.ifname === expected,
						))
					: undefined);
		if (!chosen) {
			if (stopTargetKnown && active.length === 0)
				pendingPortHandoffs.delete(wifiInterface);
			if (transitionVirtualBinding(wifiInterface, { kind: "discard" })) {
				statusChange = true;
			}
			continue;
		}
		const { ifname: virtualIfname, activeConn } = chosen;
		const bindingCurrent = () =>
			admitted(wifiInterface.ifname) &&
			current(virtualIfname) &&
			(activeConn === null || !disconnected.has(virtualIfname)) &&
			(chosen.authority !== "legacy-stop" ||
				activeConn === null ||
				getHotspotCredentialOwners(activeConn).length === 0);
		if (!bindingCurrent()) continue;

		const leg = lifetimes.get(virtualIfname);
		const parent = lifetimes.get(wifiInterface.ifname);
		if (!leg || !parent) continue;
		const detailsBefore = hotspotObservation(wifiInterface);
		const bindingChanged = transitionVirtualBinding(wifiInterface, {
			...chosen,
			kind: "set",
			incarnation: { leg: leg.incarnation, parent: parent.incarnation },
		});
		const publishedBinding = wifiInterface.concurrentHotspot;
		if (activeConn && chosen.authority !== "foreign-observed") {
			await handleHotspotConn(
				wifiInterface.degradedReason === "permanent-mac-unresolved"
					? registryKey
					: undefined,
				activeConn,
				{ active: true, readInventory, isCurrent: bindingCurrent },
			);
			if (signal.aborted) return;
			if (
				!bindingCurrent() &&
				wifiInterface.concurrentHotspot === publishedBinding
			) {
				statusChange =
					transitionVirtualBinding(wifiInterface, { kind: "discard" }) ||
					statusChange;
				continue;
			}
		}
		if (stopTargetKnown) pendingPortHandoffs.delete(wifiInterface);
		if (
			activeConn &&
			isRegisteredVirtualBinding(chosen) &&
			!isWifiModeTargetPending(wifiInterface)
		) {
			await reconcileHybridStationChannel(registryKey, wifiInterface);
			if (signal.aborted) return;
			if (
				!bindingCurrent() &&
				wifiInterface.concurrentHotspot === publishedBinding
			) {
				statusChange =
					transitionVirtualBinding(wifiInterface, { kind: "discard" }) ||
					statusChange;
				continue;
			}
		}
		if (bindingChanged || detailsBefore !== hotspotObservation(wifiInterface)) {
			statusChange = true;
		}
	}

	const withdrawStaleRows = () => {
		for (const [key, row] of Object.entries(getWifiInterfacesByMacAddress())) {
			if (presentKeys.has(key) && admitted(row.ifname)) continue;
			if (wifiIdToMacAddress[row.id] === key) delete wifiIdToMacAddress[row.id];
			removeWifiInterface(key);
			statusChange = true;
		}
	};

	// Fire-and-forget: the capability read is bounded and never throws, and the
	// wire builder serves whatever the last successful read produced.
	void refreshWifiCapabilities(seenIfnames);

	// delete removed adapters
	const wifiInterfacesByMacAddress = getWifiInterfacesByMacAddress();
	for (const i in wifiInterfacesByMacAddress) {
		const wifiInterface = wifiInterfacesByMacAddress[i];
		if (wifiInterface?.removed) presentKeys.delete(i);
	}
	withdrawStaleRows();

	if (newDevices) {
		await wifiUpdateSavedConns(
			signal,
			undefined,
			undefined,
			readInventory,
			admitted,
		);
		if (signal.aborted) return;
		withdrawStaleRows();
		wifiScheduleScanRefresh();
	}

	if (statusChange) {
		await wifiUpdateScanResult(() => {
			if (signal.aborted) return false;
			withdrawStaleRows();
			return true;
		});
		if (signal.aborted) return;
		withdrawStaleRows();
		wifiScheduleScanRefresh();
	}

	if (newDevices || statusChange) {
		broadcastWifiState();

		// Mark any WiFi hotspot interfaces as unavailable for bonding
		let hotspotCount = 0;
		const wifiInterfacesByMacAddress = getWifiInterfacesByMacAddress();
		const networkInterfaces = getNetworkInterfaces();
		for (const i in wifiInterfacesByMacAddress) {
			const wifiInterface = wifiInterfacesByMacAddress[i];
			if (wifiInterface && isApMode(wifiInterface)) {
				const n = networkInterfaces[wifiInterface.ifname];
				if (!n) continue;
				if (n.error & NETIF_ERR_HOTSPOT) continue;

				setNetifHotspot(n);
				hotspotCount++;
			}
		}

		if (hotspotCount) {
			triggerNetworkInterfacesChange();
			// Remove hotspot IPs from the source IP address list for BCRPT
		}
	} else if (
		publicationChanged(
			Object.values(getWifiInterfacesByMacAddress()),
			wifiRadioIdentity.state.rows,
		)
	) {
		notifyWifiRadioPublication();
	}
	if (signal.aborted) return;
	logger.debug("Wifi interfaces refreshed", {
		count: Object.keys(wifiInterfacesByMacAddress).length,
	});

	/* If some wifi adapters were marked unavailable, recheck periodically
     This might happen when the system has just booted up and the adapter
     typically becomes available within 30 seconds.
     Uses a timeout to avoid polling nmcli forever */
	if (unavailableDevices) {
		if (unavailableDeviceRetryExpiry === 0) {
			scheduleWifiDiscoveryRetry();
			logger.warn(
				"One or more Wifi interfaces are unavailable. Will retry periodically for the next 5 minutes",
			);
		} else if (getms() < unavailableDeviceRetryExpiry) {
			scheduleWifiDiscoveryRetry();
			logger.warn(
				"One or more Wifi interfaces are still unavailable. Retrying in 3 seconds...",
			);
		}
	} else {
		unavailableDeviceRetryExpiry = 0;
	}

	for (const key of Object.keys(getWifiInterfacesByMacAddress()))
		clearWifiAdapterReconcile(wifiAdapterLockKey(key), "discovery");
	for (const row of activeBefore)
		if (!isApMode(row) && !isConcurrentHotspot(row))
			observeWifiHotspotLoss(row);
	queueMicrotask(() => {
		void notifyWifiAdapterModeDiscovery();
	});
	wifiDeviceRefreshCompleted = classificationComplete;
	if (topologyGeneration !== getNetifTopologyGeneration())
		scheduleWifiUpdate(0);
	triggerNetworkInterfacesChange();
	return statusChange;
}
