import { logger } from "../../../helpers/logger.ts";
import { mintLinkId } from "../../modems/physical-identity.ts";
import {
	effectFailure,
	type InterfaceCheck,
	InterfaceReplacedError,
	interfaceEffect,
} from "../interface-effect.ts";
import {
	type ShareRulesetState,
	type SteeringUplink,
	SteeringWithdrawalError,
	type UplinkFlowsResetEvent,
} from "./contracts.ts";
import { UnrolledRouteEffects } from "./route-table-ownership.ts";
import { buildShareRuleset } from "./ruleset.ts";
import {
	isDesiredSteeringStateCurrent,
	steeringRouteChecks,
} from "./state-builder.ts";

export interface UplinkRoutePlan {
	readonly identity: string;
	readonly ifname: string;
	readonly sourceAddress: string;
	readonly mark: number;
	readonly table: string;
	readonly managed: boolean;
	readonly sourceRulePriority?: number;
	readonly defaultRouteArgv?: readonly string[];
}

export interface PreparedSteeringState extends ShareRulesetState {
	readonly routes: readonly UplinkRoutePlan[];
}

export interface RouteProvisioning {
	readonly route: UplinkRoutePlan;
	readonly changed: boolean;
	readonly createdFwmarkRule?: boolean;
	readonly createdSourceRule?: boolean;
	readonly createdTableRoute?: boolean;
	readonly replacedTableRoute?: readonly string[];
	readonly addedTableRoute?: readonly string[];
	readonly removedTableRoutes?: readonly (readonly string[])[];
	readonly removedSourceRules?: readonly UplinkRoutePlan[];
}

export interface UplinkSteeringApplierDeps {
	discoverRoutes(): Promise<readonly UplinkRoutePlan[]>;
	ensureRoute(
		route: UplinkRoutePlan,
		current?: InterfaceCheck,
	): Promise<RouteProvisioning>;
	rollbackRoute(
		provisioning: RouteProvisioning,
		current?: InterfaceCheck,
	): Promise<void>;
	removeRoute(route: UplinkRoutePlan, current?: InterfaceCheck): Promise<void>;
	applyRuleset(
		ruleset: string,
		mode: "activate" | "reload",
		current?: InterfaceCheck,
		restore?: InterfaceCheck,
	): Promise<void>;
	deactivateSharing(): Promise<void>;
	flushConntrack(mark: number): Promise<void>;
	setIpForwarding(enabled: boolean): Promise<void>;
	publishFlowsReset(event: UplinkFlowsResetEvent): void;
}

type RetiringRoute = UplinkRoutePlan & { readonly notifyReset?: true };

export class UplinkSteeringApplier {
	readonly #deps: UplinkSteeringApplierDeps;
	#pendingRetirements: RetiringRoute[] = [];
	// Writes a failed check left in place, with the netdev their table route names.
	#unrolled: Array<{
		readonly effects: UnrolledRouteEffects;
		readonly netdev: InterfaceCheck | undefined;
	}> = [];
	#committedState?: PreparedSteeringState;
	#pendingWithdrawal: ShareRulesetState | undefined;
	// A reread can still use the old plan after its route support was retired.
	readonly #retiredBeforeCommit = new Set<string>();
	readonly #cleanupFailures = new Set<string>();

	constructor(deps: UplinkSteeringApplierDeps) {
		this.#deps = deps;
	}

	async apply(
		previous: PreparedSteeringState | undefined,
		next: PreparedSteeringState,
	): Promise<void> {
		const current = () => isDesiredSteeringStateCurrent(next);
		const previousCurrent = () =>
			previous === undefined || isDesiredSteeringStateCurrent(previous);
		const provisioned: RouteProvisioning[] = [];
		const removedSupport: UplinkRoutePlan[] = [];
		let deferredRoutes: readonly UplinkRoutePlan[] = [];
		const canRestorePrevious = () =>
			deferredRoutes.length === 0 &&
			this.#retiredBeforeCommit.size === 0 &&
			previousCurrent();
		const wasActive = (previous?.clientZones.length ?? 0) > 0;
		const isActive = next.clientZones.length > 0;
		let activatedService = false;
		let stateCommitted = false;
		let transitionPublished = false;
		try {
			const recoveredRoutes =
				previous === undefined ? await this.#deps.discoverRoutes() : [];
			const staleRecoveredRoutes = recoveredRoutePlans(
				recoveredRoutes,
				next.routes,
			);
			for (const route of next.routes) {
				provisioned.push(
					await interfaceEffect(current, () =>
						this.#deps.ensureRoute(route, current),
					),
				);
			}

			const removedRoutes = removedRoutePlans(
				previous?.routes ?? [],
				next.routes,
			);
			if (removedRoutes.length > 0 && !canRestorePrevious()) {
				// No authorized transition exists; publish next before retiring stale support.
				deferredRoutes = removedRoutes;
			} else if (removedRoutes.length > 0 && previous !== undefined) {
				const transition = transitionState(previous, next, removedRoutes);
				const transitionCurrent = () => current() && previousCurrent();
				await interfaceEffect(transitionCurrent, () =>
					this.#deps.applyRuleset(
						buildShareRuleset(transition),
						"reload",
						transitionCurrent,
						previousCurrent,
					),
				);
				transitionPublished = true;
				for (const [index, route] of removedRoutes.entries()) {
					try {
						await interfaceEffect(current, () =>
							this.#deps.flushConntrack(route.mark),
						);
						await interfaceEffect(current, () =>
							this.#deps.removeRoute(route, current),
						);
					} catch (error) {
						if (
							error instanceof InterfaceReplacedError ||
							previousCurrent() ||
							!current()
						)
							throw error;
						deferredRoutes = removedRoutes.slice(index);
						break;
					}
					removedSupport.push(route);
					interfaceEffect(current, () =>
						this.#deps.publishFlowsReset({
							iface: route.ifname,
							linkId: mintLinkId(route.identity),
						}),
					);
				}
			}

			if (!isActive) {
				await interfaceEffect(current, () => this.#deps.deactivateSharing());
				stateCommitted = true;
				await this.#retireStaleRoutes(staleRecoveredRoutes);
				await this.#deps.setIpForwarding(false);
			} else {
				const mode = wasActive ? "reload" : "activate";
				await interfaceEffect(current, () =>
					this.#deps.applyRuleset(
						buildShareRuleset(next),
						mode,
						current,
						canRestorePrevious,
					),
				);
				activatedService = mode === "activate";
				if (deferredRoutes.length > 0) {
					// Withdraw this publication if its own authority is lost during cleanup.
					transitionPublished = true;
				} else {
					stateCommitted = true;
				}
				await this.#retireStaleRoutes(staleRecoveredRoutes);
				if (!wasActive)
					await interfaceEffect(current, () =>
						this.#deps.setIpForwarding(true),
					);
			}
			if (deferredRoutes.length > 0) {
				for (const route of removedSupport)
					this.#retiredBeforeCommit.add(retirementWorkKey(route));
				await this.#retireStaleRoutes(
					recoveredRoutePlans(deferredRoutes, next.routes)
						.filter(
							(route) =>
								!this.#retiredBeforeCommit.has(retirementWorkKey(route)),
						)
						.map((route) => ({ ...route, notifyReset: true })),
					current,
				);
			}
			interfaceEffect(current, () => {
				this.#committedState = next;
				this.#retiredBeforeCommit.clear();
			});
		} catch (error) {
			const rollbackErrors: unknown[] = [];
			const unroll = (
				failure: unknown,
				state: PreparedSteeringState | undefined,
			) => {
				if (failure instanceof UnrolledRouteEffects && state !== undefined)
					this.#unrolled.push({
						effects: failure,
						netdev: steeringRouteChecks(state, failure.receipt.route.ifname)
							?.netdev,
					});
			};
			unroll(error, next);
			if (activatedService) {
				try {
					await this.#deps.deactivateSharing();
				} catch (deactivateError) {
					rollbackErrors.push(deactivateError);
				}
			}
			if (!stateCommitted) {
				for (const route of removedSupport.reverse()) {
					try {
						if (canRestorePrevious())
							await this.#deps.ensureRoute(route, canRestorePrevious);
					} catch (restoreError) {
						unroll(restoreError, previous);
						rollbackErrors.push(restoreError);
					}
				}
				if (transitionPublished && previous !== undefined) {
					try {
						const restore = canRestorePrevious();
						const guard = restore ? canRestorePrevious : undefined;
						const rollback = restore
							? previous
							: { clientZones: [], uplinks: [] };
						await interfaceEffect(guard, () =>
							this.#deps.applyRuleset(
								buildShareRuleset(rollback),
								"reload",
								guard,
								() => false,
							),
						);
					} catch (restoreError) {
						rollbackErrors.push(restoreError);
					}
				}
			}
			for (const item of provisioned.reverse()) {
				if (!item.changed) continue;
				try {
					// A route's own writes are undone under its own netdev and authority.
					await this.#deps.rollbackRoute(
						item,
						steeringRouteChecks(next, item.route.ifname)?.current ?? current,
					);
				} catch (rollbackError) {
					unroll(rollbackError, next);
					rollbackErrors.push(rollbackError);
				}
			}
			if (rollbackErrors.length > 0) {
				throw effectFailure(
					[error, ...rollbackErrors],
					`${error instanceof Error ? error.message : String(error)}; route rollback failed`,
				);
			}
			throw error;
		}
	}

	async retryPendingCleanup(): Promise<void> {
		const committed = this.#committedState;
		const committedRoutes = committed?.routes ?? [];
		const routes = recoveredRoutePlans(
			this.#pendingRetirements,
			committedRoutes,
		);
		this.#pendingRetirements = routes;
		// A state committed since then adopted support it owns by mark and table.
		const owned = new Set(committedRoutes.map(recoveredRouteKey));
		const unrolled = this.#unrolled.filter(
			({ effects }) => !owned.has(recoveredRouteKey(effects.receipt.route)),
		);
		this.#unrolled = [];
		for (const entry of unrolled) {
			try {
				await entry.effects.retire(entry.netdev);
			} catch (error) {
				this.#unrolled.push(entry);
				this.#warnCleanupFailure(entry.effects.receipt.route, error);
			}
		}
		try {
			await this.#retireStaleRoutes(
				routes,
				undefined,
				committed && (() => isDesiredSteeringStateCurrent(committed)),
			);
		} finally {
			if (committed && !isDesiredSteeringStateCurrent(committed)) {
				this.#pendingWithdrawal ??= committed;
				await this.retryPendingWithdrawal();
			}
		}
	}

	retryPendingWithdrawal(): Promise<void> | undefined {
		const committed = this.#committedState;
		if (committed && this.#pendingWithdrawal)
			return this.#withdrawInvalidRules(committed, this.#pendingWithdrawal);
		return undefined;
	}

	async #withdrawInvalidRules(
		committed: PreparedSteeringState,
		{ clientZones, uplinks }: ShareRulesetState,
	): Promise<void> {
		const current = ({ ifname }: { readonly ifname: string }) =>
			steeringRouteChecks(committed, ifname)?.current() !== false;
		for (;;) {
			// If another witness fails during publication, shrink the same subset.
			clientZones = clientZones.filter(current);
			uplinks = clientZones.length === 0 ? [] : uplinks.filter(current);
			this.#pendingWithdrawal = { clientZones, uplinks };
			const retainedCurrent = () =>
				clientZones.every(current) && uplinks.every(current);
			try {
				await this.#deps.applyRuleset(
					buildShareRuleset({ clientZones, uplinks }),
					"reload",
					retainedCurrent,
					() => false,
				);
			} catch (error) {
				if (!(error instanceof InterfaceReplacedError) || retainedCurrent())
					throw new SteeringWithdrawalError(error);
			}
			if (retainedCurrent()) {
				this.#pendingWithdrawal = undefined;
				return;
			}
		}
	}

	async #retireStaleRoutes(
		routes: readonly RetiringRoute[],
		current?: InterfaceCheck,
		resetCurrent = current,
	): Promise<void> {
		let invalidated: InterfaceReplacedError | undefined;
		for (const route of routes) {
			const key = retirementWorkKey(route);
			try {
				await interfaceEffect(current, () =>
					this.#deps.flushConntrack(route.mark),
				);
				await interfaceEffect(current, () =>
					this.#deps.removeRoute(route, current),
				);
			} catch (error) {
				if (
					!this.#pendingRetirements.some(
						(pending) => retirementWorkKey(pending) === key,
					)
				) {
					this.#pendingRetirements.push(route);
				}
				if (error instanceof InterfaceReplacedError) {
					invalidated ??= error;
					continue;
				}
				this.#warnCleanupFailure(route, error);
				continue;
			}
			this.#pendingRetirements = this.#pendingRetirements.filter(
				(pending) => retirementWorkKey(pending) !== key,
			);
			if (current !== undefined) this.#retiredBeforeCommit.add(key);
			if (!route.notifyReset) continue;
			if (resetCurrent?.() === false) {
				invalidated ??= new InterfaceReplacedError();
				// The remaining queued routes are still pending; withdraw first.
				if (current === undefined) break;
				continue;
			}
			this.#deps.publishFlowsReset({
				iface: route.ifname,
				linkId: mintLinkId(route.identity),
			});
		}
		if (invalidated) throw invalidated;
	}

	#warnCleanupFailure(route: UplinkRoutePlan, error: unknown): void {
		const failure = `${retirementWorkKey(route)}\u0000${error instanceof Error ? error.message : String(error)}`;
		if (this.#cleanupFailures.has(failure)) return;
		this.#cleanupFailures.add(failure);
		logger.warn("uplink steering route cleanup failed", {
			iface: route.ifname,
			mark: route.mark,
			table: route.table,
			err: error,
		});
	}
}

function removedRoutePlans(
	previous: readonly UplinkRoutePlan[],
	next: readonly UplinkRoutePlan[],
): UplinkRoutePlan[] {
	const retained = new Set(next.map(routeKey));
	return previous.filter((route) => !retained.has(routeKey(route)));
}

function routeKey(route: UplinkRoutePlan): string {
	return `${route.identity}\u0000${route.table}\u0000${route.mark}`;
}

function recoveredRoutePlans<T extends UplinkRoutePlan>(
	recovered: readonly T[],
	desired: readonly UplinkRoutePlan[],
): T[] {
	const retained = new Set(desired.map(recoveredRouteKey));
	return recovered.filter((route) => !retained.has(recoveredRouteKey(route)));
}

function recoveredRouteKey(route: UplinkRoutePlan): string {
	return `${route.mark}\u0000${route.table}`;
}

function retirementWorkKey(route: UplinkRoutePlan): string {
	return `${recoveredRouteKey(route)}\u0000${route.sourceAddress}\u0000${route.sourceRulePriority}`;
}

function transitionState(
	previous: PreparedSteeringState,
	next: PreparedSteeringState,
	removed: readonly UplinkRoutePlan[],
): ShareRulesetState {
	const removedKeys = new Set(removed.map(routeKey));
	const retainedSupport: SteeringUplink[] = [];
	for (const uplink of previous.uplinks) {
		const route = previous.routes.find(
			(candidate) =>
				candidate.identity === uplink.identity &&
				candidate.mark === uplink.mark,
		);
		if (route === undefined || !removedKeys.has(routeKey(route))) continue;
		retainedSupport.push({ ...uplink, selectable: false, weight: 0 });
	}
	return {
		clientZones: next.clientZones,
		uplinks: [...next.uplinks, ...retainedSupport],
	};
}
