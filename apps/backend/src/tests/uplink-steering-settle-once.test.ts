import { afterEach, expect, test } from "bun:test";
import type { NetworkInterface } from "../modules/network/network-interfaces.ts";
import type { UplinkHealthRecord } from "../modules/network/uplink-health/model.ts";
import type { PreparedSteeringState } from "../modules/network/uplink-steering/applier.ts";
import { UplinkSteeringCoordinator } from "../modules/network/uplink-steering/coordinator.ts";
import {
	readDesiredSteeringState,
	type SteeringStateBuilderDeps,
} from "../modules/network/uplink-steering/state-builder.ts";
import {
	getUplinkSteeringStatus,
	publishUplinkSteeringAvailability,
	resetUplinkSteeringStatusForTest,
} from "../modules/network/uplink-steering/status.ts";

afterEach(resetUplinkSteeringStatusForTest);

// Each point lists the reads that receive the burst, after one detected replacement.
const recoveryPoints = {
	"deferred reread timer": [],
	"recovery read": [2],
	"recovery apply": [2],
	"recovery reads 2 and 3": [2, 3],
	"recovery reads 2, 3 and 4": [2, 3, 4],
} as const;

for (const [point, during] of Object.entries(recoveryPoints))
	for (const burst of [1, 3])
		test(`after a detected replacement, ${burst} notification(s) during the ${point} give one ready, on the settled read`, async () => {
			publishUplinkSteeringAvailability({
				available: false,
				reason: "ruleset_reload_failed",
			});
			const scheduled: Array<() => Promise<void>> = [];
			const readyAt: number[] = [];
			const transitions: number[] = [];
			const plan: PreparedSteeringState = {
				clientZones: [],
				uplinks: [],
				routes: [],
			};
			const notified = new Set<number>(during);
			let reads = 0;
			let applies = 0;
			let valid = true;
			const notify = () => {
				for (let i = 0; i < burst; i++) void coordinator.requestReconcile();
			};
			const coordinator: UplinkSteeringCoordinator =
				new UplinkSteeringCoordinator({
					readDesiredState: async () => {
						reads++;
						valid = true;
						await Promise.resolve();
						if (point !== "recovery apply" && notified.has(reads)) notify();
						return plan;
					},
					isCurrent: () => valid,
					apply: async () => {
						applies++;
						await Promise.resolve();
						// The first apply detects a replacement of the netdev it named.
						if (applies === 1) valid = false;
						else if (point === "recovery apply") notify();
					},
					publishAvailability: (status) => {
						const before = getUplinkSteeringStatus().state;
						publishUplinkSteeringAvailability(status);
						if (status.available) readyAt.push(reads);
						if (before !== getUplinkSteeringStatus().state)
							transitions.push(reads);
					},
					schedule: (callback) => {
						scheduled.push(callback);
						return () => {};
					},
				});
			await coordinator.requestReconcile();
			expect({ reads, applies, readyAt, pending: scheduled.length }).toEqual({
				reads: 1,
				applies: 1,
				readyAt: [],
				pending: 1,
			});
			if (point === "deferred reread timer") notify();
			await scheduled.shift()?.();
			const settled = 2 + notified.size;
			expect({
				reads,
				applies,
				readyAt,
				transitions,
				pending: scheduled.length,
			}).toEqual({
				reads: settled,
				applies: 2,
				readyAt: [settled],
				transitions: [settled],
				pending: 0,
			});
		});

for (const burst of [1, 3])
	test(`without a replacement, ${burst} notification(s) during the read keep main's read, apply, ready, read, ready`, async () => {
		const trace: string[] = [];
		const plan: PreparedSteeringState = {
			clientZones: [],
			uplinks: [],
			routes: [],
		};
		let reads = 0;
		const coordinator: UplinkSteeringCoordinator =
			new UplinkSteeringCoordinator({
				readDesiredState: async () => {
					trace.push("read");
					await Promise.resolve();
					if (++reads === 1)
						for (let i = 0; i < burst; i++) void coordinator.requestReconcile();
					return plan;
				},
				apply: async () => {
					trace.push("apply");
				},
				publishAvailability: ({ available }) =>
					trace.push(available ? "ready" : "unavailable"),
				schedule: () => {
					trace.push("timer");
					return () => {};
				},
			});
		await coordinator.requestReconcile();
		expect(trace).toEqual(["read", "apply", "ready", "read", "ready"]);
	});

const port = (ip: string): NetworkInterface => ({
	ip,
	netmask: "255.255.255.0",
	enabled: true,
	error: 0,
	tp: 0,
	txb: 0,
	rxb: 0,
});
const record = (iface: string, weight: number): UplinkHealthRecord => ({
	iface,
	kind: "ethernet",
	state: "up",
	weight,
	lastTransition: 0,
	staleAt: 0,
	probes: { successes: 0, failures: 0 },
	signals: {},
});

function stableDeps(
	ports: Record<string, NetworkInterface>,
	health: () => readonly UplinkHealthRecord[],
	planned: () => void,
	overrides: Partial<SteeringStateBuilderDeps> = {},
): SteeringStateBuilderDeps {
	return {
		netifReady: () => true,
		zonesReady: () => true,
		identityCovered: () => true,
		identityDeadlineExpired: () => true,
		interfaces: () => ports,
		health,
		wifiIdentity: (name) =>
			name.startsWith("wl") ? `wifi-mac:${name}` : undefined,
		physicalIdentity: (name) => `port:${name}`,
		markForIdentity: (identity) =>
			0xca000000 + (identity.endsWith("97") ? 0x6900 : 0x6800),
		isBondCandidate: (name) => name !== "eth95" && name !== "eth94",
		isClientZone: (name) => name === "eth95" || name === "eth94",
		planRoute: async (route) => {
			await Promise.resolve();
			planned();
			return { ...route, table: "104", managed: false };
		},
		...overrides,
	};
}

// Main applies the plan read at the start, announces it, then rereads once
// for the notification. A stable device keeps exactly that, with no timer.
for (const iface of ["eth96", "wlan96"])
	for (const changes of [1, 2, 4])
		test(`${changes} health change(s) during planning on a stable ${iface} keep main's reads, applies, ready and no timer`, async () => {
			const ports = { [iface]: port("192.0.2.40"), eth95: port("10.9.0.1") };
			let weight = 100;
			let made = 0;
			const trace: string[] = [];
			const coordinator: UplinkSteeringCoordinator =
				new UplinkSteeringCoordinator({
					readDesiredState: (context) => {
						trace.push("read");
						return readDesiredSteeringState(
							stableDeps(
								ports,
								() => [record(iface, weight)],
								() => {
									if (made++ >= changes) return;
									weight = weight === 100 ? 25 : 100;
									void coordinator.requestReconcile();
								},
							),
							context,
						);
					},
					apply: async (_previous, next) => {
						trace.push(`apply ${next.uplinks.map((u) => u.weight).join()}`);
					},
					retryCleanup: async () => {
						trace.push("cleanup");
					},
					publishAvailability: ({ available }) =>
						trace.push(available ? "ready" : "unavailable"),
					schedule: () => {
						trace.push("timer");
						return () => {};
					},
				});
			await coordinator.requestReconcile();
			const expected: string[] = [];
			for (let pass = 0, w = 100; pass <= changes; pass++) {
				expected.push("read", `apply ${w}`, "ready", "cleanup");
				w = w === 100 ? 25 : 100;
			}
			expect(trace).toEqual(expected);
		});

for (const iface of ["eth96", "wlan96"])
	test(`an unrelated uplink appearing while ${iface} plans keeps main's apply, ready and one reread`, async () => {
		const ports: Record<string, NetworkInterface> = {
			[iface]: port("192.0.2.40"),
			eth95: port("10.9.0.1"),
		};
		const trace: string[] = [];
		const coordinator: UplinkSteeringCoordinator =
			new UplinkSteeringCoordinator({
				readDesiredState: (context) => {
					trace.push("read");
					return readDesiredSteeringState(
						stableDeps(
							ports,
							() => [],
							() => {
								if (ports.eth97) return;
								ports.eth97 = port("198.51.100.2");
								void coordinator.requestReconcile();
							},
						),
						context,
					);
				},
				apply: async (_previous, next) => {
					trace.push(`apply ${next.uplinks.map((u) => u.ifname).join()}`);
				},
				publishAvailability: ({ available }) =>
					trace.push(available ? "ready" : "unavailable"),
				schedule: () => {
					trace.push("timer");
					return () => {};
				},
			});
		await coordinator.requestReconcile();
		expect(trace).toEqual([
			"read",
			`apply ${iface}`,
			"ready",
			"read",
			`apply ${["eth97", iface].sort().join()}`,
			"ready",
		]);
	});

for (const iface of ["eth96", "wlan96"])
	test(`a client zone appearing while ${iface} plans keeps main's apply, ready and one reread`, async () => {
		const ports: Record<string, NetworkInterface> = {
			[iface]: port("192.0.2.40"),
			eth95: port("10.9.0.1"),
		};
		const trace: string[] = [];
		const coordinator: UplinkSteeringCoordinator =
			new UplinkSteeringCoordinator({
				readDesiredState: (context) => {
					trace.push("read");
					return readDesiredSteeringState(
						stableDeps(
							ports,
							() => [],
							() => {
								if (ports.eth94) return;
								ports.eth94 = port("10.8.0.1");
								void coordinator.requestReconcile();
							},
						),
						context,
					);
				},
				apply: async (_previous, next) => {
					trace.push(`apply ${next.clientZones.map((z) => z.ifname).join()}`);
				},
				publishAvailability: ({ available }) =>
					trace.push(available ? "ready" : "unavailable"),
				schedule: () => {
					trace.push("timer");
					return () => {};
				},
			});
		await coordinator.requestReconcile();
		expect(trace).toEqual([
			"read",
			"apply eth95",
			"ready",
			"read",
			"apply eth94,eth95",
			"ready",
		]);
	});

for (const iface of ["eth96", "wlan96"])
	test(`an unrelated radio losing its identity while ${iface} plans keeps main's apply and ready, then waits`, async () => {
		const ports: Record<string, NetworkInterface> = {
			[iface]: port("192.0.2.40"),
			wlan97: port("198.51.100.2"),
			eth95: port("10.9.0.1"),
		};
		// An unregistered radio is no uplink; a registered one without proof holds readiness.
		let peer: string | null | undefined;
		const trace: string[] = [];
		const coordinator: UplinkSteeringCoordinator =
			new UplinkSteeringCoordinator({
				readDesiredState: (context) => {
					trace.push("read");
					return readDesiredSteeringState(
						stableDeps(
							ports,
							() => [],
							() => {
								if (peer === null) return;
								peer = null;
								void coordinator.requestReconcile();
							},
							{
								wifiIdentity: (name) =>
									name === "wlan97"
										? peer
										: name.startsWith("wl")
											? `wifi-mac:${name}`
											: undefined,
							},
						),
						context,
					);
				},
				apply: async (_previous, next) => {
					trace.push(`apply ${next.uplinks.map((u) => u.ifname).join()}`);
				},
				publishAvailability: ({ available }) =>
					trace.push(available ? "ready" : "unavailable"),
				schedule: () => {
					trace.push("timer");
					return () => {};
				},
			});
		await coordinator.requestReconcile();
		// The second read is pending on the peer's identity: the readiness deadline.
		expect(trace).toEqual(["read", `apply ${iface}`, "ready", "read", "timer"]);
	});
