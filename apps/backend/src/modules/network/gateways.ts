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
import { run } from "../../helpers/run.ts";
import { getms } from "../../helpers/time.ts";
import { emitEvent } from "../events/emit.ts";
import { isRealDevice } from "../system/device-detection.ts";
import {
	notificationBroadcast,
	notificationRemove,
} from "../ui/notifications.ts";
import {
	decideConnectivityClaim,
	deviceBoundProbeExclusionReason,
	eligibleProbeCandidates,
	probeExclusionReason,
} from "./connectivity-candidates.ts";
import {
	type ConnectivityProbes,
	defaultConnectivityProbes,
	electConnectivityCandidate,
	logConnectivityElection,
	raceConnectivityAddresses,
} from "./connectivity-election.ts";
import type { DefaultRouteReleaseCondition } from "./default-route.ts";
import { dnsCacheResolve, dnsCacheValidate } from "./dns.ts";
import { resolveDefaultRouteInterface } from "./gateway-default-interface.ts";
import { recoverNaturalGateway } from "./gateway-natural-recovery.ts";
import { gatewayRoutePreference } from "./gateway-route-lifecycle.ts";
import {
	captureInterface,
	coalesceInterfaceReread,
	type InterfaceCheck,
	InterfaceReplacedError,
	interfaceEffect,
} from "./interface-effect.ts";
import { CONNECTIVITY_CHECK_DOMAIN, checkConnectivity } from "./internet.ts";
import { naturalUplinkRecovery } from "./natural-uplink-recovery.ts";
import { getNetworkInterfaces } from "./network-interfaces.ts";
import { isUplinkClientSteeringEligible } from "./uplink-health/state.ts";

export {
	buildRouteAddArgv,
	GatewayRouteError,
	type GwDeps,
	parseDefaultRouteLine,
	setDefaultRoute,
} from "./default-route.ts";

export const UPDATE_GW_INT = 2000;

export const NO_INTERNET_NOTIFICATION = "no_internet";

let internetReachable = true;
function recordInternetConnectivity(reachable: boolean): void {
	if (reachable === internetReachable) return;
	internetReachable = reachable;
	emitEvent(reachable ? "internet_restored" : "internet_lost", {});
}

let updateGwInFlight: Promise<boolean> | undefined;
let updateGwLastRun = 0;
let updateGwQueue = true;
let maintenanceDelay = UPDATE_GW_INT;
let defaultWasReachable = false;

export function queueUpdateGw() {
	maintenanceDelay = UPDATE_GW_INT;
	updateGwQueue = true;
	void updateGwWrapper();
}

export type GatewayElectionDeps = {
	readonly isRealDevice: () => Promise<boolean>;
	readonly resolve: () => ReturnType<typeof dnsCacheResolve>;
	readonly validateDns: () => void;
	readonly checkConnectivity: typeof checkConnectivity;
	readonly interfaces: typeof getNetworkInterfaces;
	readonly eligible: (ifname: string) => boolean;
	readonly defaultInterface: typeof resolveDefaultRouteInterface;
	readonly installRoute: (
		ifname: string,
		family: 4 | 6,
		current: InterfaceCheck,
	) => Promise<void>;
	readonly releaseRoutes?: (
		condition?: DefaultRouteReleaseCondition,
	) => Promise<void>;
	readonly probes: ConnectivityProbes;
	readonly routeRunner?: typeof run;
	readonly now?: () => number;
	readonly onReplacement?: () => void;
};

function defaultGatewayElectionDeps(): GatewayElectionDeps {
	return {
		isRealDevice,
		resolve: () => dnsCacheResolve(CONNECTIVITY_CHECK_DOMAIN),
		validateDns: () => {
			void dnsCacheValidate(CONNECTIVITY_CHECK_DOMAIN);
		},
		checkConnectivity,
		interfaces: getNetworkInterfaces,
		eligible: isUplinkClientSteeringEligible,
		defaultInterface: resolveDefaultRouteInterface,
		installRoute: (ifname, family, current) =>
			gatewayRoutePreference.apply(ifname, family, current),
		releaseRoutes: (condition) =>
			condition
				? gatewayRoutePreference.release(condition)
				: gatewayRoutePreference.apply(undefined),
		probes: defaultConnectivityProbes,
		routeRunner: run,
	};
}

export async function updateGw(
	deps: GatewayElectionDeps = defaultGatewayElectionDeps(),
): Promise<boolean> {
	if (!(await deps.isRealDevice())) return true;
	let addrs: Array<string> = [];
	let fromCache = false;
	try {
		const resolveResult = await deps.resolve();
		addrs = resolveResult.addrs;
		fromCache = resolveResult.fromCache;
	} catch (err) {
		logger.warn(`Failed to resolve ${CONNECTIVITY_CHECK_DOMAIN}: ${err}`);
	}

	const defaultObservation = await raceConnectivityAddresses(
		addrs,
		deps.checkConnectivity,
	).catch((error: unknown) => {
		if (!(error instanceof AggregateError)) throw error;
		logger.warn("Default-route connectivity observation unavailable", {
			error,
		});
		return "unknown" as const;
	});
	const defaultReachable = defaultObservation === true;
	if (defaultReachable && !defaultWasReachable)
		logger.info("Internet reachable via the default route");
	defaultWasReachable = defaultReachable;
	if (defaultReachable) {
		if (!fromCache) deps.validateDns();

		recordInternetConnectivity(true);
		notificationRemove(NO_INTERNET_NOTIFICATION);
	}

	const netif = deps.interfaces();
	const candidates = eligibleProbeCandidates(netif).filter((candidate) =>
		deps.eligible(candidate.name),
	);
	const netdevs = new Map(
		candidates.map((candidate) => [
			candidate.name,
			captureInterface(candidate.name),
		]),
	);
	let invalidated = false;
	const isCurrent = (candidate: (typeof candidates)[number]) => {
		const live = deps.interfaces()[candidate.name];
		const current =
			live?.ip === candidate.ip &&
			deviceBoundProbeExclusionReason(live) === undefined &&
			deps.eligible(candidate.name) &&
			netdevs.get(candidate.name)?.() === true;
		if (!current) invalidated = true;
		return current;
	};

	const replaced = () => {
		deps.onReplacement?.();
		return false;
	};
	const defaultIf = await deps.defaultInterface(4);
	const recovery = await recoverNaturalGateway(
		deps,
		candidates,
		isCurrent,
	).catch((error: unknown) => {
		if (error instanceof InterfaceReplacedError) return replaced();
		throw error;
	});
	if (recovery !== undefined) {
		if (recovery) {
			recordInternetConnectivity(true);
			notificationRemove(NO_INTERNET_NOTIFICATION);
		}
		return recovery;
	}
	// Keep the current default ahead of equal-ranked peers to avoid route churn.
	candidates.sort(
		(a, b) => Number(b.name === defaultIf) - Number(a.name === defaultIf),
	);
	const claim = decideConnectivityClaim({
		candidateCount: candidates.length,
		defaultIfname: defaultIf,
		defaultExclusionReason: defaultIf
			? probeExclusionReason(netif[defaultIf])
			: undefined,
	});

	if (claim.kind === "suppressed") {
		logger.info(
			`Default route is on ${claim.ifname} (${claim.reason}) — not a connectivity verdict; re-electing from ${candidates.length} eligible interface(s)`,
		);
	} else if (!defaultReachable) {
		recordInternetConnectivity(false);
		notificationBroadcast(
			NO_INTERNET_NOTIFICATION,
			"warning",
			claim.message,
			10,
			true,
			false,
		);
	}

	for (const name in netif) {
		const reason = deviceBoundProbeExclusionReason(netif[name]);
		if (reason) {
			logger.warn(
				`Not probing internet connectivity via ${name} (${netif[name]?.ip}): ${reason}`,
			);
		}
	}

	const election = await electConnectivityCandidate(
		addrs,
		candidates,
		deps.probes,
		isCurrent,
	);
	logConnectivityElection(election);

	const elected = election.elected;
	const goodIf = elected?.name;
	if (goodIf && !fromCache && addrs.length > 0) deps.validateDns();

	if (elected && goodIf) {
		const current = () => isCurrent(elected);
		if (!current()) return replaced();
		// Connectivity and route application are distinct claims; retract only the former.
		recordInternetConnectivity(true);
		notificationRemove(NO_INTERNET_NOTIFICATION);
		if (
			election.results.find(({ candidate }) => candidate.name === goodIf)
				?.repository.used === "none"
		) {
			logger.warn(
				"Using connectivity-only host uplink; repository HTTPS unavailable",
				{ ifname: goodIf },
			);
		}

		try {
			const family = election.family ?? 4;
			await interfaceEffect(current, () =>
				deps.installRoute(goodIf, family, current),
			);
			if (deps.routeRunner)
				await naturalUplinkRecovery(deps.routeRunner).observeOwnership();
			if (!current()) return replaced();
		} catch (err) {
			if (err instanceof InterfaceReplacedError || !current())
				return replaced();
			logger.warn("Default-route application failed", {
				ifname: goodIf,
				error: err,
			});
			return false;
		}

		return true;
	}

	if (invalidated) return replaced();
	// Deliberately NO notification here: the withheld claim stays withheld. A
	// failed candidate probe is not evidence — it steers by source address, which
	// selects a route only where the kernel supports policy routing (see
	// ConnectivityClaim). Log it so the state is still diagnosable.
	if (claim.kind === "suppressed") {
		logger.warn(
			`No eligible interface answered the connectivity check while the default route sits on ${claim.ifname} (${claim.reason}); not claiming the device is offline`,
		);
	}

	if (
		defaultObservation === "unknown" ||
		election.results.some(
			({ repository }) =>
				repository.ipv4 === "unknown" || repository.ipv6 === "unknown",
		)
	) {
		return false;
	}
	try {
		await deps.releaseRoutes?.();
	} catch (error) {
		if (error instanceof InterfaceReplacedError) return replaced();
		logger.warn("Default-route release failed", { error });
		return false;
	}
	return defaultReachable;
}

const rereadGateway = coalesceInterfaceReread(async () => {
	await updateGwWrapper();
}, UPDATE_GW_INT);

export function updateGwWrapper(
	force = false,
	deps: GatewayElectionDeps = defaultGatewayElectionDeps(),
): Promise<boolean> {
	if (updateGwInFlight) return updateGwInFlight;
	// Do nothing if no request is queued
	if (!force && !updateGwQueue) return Promise.resolve(false);

	// Rate limit
	const ts = getms();
	const to = updateGwLastRun + maintenanceDelay;
	if (!force && ts < to) return Promise.resolve(false);

	// Proceeding, update status
	updateGwLastRun = ts;
	updateGwQueue = false;

	updateGwInFlight = updateGw({
		...deps,
		onReplacement: deps.onReplacement ?? rereadGateway,
	})
		.catch((error: unknown) => {
			logger.warn("Gateway election failed", { error });
			return false;
		})
		.then((result) => {
			const recovery =
				deps.routeRunner && naturalUplinkRecovery(deps.routeRunner);
			// Only slow background failback. A new wake, failure or healthy
			// recovery sample needs the ordinary fast cadence.
			maintenanceDelay =
				!updateGwQueue && result && recovery?.pending && !recovery.confirming
					? Math.min(maintenanceDelay * 2, 16_000)
					: UPDATE_GW_INT;
			if (!result || recovery?.pending) updateGwQueue = true;
			return result;
		})
		.finally(() => {
			updateGwInFlight = undefined;
		});
	return updateGwInFlight;
}
