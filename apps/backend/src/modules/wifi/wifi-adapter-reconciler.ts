// allow: SIZE_OK - one logical-owner state machine keeps policy and recovery decisions together; inputs and executors are separate.
import type {
	WifiModeReconcileRequest,
	WifiPolicyObservation,
	WifiRestoreEdge,
	WifiRestoreRequest,
} from "./wifi-adapter-reconcile-types.ts";

export type {
	WifiModeReconcileRequest,
	WifiPolicyObservation,
	WifiRestoreCycle,
	WifiRestoreEdge,
	WifiRestoreRequest,
} from "./wifi-adapter-reconcile-types.ts";

import type { SetWifiAdapterModeOutput } from "@ceraui/rpc/schemas";
import { logger } from "../../helpers/logger.ts";
import { getms } from "../../helpers/time.ts";
import {
	nmConnGetFields,
	nmcliParseSep,
	nmDevices,
} from "../network/network-manager.ts";
import { profileWritePermit } from "../network/profile-write-permit.ts";
import { markBootDegraded } from "../system/readiness.ts";
import { getHotspotCredentialOwners } from "./hotspot-credentials.ts";
import {
	wifiAdapterLockKey,
	withWifiAdapterLock,
} from "./wifi-adapter-lock.ts";
import { observedWifiAdapterMode } from "./wifi-adapter-mode.ts";
import {
	getWifiAdapterModeDiscoveryRevision,
	wifiHotspotLossVersion,
} from "./wifi-adapter-mode-events.ts";
import {
	beginWifiAdapterOwnerObservation,
	resolveWifiAdapterOwner,
} from "./wifi-adapter-owner.ts";
import {
	clearWifiAdapterReconcile,
	hasDeferredWifiStationIntent,
	rearmWifiAdapterReconcile,
	reconcileWifiAdapterTeardownLocked,
	retryDeferredWifiStationIntent,
	retryWifiAdapterReconcile,
	type WifiPendingTeardownResult,
} from "./wifi-adapter-reconcile-retry.ts";
import { concurrentApIfname } from "./wifi-concurrent-interface.ts";
import type {
	HotspotStopDeps,
	HotspotStopResult,
} from "./wifi-hotspot-config.ts";
import { runHotspotProfileOperation } from "./wifi-hotspot-profile-operation.ts";
import { applyHotspotProfilePolicy } from "./wifi-hotspot-profile-policy.ts";
import { teardownHotspotLocked } from "./wifi-hotspot-teardown.ts";
import {
	canHotspot,
	type HotspotActivationDeps,
	isHotspotActive,
	type WifiInterfaceWithHotspot,
} from "./wifi-hotspot-types.ts";
import {
	isWifiModeTargetPending,
	type WifiInterface,
} from "./wifi-interfaces.ts";
import {
	bindingForRow,
	verifiedWifiPortKey,
	wifiOperationChanged,
	type wifiOperationGuard,
} from "./wifi-operation-binding.ts";

export { retryWifiAdapterReconcile } from "./wifi-adapter-reconcile-retry.ts";

import { wifiRescan } from "./wifi-connections.ts";
import {
	normalizeMacAddress,
	wifiAdapterKeyMac,
	wifiAdapterKeyPort,
} from "./wifi-permanent-mac.ts";
import {
	radioInventoryFor,
	sameRadioLifetime,
	wifiRadioIdentity,
} from "./wifi-radio-identity.ts";

const MAX_RESTORE_ATTEMPTS = 3;

/**
 * The caller holds the logical owner's lock. Every owned profile participates
 * in the pass; health clears only after the entire owner has converged.
 */
export async function reconcileWifiAdapterLocked(
	owner: string,
	observation: WifiPolicyObservation = {
		identities: wifiRadioIdentity.state.rows,
		active: new Map(),
	},
	teardown?: WifiPendingTeardownResult,
): Promise<boolean> {
	if (!normalizeMacAddress(owner.split("@")[0])) return true;
	retryDeferredWifiStationIntent(owner);
	if (!(teardown ?? (await reconcileWifiAdapterTeardownLocked(owner))).complete)
		return false;
	const applied = await applyHotspotProfilePolicy(
		owner,
		hasDeferredWifiStationIntent(owner)
			? { ...observation, station: true }
			: observation,
	);
	if (!applied.success)
		return retryWifiAdapterReconcile(owner, undefined, "discovery");
	const failure = applied.result;
	if (failure) return retryWifiAdapterReconcile(owner, failure);
	clearWifiAdapterReconcile(owner, "autoconnect");
	return true;
}

/** Discovery, identity retries and boot all enter through this owner pass. */
export async function reconcileWifiAdapterPolicies(
	observation: WifiPolicyObservation,
): Promise<boolean> {
	beginWifiAdapterOwnerObservation();
	const pass = {
		...observation,
		readInventory:
			observation.readInventory ?? radioInventoryFor(observation.identities),
	};
	for (const owner of getHotspotCredentialOwners()) {
		const result = await withWifiAdapterLock(wifiAdapterLockKey(owner), () =>
			reconcileWifiAdapterLocked(owner, pass),
		);
		if (!result.success)
			return retryWifiAdapterReconcile(owner, undefined, "discovery");
		if (!result.result) return false;
	}
	return true;
}

export async function reconcileWifiAdapterProfileLocked(
	owner: string,
	profile: {
		readonly uuid: string;
		readonly fields: Record<string, string>;
		readonly write: HotspotActivationDeps["nmConnSetFields"];
	},
): Promise<boolean> {
	if (!(await profile.write(profile.uuid, profile.fields)))
		return retryWifiAdapterReconcile(
			wifiAdapterLockKey(owner),
			`could not apply ${profile.uuid} policy`,
		);
	return true;
}

/** The live AP's owner can differ from either side of a same-address handoff. */
export function wifiStopTarget(
	registryKey: string,
	row: WifiInterfaceWithHotspot,
) {
	const active =
		row.concurrentHotspot?.activeConn ??
		(row.activeMode === "ap" ? row.activeConn : undefined);
	const owners = active ? getHotspotCredentialOwners(active) : [];
	const liveOwner = owners.length === 1 ? owners[0] : undefined;
	const mac = wifiAdapterKeyMac(registryKey);
	const provenOwner =
		liveOwner && mac && mac === wifiAdapterKeyMac(liveOwner)
			? liveOwner
			: undefined;
	return {
		owner: provenOwner ?? resolveWifiAdapterOwner(registryKey, row),
		conn: active ?? row.hotspot.conn,
		port: verifiedWifiPortKey(bindingForRow(registryKey, row)),
	};
}

export async function reconcileWifiAdapterStopLocked(
	registryKey: string,
	row: WifiInterfaceWithHotspot,
	deps: HotspotStopDeps,
	operation?: ReturnType<typeof wifiOperationGuard>,
): Promise<HotspotStopResult> {
	if (operation && (!(await operation.check()) || !operation.current()))
		return wifiOperationChanged;
	const { owner, conn } = wifiStopTarget(registryKey, row);
	const activating = row.hotspot.transition === "activating";
	const virtual = row.concurrentHotspot;
	const targetIfname =
		virtual && (virtual.activeConn === conn || activating)
			? virtual.ifname
			: row.ifname;
	const returningPort =
		normalizeMacAddress(registryKey) && wifiAdapterKeyPort(owner);
	const live = Boolean(
		row.concurrentHotspot?.activeConn ||
			row.activeMode === "ap" ||
			isHotspotActive(row),
	);
	// Without an observed live choice, let an exact pending cleanup settle its
	// own attempt first. It must not veto Down of a different live AP.
	const cleanup = live
		? undefined
		: await reconcileWifiAdapterTeardownLocked(owner);
	const owners = conn ? getHotspotCredentialOwners(conn) : [];
	if (
		wifiAdapterKeyMac(registryKey) &&
		!returningPort &&
		row.degradedReason !== "permanent-mac-unresolved" &&
		(isHotspotActive(row) || row.hotspot.transition === "activating") &&
		conn &&
		(owners.includes(owner) ||
			(!wifiAdapterKeyPort(registryKey) && owners.length === 0)) &&
		!(
			await runHotspotProfileOperation({
				uuid: conn,
				kind: "modify",
				selected: true,
				fields: { "connection.autoconnect": "no" },
				run: async (fields) =>
					(!operation || ((await operation.check()) && operation.current())) &&
					deps.nmConnSetFields(conn, fields),
			})
		).success &&
		!operation?.changed
	)
		retryWifiAdapterReconcile(owner, `could not disable ${conn}`);
	if (operation?.changed) return wifiOperationChanged;
	const result = await teardownHotspotLocked(registryKey, row, deps, conn, {
		operation,
		pendingCleanup: cleanup?.stopped === false,
		targetIfname,
	});
	// A failed Down must not commit deferred Station before the caller undoes it.
	if (!result.success) return result;
	if (operation && (!(await operation.check()) || !operation.current()))
		return result;
	const reconciled = cleanup?.complete
		? cleanup
		: await reconcileWifiAdapterTeardownLocked(owner);
	if (!live && !reconciled.stopped)
		return { success: false, error: "deactivation-failed" };
	// The sole row can stop an observed independent port profile, but policy
	// writes for the port stay with the discovery reconciliation pass.
	if (returningPort) {
		retryDeferredWifiStationIntent(owner);
		clearWifiAdapterReconcile(owner, "restore");
		return result;
	}
	await reconcileWifiAdapterLocked(
		owner,
		{
			identities: wifiRadioIdentity.state.rows,
			active: new Map(),
			station: true,
			write: operation
				? async (uuid, fields, permit) =>
						(await operation.check()) &&
						operation.current() &&
						permit?.current?.() !== false &&
						deps.nmConnSetFields(
							uuid,
							fields,
							permit &&
								profileWritePermit(async () =>
									(await permit()) && (await operation.check())
										? () => operation.current() && permit.current?.() !== false
										: false,
								),
						)
				: deps.nmConnSetFields,
		},
		reconciled,
	);
	clearWifiAdapterReconcile(owner, "restore");
	return result;
}

/** Physical recovery episodes share boot confirmation and the same owner retry state. */
export async function reconcileWifiAdapterRestoreLocked(
	owner: string,
	request: WifiRestoreRequest,
): Promise<void> {
	const { row, desired, signature, cycle } = request;
	if (cycle?.stopped()) return;
	if (
		hasDeferredWifiStationIntent(owner) ||
		desired === "station" ||
		(desired === undefined && row.degradedReason !== "permanent-mac-unresolved")
	) {
		cycle?.edges.delete(owner);
		clearWifiAdapterReconcile(owner, "restore");
		return;
	}
	const previous = cycle?.edges.get(owner);
	const identity = wifiRadioIdentity.state.rows.get(row.ifname);
	const observedLifetime =
		identity?.row === row ? identity.lifetime : undefined;
	const lifetime = observedLifetime ?? previous?.lifetime;
	const loss = wifiHotspotLossVersion(row);
	const active = observedWifiAdapterMode(row) !== "station";
	const lost =
		previous !== undefined &&
		((previous.row === row ? loss > previous.loss : loss > 0) ||
			(previous.completed && !active));
	const replaced =
		previous?.lifetime !== undefined &&
		observedLifetime !== undefined &&
		!sameRadioLifetime(previous.lifetime, observedLifetime);
	const newEpisode =
		previous !== undefined &&
		(previous.desired !== desired || lost || replaced);
	const recovering =
		newEpisode || (previous?.recovering ?? false) || (!previous && loss > 0);
	const edge: WifiRestoreEdge = {
		row,
		desired,
		signature,
		completed: false,
		attempts: newEpisode ? 0 : (previous?.attempts ?? 0),
		discovery: getWifiAdapterModeDiscoveryRevision(),
		loss,
		lifetime,
		recovering,
		...(!newEpisode && previous?.attempt ? { attempt: previous.attempt } : {}),
		...(!newEpisode && previous?.retryAfter !== undefined
			? { retryAfter: previous.retryAfter }
			: {}),
	};
	if (active) {
		cycle?.edges.set(owner, {
			...edge,
			completed: true,
			attempts: 0,
			recovering: false,
		});
		clearWifiAdapterReconcile(owner, "restore");
		return;
	}
	if (newEpisode) rearmWifiAdapterReconcile(owner);
	if (
		row.hotspot.transition ||
		row.removed ||
		(row.degradedReason && row.degradedReason !== "permanent-mac-unresolved") ||
		identity?.degradedReason === "unavailable"
	) {
		if (recovering) {
			cycle?.edges.set(owner, { ...edge, signature: "" });
			retryWifiAdapterReconcile(owner, undefined, "restore");
		}
		return;
	}
	if (edge.retryAfter !== undefined && getms() < edge.retryAfter) return;
	if (edge.attempts >= MAX_RESTORE_ATTEMPTS) {
		markBootDegraded(`wifi-hotspot-restore:${owner}`);
		return;
	}
	const same =
		previous?.signature === signature && previous.desired === desired;
	if (
		same &&
		!newEpisode &&
		(previous.discovery === edge.discovery || previous.attempts === 0)
	) {
		if (recovering && previous.discovery !== edge.discovery)
			retryWifiAdapterReconcile(owner, undefined, "restore");
		return;
	}
	const attempted = {
		...edge,
		attempts: edge.attempts + 1,
		attempt: {},
		recovering: true,
	};
	cycle?.edges.set(owner, attempted);
	const settle = (confirmed: boolean): void => {
		if (cycle?.stopped()) return;
		const current = cycle ? cycle.edges.get(owner) : attempted;
		if (
			!current ||
			current.attempt !== attempted.attempt ||
			(request.isCurrent && !request.isCurrent())
		)
			return;
		const completed = confirmed && observedWifiAdapterMode(row) !== "station";
		cycle?.edges.set(owner, {
			...current,
			completed,
			attempts: completed ? 0 : current.attempts,
			recovering: !completed,
		});
		if (completed) clearWifiAdapterReconcile(owner, "restore");
		else if (current.attempts >= MAX_RESTORE_ATTEMPTS)
			markBootDegraded(`wifi-hotspot-restore:${owner}`);
		else retryWifiAdapterReconcile(owner, undefined, "restore");
	};
	let accepted = false;
	try {
		const result = await request.activate(settle, {
			attempt: attempted.attempts,
			maxAttempts: MAX_RESTORE_ATTEMPTS,
		});
		if (cycle?.stopped()) return;
		if (result === undefined) {
			cycle?.edges.set(owner, edge);
			if (recovering) retryWifiAdapterReconcile(owner, undefined, "restore");
			return;
		}
		if (!result.success && result.error === "DEVICE_BUSY") {
			cycle?.edges.set(owner, { ...edge, signature: "", recovering: true });
			retryWifiAdapterReconcile(owner, undefined, "restore");
			return;
		}
		accepted = result.success;
		if (result.success && observedWifiAdapterMode(row) === "station") {
			cycle?.edges.set(owner, { ...attempted, retryAfter: getms() + 3000 });
			retryWifiAdapterReconcile(owner, undefined, "restore");
			return;
		}
	} catch (error: unknown) {
		logger.error(
			`wifi mode restore failed for ${owner}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	settle(accepted);
}

async function readWifiModeRoster(names: readonly (string | undefined)[]) {
	const roster = await nmDevices("device,type,state,con-uuid");
	if (!roster) return undefined;
	const selected = [];
	for (const line of roster) {
		if (!line) continue;
		const fields = nmcliParseSep(line);
		const [name, type, state, uuid] = fields;
		if (name && !names.includes(name)) continue;
		if (fields.length !== 4 || !name || !type || !state || uuid === undefined)
			return undefined;
		selected.push({ name, type, state, uuid });
	}
	return selected;
}

/** Prove the selected radio needs no teardown before a preference-only write. */
export async function observesWifiStationWithoutAp(
	row: WifiInterface,
): Promise<boolean> {
	const ifname = row.ifname;
	const virtualIfname = row.concurrentHotspot?.ifname;
	const settled = () =>
		row.ifname === ifname &&
		row.concurrentHotspot?.ifname === virtualIfname &&
		!row.removed &&
		!row.degradedReason &&
		!row.virtualModeUnresolved &&
		!isWifiModeTargetPending(row) &&
		observedWifiAdapterMode(row) === "station" &&
		row.activeMode !== "ap" &&
		!row.concurrentHotspot?.activeConn &&
		!(canHotspot(row) && row.hotspot.transition);
	if (!settled()) return false;

	const readParent = async () => {
		const roster = await readWifiModeRoster([
			ifname,
			concurrentApIfname(ifname),
			virtualIfname,
		]);
		if (!roster) return undefined;
		let parent: (typeof roster)[number] | undefined;
		const seen = new Set<string>();
		for (const entry of roster) {
			const { name, type, state, uuid } = entry;
			if (type !== "wifi" || seen.has(name)) return undefined;
			seen.add(name);
			const disconnected = state === "disconnected" && (!uuid || uuid === "--");
			if (name === ifname) {
				if (!(disconnected || (state === "connected" && uuid && uuid !== "--")))
					return undefined;
				parent = entry;
			} else if (!disconnected) return undefined;
		}
		return parent;
	};
	const parent = await readParent();
	if (!parent || !settled()) return false;
	if (parent.state === "disconnected") return true;
	const { uuid } = parent;
	if (
		!uuid ||
		(canHotspot(row) && row.hotspot.conn === uuid) ||
		(
			await nmConnGetFields(uuid, ["802-11-wireless.mode"], undefined, false)
		)?.[0] !== "infrastructure"
	)
		return false;
	const final = await readParent();
	return settled() && final?.state === "connected" && final.uuid === uuid;
}

/** Explicit mode callers record intent, then request convergence under its owner lock. */
export async function reconcileWifiAdapterModeLocked(
	owner: string,
	request: WifiModeReconcileRequest,
): Promise<SetWifiAdapterModeOutput> {
	const { row, target, publish } = request;
	// A returning sole row can see the live virtual leg without adopting its
	// port-owned profile. Station still owes that AP a Down.
	const current = row.concurrentHotspot?.activeConn
		? "hybrid"
		: observedWifiAdapterMode(row);
	const activating = canHotspot(row) && row.hotspot.transition === "activating";
	// Cached Station is not proof that the selected radio is still idle.
	if (
		current === "station" &&
		target === "station" &&
		!activating &&
		canHotspot(row)
	) {
		const leg = row.concurrentHotspot?.ifname ?? concurrentApIfname(row.ifname);
		const roster = await readWifiModeRoster([row.ifname, leg]);
		let selectedAp = false;
		let uncertain = roster === undefined;
		for (const { type, state, uuid } of roster ?? []) {
			if (type !== "wifi") continue;
			if (!uuid || uuid === "--") {
				if (state.startsWith("connected") || state.startsWith("connecting"))
					uncertain = true;
				continue;
			}
			if (uuid === row.hotspot.conn) selectedAp = true;
			else {
				const mode = (
					await nmConnGetFields(uuid, ["802-11-wireless.mode"])
				)?.[0];
				if (mode !== "infrastructure" && mode !== "adhoc" && mode !== "mesh")
					uncertain = true;
			}
		}
		if (uncertain) {
			void wifiRescan();
			const failure = { success: false, error: "deactivation-failed" } as const;
			publish(row.id, failure);
			return failure;
		}
		if (!selectedAp) {
			if (
				!(await reconcileWifiAdapterLocked(owner, {
					identities: wifiRadioIdentity.state.rows,
					active: new Map(),
					station: true,
				}))
			) {
				const failure = {
					success: false,
					error: "deactivation-failed",
				} as const;
				publish(row.id, failure);
				return failure;
			}
			publish(row.id, { success: true, mode: target });
			return { success: true, applied: target };
		}
	} else if (current === target && (target !== "station" || !activating)) {
		publish(row.id, { success: true, mode: target });
		return { success: true, applied: target };
	}
	request.publishPending();
	if (current !== "station" || target === "station") {
		const stopped = await request.stop(target === "station");
		if (!stopped.success) {
			if (target !== "station") publish(row.id, stopped);
			return stopped;
		}
		if (target === "station") return { success: true, applied: target };
	}
	const started = await request.start();
	return started.success
		? { success: true, accepted: true, applied: target }
		: started;
}
