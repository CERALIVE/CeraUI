import { isFibTableAbsent } from "../../../helpers/iproute2-absent.ts";
import type { run } from "../../../helpers/run.ts";
import { parseDefaultRouteInterface } from "../connectivity-candidates.ts";
import { parseDefaultRouteLine } from "../gateways.ts";
import {
	effectFailure,
	type InterfaceCheck,
	InterfaceReplacedError,
	interfaceEffect,
} from "../interface-effect.ts";
import type { RouteProvisioning, UplinkRoutePlan } from "./applier.ts";
import { routeUnavailable } from "./route-errors.ts";
import {
	readRouteTable,
	type UplinkRouteManagerDeps,
} from "./route-planner.ts";

export interface TableChanges {
	readonly createdTableRoute: boolean;
	readonly replacedTableRoute?: readonly string[];
	readonly addedTableRoute?: readonly string[];
	readonly removedTableRoutes?: readonly (readonly string[])[];
}

/**
 * A failed check refused a rollback, so these writes of the attempt stay in place.
 * `retire` removes only those still present, after the next successful apply.
 */
export class UnrolledRouteEffects extends InterfaceReplacedError {
	constructor(
		readonly receipt: RouteProvisioning,
		readonly retire: (netdev: InterfaceCheck | undefined) => Promise<void>,
		cause: unknown,
	) {
		super({ cause });
	}

	/** The same unrolled writes, raised while handling `error`. */
	following(error: unknown): UnrolledRouteEffects {
		return new UnrolledRouteEffects(
			this.receipt,
			this.retire,
			new AggregateError([error, this]),
		);
	}
}

export function wroteTableRoute(
	provisioning: Pick<
		RouteProvisioning,
		"createdTableRoute" | "replacedTableRoute" | "addedTableRoute"
	>,
): boolean {
	return (
		provisioning.createdTableRoute === true ||
		provisioning.replacedTableRoute !== undefined ||
		provisioning.addedTableRoute !== undefined
	);
}

const ROUTE_FLAGS = new Set([
	"linkdown",
	"dead",
	"pervasive",
	"offload",
	"trap",
	"rt_offload",
	"rt_trap",
	"rt_offload_failed",
]);

function tableLines(output: string): string[][] {
	return output
		.split("\n")
		.map((line) =>
			line
				.trim()
				.split(/\s+/)
				.filter((token) => token !== "" && !ROUTE_FLAGS.has(token)),
		)
		.filter((line) => line.length > 0);
}

function isPlannedRoute(
	line: readonly string[],
	planned: readonly string[],
): boolean {
	return (
		routeKey(line) === routeKey(planned) &&
		line[0] === planned[0] &&
		["dev", "via", "proto"].every(
			(field) => routeField(line, field) === routeField(planned, field),
		)
	);
}

function routeField(
	route: readonly string[],
	field: string,
): string | undefined {
	const index = route.indexOf(field);
	return index === -1 ? undefined : route[index + 1];
}

function routeTos(route: readonly string[]): number {
	return Number(routeField(route, "tos") ?? routeField(route, "dsfield") ?? 0);
}

function routeKey(route: readonly string[]): string {
	const typed = ["blackhole", "unreachable", "prohibit", "throw"].includes(
		route[0] ?? "",
	);
	return JSON.stringify([
		route[typed ? 1 : 0],
		routeTos(route),
		Number(routeField(route, "metric") ?? 0),
	]);
}

export async function ensureManagedTableRoute(
	plan: UplinkRoutePlan,
	deps: UplinkRouteManagerDeps,
): Promise<TableChanges> {
	const mutate: typeof run = (command, args, opts) =>
		interfaceEffect(deps.current, () => deps.run(command, args, opts));
	let createdTableRoute = false;
	let replacedTableRoute: readonly string[] | undefined;
	let addedTableRoute: readonly string[] | undefined;
	const removedTableRoutes: string[][] = [];
	const changes = (): TableChanges => ({
		createdTableRoute,
		...(replacedTableRoute === undefined ? {} : { replacedTableRoute }),
		...(addedTableRoute === undefined ? {} : { addedTableRoute }),
		...(removedTableRoutes.length === 0 ? {} : { removedTableRoutes }),
	});
	try {
		if (plan.managed) {
			const routeOutput = await readRouteTable(deps, plan.table);
			const lines = tableLines(routeOutput);
			const planned = plan.defaultRouteArgv?.slice(4);
			const [only] = lines;
			if (
				lines.length > 0 &&
				!(
					lines.length === 1 &&
					only?.[0] === "default" &&
					routeTos(only) === routeTos(planned ?? [])
				)
			) {
				if (planned === undefined) {
					throw routeUnavailable(
						plan.ifname,
						"managed route has no replacement argv",
					);
				}
				const key = routeKey(planned);
				const consumed = lines.find((line) => routeKey(line) === key);
				const isPlanned = (line: readonly string[]) =>
					isPlannedRoute(line, planned);
				if (!lines.some(isPlanned)) {
					await mutate("ip", [
						"route",
						consumed === undefined ? "add" : "replace",
						"table",
						plan.table,
						...planned,
					]);
					if (consumed === undefined) {
						addedTableRoute = ["route", "add", "table", plan.table, ...planned];
					} else {
						replacedTableRoute = [
							"route",
							"replace",
							"table",
							plan.table,
							...consumed,
						];
					}
				}
				for (const line of lines) {
					if (line === consumed || isPlanned(line)) continue;
					await mutate("ip", ["route", "del", "table", plan.table, ...line]);
					removedTableRoutes.push([
						"route",
						"add",
						"table",
						plan.table,
						...line,
					]);
				}
				return changes();
			}
			const defaultLines = lines
				.map((line) => line.join(" "))
				.filter((line) => line.trim().startsWith("default"));
			const defaultLine = defaultLines[0] ?? "";
			const currentRoute = parseDefaultRouteLine(defaultLine);
			const sameDevice =
				parseDefaultRouteInterface(defaultLine) === plan.ifname;
			const plannedRoute = plan.defaultRouteArgv;
			const changedFields =
				currentRoute.ok && plannedRoute !== undefined
					? ["via", "proto", "metric"].filter((field) => {
							const currentIndex = currentRoute.value.indexOf(field);
							const plannedIndex = plannedRoute.indexOf(field);
							const current =
								currentIndex === -1
									? undefined
									: currentRoute.value[currentIndex + 1];
							const planned =
								plannedIndex === -1
									? undefined
									: plannedRoute[plannedIndex + 1];
							return field === "metric"
								? (current ?? "0") !== (planned ?? "0")
								: current !== planned;
						})
					: [];
			if (!sameDevice || changedFields.length > 0) {
				if (plannedRoute === undefined) {
					throw routeUnavailable(
						plan.ifname,
						"managed route has no replacement argv",
					);
				}
				if (
					currentRoute.ok &&
					(sameDevice ||
						(defaultLines.length === 1 &&
							!/\b(?:tos|dsfield)\b/.test(defaultLine)))
				) {
					const metricChanged = changedFields.includes("metric");
					const previousRoute = [
						"route",
						metricChanged ? "add" : "replace",
						"table",
						plan.table,
						...currentRoute.value.slice(2),
					];
					// A different metric is a distinct kernel route key.
					if (metricChanged) {
						const replacementRoute = ["route", "add", ...plannedRoute.slice(2)];
						await mutate("ip", replacementRoute);
						addedTableRoute = replacementRoute;
						await mutate("ip", ["route", "del", ...previousRoute.slice(2)]);
					} else {
						await mutate("ip", [...plannedRoute]);
					}
					replacedTableRoute = previousRoute;
				} else {
					await mutate("ip", [...plannedRoute]);
					createdTableRoute = true;
				}
			}
		}
	} catch (error) {
		// A rejected helper cannot return the receipt for its partial writes.
		try {
			await rollbackManagedTableRoute({ route: plan, ...changes() }, deps);
		} catch (rollbackError) {
			if (rollbackError instanceof UnrolledRouteEffects)
				throw rollbackError.following(error);
			throw effectFailure(
				[error, rollbackError],
				"route provisioning and rollback both failed",
			);
		}
		throw error;
	}
	return changes();
}

export async function rollbackManagedTableRoute(
	provisioning: Pick<
		RouteProvisioning,
		| "route"
		| "createdTableRoute"
		| "replacedTableRoute"
		| "addedTableRoute"
		| "removedTableRoutes"
	>,
	deps: UplinkRouteManagerDeps,
): Promise<void> {
	const { route } = provisioning;
	const unrolled = (cause: unknown) =>
		new UnrolledRouteEffects(
			{ ...provisioning, changed: true },
			(netdev) => retireManagedTableRoute(route, { run: deps.run }, netdev),
			cause,
		);
	try {
		for (const removed of provisioning.removedTableRoutes ?? []) {
			if (deps.current?.() === false) break;
			await interfaceEffect(deps.current, () => deps.run("ip", [...removed]));
		}
		const previous = provisioning.replacedTableRoute;
		if (previous !== undefined && deps.current?.() !== false) {
			await interfaceEffect(deps.current, () => deps.run("ip", [...previous]));
		}
		const added = provisioning.addedTableRoute;
		if (added !== undefined) {
			// The delete names the device, so a failed check refuses it and it is retired later.
			await interfaceEffect(deps.current, () =>
				deps.run("ip", ["route", "del", ...added.slice(2)]),
			);
		} else if (provisioning.createdTableRoute) {
			await flushRouteTable(deps, route.table);
		}
	} catch (error) {
		if (error instanceof InterfaceReplacedError) throw unrolled(error);
		throw error;
	}
	// A skipped restore after a failed check leaves this attempt's route in place.
	if (deps.current?.() === false && wroteTableRoute(provisioning))
		throw unrolled(new InterfaceReplacedError());
}

/**
 * Delete this attempt's table route only while the netdev it names is the one it
 * was written through and the table still holds exactly that route. A departed
 * netdev took its routes with it; a route through its successor is not ours.
 */
export async function retireManagedTableRoute(
	route: UplinkRoutePlan,
	deps: UplinkRouteManagerDeps,
	netdev: InterfaceCheck | undefined,
): Promise<void> {
	const planned = route.defaultRouteArgv?.slice(4);
	if (planned === undefined) return;
	const lines = tableLines(await readRouteTable(deps, route.table));
	if (
		lines.some((line) => isPlannedRoute(line, planned)) &&
		netdev?.() === true
	)
		await deps.run("ip", ["route", "del", "table", route.table, ...planned]);
}

export async function flushRouteTable(
	deps: UplinkRouteManagerDeps,
	table: string,
): Promise<void> {
	try {
		await interfaceEffect(deps.current, () =>
			deps.run("ip", ["route", "flush", "table", table]),
		);
	} catch (error) {
		if (!isFibTableAbsent(error, "flush")) throw error;
	}
}
