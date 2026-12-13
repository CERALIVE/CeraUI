import { resolveModemPhysicalIdentity } from "../../modems/physical-identity-source.ts";
import {
	getRegisteredHybridBinding,
	getWifiInterfaceByIfname,
} from "../../wifi/wifi-connections.ts";
import {
	isConcurrentApIfname,
	isSupportedWifiIfname,
	isToolCreatedWifiIfname,
} from "../../wifi/wifi-interface-creation.ts";
import { wifiZonesReady } from "../../wifi/wifi-interfaces.ts";
import { wifiRadioIdentity } from "../../wifi/wifi-radio-identity.ts";
import { isSharedLanPort } from "../ethernet-role.ts";
import { captureInterface, type InterfaceCheck } from "../interface-effect.ts";
import {
	getNetworkInterfaces,
	hasNetifSnapshot,
	isBondCandidate,
	NETIF_ERR_DUPIPV4,
	NETIF_ERR_HOTSPOT,
	NETIF_ERR_SHAREDLAN,
	type NetworkInterface,
} from "../network-interfaces.ts";
import {
	identityDeadlineExpired,
	usbNetScanCovers,
} from "../router-cellular-scan.ts";
import type { UplinkHealthRecord } from "../uplink-health/model.ts";
import { getUplinksMessage } from "../uplink-health/state.ts";
import type { PreparedSteeringState, UplinkRoutePlan } from "./applier.ts";
import {
	type ClientZone,
	SteeringUnavailableError,
	type SteeringUplink,
} from "./contracts.ts";
import { planUplinkRoute, type UplinkRouteCandidate } from "./route-manager.ts";
import { stableUplinkMark } from "./ruleset.ts";
import { cidrsOverlap, subnetCidr } from "./subnet.ts";

type NetworkSnapshot = Record<string, NetworkInterface | undefined>;

export interface SteeringStateBuilderDeps {
	readonly netifReady: () => boolean;
	readonly zonesReady: () => boolean;
	readonly identityCovered: (ifname: string) => boolean;
	readonly identityDeadlineExpired: (ifname: string) => boolean;
	readonly interfaces: () => NetworkSnapshot;
	readonly health: () => readonly UplinkHealthRecord[];
	/** A registered radio without coherent physical proof returns null. */
	readonly wifiIdentity: (ifname: string) => string | null | undefined;
	readonly physicalIdentity: (ifname: string) => string;
	readonly markForIdentity: (identity: string) => number;
	readonly isBondCandidate: (
		ifname: string,
		entry: NetworkInterface,
	) => boolean;
	readonly isClientZone: (ifname: string, entry: NetworkInterface) => boolean;
	readonly planRoute: (
		candidate: UplinkRouteCandidate,
	) => Promise<UplinkRoutePlan>;
}

const defaultDeps: SteeringStateBuilderDeps = {
	netifReady: hasNetifSnapshot,
	zonesReady: wifiZonesReady,
	identityCovered: usbNetScanCovers,
	identityDeadlineExpired,
	interfaces: getNetworkInterfaces,
	health: getUplinksMessage,
	wifiIdentity: wifiIdentity,
	physicalIdentity: (ifname) =>
		resolveModemPhysicalIdentity(ifname).identityKey,
	markForIdentity: stableUplinkMark,
	isBondCandidate,
	isClientZone: (ifname, entry) =>
		isConcurrentApIfname(ifname)
			? getRegisteredHybridBinding(ifname) !== undefined
			: isSharedLanPort(ifname) ||
				(entry.error & (NETIF_ERR_HOTSPOT | NETIF_ERR_SHAREDLAN)) !== 0,
	planRoute: (candidate) => planUplinkRoute(candidate),
};

export interface SteeringReadinessContext {
	readonly hasAppliedState?: boolean;
	readonly zonesReadyBypass?: boolean;
}

interface ShaperReadinessContext extends SteeringReadinessContext {
	readonly shaping: {
		readonly knownCollision: boolean;
		readonly retainFallback: boolean;
	};
}

export interface PendingSteeringState {
	readonly pending: true;
	readonly netifReady: boolean;
	readonly reason: "netif" | "zones" | "identity" | "replaced";
}

export type DesiredSteeringState = PreparedSteeringState | PendingSteeringState;

export interface CollisionShapingInputs {
	readonly zones: readonly ClientZone[];
	readonly ifnames: readonly string[];
	readonly current: InterfaceCheck;
}

export class SteeringMarkCollisionError extends SteeringUnavailableError {
	constructor(
		detail: string,
		readonly shapingInputs: () => CollisionShapingInputs,
	) {
		super("mark_collision", detail);
	}
}

const stateNetdevs = new WeakMap<PreparedSteeringState, () => boolean>();
const routeChecks = new WeakMap<
	PreparedSteeringState,
	ReadonlyMap<string, SteeringRouteChecks>
>();

/** One planned name's checks: with its plan authority, and its kernel netdev alone. */
export interface SteeringRouteChecks {
	readonly current: InterfaceCheck;
	readonly netdev: InterfaceCheck;
}

/** Whether every zone and uplink a built state names is still the netdev it was read from. */
export function isDesiredSteeringStateCurrent(
	state: PreparedSteeringState,
): boolean {
	return stateNetdevs.get(state)?.() ?? true;
}

/** The checks for one name a built state planned; other names do not veto it. */
export function steeringRouteChecks(
	state: PreparedSteeringState,
	ifname: string,
): SteeringRouteChecks | undefined {
	return routeChecks.get(state)?.get(ifname);
}

export function readDesiredSteeringState(
	deps?: SteeringStateBuilderDeps,
	context?: SteeringReadinessContext,
): Promise<DesiredSteeringState>;
export function readDesiredSteeringState(
	deps: SteeringStateBuilderDeps | undefined,
	context: ShaperReadinessContext,
): Promise<DesiredSteeringState | CollisionShapingInputs>;
export async function readDesiredSteeringState(
	deps: SteeringStateBuilderDeps = defaultDeps,
	context: SteeringReadinessContext | ShaperReadinessContext = {},
): Promise<DesiredSteeringState | CollisionShapingInputs> {
	const shaping = "shaping" in context ? context.shaping : undefined;
	if (!deps.netifReady())
		return { pending: true, netifReady: false, reason: "netif" };
	if (!context.zonesReadyBypass && !deps.zonesReady())
		return { pending: true, netifReady: true, reason: "zones" };
	const interfaces = deps.interfaces();
	const zones = collectClientZones(interfaces, deps);
	if (zones.length === 0) {
		if (shaping?.retainFallback)
			return {
				zones,
				ifnames: [],
				current: () => collectClientZones(deps.interfaces(), deps).length === 0,
			};
		return { clientZones: [], uplinks: [], routes: [] };
	}
	assertClientZonesDisjoint(zones);
	const health = new Map(deps.health().map((record) => [record.iface, record]));
	const { candidates, identityPending, wifiIdentityPending } =
		collectUplinkCandidates(
			interfaces,
			zones,
			health,
			deps,
			shaping?.knownCollision === true || shaping?.retainFallback === true,
		);
	const identityHeld =
		wifiIdentityPending || (!context.hasAppliedState && identityPending);
	const collision =
		!identityHeld || shaping?.knownCollision
			? describeMarkCollision(candidates)
			: undefined;
	// The shaper's recheck may confirm a clash, but never plans routes.
	if (
		(identityHeld || shaping?.knownCollision) &&
		collision === undefined &&
		!shaping?.retainFallback
	)
		return { pending: true, netifReady: true, reason: "identity" };
	assertNoOverlap(zones, candidates);
	if (collision !== undefined)
		throw new SteeringMarkCollisionError(collision, () =>
			collisionShapingInputs(interfaces, zones, deps),
		);
	// An inherited classifier needs the current client/uplink snapshot, not a
	// route plan: a route wait must not keep stale forwarding matches in it.
	if (shaping?.retainFallback)
		return collisionShapingInputs(interfaces, zones, deps);
	const netdevs = [
		...zones.map(({ ifname }) => ({ ifname, wifiIdentity: undefined })),
		...candidates.map(({ uplink, wifiIdentity }) => ({
			ifname: uplink.ifname,
			wifiIdentity,
		})),
	].map(({ ifname, wifiIdentity }) => {
		const ip = interfaces[ifname]?.ip;
		const netmask = interfaces[ifname]?.netmask;
		const zone = zones.some((candidate) => candidate.ifname === ifname);
		const netdev = captureInterface(ifname);
		const authorized = () => {
			const live = deps.interfaces()[ifname];
			return (
				live !== undefined &&
				live.ip === ip &&
				live.netmask === netmask &&
				(zone
					? deps.isClientZone(ifname, live) &&
						!deps.isBondCandidate(ifname, live)
					: !deps.isClientZone(ifname, live) &&
						isSupportedUplink(ifname) &&
						(wifiIdentity === undefined ||
							deps.wifiIdentity(ifname) === wifiIdentity) &&
						(live.error & ~NETIF_ERR_DUPIPV4) === 0)
			);
		};
		return { ifname, netdev, current: () => authorized() && netdev() };
	});
	const current = () => netdevs.every((netdev) => netdev.current());
	const replaced: PendingSteeringState = {
		pending: true,
		netifReady: true,
		reason: "replaced",
	};
	const routes: UplinkRoutePlan[] = [];
	for (const candidate of candidates) {
		routes.push(
			await deps.planRoute({
				identity: candidate.uplink.identity,
				ifname: candidate.uplink.ifname,
				sourceAddress: candidate.sourceAddress,
				sourceAddressUnique: candidate.sourceAddressUnique,
				mark: candidate.uplink.mark,
			}),
		);
		// Only a planned zone or uplink can invalidate the plan: health and other
		// names mark the coordinator dirty instead, so this plan applies first.
		if (!samePlannedInputs(zones, candidates, deps.interfaces(), health, deps))
			return replaced;
	}
	if (!current()) return replaced;
	const state: PreparedSteeringState = {
		clientZones: zones,
		uplinks: candidates.map((candidate) => candidate.uplink),
		routes,
	};
	stateNetdevs.set(state, current);
	routeChecks.set(
		state,
		new Map(netdevs.map(({ ifname, ...checks }) => [ifname, checks])),
	);
	return state;
}

function samePlannedInputs(
	zones: readonly ClientZone[],
	candidates: readonly UplinkCandidate[],
	live: NetworkSnapshot,
	health: ReadonlyMap<string, UplinkHealthRecord>,
	deps: SteeringStateBuilderDeps,
): boolean {
	const liveZones = collectClientZones(live, deps);
	if (
		!zones.every((zone) =>
			liveZones.some(
				(other) =>
					other.ifname === zone.ifname && other.ipv4Cidr === zone.ipv4Cidr,
			),
		)
	)
		return false;
	const planned = Object.fromEntries(
		candidates.map(({ uplink }) => [uplink.ifname, live[uplink.ifname]]),
	);
	const liveUplinks = collectUplinkCandidates(planned, liveZones, health, deps);
	return (
		!liveUplinks.wifiIdentityPending &&
		candidates.every((candidate) => {
			const other = liveUplinks.candidates.find(
				({ uplink }) => uplink.ifname === candidate.uplink.ifname,
			);
			return (
				other !== undefined &&
				other.uplink.identity === candidate.uplink.identity &&
				other.uplink.mark === candidate.uplink.mark &&
				other.wifiIdentity === candidate.wifiIdentity &&
				other.sourceAddress === candidate.sourceAddress &&
				other.subnet === candidate.subnet
			);
		})
	);
}

function collectClientZones(
	interfaces: NetworkSnapshot,
	deps: SteeringStateBuilderDeps,
): ClientZone[] {
	const zones: ClientZone[] = [];
	for (const [ifname, entry] of Object.entries(interfaces)) {
		if (!entry?.ip || !entry.netmask || !deps.isClientZone(ifname, entry))
			continue;
		if (deps.isBondCandidate(ifname, entry)) {
			throw new SteeringUnavailableError(
				"bond_candidate_client_zone",
				`${ifname} is both a client zone and a bond candidate`,
			);
		}
		zones.push({ ifname, ipv4Cidr: subnetCidr(entry.ip, entry.netmask) });
	}
	return zones.sort((a, b) => a.ifname.localeCompare(b.ifname));
}

interface UplinkCandidate {
	readonly uplink: SteeringUplink;
	readonly wifiIdentity: string | undefined;
	readonly sourceAddress: string;
	readonly sourceAddressUnique: boolean;
	readonly subnet: string;
}

function collectUplinkCandidates(
	interfaces: NetworkSnapshot,
	zones: readonly ClientZone[],
	health: ReadonlyMap<string, UplinkHealthRecord>,
	deps: SteeringStateBuilderDeps,
	scanPastUnresolvedWifi = false,
) {
	let identityPending = false;
	let wifiIdentityPending = false;
	const zoneIfaces = new Set(zones.map((zone) => zone.ifname));
	const sourceAddressCounts = new Map<string, number>();
	for (const entry of Object.values(interfaces)) {
		if (!entry?.ip) continue;
		sourceAddressCounts.set(
			entry.ip,
			(sourceAddressCounts.get(entry.ip) ?? 0) + 1,
		);
	}
	const candidates: UplinkCandidate[] = [];
	for (const [ifname, entry] of Object.entries(interfaces)) {
		if (!entry?.ip || !entry.netmask || zoneIfaces.has(ifname)) continue;
		if (!isSupportedUplink(ifname)) continue;
		if ((entry.error & ~NETIF_ERR_DUPIPV4) !== 0) continue;
		const record = health.get(ifname);
		if (record?.state === "down") continue;
		const wifiId = deps.wifiIdentity(ifname);
		if (wifiId === null) {
			wifiIdentityPending = true;
			if (!scanPastUnresolvedWifi) break;
			continue;
		}
		if (isSupportedWifiIfname(ifname) && wifiId === undefined) continue;
		if (
			wifiId === undefined &&
			!deps.identityCovered(ifname) &&
			!deps.identityDeadlineExpired(ifname)
		) {
			identityPending = true;
			continue;
		}
		const identity = wifiId ?? deps.physicalIdentity(ifname);
		const weight = record?.weight ?? 100;
		candidates.push({
			uplink: {
				identity,
				ifname,
				mark: deps.markForIdentity(identity),
				selectable: weight > 0,
				weight,
			},
			wifiIdentity: wifiId,
			sourceAddress: entry.ip,
			sourceAddressUnique: sourceAddressCounts.get(entry.ip) === 1,
			subnet: subnetCidr(entry.ip, entry.netmask),
		});
	}
	return {
		candidates: candidates.sort((a, b) =>
			a.uplink.ifname.localeCompare(b.uplink.ifname),
		),
		identityPending,
		wifiIdentityPending,
	};
}

function assertNoOverlap(
	zones: readonly ClientZone[],
	uplinks: readonly UplinkCandidate[],
): void {
	for (const zone of zones) {
		for (const uplink of uplinks) {
			if (!cidrsOverlap(zone.ipv4Cidr, uplink.subnet)) continue;
			throw new SteeringUnavailableError(
				"overlapping_subnet",
				`${zone.ifname} ${zone.ipv4Cidr} overlaps ${uplink.uplink.ifname} ${uplink.subnet}`,
			);
		}
	}
}

function assertClientZonesDisjoint(zones: readonly ClientZone[]): void {
	for (const [index, zone] of zones.entries()) {
		for (const other of zones.slice(index + 1)) {
			if (!cidrsOverlap(zone.ipv4Cidr, other.ipv4Cidr)) continue;
			throw new SteeringUnavailableError(
				"overlapping_subnet",
				`${zone.ifname} ${zone.ipv4Cidr} overlaps ${other.ifname} ${other.ipv4Cidr}`,
			);
		}
	}
}

function describeMarkCollision(
	candidates: readonly UplinkCandidate[],
): string | undefined {
	const owners = new Map<number, string>();
	for (const candidate of candidates) {
		const prior = owners.get(candidate.uplink.mark);
		if (prior !== undefined) {
			return `${prior} and ${candidate.uplink.ifname} resolve to one steering mark`;
		}
		owners.set(candidate.uplink.mark, candidate.uplink.ifname);
	}
	return undefined;
}

function collisionShapingInputs(
	interfaces: NetworkSnapshot,
	zones: readonly ClientZone[],
	deps: SteeringStateBuilderDeps,
): CollisionShapingInputs {
	// A rejected steer keeps the old kernel plan, or uses the default route.
	// Health may exclude an interface from a new plan while it is still egress.
	const ifnames = Object.keys(interfaces)
		.filter((ifname) => {
			const entry = interfaces[ifname];
			return (
				entry?.ip &&
				isSupportedUplink(ifname) &&
				!deps.isClientZone(ifname, entry)
			);
		})
		.sort((a, b) => a.localeCompare(b));
	const checks = [...zones.map(({ ifname }) => ifname), ...ifnames].map(
		(ifname) => {
			const before = interfaces[ifname];
			const zone = zones.some((entry) => entry.ifname === ifname);
			return captureInterface(ifname, () => {
				const live = deps.interfaces()[ifname];
				return (
					live !== undefined &&
					before !== undefined &&
					live.ip === before.ip &&
					live.netmask === before.netmask &&
					deps.isClientZone(ifname, live) === zone &&
					(!zone || !deps.isBondCandidate(ifname, live))
				);
			});
		},
	);
	return { zones, ifnames, current: () => checks.every((check) => check()) };
}

function wifiIdentity(ifname: string): string | null | undefined {
	const entry = getWifiInterfaceByIfname(ifname);
	if (!entry) return undefined;
	const identity = wifiRadioIdentity.state.rows.get(ifname);
	return identity?.row === entry && identity.lifetime && identity.permanentMac
		? `wifi-mac:${identity.permanentMac}`
		: null;
}

function isSupportedUplink(ifname: string): boolean {
	if (isConcurrentApIfname(ifname) || isToolCreatedWifiIfname(ifname))
		return false;
	return isSupportedWifiIfname(ifname) || /^(?:ww|ppp|usb|eth|en)/.test(ifname);
}
