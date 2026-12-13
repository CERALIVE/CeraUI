import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { logger } from "../helpers/logger.ts";
import type { run } from "../helpers/run.ts";
import { mintLinkId } from "../modules/modems/physical-identity.ts";
import { eligibleProbeCandidates } from "../modules/network/connectivity-candidates.ts";
import {
	type GatewayElectionDeps,
	setDefaultRoute,
	updateGw,
} from "../modules/network/gateways.ts";
import {
	captureInterface,
	InterfaceReplacedError,
} from "../modules/network/interface-effect.ts";
import * as lifetime from "../modules/network/netdev-lifetime.ts";
import {
	getNetworkInterfaces,
	isBondCandidate,
	NETIF_ERR_HOTSPOT,
	type NetworkInterface,
} from "../modules/network/network-interfaces.ts";
import {
	UplinkHealthEngine,
	type UplinkHealthRecord,
} from "../modules/network/uplink-health/model.ts";
import { UplinkHealthRuntime } from "../modules/network/uplink-health/runtime.ts";
import { setUplinkHealthEngineForTest } from "../modules/network/uplink-health/state.ts";
import { applyNftablesRules } from "../modules/network/uplink-sharing.ts";
import {
	type PreparedSteeringState,
	UplinkSteeringApplier,
} from "../modules/network/uplink-steering/applier.ts";
import { UplinkSteeringCoordinator } from "../modules/network/uplink-steering/coordinator.ts";
import {
	ensureUplinkRoute,
	removeUplinkRoute,
	rollbackUplinkRoute,
} from "../modules/network/uplink-steering/route-manager.ts";
import { stableUplinkMark } from "../modules/network/uplink-steering/ruleset.ts";
import * as steering from "../modules/network/uplink-steering/state-builder.ts";
import { publishBondMapping } from "../modules/streaming/bind-map-writer.ts";
import type { LinkTelemetryMessage } from "../modules/streaming/link-telemetry-rows.ts";
import {
	genSrtlaBondEntries,
	genSrtlaBondEntriesForLocalIpAddress,
} from "../modules/streaming/srtla.ts";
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
const scenarios = [
	"stable",
	"vanish",
	"radio",
	"tool",
	"recreated",
	"address",
] as const;
type Scenario = (typeof scenarios)[number];
type Evidence = {
	readonly index?: string;
	readonly phy?: string;
	readonly assign: string;
	readonly node?: string;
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
	spyOn(wifiInterfaceReaders, "readdir").mockImplementation(() =>
		Object.keys(links),
	);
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
	spyOn(lifetime, "readNetdevWitness").mockImplementation((name) => ({
		ifindex: links[name]?.index ? Number(links[name]?.index) : undefined,
		node: links[name]?.node,
		present: links[name] !== undefined,
	}));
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
			(iface.startsWith("ra") || iface.startsWith("wl")) &&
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
const isFencedBuild = Reflect.has(steering, "isDesiredSteeringStateCurrent");
const isCurrent = (state: PreparedSteeringState) =>
	isFencedBuild ? steering.isDesiredSteeringStateCurrent(state) : true;

const steps = [
	"discover",
	"ensure",
	"ruleset",
	"forwarding",
	"flush",
	"remove",
	"rollback",
	"cleanup",
] as const;
type Step = (typeof steps)[number];
function rig(name: string, step: Step, zoneName = zone) {
	const at = pause();
	let armed = false;
	let failOnce = true;
	let phase = 0;
	let failedActivate = false;
	const rulesets: Array<{ readonly text: string; readonly phase: number }> = [];
	const published: Array<{
		readonly address: string | undefined;
		readonly same: boolean;
		readonly phase: number;
	}> = [];
	let reads = 0;
	let reread: (() => Promise<void>) | undefined;
	let ensures = 0;
	const hold = (site: Step) =>
		armed && step === site ? at.hold() : Promise.resolve();
	const applier = new UplinkSteeringApplier({
		discoverRoutes: async () => {
			await hold("discover");
			return [];
		},
		ensureRoute: async (route) => {
			if (route.ifname === name) {
				ensures++;
				await hold("ensure");
			}
			return { route, changed: true };
		},
		rollbackRoute: async () => {
			await hold("rollback");
		},
		removeRoute: async () => {
			await hold("remove");
		},
		applyRuleset: async (text, mode, current) => {
			if (
				armed &&
				step === "rollback" &&
				failOnce &&
				mode === "reload" &&
				text.includes(name)
			) {
				failOnce = false;
				failedActivate = true;
				throw new Error("synthetic nft reload refused");
			}
			await hold("ruleset");
			if (current?.() === false) return;
			rulesets.push({ text, phase });
		},
		deactivateSharing: async () => undefined,
		flushConntrack: async () => {
			await hold("flush");
		},
		setIpForwarding: async () => {
			await hold("forwarding");
		},
		publishFlowsReset: () => undefined,
	});
	const deps = {
		readDesiredState: (ctx: steering.SteeringReadinessContext) => {
			reads++;
			return steering.readDesiredSteeringState(planDeps(name, zoneName), ctx);
		},
		apply: (
			previous: PreparedSteeringState | undefined,
			next: PreparedSteeringState,
		) => applier.apply(previous, next),
		isCurrent,
		async retryCleanup() {
			await hold("cleanup");
			await applier.retryPendingCleanup();
		},
		async waitBeforeRetry() {
			return;
		},
		schedule: (next: () => Promise<void>) => {
			reread = next;
			return () => {
				reread = undefined;
			};
		},
		publishAvailability: (status: { readonly available: boolean }) => {
			const state = coordinator.appliedState();
			if (!status.available || !state) return;
			published.push({
				address: state.routes.find((route) => route.ifname === name)
					?.sourceAddress,
				same: isCurrent(state),
				phase,
			});
		},
	};
	const coordinator = new UplinkSteeringCoordinator(deps);
	return {
		coordinator,
		published,
		rulesets,
		get reread() {
			return reread;
		},
		get ensures() {
			return ensures;
		},
		get reads() {
			return reads;
		},
		get failedActivate() {
			return failedActivate;
		},
		go: (change: () => void) => {
			armed = true;
			return at.during(
				() => coordinator.requestReconcile(),
				() => {
					phase++;
					change();
				},
			);
		},
	};
}

for (const name of [wired, radio]) {
	for (const step of steps) {
		for (const scenario of scenarios) {
			test(`steering ${name} ${step} ${scenario}: do not publish an old route`, async () => {
				if (name === radio) {
					delete links[wired];
					delete map[wired];
					links[name] = wifi;
					map[name] = entry(oldAddress);
				}
				const runtime = rig(name, step);
				if (step === "flush" || step === "remove" || step === "rollback") {
					links[other] = { index: "94", assign: "1" };
					map[other] = entry("198.51.100.2");
					await runtime.coordinator.requestReconcile();
					if (step !== "rollback") {
						delete links[other];
						delete map[other];
					} else map[other] = entry("198.51.100.3");
				}
				await runtime.go(() => replace(name, scenario));
				if (step === "rollback") expect(runtime.failedActivate).toBe(true);
				const after = runtime.published.filter(
					(status) => status.phase === 1 && status.address !== undefined,
				);
				if (scenario === "stable")
					expect(
						runtime.coordinator
							.appliedState()
							?.routes.find((route) => route.ifname === name)?.sourceAddress,
					).toBe(oldAddress);
				else if (scenario === "address")
					expect(
						after.filter((status) => status.address === oldAddress),
					).toEqual([]);
				else expect(after.filter((status) => !status.same)).toEqual([]);
			});
		}
	}
}

for (const step of [
	"discover",
	"ruleset",
	"flush",
	"remove",
	"cleanup",
] as const) {
	test(`steering ${step}: foreign clap AP never receives a zone after replacement`, async () => {
		delete map[zone];
		links[leg] = ap;
		map[leg] = entry("10.90.0.1");
		const runtime = rig(wired, step, leg);
		if (step === "flush" || step === "remove") {
			links[other] = { index: "94", assign: "1" };
			map[other] = entry("198.51.100.2");
			await runtime.coordinator.requestReconcile();
			delete links[other];
			delete map[other];
		}
		await runtime.go(() => {
			links[leg] = { ...ap, index: "126", phy: "18" };
		});
		expect(
			runtime.rulesets.filter(
				({ text, phase }) => phase === 1 && text.includes(leg),
			),
		).toEqual([]);
	});
}

for (const atSite of ["DNS target", "bound probe"] as const) {
	for (const name of [wired, radio])
		for (const scenario of scenarios) {
			test(`health ${name} ${atSite} ${scenario}: results only for the probed lifetime`, async () => {
				delete map[zone];
				if (name === radio) {
					delete links[wired];
					delete map[wired];
					links[name] = wifi;
					map[name] = entry(oldAddress);
				}
				const at = pause();
				const called: string[] = [];
				installedHealth = new UplinkHealthRuntime({
					now: () => 10_000,
					interfaces: () => map,
					streaming: () => false,
					telemetry: () => null,
					async resolveTarget() {
						if (atSite === "DNS target") await at.hold();
						return "203.0.113.20";
					},
					async probe(ifname) {
						called.push(ifname);
						if (atSite === "bound probe") await at.hold();
						return "success";
					},
					publish: () => undefined,
				});
				const health = installedHealth;
				await at.during(
					() => health.tick(),
					() => replace(name, scenario),
				);
				expect(health.records().map(({ iface }) => iface)).toEqual(
					scenario === "stable" ? [name] : [],
				);
				if (atSite === "DNS target" && scenario !== "stable")
					expect(called).toEqual([]);
			});
		}
}

const gatewaySites = [
	"default interface",
	"repository",
	"device probe",
	"route inventory",
	"route table",
] as const;
type GatewaySite = (typeof gatewaySites)[number];
function gateway(name: string, site: GatewaySite) {
	const at = pause();
	const writes: string[][] = [];
	const bound: string[] = [];
	let preference = "";
	const runner: typeof run = async (_command, args) => {
		const cmd = args?.join(" ");
		if (cmd === "-N route show default") {
			if (site === "route inventory") await at.hold();
			return `default via 198.51.100.1 dev ${other} proto 16 metric 100`;
		}
		if (cmd === "-6 -N route show default") return "";
		if (cmd === `-N route show table ${name} default`) {
			if (site === "route table") await at.hold();
			return links[name]
				? `default via 192.0.2.1 dev ${name} proto 16 metric 600`
				: "";
		}
		if (cmd === "-N route get 203.0.113.254 fibmatch") return preference;
		if (args?.[0] === "route") {
			if (!links[name]) throw new Error("kernel rejects nonexistent interface");
			writes.push(args);
			preference = args.slice(2).join(" ");
			return "";
		}
		throw new Error(`unhandled synthetic ip command ${cmd}`);
	};
	const deps: GatewayElectionDeps = {
		isRealDevice: async () => true,
		resolve: async () => ({ addrs: ["203.0.113.20"], fromCache: true }),
		validateDns: () => undefined,
		checkConnectivity: async () => false,
		interfaces: () => map,
		eligible: () => true,
		async defaultInterface() {
			if (site === "default interface") await at.hold();
			return undefined;
		},
		installRoute: (ifname, family, current) =>
			setDefaultRoute(ifname, { runner, family, current }),
		probes: {
			async probeRepository() {
				if (site === "repository") await at.hold();
				return deriveVerdict([]);
			},
			async probeViaDevice(_addr, ifname) {
				bound.push(ifname);
				if (site === "device probe") await at.hold();
				return true;
			},
			probeViaSourceIp: async () => {
				throw new Error("unexpected source-IP probe");
			},
		},
	};
	return {
		writes,
		bound,
		run: (change: () => void) => at.during(() => updateGw(deps), change),
	};
}
for (const site of gatewaySites)
	for (const name of [wired, radio])
		for (const scenario of scenarios) {
			test(`gateway ${name} ${site} ${scenario}: no stale owned default route`, async () => {
				delete map[zone];
				if (name === radio) {
					delete links[wired];
					delete map[wired];
					links[name] = wifi;
					map[name] = entry(oldAddress);
				}
				const gatewayRun = gateway(name, site);
				const success = await gatewayRun.run(() => replace(name, scenario));
				if (scenario === "stable") {
					expect(gatewayRun.writes[0]?.slice(0, 7)).toEqual([
						"route",
						"prepend",
						"default",
						"via",
						"192.0.2.1",
						"dev",
						name,
					]);
					expect(success).toBe(true);
				} else if (scenario === "vanish" && site === "route inventory") {
					expect(gatewayRun.writes).toEqual([]);
				} else {
					expect(gatewayRun.writes).toEqual([]);
					expect(success).toBe(false);
				}
			});
		}

test("gateway never sends repository or connectivity probes through a tool replacement after default-interface inventory", async () => {
	delete map[zone];
	const gatewayRun = gateway(wired, "default interface");
	await gatewayRun.run(() => replace(wired, "tool", false));
	expect(gatewayRun.bound).toEqual([]);
});

test("a retired wired interface is not admitted by a later bond or connectivity read", async () => {
	delete map[zone];
	expect(isBondCandidate(wired, map[wired] ?? entry(oldAddress))).toBe(true);
	expect(eligibleProbeCandidates(map).map(({ name }) => name)).toEqual([wired]);
	const at = pause();
	await at.during(
		async () => {
			await at.hold();
		},
		() => replace(wired, "vanish"),
	);
	expect(eligibleProbeCandidates(map).map(({ name }) => name)).toEqual([]);
});

test("cleanup-only replacement schedules exactly one reread", async () => {
	const runtime = rig(wired, "cleanup");
	await runtime.go(() => replace(wired, "recreated"));
	expect(runtime.reads).toBe(1);
	expect(runtime.reread).toBeDefined();
	await runtime.reread?.();
	const state = runtime.coordinator.appliedState();
	expect(state && isCurrent(state)).toBe(true);
	expect(runtime.reads).toBe(2);
});

test("rollback cannot restore a previous zone to a foreign clap interface", async () => {
	delete map[zone];
	links[leg] = ap;
	map[leg] = entry("10.90.0.1");
	links[other] = { index: "94", assign: "1" };
	map[other] = entry("198.51.100.2");
	const at = pause();
	let armed = false;
	let reloadCount = 0;
	const rollbackZones: boolean[] = [];
	const applier = new UplinkSteeringApplier({
		discoverRoutes: async () => [],
		ensureRoute: async (route) => ({ route, changed: true }),
		rollbackRoute: async () => undefined,
		removeRoute: async () => {
			if (armed) await at.hold();
		},
		applyRuleset: async (text) => {
			if (!armed) return;
			reloadCount++;
			if (reloadCount >= 2) rollbackZones.push(text.includes(leg));
		},
		deactivateSharing: async () => undefined,
		flushConntrack: async () => undefined,
		setIpForwarding: async () => undefined,
		publishFlowsReset: () => undefined,
	});
	const prev = await steering.readDesiredSteeringState(planDeps(wired, leg));
	if ("pending" in prev)
		throw new Error("probe precondition: previous plan missing");
	await applier.apply(undefined, prev);
	delete links[other];
	delete map[other];
	const next = await steering.readDesiredSteeringState(planDeps(wired, leg));
	if ("pending" in next)
		throw new Error("probe precondition: desired plan missing");
	armed = true;
	const outcome = await at.during(
		() => applier.apply(prev, next).catch((error: unknown) => error),
		() => {
			links[leg] = { ...ap, index: "126", phy: "18" };
		},
	);
	expect(outcome).toBeInstanceOf(Error);
	expect(rollbackZones).toEqual([false]);
});

for (const topology of [
	"stable",
	"four replacements",
	"same ifindex",
	"stable modem",
	"stable wifi",
] as const) {
	test(`normal comparison ${topology}`, async () => {
		const name =
			topology === "stable modem"
				? "usb96"
				: topology === "stable wifi"
					? "wlan96"
					: wired;
		if (name !== wired) {
			delete links[wired];
			delete map[wired];
			links[name] = name.startsWith("wl") ? wifi : ethernet;
			map[name] = entry(oldAddress);
		}
		if (topology === "same ifindex")
			links[name] = { ...ethernet, node: "original" };
		const trace: string[] = [];
		let reread: (() => Promise<void>) | undefined;
		let scheduled = 0;
		const coordinator = new UplinkSteeringCoordinator({
			readDesiredState: (context) => {
				trace.push("read");
				return steering.readDesiredSteeringState(planDeps(name), context);
			},
			async apply() {
				trace.push("apply");
				await Promise.resolve();
				if (topology === "four replacements" && trace.length === 2)
					replace(name, "recreated");
				if (topology === "same ifindex" && trace.length === 2)
					links[name] = { ...ethernet, node: "replacement" };
			},
			publishAvailability: ({ available }) =>
				trace.push(available ? "ready" : "withheld"),
			isCurrent,
			schedule: (callback) => {
				scheduled++;
				reread = callback;
				return () => {
					reread = undefined;
				};
			},
		});
		await coordinator.requestReconcile();
		if (
			(topology === "four replacements" || topology === "same ifindex") &&
			isFencedBuild
		) {
			expect(trace).toEqual(["read", "apply"]);
			for (const index of topology === "four replacements"
				? [126, 127, 128]
				: []) {
				links[name] = { ...ethernet, index: String(index) };
				await coordinator.requestReconcile();
			}
			expect(scheduled).toBe(1);
			expect(trace).toEqual(["read", "apply"]);
			// The burst is over before the queued reread, not one fresh apply per event.
			const settle = reread;
			expect(settle).toBeDefined();
			// Replace only during the initial apply.
			await settle?.();
			expect(trace).toEqual(["read", "apply", "read", "apply", "ready"]);
			expect(scheduled).toBe(1);
		} else expect(trace).toEqual(["read", "apply", "ready"]);
		console.log("NORMAL", topology, JSON.stringify({ trace, scheduled }));
	});
}

test("normal comparison wired stable with temporarily unreadable ifindex and no PHY", async () => {
	delete map[zone];
	links[wired] = { ...ethernet, node: "original" };
	const health = new UplinkHealthRuntime({
		now: () => 10_000,
		interfaces: () => map,
		streaming: () => false,
		telemetry: () => null,
		resolveTarget: async () => {
			links[wired] = { assign: "1", node: "original" };
			return "203.0.113.20";
		},
		probe: async () => "success",
		publish: () => undefined,
	});
	installedHealth = health;
	await health.tick();
	console.log(
		"NORMAL transient no-ifindex",
		health.records().map(({ iface }) => iface),
	);
	expect(health.records().map(({ iface }) => iface)).toEqual([wired]);
});

for (const name of [wired, radio])
	for (const site of [
		"IP temp write",
		"sidecar temp write",
		"IP rename",
	] as const)
		for (const scenario of [...scenarios, "authority"] as const) {
			test(`bond ${name} ${site} ${scenario}: do not commit the admitted old IP or binding`, async () => {
				const at = pause();
				const admitted = getNetworkInterfaces();
				if (name === radio) links[name] = wifi;
				admitted[name] = entry(oldAddress);
				const files = new Map<string, string>();
				const commits: string[] = [];
				try {
					expect(genSrtlaBondEntries().map(({ iface }) => iface)).toEqual([
						name,
					]);
					const published = await at.during(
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
											async writeFile(path, body) {
												files.set(path, body);
												if (
													(path.startsWith("ips.") &&
														site === "IP temp write") ||
													(path.startsWith("sidecar.") &&
														site === "sidecar temp write")
												)
													await at.hold();
											},
											async renameFile(from, to) {
												const body = files.get(from);
												if (body === undefined)
													throw new Error("missing prepared bytes");
												files.set(to, body);
												files.delete(from);
												commits.push(to);
												if (to === "ips" && site === "IP rename")
													await at.hold();
											},
											async removeFile(path) {
												files.delete(path);
											},
										},
										current,
									).catch(
										() =>
											({
												ok: false,
												reason: "ips_write_failed",
												changed: false,
											}) as const,
									),
							}),
						() => {
							if (scenario === "authority") {
								admitted[name] = {
									...entry(oldAddress),
									enabled: false,
									error: NETIF_ERR_HOTSPOT,
								};
								return;
							}
							replace(name, scenario);
							if (scenario === "vanish" || scenario === "tool")
								delete admitted[name];
							if (scenario === "address") admitted[name] = entry(newAddress);
						},
					);
					if (scenario === "stable") {
						expect(published.ok).toBe(true);
						expect(files.get("ips")?.trim()).toBe(oldAddress);
						expect(commits).toEqual(["ips", "sidecar"]);
					} else {
						expect(files.get("sidecar")?.includes(oldAddress) ?? false).toBe(
							false,
						);
						// Legacy publication precedes sidecar I/O; it was authorized when dispatched.
						expect(commits).toEqual(site === "IP temp write" ? [] : ["ips"]);
					}
				} finally {
					delete admitted[name];
				}
			});
		}

for (const name of [wired, radio])
	for (const scenario of scenarios) {
		test(`steering writes no table route or rules after stale route inventory: ${name} ${scenario}`, async () => {
			if (name === radio) {
				delete links[wired];
				delete map[wired];
				links[name] = wifi;
				map[name] = entry(oldAddress);
			}
			const plan = await steering.readDesiredSteeringState(planDeps(name));
			if ("pending" in plan) throw new Error("plan not built");
			const route = plan.routes.find((route) => route.ifname === name);
			if (!route) throw new Error("no selected uplink");
			const at = pause();
			const writes: string[][] = [];
			const deps = {
				current: () => isCurrent(plan),
				run: async (_bin: string, argv: string[]) => {
					if (argv[0] === "rule" && argv[1] === "show") return "";
					if (argv[0] === "route" && argv[1] === "show") {
						await at.hold();
						return "";
					}
					writes.push(argv);
					return "";
				},
			};
			const provisioned = await at.during(
				() =>
					ensureUplinkRoute(
						{
							...route,
							managed: true,
							defaultRouteArgv: [
								"route",
								"replace",
								"table",
								route.table,
								"default",
								"dev",
								name,
							],
						},
						deps,
					).catch((err: unknown) => err),
				() => replace(name, scenario),
			);
			if (scenario === "stable") {
				expect(provisioned).toMatchObject({
					createdTableRoute: true,
					createdFwmarkRule: true,
				});
				expect(writes.map((argv) => argv[0])).toEqual(["route", "rule"]);
			} else {
				expect(provisioned).toBeInstanceOf(Error);
				expect(writes).toEqual([]);
			}
		});
	}

for (const stage of ["stage", "validate", "renamed", "started"] as const) {
	test(`stale foreign clap rules cannot pass the next dispatch after ${stage}`, async () => {
		delete map[zone];
		links[leg] = ap;
		map[leg] = entry("10.90.0.1");
		const plan = await steering.readDesiredSteeringState(planDeps(wired, leg));
		if ("pending" in plan) throw new Error("plan not built");
		const at = pause();
		const effects: string[] = [];
		const checks = { current: () => isCurrent(plan) };
		const outcome = await at.during(
			() =>
				applyNftablesRules(
					"fixture rules",
					{
						readFile: async () => undefined,
						writeFile: async () => {
							if (stage === "stage") await at.hold();
						},
						renameFile: async () => {
							effects.push("rename");
							if (stage === "renamed") await at.hold();
						},
						removeFile: async () => {},
						run: async (bin, args) => {
							if (bin === "nft" && stage === "validate") await at.hold();
							if (bin === "systemctl" && args[0] !== "stop") {
								effects.push(args[0] ?? "unknown");
								if (args[0] === "start" && stage === "started") await at.hold();
							}
							return "";
						},
					},
					"activate",
					checks,
				).catch((err: unknown) => err),
			() => {
				links[leg] = { ...ap, index: "94", phy: "66" };
			},
		);
		expect(outcome).toBeInstanceOf(Error);
		expect(effects).toEqual(
			stage === "started"
				? ["rename", "start"]
				: stage === "renamed"
					? ["rename"]
					: [],
		);
	});
}

test("a same-subnet receiver does not turn a clap AP or tool-created interface into a sender link", () => {
	const live = getNetworkInterfaces();
	const tools = "eth76";
	links[leg] = ap;
	links[tools] = { index: "125", phy: "21", assign: "3" };
	live[leg] = { ...entry("192.0.2.2"), enabled: false, error: 2 };
	live[tools] = entry("192.0.2.3");
	live[wired] = entry(oldAddress);
	try {
		expect(
			genSrtlaBondEntriesForLocalIpAddress("192.0.2.1").map(
				({ iface }) => iface,
			),
		).toEqual([wired]);
	} finally {
		delete live[leg];
		delete live[tools];
		delete live[wired];
	}
});

for (const hardware of ["wired", "wifi"] as const)
	for (const phase of [
		"same inventory",
		"next inventory",
		"FIB lookup",
		"delete sibling",
	] as const) {
		test(`owned default target cannot be reused after ${phase} (${hardware})`, async () => {
			const departed = hardware === "wired" ? other : radio;
			links[departed] = {
				...(hardware === "wired" ? ethernet : wifi),
				index: "94",
			};
			const peer = "eth98";
			links[peer] = { ...ethernet, index: "95" };
			const at = pause();
			const writes: string[][] = [];
			const owned = `default via 198.51.100.1 dev ${departed} proto 242 metric 300`;
			const first = `default via 198.51.100.3 dev ${peer} proto 242 metric 200`;
			const runner: typeof run = async (_bin, args = []) => {
				const cmd = args.join(" ");
				if (cmd === "-N route show default") {
					if (phase === "same inventory") await at.hold();
					return `${first}\n${owned}\ndefault via 192.0.2.1 dev ${wired} proto 16 metric 600\ndefault via 198.51.100.3 dev ${peer} proto 16 metric 100`;
				}
				if (cmd === "-6 -N route show default") {
					if (phase === "next inventory") await at.hold();
					return "";
				}
				if (args.includes("fibmatch")) {
					if (phase === "FIB lookup") await at.hold();
					const addition = writes.find((a) => a[1] === "prepend");
					return addition?.slice(2).join(" ") ?? "";
				}
				writes.push(args);
				if (
					phase === "delete sibling" &&
					args[1] === "del" &&
					args.includes(peer)
				)
					await at.hold();
				return "";
			};
			const revoked = await at.during(
				() =>
					setDefaultRoute(wired, {
						runner,
						current: captureInterface(wired),
					}).catch((e: unknown) => e),
				() => replace(departed, "recreated"),
			);
			expect(revoked).toBeInstanceOf(InterfaceReplacedError);
			expect(writes.filter((args) => args.includes(departed))).toEqual([]);
		});
	}

for (const kind of ["vanish", "recreated", "address"] as const) {
	test(`a completed health probe cannot publish across a later batch after ${kind}`, async () => {
		delete map[zone];
		for (const [i, name] of ["eth91", "eth92", "eth93"].entries()) {
			links[name] = { ...ethernet, index: String(i + 50) };
			map[name] = entry(`192.0.2.${i + 52}`);
		}
		const at = pause();
		const publications: string[][] = [];
		const health = new UplinkHealthRuntime({
			now: () => 10000,
			interfaces: () => map,
			streaming: () => false,
			telemetry: () => null,
			resolveTarget: async () => "203.0.113.20",
			probe: async (name) => {
				if (name === "eth93") await at.hold();
				return "success";
			},
			publish: (rows) => publications.push(rows.map((row) => row.iface).sort()),
		});
		installedHealth = health;
		await at.during(
			() => health.tick(),
			() => replace(wired, kind),
		);
		expect(publications).toEqual([["eth91", "eth92", "eth93"]]);
	});
}

for (const registrar of [radio, other]) {
	test(`prepared Wi-Fi rule only depends on the selected registration (${registrar})`, async () => {
		delete links[wired];
		delete map[wired];
		links[radio] = wifi;
		map[radio] = entry(oldAddress);
		let registered = true;
		const original = planDeps(radio);
		const plan = await steering.readDesiredSteeringState({
			...original,
			wifiIdentity: (name) =>
				registered || name !== registrar
					? original.wifiIdentity(name)
					: undefined,
		});
		if ("pending" in plan) throw new Error("plan not built");
		expect(plan.uplinks).toHaveLength(1);
		registered = false;
		expect(isCurrent(plan)).toBe(registrar !== radio);
	});
}

test("withdrawing the last zone while planning is a detected replacement", async () => {
	let bound = true;
	const at = pause();
	const original = planDeps(wired, zone, at.hold);
	const plan = await at.during(
		() =>
			steering.readDesiredSteeringState({
				...original,
				isClientZone: (name, live) =>
					bound && original.isClientZone(name, live),
			}),
		() => {
			bound = false;
		},
	);
	expect(plan).toEqual({ pending: true, netifReady: true, reason: "replaced" });
});

const healthRow = (
	iface: string,
	state: UplinkHealthRecord["state"],
	weight: number,
): UplinkHealthRecord => ({
	iface,
	kind: "ethernet",
	state,
	weight,
	lastTransition: 0,
	staleAt: 0,
	probes: { successes: 0, failures: 0 },
	signals: {},
});

function useRadio(name: string): void {
	if (name !== radio) return;
	delete links[wired];
	delete map[wired];
	links[name] = wifi;
	map[name] = entry(oldAddress);
}

const accessDenied = () =>
	Object.assign(new Error("cleanup refused"), { code: "EACCES" });

for (const name of [wired, radio])
	for (const kind of scenarios.filter((scenario) => scenario !== "stable"))
		test(`a health change during the recovery read is not lost: ${name} ${kind}`, async () => {
			useRadio(name);
			// Without its netdev or identity the name is no longer an uplink to plan for.
			const planned = !(
				kind === "vanish" ||
				kind === "tool" ||
				(kind === "radio" && name === wired)
			);
			let health: UplinkHealthRecord[] = [];
			const recovery = pause();
			let planning = 0;
			const scheduled: Array<() => Promise<void>> = [];
			const applied: string[][] = [];
			const ready: string[][] = [];
			const coordinator: UplinkSteeringCoordinator =
				new UplinkSteeringCoordinator({
					readDesiredState: (context) => {
						const plan = planDeps(name);
						return steering.readDesiredSteeringState(
							{
								...plan,
								health: () => health,
								planRoute: async (route) => {
									planning++;
									if (planning === 1) replace(name, kind);
									if (planning === 2) await recovery.hold();
									return plan.planRoute(route);
								},
							},
							context,
						);
					},
					apply: async (_previous, next) => {
						applied.push(next.uplinks.map(({ ifname }) => ifname));
					},
					isCurrent,
					publishAvailability: ({ available }) => {
						if (!available) return;
						ready.push(
							coordinator.appliedState()?.uplinks.map(({ ifname }) => ifname) ??
								[],
						);
					},
					schedule: (callback) => {
						scheduled.push(callback);
						return () => {};
					},
				});
			await coordinator.requestReconcile();
			expect({ applied, ready, scheduled: scheduled.length }).toEqual({
				applied: [],
				ready: [],
				scheduled: 1,
			});
			const reread = scheduled.shift();
			if (!reread) throw new Error("no queued reread");
			const down = () => {
				health = [healthRow(name, "down", 0)];
				void coordinator.requestReconcile();
			};
			if (planned) await recovery.during(reread, down);
			else {
				down();
				await reread();
			}
			for (let guard = 0; scheduled.length > 0 && guard < 4; guard++)
				await scheduled.shift()?.();
			// The recovery plan applies with the health read at its start; the
			// notification gives one more read, and ready waits for that settled pass.
			expect({ applied, ready, scheduled: scheduled.length }).toEqual({
				applied: planned ? [[name], []] : [[]],
				ready: [[]],
				scheduled: 0,
			});
		});

for (const phase of [
	"stable read",
	"recovery read",
	"recovery apply",
	"pending reread",
] as const)
	for (const burst of [1, 3, 8])
		test(`a burst of ${burst} notification(s) during the ${phase} adds one read at most`, async () => {
			const at = pause();
			const trace: string[] = [];
			const scheduled: Array<() => Promise<void>> = [];
			let reads = 0;
			const coordinator: UplinkSteeringCoordinator =
				new UplinkSteeringCoordinator({
					async readDesiredState(context) {
						reads++;
						trace.push("read");
						if (
							(phase === "stable read" && reads === 1) ||
							(phase === "recovery read" && reads === 2)
						)
							await at.hold();
						return steering.readDesiredSteeringState(planDeps(wired), context);
					},
					async apply() {
						trace.push("apply");
						if (phase !== "stable read" && reads === 1)
							replace(wired, "recreated");
						if (phase === "recovery apply" && reads === 2) notify();
					},
					isCurrent,
					publishAvailability: ({ available }) =>
						trace.push(available ? "ready" : "unavailable"),
					schedule: (callback) => {
						scheduled.push(callback);
						return () => {};
					},
				});
			const notify = () => {
				for (let i = 0; i < burst; i++) void coordinator.requestReconcile();
			};
			if (phase === "stable read") {
				await at.during(() => coordinator.requestReconcile(), notify);
				// Main's order: the notification is one more read and ready.
				expect({ trace, scheduled: scheduled.length }).toEqual({
					trace: ["read", "apply", "ready", "read", "ready"],
					scheduled: 0,
				});
				return;
			}
			await coordinator.requestReconcile();
			expect({ trace, scheduled: scheduled.length }).toEqual({
				trace: ["read", "apply"],
				scheduled: 1,
			});
			const reread = scheduled.shift();
			if (!reread) throw new Error("no queued reread");
			if (phase === "pending reread") {
				notify();
				expect(trace).toEqual(["read", "apply"]);
				await reread();
				expect({ trace, scheduled: scheduled.length }).toEqual({
					trace: ["read", "apply", "read", "apply", "ready"],
					scheduled: 0,
				});
				return;
			}
			if (phase === "recovery apply") await reread();
			else await at.during(reread, notify);
			expect({ trace, scheduled: scheduled.length }).toEqual({
				trace: ["read", "apply", "read", "apply", "read", "ready"],
				scheduled: 0,
			});
		});

for (const change of ["down", "weight", "unrelated"] as const)
	test(`planning keeps the uplink health read at its start: ${change}`, async () => {
		let health = [healthRow(wired, "up", 100)];
		const at = pause();
		const plan = planDeps(wired, zone, at.hold);
		const built = await at.during(
			() =>
				steering.readDesiredSteeringState({ ...plan, health: () => health }),
			() => {
				health =
					change === "down"
						? [healthRow(wired, "down", 0)]
						: change === "weight"
							? [healthRow(wired, "degraded", 25)]
							: [...health, healthRow("eth77", "down", 0)];
			},
		);
		// A health change is not a replacement: its notification rereads after this apply.
		expect(
			"pending" in built
				? built
				: built.uplinks.map(({ ifname, weight }) => ({ ifname, weight })),
		).toEqual([{ ifname: wired, weight: 100 }]);
	});

test("a health change while a stable link plans keeps main's apply, ready and one reread", async () => {
	let health = [healthRow(wired, "up", 100)];
	const at = pause();
	const trace: string[] = [];
	const scheduled: Array<() => Promise<void>> = [];
	let reads = 0;
	const coordinator: UplinkSteeringCoordinator = new UplinkSteeringCoordinator({
		readDesiredState: (context) => {
			reads++;
			trace.push("read");
			const plan = planDeps(wired, zone, reads === 1 ? at.hold : undefined);
			return steering.readDesiredSteeringState(
				{ ...plan, health: () => health },
				context,
			);
		},
		apply: async (_previous, next) => {
			trace.push(
				`apply ${next.uplinks.map(({ ifname, weight }) => `${ifname}@${weight}`).join(",")}`,
			);
		},
		isCurrent,
		publishAvailability: ({ available }) =>
			trace.push(available ? "ready" : "unavailable"),
		schedule: (callback) => {
			scheduled.push(callback);
			return () => {};
		},
	});
	await at.during(
		() => coordinator.requestReconcile(),
		() => {
			health = [healthRow(wired, "degraded", 25)];
			void coordinator.requestReconcile();
		},
	);
	// Main's order: the plan read before the change applies and announces once,
	// then the coalesced notification rereads and applies the new weight.
	expect({ trace, scheduled: scheduled.length }).toEqual({
		trace: [
			"read",
			`apply ${wired}@100`,
			"ready",
			"read",
			`apply ${wired}@25`,
			"ready",
		],
		scheduled: 0,
	});
});

for (const name of [wired, radio])
	for (const stage of ["lookup", "stage", "check"] as const)
		test(`staged ruleset cleanup failure keeps the replacement signal: ${name} ${stage}`, async () => {
			useRadio(name);
			const warn = spyOn(logger, "warn").mockImplementation(() => logger);
			const cleanupError = accessDenied();
			const current = captureInterface(name);
			const effects: string[] = [];
			const outcome = await applyNftablesRules(
				"fixture rules",
				{
					readFile: async () => {
						if (stage === "lookup") replace(name, "vanish");
						return "previous rules";
					},
					writeFile: async () => {
						if (stage === "stage") replace(name, "vanish");
					},
					renameFile: async () => {
						effects.push("rename");
					},
					removeFile: async () => {
						throw cleanupError;
					},
					run: async (bin, args = []) => {
						if (bin === "nft" && stage === "check") replace(name, "vanish");
						if (bin !== "nft") effects.push([bin, ...args].join(" "));
						return "";
					},
				},
				"reload",
				{ current },
			).catch((error: unknown) => error);
			expect(outcome).toBeInstanceOf(InterfaceReplacedError);
			expect(effects).toEqual([]);
			expect(
				(warn.mock.calls as unknown[][]).some(
					(call) =>
						(call[1] as { err?: unknown } | undefined)?.err === cleanupError,
				),
			).toBe(true);
		});

for (const name of [wired, radio])
	for (const site of [
		"sharing rollback without a previous ruleset",
		"sharing rollback to the previous ruleset",
		"bond temporary files",
		"bond sidecar retirement",
		"steering activation rollback",
	] as const)
		test(`cleanup I/O failure after a replacement keeps the typed signal: ${name} ${site}`, async () => {
			useRadio(name);
			spyOn(logger, "warn").mockImplementation(() => logger);
			const current = captureInterface(name);
			const vanish = () => replace(name, "vanish");
			let outcome: unknown;
			if (
				site === "bond temporary files" ||
				site === "bond sidecar retirement"
			) {
				const staged = site === "bond temporary files" ? "ips." : "sidecar.";
				outcome = await publishBondMapping(
					[{ iface: name, ip: oldAddress, linkId: mintLinkId(`port:${name}`) }],
					{
						ipsFile: "ips",
						sidecarFile: "sidecar",
						writeFile: async (path) => {
							if (path.startsWith(staged)) vanish();
						},
						renameFile: async () => undefined,
						removeFile: async () => {
							throw accessDenied();
						},
					},
					current,
				).catch((error: unknown) => error);
			} else if (site === "steering activation rollback") {
				const plan = await steering.readDesiredSteeringState(planDeps(name));
				if ("pending" in plan) throw new Error("plan not built");
				outcome = await new UplinkSteeringApplier({
					discoverRoutes: async () => [],
					ensureRoute: async (route) => ({ route, changed: false }),
					rollbackRoute: async () => undefined,
					removeRoute: async () => undefined,
					applyRuleset: async () => vanish(),
					deactivateSharing: async () => {
						throw accessDenied();
					},
					flushConntrack: async () => undefined,
					setIpForwarding: async () => undefined,
					publishFlowsReset: () => undefined,
				})
					.apply(undefined, plan)
					.catch((error: unknown) => error);
			} else {
				const restore = site === "sharing rollback to the previous ruleset";
				let checks = 0;
				outcome = await applyNftablesRules(
					"fixture rules",
					{
						readFile: async () => (restore ? "previous rules" : undefined),
						writeFile: async () => undefined,
						renameFile: async () => {
							if (restore) vanish();
						},
						removeFile: async () => {
							throw accessDenied();
						},
						run: async (bin, args = []) => {
							if (bin === "nft" && ++checks === 2)
								throw new Error("previous ruleset no longer validates");
							if (bin === "systemctl" && args[0] === "start") vanish();
							return "";
						},
					},
					restore ? "reload" : "activate",
					{ current, restore: restore ? () => true : current },
				).catch((error: unknown) => error);
			}
			expect(outcome).toBeInstanceOf(InterfaceReplacedError);
		});

for (const shape of ["every change", "added route only"] as const)
	for (const name of [wired, radio])
		for (const scenario of scenarios)
			test(`rollback after a failed check sends no route or rule command: ${shape} ${name} ${scenario}`, async () => {
				useRadio(name);
				const route = {
					identity: name,
					ifname: name,
					sourceAddress: oldAddress,
					mark: 0xca006800,
					table: "30104",
					managed: true,
					sourceRulePriority: 100,
				};
				const current = captureInterface(
					name,
					() => map[name]?.ip === oldAddress,
				);
				if (scenario !== "stable") replace(name, scenario);
				expect(current()).toBe(scenario === "stable");
				const writes: string[] = [];
				const tableRoute = (verb: string, metric: string) => [
					"route",
					verb,
					"table",
					"30104",
					"default",
					"dev",
					name,
					"metric",
					metric,
				];
				const outcome = await rollbackUplinkRoute(
					shape === "every change"
						? {
								route,
								changed: true,
								createdFwmarkRule: true,
								createdSourceRule: true,
								removedSourceRules: [{ ...route, sourceAddress: "192.0.2.99" }],
								removedTableRoutes: [tableRoute("add", "40")],
								replacedTableRoute: tableRoute("add", "30"),
								addedTableRoute: tableRoute("add", "12"),
							}
						: {
								route,
								changed: true,
								addedTableRoute: tableRoute("add", "12"),
							},
					{
						current,
						run: async (_bin, args = []) => {
							writes.push(args.join(" "));
							return "";
						},
					},
				).catch((error: unknown) => error);
				if (scenario === "stable" && shape === "added route only") {
					expect(outcome).toBeUndefined();
					expect(writes).toEqual([
						`route del table 30104 default dev ${name} metric 12`,
					]);
				} else if (scenario === "stable") {
					expect(outcome).toBeUndefined();
					expect(writes).toEqual([
						"rule del priority 110 fwmark 0xca006800/0xffffff00 lookup 30104",
						"rule del priority 100 from 192.0.2.40/32 lookup 30104",
						"rule add priority 100 from 192.0.2.99/32 lookup 30104",
						`route add table 30104 default dev ${name} metric 40`,
						`route add table 30104 default dev ${name} metric 30`,
						`route del table 30104 default dev ${name} metric 12`,
					]);
				} else {
					expect(outcome).toBeInstanceOf(InterfaceReplacedError);
					expect(writes).toEqual([]);
				}
			});

for (const site of ["ruleset", "ensure"] as const)
	for (const name of [wired, radio])
		for (const scenario of scenarios.filter((kind) => kind !== "stable"))
			test(`refused rollback support is retired after the next successful apply: ${site} ${name} ${scenario}`, async () => {
				useRadio(name);
				const rules: string[] = [];
				const tables = new Map<string, string[]>();
				const writes: string[] = [];
				const ruleLine = (args: readonly string[]) =>
					args[4] === "fwmark"
						? `${args[3]}:\tfrom all fwmark ${args[5]} lookup ${args[7]}`
						: `${args[3]}:\tfrom ${String(args[5]).replace(/\/32$/, "")} lookup ${args[7]}`;
				const runner: typeof run = async (_bin, args = []) => {
					const [object, verb, , table = ""] = args;
					if (verb === "show")
						return object === "rule"
							? rules.join("\n")
							: (tables.get(table) ?? []).join("\n");
					// Inside ensure the replacement lands during an authorized rule write.
					if (site === "ensure" && object === "rule" && verb === "add")
						replaceNow();
					writes.push(args.join(" "));
					if (object === "rule" && verb === "add") rules.push(ruleLine(args));
					if (object === "rule" && verb === "del") {
						const present = rules.indexOf(ruleLine(args));
						if (present < 0) throw new Error("RTNETLINK answers: No such file");
						rules.splice(present, 1);
					}
					if (object === "route" && verb === "flush") tables.set(table, []);
					if (object === "route" && (verb === "replace" || verb === "add"))
						tables.set(table, [args.slice(4).join(" ")]);
					return "";
				};
				const tableFor = (mark: number) =>
					String(30_000 + ((mark >>> 8) & 0xffff));
				const plan = (): steering.SteeringStateBuilderDeps => ({
					...planDeps(name),
					planRoute: async (route) => ({
						...route,
						table: tableFor(route.mark),
						managed: true,
						sourceRulePriority: 100,
						defaultRouteArgv: [
							"route",
							"replace",
							"table",
							tableFor(route.mark),
							"default",
							"dev",
							route.ifname,
						],
					}),
				});
				let replacedAt: number | undefined;
				function replaceNow() {
					if (replacedAt !== undefined) return;
					replacedAt = writes.length + (site === "ensure" ? 1 : 0);
					replace(name, scenario);
					// The kernel drops a departed netdev's routes with it.
					if (scenario !== "address")
						for (const [table, lines] of tables)
							tables.set(
								table,
								lines.filter((line) => !line.includes(`dev ${name}`)),
							);
				}
				const applier = new UplinkSteeringApplier({
					discoverRoutes: async () => [],
					ensureRoute: (route, current) =>
						ensureUplinkRoute(route, { run: runner, current }),
					rollbackRoute: (receipt, current) =>
						rollbackUplinkRoute(receipt, { run: runner, current }),
					removeRoute: (route, current) =>
						removeUplinkRoute(route, { run: runner, current }),
					applyRuleset: async (_text, _mode, current) => {
						if (site === "ruleset") replaceNow();
						if (current?.() === false) throw new InterfaceReplacedError();
					},
					deactivateSharing: async () => undefined,
					flushConntrack: async (mark) => {
						writes.push(`conntrack ${mark.toString(16)}`);
					},
					setIpForwarding: async () => undefined,
					publishFlowsReset: () => undefined,
				});
				const first = await steering.readDesiredSteeringState(plan());
				if ("pending" in first) throw new Error("plan not built");
				expect(
					await applier
						.apply(undefined, first)
						.catch((error: unknown) => error),
				).toBeInstanceOf(InterfaceReplacedError);
				expect(writes.slice(replacedAt)).toEqual([]);
				const next = await steering.readDesiredSteeringState(plan());
				if ("pending" in next) throw new Error("next plan not built");
				const recovery = writes.length;
				await applier.apply(undefined, next);
				await applier.retryPendingCleanup();
				const owned = next.routes.flatMap((route) => [
					ruleLine([
						"rule",
						"add",
						"priority",
						"110",
						"fwmark",
						`0x${route.mark.toString(16)}/0xffffff00`,
						"lookup",
						route.table,
					]),
					ruleLine([
						"rule",
						"add",
						"priority",
						"100",
						"from",
						route.sourceAddress,
						"lookup",
						route.table,
					]),
				]);
				expect([...rules].sort()).toEqual(owned.sort());
				expect(
					[...tables]
						.filter(([, lines]) => lines.length > 0)
						.map(([table]) => table),
				).toEqual(next.routes.map((route) => route.table));
				if (!next.routes.some((route) => route.ifname === name))
					expect(
						writes.slice(recovery).filter((cmd) => cmd.includes(`dev ${name}`)),
					).toEqual([]);
			});

for (const name of [wired, radio])
	for (const when of [
		"before retirement",
		"after retirement",
		"stable",
		"stable with unreadable ifindex and PHY",
	] as const)
		test(`passive sender telemetry for ${name} read ${when}`, async () => {
			useRadio(name);
			delete map[zone];
			if (when === "stable with unreadable ifindex and PHY")
				links[name] = { assign: name === radio ? "2" : "1", node: "original" };
			let now = 10_000;
			let lastReadMs = 9_999;
			const probes: string[] = [];
			const telemetry = (): LinkTelemetryMessage => ({
				links: [
					{
						conn_id: "0",
						iface: name,
						rtt_ms: 13,
						nak_count: 0,
						weight_percent: 100,
						stale: false,
					},
				],
				lastReadMs,
			});
			const health = new UplinkHealthRuntime({
				now: () => now,
				interfaces: () => map,
				streaming: () => true,
				telemetry,
				resolveTarget: async () => "203.0.113.20",
				probe: async (iface) => {
					probes.push(iface);
					return "failure";
				},
				publish: () => undefined,
			});
			installedHealth = health;
			await health.tick();
			if (when === "before retirement" || when === "after retirement")
				lifetime.retireNetdev(name);
			now = 11_000;
			if (when === "after retirement") lastReadMs = 10_500;
			await health.tick();
			// A snapshot from before the retirement cannot speak for the new netdev.
			expect(probes).toEqual(when === "before retirement" ? [name] : []);
		});

for (const stage of [
	"nothing installed",
	"partially installed",
	"fully installed",
] as const)
	for (const name of [wired, radio])
		for (const scenario of scenarios.filter((kind) => kind !== "stable"))
			test(`retirement removes only this attempt's own writes: ${stage} ${name} ${scenario}`, async () => {
				useRadio(name);
				links[other] = { index: "94", assign: "1" };
				map[other] = entry("198.51.100.2");
				const foreignRule = "1000:\tfrom all lookup 200";
				const foreignRoute = "default via 203.0.113.1 dev eth94";
				const untouched = "default via 203.0.113.9 dev eth94";
				const rules = [foreignRule];
				const tables = new Map<string, string[]>([["30999", [untouched]]]);
				const writes: string[] = [];
				let replacedAt: number | undefined;
				const ruleLine = (args: readonly string[]) =>
					args[4] === "fwmark"
						? `${args[3]}:\tfrom all fwmark ${args[5]} lookup ${args[7]}`
						: `${args[3]}:\tfrom ${String(args[5]).replace(/\/32$/, "")} lookup ${args[7]}`;
				const replaceNow = () => {
					if (replacedAt !== undefined) return;
					replacedAt = writes.length;
					replace(name, scenario);
					// The kernel drops a departed netdev's routes with it.
					if (scenario !== "address")
						for (const [table, lines] of tables)
							tables.set(
								table,
								lines.filter((line) => !line.endsWith(`dev ${name}`)),
							);
				};
				const runner: typeof run = async (_bin, args = []) => {
					const [object, verb, , table = ""] = args;
					if (verb === "show")
						return object === "rule"
							? rules.join("\n")
							: (tables.get(table) ?? []).join("\n");
					// Partial: the departed uplink's source rule is written, then it departs.
					if (
						stage === "partially installed" &&
						object === "rule" &&
						verb === "add" &&
						args[5] === `${oldAddress}/32`
					)
						replaceNow();
					writes.push(args.join(" "));
					const lines = tables.get(table) ?? [];
					const route = args.slice(4).join(" ");
					if (object === "rule" && verb === "add") rules.push(ruleLine(args));
					if (object === "rule" && verb === "del") {
						const present = rules.indexOf(ruleLine(args));
						if (present < 0) throw new Error("RTNETLINK answers: No such file");
						rules.splice(present, 1);
					}
					if (object === "route" && verb === "flush") tables.set(table, []);
					if (object === "route" && verb === "replace")
						tables.set(table, [
							...lines.filter((line) => !line.startsWith(`${args[4]} `)),
							route,
						]);
					if (object === "route" && verb === "add")
						tables.set(table, [...lines, route]);
					if (object === "route" && verb === "del") {
						if (!lines.includes(route))
							throw new Error("RTNETLINK answers: No such process");
						tables.set(
							table,
							lines.filter((line) => line !== route),
						);
					}
					return "";
				};
				const tableFor = (mark: number) =>
					String(30_000 + ((mark >>> 8) & 0xffff));
				const plan = (): steering.SteeringStateBuilderDeps => ({
					...planDeps(name),
					planRoute: async (route) => ({
						...route,
						table: tableFor(route.mark),
						managed: true,
						sourceRulePriority: 100,
						defaultRouteArgv: [
							"route",
							"replace",
							"table",
							tableFor(route.mark),
							"default",
							"dev",
							route.ifname,
						],
					}),
				});
				const applier = new UplinkSteeringApplier({
					discoverRoutes: async () => {
						if (stage === "nothing installed") replaceNow();
						return [];
					},
					ensureRoute: (route, current) =>
						ensureUplinkRoute(route, { run: runner, current }),
					rollbackRoute: (receipt, current) =>
						rollbackUplinkRoute(receipt, { run: runner, current }),
					removeRoute: (route, current) =>
						removeUplinkRoute(route, { run: runner, current }),
					applyRuleset: async (_text, _mode, current) => {
						if (stage === "fully installed") replaceNow();
						if (current?.() === false) throw new InterfaceReplacedError();
					},
					deactivateSharing: async () => undefined,
					flushConntrack: async () => undefined,
					setIpForwarding: async () => undefined,
					publishFlowsReset: () => undefined,
				});
				const first = await steering.readDesiredSteeringState(plan());
				if ("pending" in first) throw new Error("plan not built");
				const departed = first.routes.find((route) => route.ifname === name);
				const sibling = first.routes.find((route) => route.ifname === other);
				if (!departed || !sibling) throw new Error("both uplinks are planned");
				tables.set(sibling.table, [foreignRoute]);
				expect(
					await applier
						.apply(undefined, first)
						.catch((error: unknown) => error),
				).toBeInstanceOf(InterfaceReplacedError);
				await applier.apply(undefined, {
					clientZones: [],
					uplinks: [],
					routes: [],
				});
				await applier.retryPendingCleanup();
				expect({
					flushes: writes.filter((cmd) => cmd.includes(" flush ")),
					rules,
					sibling: tables.get(sibling.table),
					departed: tables.get(departed.table) ?? [],
					untouched: tables.get("30999"),
					// Only the same netdev's own route may be deleted by name after it changed.
					byName: writes
						.slice(replacedAt)
						.filter((cmd) => cmd.endsWith(`dev ${name}`)),
				}).toEqual({
					flushes: [],
					rules: [foreignRule],
					sibling: [foreignRoute],
					departed: [],
					untouched: [untouched],
					byName:
						stage !== "nothing installed" && scenario === "address"
							? [`route del table ${departed.table} default dev ${name}`]
							: [],
				});
			});
