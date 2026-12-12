import { logger } from "../../helpers/logger.ts";
import { fibChoosesPreference } from "./default-route-acquisition.ts";
import type { GwDeps, OwnedDefaultRoute } from "./default-route-inventory.ts";
import {
	type DefaultRoute,
	GatewayRouteError,
	ownedRouteTokens,
	samePreference,
} from "./default-route-model.ts";
import {
	effectFailure,
	type InterfaceCheck,
	InterfaceReplacedError,
	interfaceEffect,
} from "./interface-effect.ts";

type Mutation = {
	readonly verb: "add" | "prepend" | "append" | "del";
	readonly route: DefaultRoute;
	readonly current: InterfaceCheck | undefined;
};

export async function applyPreference(
	owned: readonly OwnedDefaultRoute[],
	desired: DefaultRoute | undefined,
	deps: GwDeps,
): Promise<void> {
	let invalidated: InterfaceReplacedError | undefined;
	const usable = owned.filter((route) => {
		if (route.current()) return true;
		invalidated ??= new InterfaceReplacedError();
		return false;
	});
	const matching = desired
		? usable.filter((route) =>
				samePreference(
					{ ...route, protocol: desired.protocol, realm: 0 },
					desired,
				),
			)
		: [];
	let retained: OwnedDefaultRoute | undefined;
	for (const route of matching) {
		if (!route.usable || !(await fibChoosesPreference(route, deps))) continue;
		if (!route.current() || deps.current?.() === false) {
			invalidated ??= new InterfaceReplacedError();
			continue;
		}
		retained = route;
		break;
	}
	const undo: Mutation[] = [];
	const addVerb = (route: DefaultRoute) => (route.prepend ? "prepend" : "add");
	const mutate = ({ verb, route, current }: Mutation) =>
		interfaceEffect(current, () =>
			deps.runner("ip", [
				...(route.family === 6 ? ["-6"] : []),
				"route",
				verb,
				...ownedRouteTokens(route),
			]),
		);
	if (!desired || retained) {
		const failures: unknown[] = [];
		const legacy = new Set(usable.filter((route) => route.realm > 0));
		for (const route of usable
			.filter((route) => route !== retained)
			.sort((a, b) => Number(b.realm > 0) - Number(a.realm > 0))) {
			try {
				if (
					route.realm === 0 &&
					[...legacy].some(
						(other) =>
							other.family === route.family &&
							other.protocol === route.protocol &&
							other.ifname === route.ifname &&
							other.gateway === route.gateway,
					)
				)
					throw new GatewayRouteError(route.ifname, "invalid-route");
				await mutate({
					verb: "del",
					route,
					current: desired
						? route.current
						: () => route.current() && deps.current?.() !== false,
				});
				legacy.delete(route);
			} catch (error) {
				if (error instanceof InterfaceReplacedError) {
					invalidated ??= error;
					continue;
				}
				failures.push(error);
			}
		}
		if (deps.current?.() === false)
			invalidated ??= new InterfaceReplacedError();
		if (invalidated)
			throw effectFailure(
				[invalidated, ...failures],
				"default-route retirement changed",
			);
		if (failures.length > 0)
			throw new GatewayRouteError(
				desired?.ifname ?? "",
				"apply-failed",
				new AggregateError(failures),
			);
		return;
	}
	const obsolete = usable
		.filter((route) => route !== retained)
		.sort(
			(a, b) =>
				Number(a.restore === undefined) - Number(b.restore === undefined),
		);
	const irreversible = obsolete.filter((route) => route.restore === undefined);
	if (
		irreversible.length > 1 ||
		(desired.family === 6 &&
			irreversible.some((route) => route.family === 6)) ||
		owned.some(
			(route) =>
				route.realm === 0 &&
				owned.some(
					(other) =>
						other.realm > 0 &&
						other.family === route.family &&
						other.protocol === route.protocol &&
						other.ifname === route.ifname &&
						other.gateway === route.gateway,
				),
		)
	)
		throw new GatewayRouteError(
			desired?.ifname ?? "",
			"rollback-order-unavailable",
		);
	const replacement = {
		...desired,
		protocol: matching.some((route) => route.protocol === "242")
			? "243"
			: "242",
	};
	const acquire = async () => {
		await mutate({
			verb: addVerb(replacement),
			route: replacement,
			current: deps.current,
		});
		undo.push({ verb: "del", route: replacement, current: deps.current });
		const preferred = await fibChoosesPreference(replacement, deps);
		interfaceEffect(deps.current, () => undefined);
		if (!preferred)
			throw new GatewayRouteError(replacement.ifname, "apply-failed");
	};
	const blocking = obsolete.filter(
		(route) =>
			(desired.family === 6 && route.family === 6) ||
			(route.family === desired.family &&
				route.metric < desired.metric &&
				route.restore !== undefined),
	);
	const retire = async (routes: readonly OwnedDefaultRoute[]) => {
		for (const route of routes) {
			await mutate({ verb: "del", route, current: route.current });
			if (route.restore !== undefined)
				undo.push({ verb: route.restore, route, current: route.current });
		}
	};
	try {
		// IPv4 aliases stage independently; IPv6 prepend would merge nexthops.
		await retire(blocking);
		await acquire();
		await retire(obsolete.filter((route) => !blocking.includes(route)));
	} catch (error) {
		const failures: unknown[] = [error];
		for (const mutation of undo.reverse()) {
			try {
				if (mutation.current?.() !== false) await mutate(mutation);
			} catch (rollbackError) {
				failures.push(rollbackError);
			}
		}
		if (invalidated) failures.push(invalidated);
		if (failures.some((item) => item instanceof InterfaceReplacedError))
			throw effectFailure(failures, "default-route application changed");
		throw new GatewayRouteError(
			desired?.ifname ?? "",
			"apply-failed",
			new AggregateError(failures),
		);
	}
	if (deps.current?.() === false) invalidated ??= new InterfaceReplacedError();
	if (invalidated) throw invalidated;
	if (undo.length > 0 || obsolete.length > 0)
		logger.info("Host default-route preference reconciled", {
			ifname: desired?.ifname,
			family: deps.family,
			metric: desired?.metric,
			removed: owned.length - Number(Boolean(retained)),
		});
}
