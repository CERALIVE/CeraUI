import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
	type GatewayElectionDeps,
	updateGw,
} from "../modules/network/gateways.ts";
import { netdevPresence } from "../modules/network/netdev-lifetime.ts";
import type { NetworkInterface } from "../modules/network/network-interfaces.ts";
import { UplinkHealthEngine } from "../modules/network/uplink-health/model.ts";
import { UplinkHealthRuntime } from "../modules/network/uplink-health/runtime.ts";
import { setUplinkHealthEngineForTest } from "../modules/network/uplink-health/state.ts";
import {
	UplinkSteeringApplier,
	type UplinkSteeringApplierDeps,
} from "../modules/network/uplink-steering/applier.ts";
import { UplinkSteeringCoordinator } from "../modules/network/uplink-steering/coordinator.ts";
import { stableUplinkMark } from "../modules/network/uplink-steering/ruleset.ts";
import {
	type DesiredSteeringState,
	isDesiredSteeringStateCurrent,
	readDesiredSteeringState,
	type SteeringStateBuilderDeps,
} from "../modules/network/uplink-steering/state-builder.ts";
import { deriveVerdict } from "../modules/system/apt-reachability.ts";
import { mockWifiNameEvidence } from "./helpers/wifi-name-evidence.ts";

type Link = Parameters<typeof mockWifiNameEvidence>[0][string];

const readStat = fs.statSync;
const wired: Link = { assignment: "1", ifindex: 40 };
const zoneLink: Link = { assignment: "1", ifindex: 41 };
/** Every way a name can stop being the netdev that was read under it. */
const kinds = {
	vanish: undefined,
	"kernel radio": { assignment: "1", phy: 1, ifindex: 60 },
	"tool-created": { assignment: "3", phy: 0, ifindex: 60 },
	"same netdev again": { ...wired, ifindex: 60 },
} as const satisfies Record<string, Link | undefined>;
type Kind = keyof typeof kinds;
const kindNames = Object.keys(kinds) as Kind[];

const netif = (ip: string): NetworkInterface => ({
	ip,
	netmask: "255.255.255.0",
	tp: 0,
	txb: 0,
	rxb: 0,
	enabled: true,
	error: 0,
});

let interfaces: Record<string, NetworkInterface>;

function place(name: string, link: Link | undefined, ip: string) {
	const { [name]: _gone, ...rest } = interfaces;
	interfaces = link ? { ...rest, [name]: netif(ip) } : rest;
}

function evidence(eth0: Link | undefined, eth9: Link | undefined = zoneLink) {
	mockWifiNameEvidence({
		...(eth0 ? { eth0 } : {}),
		...(eth9 ? { eth9 } : {}),
	});
}

/** One await, held once: the netdev is replaced while the operation waits there. */
function boundaryGate() {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let armed = true;
	return {
		reached: reached.promise,
		release: () => release.resolve(),
		async hold() {
			if (!armed) return;
			armed = false;
			reached.resolve();
			await release.promise;
		},
	};
}

async function crossBoundary<T>(
	run: () => Promise<T>,
	at: ReturnType<typeof boundaryGate>,
	replace: () => void,
): Promise<T> {
	const operation = run();
	const finished = operation.then(
		() => true,
		() => true,
	);
	if (await Promise.race([at.reached.then(() => false), finished]))
		throw new Error("operation finished before reaching the boundary");
	replace();
	at.release();
	return operation;
}

beforeEach(() => {
	interfaces = { eth0: netif("192.0.2.40"), eth9: netif("10.90.0.1") };
	evidence(wired);
	setUplinkHealthEngineForTest(new UplinkHealthEngine());
});

afterEach(() => setUplinkHealthEngineForTest(null));

// ─── Steering: the route-planning await (state-builder) ─────────────────────

function steeringDeps(
	at?: ReturnType<typeof boundaryGate>,
): SteeringStateBuilderDeps {
	return {
		netifReady: () => true,
		zonesReady: () => true,
		identityCovered: () => true,
		identityDeadlineExpired: () => false,
		interfaces: () => interfaces,
		health: () => [],
		wifiIdentity: () => undefined,
		physicalIdentity: (ifname) => `path:${ifname}`,
		markForIdentity: stableUplinkMark,
		isBondCandidate: () => false,
		isClientZone: (ifname) => ifname === "eth9",
		planRoute: async (candidate) => {
			await at?.hold();
			return { ...candidate, table: "100", managed: false };
		},
	};
}

const view = (state: DesiredSteeringState) =>
	"pending" in state
		? state.reason
		: {
				zones: state.clientZones.map(({ ifname }) => ifname),
				uplinks: state.uplinks.map(({ ifname }) => ifname),
				routes: state.routes.map(({ ifname }) => ifname),
			};

const steered = { zones: ["eth9"], uplinks: ["eth0"], routes: ["eth0"] };

test("control: a wired uplink that stays the same netdev across route planning is steered", async () => {
	const at = boundaryGate();
	const state = await crossBoundary(
		() => readDesiredSteeringState(steeringDeps(at)),
		at,
		() => undefined,
	);
	expect(view(state)).toEqual(steered);
	expect(
		"pending" in state ? false : isDesiredSteeringStateCurrent(state),
	).toBe(true);
});

test.each(kindNames)(
	"route planning never publishes an uplink replaced while planning (%s)",
	async (kind) => {
		const at = boundaryGate();
		const state = await crossBoundary(
			() => readDesiredSteeringState(steeringDeps(at)),
			at,
			() => {
				evidence(kinds[kind]);
				place("eth0", kinds[kind], "192.0.2.40");
			},
		);
		expect(view(state)).toBe("replaced");
	},
);

test.each(kindNames)(
	"route planning never publishes a client zone replaced while planning (%s)",
	async (kind) => {
		const at = boundaryGate();
		const state = await crossBoundary(
			() => readDesiredSteeringState(steeringDeps(at)),
			at,
			() => {
				evidence(wired, kinds[kind]);
				place("eth9", kinds[kind], "10.90.0.1");
			},
		);
		expect(view(state)).toBe("replaced");
	},
);

test("route planning never publishes an uplink whose address changed while planning", async () => {
	const at = boundaryGate();
	const state = await crossBoundary(
		() => readDesiredSteeringState(steeringDeps(at)),
		at,
		() => {
			interfaces = { ...interfaces, eth0: netif("192.0.2.41") };
		},
	);
	expect(view(state)).toBe("replaced");
});

test("a client zone with no readable identity is never published, even with no uplink to plan", async () => {
	interfaces = { eth9: netif("10.90.0.1") };
	evidence(undefined, { assignment: "1" });
	expect(view(await readDesiredSteeringState(steeringDeps()))).toBe("replaced");
});

test("a present netdev with no readable identity is never steered", async () => {
	evidence({ assignment: "1" });
	// A real eth0 on the runner must not supply a sysfs inode or ifindex.
	const stat = spyOn(fs, "statSync").mockImplementation(
		new Proxy(readStat, {
			apply(target, self, args) {
				if (args[0] === "/sys/class/net/eth0")
					throw Object.assign(new Error("Unreadable sysfs node"), {
						code: "EACCES",
					});
				return Reflect.apply(target, self, args);
			},
		}),
	);
	const readIndex = netdevPresence.ifindex;
	const index = spyOn(netdevPresence, "ifindex").mockImplementation((name) =>
		name === "eth0" ? undefined : readIndex(name),
	);
	try {
		expect(view(await readDesiredSteeringState(steeringDeps()))).toBe(
			"replaced",
		);
	} finally {
		index.mockRestore();
		stat.mockRestore();
	}
});

// ─── Steering: the apply await (coordinator around every applier step) ──────

const applierSteps = [
	"discoverRoutes",
	"ensureRoute",
	"applyRuleset",
	"setIpForwarding",
] as const;

function steeringRuntime(step: (typeof applierSteps)[number] | undefined) {
	const at = boundaryGate();
	const calls: string[] = [];
	const held = async (name: string, detail = name) => {
		calls.push(detail);
		if (name === step) await at.hold();
	};
	const deps: UplinkSteeringApplierDeps = {
		discoverRoutes: async () => {
			await held("discoverRoutes");
			return [];
		},
		ensureRoute: async (route) => {
			await held("ensureRoute", `ensure:${route.ifname}`);
			return { route, changed: true };
		},
		rollbackRoute: async ({ route }) => {
			calls.push(`rollback:${route.ifname}`);
		},
		removeRoute: async (route) => {
			await held("removeRoute", `remove:${route.ifname}`);
		},
		applyRuleset: async () => held("applyRuleset"),
		deactivateSharing: async () => held("deactivateSharing"),
		flushConntrack: async () => held("flushConntrack"),
		setIpForwarding: async () => held("setIpForwarding"),
		publishFlowsReset: () => undefined,
	};
	const applier = new UplinkSteeringApplier(deps);
	let reread: (() => Promise<void>) | undefined;
	const ready: Array<ReturnType<UplinkSteeringCoordinator["appliedState"]>> =
		[];
	const coordinator = new UplinkSteeringCoordinator({
		readDesiredState: (context) =>
			readDesiredSteeringState(steeringDeps(), context),
		apply: (previous, next) => applier.apply(previous, next),
		publishAvailability: (status) => {
			const state = coordinator.appliedState();
			if (status.available && state) ready.push(state);
		},
		isCurrent: isDesiredSteeringStateCurrent,
		schedule: (callback) => {
			reread = callback;
			return () => {
				reread = undefined;
			};
		},
	});
	return {
		at,
		calls,
		coordinator,
		ready,
		get reread() {
			return reread;
		},
	};
}

const appliedUplinks = (coordinator: UplinkSteeringCoordinator) =>
	coordinator.appliedState()?.uplinks.map(({ ifname }) => ifname);

test("control: an unchanged uplink is applied once", async () => {
	const { at, calls, coordinator } = steeringRuntime("ensureRoute");
	await crossBoundary(
		() => coordinator.requestReconcile(),
		at,
		() => undefined,
	);
	expect(appliedUplinks(coordinator)).toEqual(["eth0"]);
	expect(calls.filter((call) => call.startsWith("ensure:"))).toEqual([
		"ensure:eth0",
	]);
});

test.each(
	applierSteps.flatMap((step) =>
		kindNames.map((kind) => [step, kind] as const),
	),
)(
	"an uplink replaced at the applier's %s step is re-steered on the queued reread (%s)",
	async (step, kind) => {
		const runtime = steeringRuntime(step);
		const { at, calls, coordinator, ready } = runtime;
		await crossBoundary(
			() => coordinator.requestReconcile(),
			at,
			() => {
				evidence(kinds[kind]);
				place("eth0", kinds[kind], "192.0.2.40");
			},
		);
		expect(ready).toEqual([]);
		expect(runtime.reread).toBeDefined();
		await runtime.reread?.();
		const state = coordinator.appliedState();
		expect(state && isDesiredSteeringStateCurrent(state)).toBe(true);
		expect(ready).toEqual([state]);
		if (kind === "same netdev again") {
			// The new netdev is a valid uplink, but the old one's routes went with it.
			expect(appliedUplinks(coordinator)).toEqual(["eth0"]);
			expect(calls.filter((call) => call === "ensure:eth0")).toHaveLength(
				step === "discoverRoutes" ? 1 : 2,
			);
		} else {
			expect(appliedUplinks(coordinator)).toEqual([]);
			expect(calls.filter((call) => call === "rollback:eth0")).toEqual(
				step === "discoverRoutes" ? [] : ["rollback:eth0"],
			);
		}
	},
);

// ─── Uplink health: the target and probe awaits ─────────────────────────────

const healthAwaits = ["connectivity target", "uplink probe"] as const;

function healthRuntime(
	at: ReturnType<typeof boundaryGate>,
	boundary: (typeof healthAwaits)[number],
) {
	return new UplinkHealthRuntime({
		now: () => 1_000,
		interfaces: () => interfaces,
		streaming: () => false,
		telemetry: () => null,
		resolveTarget: async () => {
			if (boundary === "connectivity target") await at.hold();
			return "198.51.100.1";
		},
		probe: async () => {
			if (boundary === "uplink probe") await at.hold();
			return "success";
		},
		publish: () => undefined,
	});
}

const probed = (runtime: UplinkHealthRuntime) =>
	runtime.records().some(({ iface }) => iface === "eth0");

test.each(healthAwaits)(
	"control: health records an uplink that stays the same netdev across the %s",
	async (boundary) => {
		delete interfaces.eth9;
		const at = boundaryGate();
		const runtime = healthRuntime(at, boundary);
		await crossBoundary(
			() => runtime.tick(),
			at,
			() => undefined,
		);
		expect(probed(runtime)).toBe(true);
	},
);

test.each(
	healthAwaits.flatMap((boundary) =>
		kindNames.map((kind) => [boundary, kind] as const),
	),
)(
	"health never records a probe for an uplink replaced at the %s (%s)",
	async (boundary, kind) => {
		delete interfaces.eth9;
		const at = boundaryGate();
		const runtime = healthRuntime(at, boundary);
		await crossBoundary(
			() => runtime.tick(),
			at,
			() => {
				evidence(kinds[kind]);
				place("eth0", kinds[kind], "192.0.2.40");
			},
		);
		expect(probed(runtime)).toBe(false);
	},
);

// ─── Gateway election: the awaits before the default route is installed ─────

const gatewayAwaits = [
	"default route read",
	"repository probe",
	"connectivity probe",
] as const;

function gatewayDeps(
	at: ReturnType<typeof boundaryGate>,
	boundary: (typeof gatewayAwaits)[number],
	installed: string[],
): GatewayElectionDeps {
	const hold = async (here: (typeof gatewayAwaits)[number]) => {
		if (boundary === here) await at.hold();
	};
	return {
		isRealDevice: async () => true,
		resolve: async () => ({ addrs: ["203.0.113.10"], fromCache: true }),
		validateDns: () => undefined,
		checkConnectivity: async () => false,
		interfaces: () => interfaces,
		eligible: () => true,
		defaultInterface: async () => {
			await hold("default route read");
			return undefined;
		},
		installRoute: async (ifname) => {
			installed.push(ifname);
		},
		probes: {
			probeRepository: async () => {
				await hold("repository probe");
				return deriveVerdict([]);
			},
			probeViaDevice: async () => {
				await hold("connectivity probe");
				return true;
			},
			probeViaSourceIp: async () => {
				await hold("connectivity probe");
				return true;
			},
		},
	};
}

test.each(gatewayAwaits)(
	"control: the gateway election installs an uplink that stays the same netdev across the %s",
	async (boundary) => {
		delete interfaces.eth9;
		const at = boundaryGate();
		const installed: string[] = [];
		const elected = await crossBoundary(
			() => updateGw(gatewayDeps(at, boundary, installed)),
			at,
			() => undefined,
		);
		expect({ elected, installed }).toEqual({
			elected: true,
			installed: ["eth0"],
		});
	},
);

test.each(
	gatewayAwaits.flatMap((boundary) =>
		kindNames.map((kind) => [boundary, kind] as const),
	),
)(
	"the gateway election never installs an uplink replaced at the %s (%s)",
	async (boundary, kind) => {
		delete interfaces.eth9;
		const at = boundaryGate();
		const installed: string[] = [];
		const elected = await crossBoundary(
			() => updateGw(gatewayDeps(at, boundary, installed)),
			at,
			() => {
				evidence(kinds[kind]);
				place("eth0", kinds[kind], "192.0.2.40");
			},
		);
		expect({ elected, installed }).toEqual({ elected: false, installed: [] });
	},
);
