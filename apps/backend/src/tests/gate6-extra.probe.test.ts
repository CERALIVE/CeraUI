import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import type { run } from "../helpers/run.ts";
import { mintLinkId } from "../modules/modems/physical-identity.ts";
import { setDefaultRoute, updateGw } from "../modules/network/gateways.ts";
import { captureInterface } from "../modules/network/interface-effect.ts";
import {
	netdevPresence,
	retireNetdev,
} from "../modules/network/netdev-lifetime.ts";
import {
	getNetworkInterfaces,
	isBondCandidate,
	NETIF_ERR_HOTSPOT,
	type NetworkInterface,
} from "../modules/network/network-interfaces.ts";
import { UplinkHealthEngine } from "../modules/network/uplink-health/model.ts";
import { UplinkHealthRuntime } from "../modules/network/uplink-health/runtime.ts";
import { setUplinkHealthEngineForTest } from "../modules/network/uplink-health/state.ts";
import {
	type PreparedSteeringState,
	UplinkSteeringApplier,
} from "../modules/network/uplink-steering/applier.ts";
import { UplinkSteeringCoordinator } from "../modules/network/uplink-steering/coordinator.ts";
import { removeUplinkRoute } from "../modules/network/uplink-steering/route-manager.ts";
import { stableUplinkMark } from "../modules/network/uplink-steering/ruleset.ts";
import * as steering from "../modules/network/uplink-steering/state-builder.ts";
import { publishBondMapping } from "../modules/streaming/bind-map-writer.ts";
import { genSrtlaBondEntries } from "../modules/streaming/srtla.ts";
import { prepareSrtlaIpAddresses } from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import { deriveVerdict } from "../modules/system/apt-reachability.ts";
import * as wifiInterfaceCreation from "../modules/wifi/wifi-interface-creation.ts";

const oldAddress = "192.0.2.40";
const newAddress = "192.0.2.41";
const zone = "eth95";
const wired = "eth96";
const radio = "ra96";
const leg = "clap-wlan96";
const other = "eth97";
type Scenario = "vanish" | "radio" | "tool" | "recreated" | "address";
type Evidence = {
	readonly index?: string;
	readonly phy?: string;
	readonly assign: string;
};
const ethernet = { index: "90", assign: "1" };
const wifi = { index: "90", phy: "17", assign: "2" };
const ap = { index: "91", phy: "17", assign: "3" };
let links: Record<string, Evidence>;
let map: Record<string, NetworkInterface>;
let installedHealth: UplinkHealthRuntime | undefined;
const entry = (ip: string): NetworkInterface => ({
	ip,
	netmask: "255.255.255.0",
	enabled: true,
	error: 0,
	tp: 0,
	txb: 0,
	rxb: 0,
});
const missing = () =>
	Object.assign(new Error("test sysfs entry absent"), { code: "ENOENT" });

beforeEach(() => {
	links = { [wired]: ethernet, [zone]: { index: "93", assign: "1" } };
	map = { [wired]: entry(oldAddress), [zone]: entry("10.90.0.1") };
	const wifiInterfaceReaders = Reflect.get(
		wifiInterfaceCreation,
		"wifiInterfaceReaders",
	);
	if (!wifiInterfaceReaders) {
		setUplinkHealthEngineForTest(new UplinkHealthEngine());
		return;
	}
	spyOn(wifiInterfaceReaders, "pathExists").mockImplementation((path) => {
		const [, name, field] =
			/^\/sys\/class\/net\/([^/]+)(?:\/(.*))?$/.exec(String(path)) ?? [];
		return (
			!!name &&
			(field === "phy80211"
				? !!links[name]?.phy
				: field === undefined && !!links[name])
		);
	});
	if (
		"readText" in wifiInterfaceReaders &&
		typeof wifiInterfaceReaders.readText === "function"
	) {
		spyOn(wifiInterfaceReaders, "readText").mockImplementation(
			(path: string) => {
				const [, name, field] =
					/^\/sys\/class\/net\/([^/]+)\/(.+)$/.exec(path) ?? [];
				const link = name ? links[name] : undefined;
				const value =
					field === "ifindex"
						? link?.index
						: field === "phy80211/index"
							? link?.phy
							: field === "name_assign_type"
								? link?.assign
								: undefined;
				if (value === undefined) throw missing();
				return `${value}\n`;
			},
		);
	}
	setUplinkHealthEngineForTest(new UplinkHealthEngine());
});
afterEach(() => {
	installedHealth?.dispose();
	installedHealth = undefined;
	setUplinkHealthEngineForTest(null);
	jest.restoreAllMocks();
});

function replace(name: string, scenario: Scenario, publishNetif = true) {
	const prior = links[name];
	if (scenario === "vanish") {
		delete links[name];
		if (publishNetif) delete map[name];
	} else if (scenario === "radio") {
		links[name] = { index: "123", phy: "19", assign: "2" };
	} else if (scenario === "tool") {
		links[name] = { index: "124", phy: "20", assign: "3" };
		if (publishNetif) delete map[name];
	} else if (scenario === "recreated" && prior) {
		links[name] = { ...prior, index: "125" };
	} else if (scenario === "address" && publishNetif) {
		map[name] = entry(newAddress);
	}
}

function pause() {
	const reached = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	let used = false;
	return {
		async hold() {
			if (used) return;
			used = true;
			reached.resolve();
			await proceed.promise;
		},
		async during<T>(start: () => Promise<T>, change: () => void): Promise<T> {
			const operation = start();
			if (
				!(await Promise.race([
					reached.promise.then(() => true),
					operation.then(() => false),
				]))
			)
				throw new Error("named pause was not reached");
			try {
				change();
			} finally {
				proceed.resolve();
			}
			return operation;
		},
	};
}

function planDeps(
	name: string,
	zoneName = zone,
	stop?: () => Promise<void>,
): steering.SteeringStateBuilderDeps {
	return {
		netifReady: () => true,
		zonesReady: () => true,
		identityCovered: () => true,
		identityDeadlineExpired: () => true,
		interfaces: () => map,
		health: () => [],
		wifiIdentity: (iface) =>
			iface.startsWith("ra") &&
			links[iface]?.phy &&
			links[iface]?.assign !== "3"
				? `radio:${links[iface]?.phy}`
				: undefined,
		physicalIdentity: (iface) => `review:${iface}`,
		markForIdentity: stableUplinkMark,
		isBondCandidate: (iface) =>
			iface !== zoneName &&
			isBondCandidate(iface, map[iface] ?? entry(oldAddress)),
		isClientZone: (iface) =>
			iface === zoneName &&
			(zoneName !== leg || links[leg]?.index === ap.index),
		planRoute: async (route) => {
			if (route.ifname === name) await stop?.();
			return {
				...route,
				managed: false,
				table: route.ifname === other ? "105" : "104",
			};
		},
	};
}
const isCurrent = (state: PreparedSteeringState) =>
	typeof steering.isDesiredSteeringStateCurrent === "function"
		? steering.isDesiredSteeringStateCurrent(state)
		: true;

// Candidate-6 probes: do not replace product modules with copies.
test("B23: replacement during actual route-removal inventory queues only one deferred reread", async () => {
	const at = pause();
	const statuses: boolean[] = [];
	const pending: Array<() => Promise<void>> = [];
	const waits: number[] = [];
	const writes: string[][] = [];
	let armed = false;
	let reads = 0;
	links[other] = { index: "94", assign: "1" };
	map[other] = entry("198.51.100.2");
	const mark = stableUplinkMark(`review:${other}`);
	const runner: typeof run = async (_bin, args = []) => {
		if (args.join(" ") === "rule show") {
			await at.hold();
			return `110: from all fwmark 0x${mark.toString(16)}/0xffffff00 lookup 105`;
		}
		writes.push(args);
		return "";
	};
	const defaultPlan = planDeps(wired);
	const applier = new UplinkSteeringApplier({
		discoverRoutes: async () => [],
		ensureRoute: async (route) => ({ route, changed: false }),
		removeRoute: (route, current) =>
			removeUplinkRoute(route, { run: runner, current }),
		rollbackRoute: async () => {},
		applyRuleset: async () => {},
		deactivateSharing: async () => {},
		flushConntrack: async () => {},
		setIpForwarding: async () => {},
		publishFlowsReset: () => {},
	});
	const coordinator = new UplinkSteeringCoordinator({
		readDesiredState: (context) => {
			if (armed) reads++;
			return steering.readDesiredSteeringState(defaultPlan, context);
		},
		apply: (previous, next) => applier.apply(previous, next),
		isCurrent,
		schedule: (callback) => {
			pending.push(callback);
			return () => {};
		},
		waitBeforeRetry: async (delay) => {
			waits.push(delay);
		},
		publishAvailability: ({ available }) => {
			if (armed) statuses.push(available);
		},
	});
	await coordinator.requestReconcile();
	delete links[other];
	delete map[other];
	armed = true;
	await at.during(
		() => coordinator.requestReconcile(),
		() => replace(wired, "recreated"),
	);
	expect({ reads, writes, waits, pending: pending.length, statuses }).toEqual({
		reads: 1,
		writes: [],
		waits: [],
		pending: 1,
		statuses: [],
	});
});

test("B24: a stable winner does not dispatch deletion through a new netdev for a stale owned-default route", async () => {
	const at = pause();
	const writes: string[][] = [];
	const prior = `default via 198.51.100.1 dev ${other} proto 242 metric 30`;
	const priorNatural = `default via 198.51.100.1 dev ${other} proto 16 metric 100`;
	const winner = `default via 192.0.2.1 dev ${wired} proto 16 metric 600`;
	links[other] = { index: "94", assign: "1" };
	const current = captureInterface(wired);
	const runner: typeof run = async (_bin, args = []) => {
		const cmd = args.join(" ");
		if (cmd === "-N route show default")
			return `${prior}\n${priorNatural}\n${winner}`;
		if (cmd === "-6 -N route show default") {
			await at.hold();
			return "";
		}
		if (cmd.includes("route get")) return winner;
		if (cmd.includes("route show table")) return winner;
		if (
			args[0] === "route" &&
			["del", "prepend", "add", "append"].includes(args[1] ?? "")
		) {
			writes.push(args);
			return "";
		}
		throw new Error(`unexpected route call ${cmd}`);
	};
	await at.during(
		() => setDefaultRoute(wired, { runner, current }).catch(() => {}),
		() => {
			replace(other, "recreated");
		},
	);
	expect(writes.length).toBeGreaterThan(0);
	expect(
		writes.filter((args) => args[1] === "del" && args.includes(other)),
	).toEqual([]);
});

test("B26: stable Wi-Fi with an unreadable ifindex and missing PHY keeps its health result when sysfs node proves continuity", async () => {
	const physical = "wlreview";
	delete map[zone];
	delete map[wired];
	delete links[wired];
	map[physical] = entry(oldAddress);
	links[physical] = { assign: "1" };
	const fs = await import("node:fs");
	const realStat = fs.statSync;
	spyOn(fs, "statSync").mockImplementation(
		new Proxy(realStat, {
			apply(target, self, args) {
				return Reflect.apply(
					target,
					self,
					args[0] === `/sys/class/net/${physical}`
						? ["/sys/class/net/lo", ...args.slice(1)]
						: args,
				);
			},
		}),
	);
	spyOn(netdevPresence, "ifindex").mockReturnValue(undefined);
	const called: string[] = [];
	const health = new UplinkHealthRuntime({
		now: () => 10_000,
		interfaces: () => map,
		streaming: () => false,
		telemetry: () => null,
		resolveTarget: async () => "203.0.113.20",
		probe: async (name) => {
			called.push(name);
			return "success";
		},
		publish: () => {},
	});
	installedHealth = health;
	await health.tick();
	expect({
		called,
		records: health.records().map(({ iface }) => iface),
	}).toEqual({ called: [physical], records: [physical] });
});

test("B27: stable bond preserves the legacy file visibility order", async () => {
	const writes: string[] = [];
	const observed = await publishBondMapping(
		[{ iface: wired, ip: oldAddress, linkId: mintLinkId("ifname:eth96") }],
		{
			ipsFile: "ips",
			sidecarFile: "sidecar",
			writeFile: async (path) => {
				writes.push(`stage:${path.split(".")[0]}`);
			},
			renameFile: async (_from, to) => {
				writes.push(`commit:${to}`);
			},
			removeFile: async () => {},
		},
	);
	expect(observed.ok).toBe(true);
	expect(writes).toEqual([
		"stage:ips",
		"commit:ips",
		"stage:sidecar",
		"commit:sidecar",
	]);
});

test("B28: rapid A→B→A observed during apply does not publish stale readiness; later notifications still coalesce", async () => {
	const applyAt = pause();
	const rereadAt = pause();
	const pending: Array<() => Promise<void>> = [];
	const status: boolean[] = [];
	let reads = 0;
	let applies = 0;
	const coordinator = new UplinkSteeringCoordinator({
		async readDesiredState(context) {
			reads++;
			if (reads === 2) await rereadAt.hold();
			return steering.readDesiredSteeringState(planDeps(wired), context);
		},
		async apply() {
			applies++;
			if (applies === 1) await applyAt.hold();
		},
		isCurrent,
		schedule: (callback) => {
			pending.push(callback);
			return () => {};
		},
		publishAvailability: ({ available }) => status.push(available),
	});
	await applyAt.during(
		() => coordinator.requestReconcile(),
		() => {
			const before = links[wired];
			retireNetdev(wired);
			replace(wired, "recreated");
			retireNetdev(wired);
			if (before) links[wired] = before;
		},
	);
	expect({ reads, applies, status, pending: pending.length }).toEqual({
		reads: 1,
		applies: 1,
		status: [],
		pending: 1,
	});
	const read = pending.shift();
	if (!read) throw new Error("no queued reread");
	await rereadAt.during(read, () => {
		for (let i = 0; i < 4; i++) void coordinator.requestReconcile();
	});
	// The burst during the recovery read is one more read, and ready waits for it.
	expect({ reads, applies, status, pending: pending.length }).toEqual({
		reads: 3,
		applies: 2,
		status: [true],
		pending: 0,
	});
});

test("B29: a replacement in a health batch does not discard the unchanged sibling probe result", async () => {
	delete map[zone];
	links[other] = { index: "94", assign: "1" };
	map[other] = entry("198.51.100.2");
	const health = new UplinkHealthRuntime({
		now: () => 10_000,
		interfaces: () => map,
		streaming: () => false,
		telemetry: () => null,
		resolveTarget: async () => "203.0.113.20",
		probe: async (name) => {
			if (name === wired) {
				retireNetdev(other);
				replace(other, "recreated");
			}
			return "success";
		},
		publish: () => {},
	});
	installedHealth = health;
	const failure = await health.tick().catch((error: unknown) => error);
	expect({
		error: failure instanceof Error ? failure.name : null,
		records: health.records().map(({ iface }) => iface),
	}).toEqual({ error: null, records: [wired] });
});

test("B30: repeated unrelated flaps do not starve an already probed and unchanged gateway winner", async () => {
	delete map[zone];
	links[other] = { index: "94", assign: "1" };
	map[other] = entry("198.51.100.2");
	const installs: string[] = [];
	const attempts: boolean[] = [];
	for (let flap = 0; flap < 4; flap++) {
		const at = pause();
		attempts.push(
			await at.during(
				() =>
					updateGw({
						isRealDevice: async () => true,
						resolve: async () => ({ addrs: ["203.0.113.20"], fromCache: true }),
						validateDns: () => {},
						checkConnectivity: async () => false,
						interfaces: () => map,
						eligible: () => true,
						defaultInterface: async () => wired,
						installRoute: async (name) => {
							installs.push(name);
						},
						probes: {
							probeRepository: async (name) => {
								if (name === wired) await at.hold();
								return {
									...deriveVerdict([]),
									ipv4: "ok" as const,
									used: "ipv4" as const,
								};
							},
							probeViaDevice: async () => true,
							probeViaSourceIp: async () => true,
						},
					}),
				() => {
					links[other] = { index: String(100 + flap), assign: "1" };
				},
			),
		);
	}
	expect({ installs, attempts }).toEqual({
		installs: [wired, wired, wired, wired],
		attempts: [true, true, true, true],
	});
});

test("B31: an admitted bond row that switches to AP before the commit must not reach the sender", async () => {
	const at = pause();
	const live = getNetworkInterfaces();
	live[radio] = entry(oldAddress);
	links[radio] = wifi;
	const commits: string[] = [];
	try {
		await at.during(
			() =>
				prepareSrtlaIpAddresses("203.0.113.20", {
					isLocal: () => false,
					localList: () => [],
					bondedList: genSrtlaBondEntries,
					writeList: (entries, current) =>
						publishBondMapping(
							entries,
							{
								ipsFile: "ips",
								sidecarFile: "sidecar",
								writeFile: async (path) => {
									if (path.startsWith("ips.")) await at.hold();
								},
								renameFile: async (_from, to) => {
									commits.push(to);
								},
								removeFile: async () => {},
							},
							current,
						),
				}).catch((error: unknown) => error),
			() => {
				live[radio] = {
					...entry(oldAddress),
					enabled: false,
					error: NETIF_ERR_HOTSPOT,
				};
			},
		);
		expect(genSrtlaBondEntries()).toEqual([]);
		expect(commits).toEqual([]);
	} finally {
		delete live[radio];
	}
});

test("B32: after a live clap binding is withdrawn during rule inventory, do not install the former client zone", async () => {
	const at = pause();
	delete map[zone];
	links[leg] = ap;
	map[leg] = entry("10.90.0.1");
	let owner = true;
	const staged: string[] = [];
	const stateDeps = {
		...planDeps(wired, leg),
		isClientZone: (name: string) => name === leg && owner,
	};
	const applier = new UplinkSteeringApplier({
		discoverRoutes: async () => {
			await at.hold();
			return [];
		},
		ensureRoute: async (route) => ({ route, changed: false }),
		removeRoute: async () => {},
		rollbackRoute: async () => {},
		applyRuleset: async (rules) => {
			if (rules.includes(leg)) staged.push(leg);
		},
		deactivateSharing: async () => {},
		flushConntrack: async () => {},
		setIpForwarding: async () => {},
		publishFlowsReset: () => {},
	});
	const desired = await steering.readDesiredSteeringState(stateDeps);
	if (
		"pending" in desired ||
		!desired.clientZones.some(({ ifname }) => ifname === leg)
	)
		throw new Error("missing registered-clap control");
	await at.during(
		() => applier.apply(undefined, desired).catch((error: unknown) => error),
		() => {
			owner = false;
		},
	);
	expect(staged).toEqual([]);
});

test("normal control: four consecutive detected apply-time replacements are rate limited one-at-a-time and settle once", async () => {
	const pending: Array<() => Promise<void>> = [];
	const status: boolean[] = [];
	let reads = 0;
	let applies = 0;
	const coordinator = new UplinkSteeringCoordinator({
		async readDesiredState(ctx) {
			reads++;
			return steering.readDesiredSteeringState(planDeps(wired), ctx);
		},
		async apply() {
			applies++;
			if (applies <= 4) {
				await Promise.resolve();
				links[wired] = { ...ethernet, index: String(100 + applies) };
			}
		},
		isCurrent,
		schedule: (f, delay) => {
			expect(delay).toBeGreaterThan(0);
			pending.push(f);
			return () => {};
		},
		publishAvailability: ({ available }) => status.push(available),
	});
	await coordinator.requestReconcile();
	for (let n = 1; n <= 4; n++) {
		expect({ reads, applies, pending: pending.length, status }).toEqual({
			reads: n,
			applies: n,
			pending: 1,
			status: [],
		});
		const f = pending.shift();
		if (!f) throw new Error("missing reread");
		await f();
	}
	expect({ reads, applies, pending: pending.length, status }).toEqual({
		reads: 5,
		applies: 5,
		pending: 0,
		status: [true],
	});
});
