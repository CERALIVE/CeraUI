import { expect, test } from "bun:test";
import type { run } from "../helpers/run.ts";
import { InterfaceReplacedError } from "../modules/network/interface-effect.ts";
import type {
	RouteProvisioning,
	UplinkRoutePlan,
} from "../modules/network/uplink-steering/applier.ts";
import {
	ensureUplinkRoute,
	rollbackUplinkRoute,
} from "../modules/network/uplink-steering/route-manager.ts";
import { UnrolledRouteEffects } from "../modules/network/uplink-steering/route-table-ownership.ts";

const route: UplinkRoutePlan = {
	identity: "port:eth96",
	ifname: "eth96",
	sourceAddress: "192.0.2.40",
	mark: 0xca006800,
	table: "30104",
	managed: true,
	sourceRulePriority: 100,
	defaultRouteArgv: [
		"route",
		"replace",
		"table",
		"30104",
		"default",
		"dev",
		"eth96",
	],
};
const fwmarkRule = "110:\tfrom all fwmark 0xca006800/0xffffff00 lookup 30104";
const sourceRule = "100:\tfrom 192.0.2.40 lookup 30104";
const tableRoute = "default dev eth96";

// The attempt's own writes, refused by a failed check and carried as a receipt.
async function refused(receipt: RouteProvisioning, present: boolean) {
	const writes: string[] = [];
	const runner: typeof run = async (_bin, args = []) => {
		if (args[1] === "show")
			return args[0] === "rule"
				? present
					? `${fwmarkRule}\n${sourceRule}`
					: ""
				: present
					? tableRoute
					: "";
		writes.push(args.join(" "));
		return "";
	};
	const failure = await rollbackUplinkRoute(receipt, {
		run: runner,
		current: () => false,
	}).catch((error: unknown) => error);
	expect(writes).toEqual([]);
	if (!(failure instanceof UnrolledRouteEffects))
		throw new Error("refused rollback carries no receipt");
	expect(failure).toBeInstanceOf(InterfaceReplacedError);
	return { failure, writes };
}

const del = {
	fwmark: "rule del priority 110 fwmark 0xca006800/0xffffff00 lookup 30104",
	source: "rule del priority 100 from 192.0.2.40/32 lookup 30104",
	route: "route del table 30104 default dev eth96",
};

for (const netdev of ["same", "changed", "unproven"] as const)
	for (const present of [true, false])
		test(`retiring a refused rollback with ${netdev} netdev and support ${present ? "present" : "gone"} removes only what remains of it`, async () => {
			const { failure, writes } = await refused(
				{
					route,
					changed: true,
					createdFwmarkRule: true,
					createdSourceRule: true,
					createdTableRoute: true,
				},
				present,
			);
			await failure.retire(
				netdev === "unproven" ? undefined : () => netdev === "same",
			);
			// The table route names a device: only the netdev it was written through.
			expect(writes).toEqual(
				present
					? [del.fwmark, del.source, ...(netdev === "same" ? [del.route] : [])]
					: [],
			);
		});

test("retiring a refused rollback keeps rules the attempt did not create", async () => {
	const { failure, writes } = await refused(
		{ route, changed: true, createdTableRoute: true },
		true,
	);
	await failure.retire(() => true);
	expect(writes).toEqual([del.route]);
});

test("a table restore skipped after a failed check still retires the attempt's route", async () => {
	const { failure, writes } = await refused(
		{
			route,
			changed: true,
			createdTableRoute: false,
			replacedTableRoute: [
				"route",
				"replace",
				"table",
				"30104",
				"default",
				"via",
				"203.0.113.1",
				"dev",
				"eth94",
			],
		},
		true,
	);
	await failure.retire(() => true);
	expect(writes).toEqual([del.route]);
});

test("a replacement between the table writes inside ensure carries the added route", async () => {
	const planned = {
		...route,
		defaultRouteArgv: [...(route.defaultRouteArgv ?? []), "metric", "20"],
	};
	const table = ["default dev eth96 metric 10"];
	const writes: string[] = [];
	let current = true;
	const runner: typeof run = async (_bin, args = []) => {
		if (args[1] === "show") return args[0] === "rule" ? "" : table.join("\n");
		writes.push(args.join(" "));
		if (args[0] === "route" && args[1] === "add") {
			table.push(args.slice(4).join(" "));
			// The netdev changes address after the new metric's route is added.
			current = false;
		}
		return "";
	};
	const failure = await ensureUplinkRoute(planned, {
		run: runner,
		current: () => current,
	}).catch((error: unknown) => error);
	expect(writes).toEqual(["route add table 30104 default dev eth96 metric 20"]);
	if (!(failure instanceof UnrolledRouteEffects))
		throw new Error("partial table writes carry no receipt");
	await failure.retire(() => true);
	expect(writes.slice(1)).toEqual([
		"route del table 30104 default dev eth96 metric 20",
	]);
});
