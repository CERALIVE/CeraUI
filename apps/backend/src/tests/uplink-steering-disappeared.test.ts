import { expect, test } from "bun:test";
import { mintLinkId } from "../modules/modems/physical-identity.ts";
import { retireNetdev } from "../modules/network/netdev-lifetime.ts";
import type { NetworkInterface } from "../modules/network/network-interfaces.ts";
import {
	type UplinkRoutePlan,
	UplinkSteeringApplier,
	type UplinkSteeringApplierDeps,
} from "../modules/network/uplink-steering/applier.ts";
import type {
	SteeringAvailability,
	UplinkFlowsResetEvent,
} from "../modules/network/uplink-steering/contracts.ts";
import { stableUplinkMark } from "../modules/network/uplink-steering/ruleset.ts";
import { readReadySteeringState } from "./uplink-steering-test-fixtures.ts";

const zone = "ethf2zone";
const survivor = "ethf2stay";
const modem = "wwanf2gone";
const sibling = "wwanf2sibling";
const otherZone = "ethf2lan";

function netif(ip: string): NetworkInterface {
	return {
		ip,
		netmask: "255.255.255.0",
		tp: 0,
		txb: 0,
		rxb: 0,
		enabled: true,
		error: 0,
	};
}

function harness({
	withSurvivor = true,
	carrier,
}: {
	readonly withSurvivor?: boolean;
	readonly carrier?: UplinkSteeringApplierDeps["applyRuleset"];
} = {}) {
	const interfaces: Record<string, NetworkInterface> = {
		[zone]: netif("10.90.0.1"),
		...(withSurvivor ? { [survivor]: netif("192.0.2.14") } : {}),
		[modem]: netif("198.51.100.2"),
	};
	const modemIdentity = `port:${modem}`;
	const modemMark = stableUplinkMark(modemIdentity);
	const survivorMark = stableUplinkMark(`port:${survivor}`);
	const support = new Map<number, UplinkRoutePlan>();
	const resets: UplinkFlowsResetEvent[] = [];
	const controls: {
		failure: "flush" | "remove" | undefined;
		modemIdentity: string;
		onCleanup: (step: "flush" | "remove", mark: number) => void;
		onRuleset: () => void;
	} = {
		failure: "flush",
		modemIdentity,
		onCleanup: () => {},
		onRuleset: () => {},
	};
	const refusal = new Error("fixture: conntrack cleanup denied");
	const flushed: number[] = [];
	let installed = "";
	let forwarding = false;
	const applier = new UplinkSteeringApplier({
		discoverRoutes: async () => [],
		ensureRoute: async (route) => {
			const changed = !support.has(route.mark);
			support.set(route.mark, route);
			return { route, changed };
		},
		rollbackRoute: async ({ route }) => {
			support.delete(route.mark);
		},
		removeRoute: async (route) => {
			if (route.mark === modemMark && controls.failure === "remove")
				throw refusal;
			support.delete(route.mark);
			controls.onCleanup("remove", route.mark);
		},
		applyRuleset:
			carrier ??
			(async (ruleset) => {
				installed = ruleset;
				controls.onRuleset();
			}),
		deactivateSharing: async () => {
			installed = "";
		},
		flushConntrack: async (mark) => {
			flushed.push(mark);
			controls.onCleanup("flush", mark);
			if (mark === modemMark && controls.failure === "flush") throw refusal;
		},
		setIpForwarding: async (enabled) => {
			forwarding = enabled;
		},
		publishFlowsReset: (event) => {
			resets.push(event);
		},
	});
	const readState = (down?: string) =>
		readReadySteeringState({
			interfaces: () => interfaces,
			health: () =>
				down === undefined
					? []
					: [
							{
								iface: down,
								kind: "cellular",
								state: "down",
								weight: 0,
								lastTransition: 1,
								staleAt: 10,
								probes: { successes: 0, failures: 0 },
								signals: {},
							},
						],
			wifiIdentity: () => undefined,
			physicalIdentity: (ifname) =>
				ifname === modem ? controls.modemIdentity : `port:${ifname}`,
			markForIdentity: stableUplinkMark,
			isBondCandidate: () => false,
			isClientZone: (ifname) => ifname === zone || ifname === otherZone,
			planRoute: async (candidate) => ({
				...candidate,
				table: String(30_000 + ((candidate.mark >>> 8) & 0xffff)),
				managed: true,
			}),
		});
	return {
		applier,
		controls,
		readState,
		interfaces,
		modemMark,
		survivorMark,
		refusal,
		flushed,
		support,
		resets,
		rules: () => installed,
		forwarding: () => forwarding,
	};
}

test("keeps the final survivor steering and NAT when a vanished modem's conntrack cleanup is refused", async () => {
	const h = harness();
	const previous = await h.readState();
	await h.applier.apply(undefined, previous);

	delete h.interfaces[modem];
	const next = await h.readState();
	await h.applier.apply(previous, next).catch((error: unknown) => {
		// Historical control rolled back on this error; the final rules are the contract.
		if (error !== h.refusal) throw error;
	});

	expect(h.flushed).toEqual([h.modemMark]);
	expect(h.rules()).toContain(
		'vmap @uplink_verdicts comment "select client uplink"',
	);
	expect(h.rules()).toContain(`oifname "${survivor}" masquerade`);
});

test.each(["flush", "remove"] as const)(
	"keeps the survivor's rules and new route through repeated %s failures and retires the modem once cleanup succeeds",
	async (failure) => {
		const h = harness({ withSurvivor: false });
		h.controls.failure = failure;
		const previous = await h.readState();
		await h.applier.apply(undefined, previous);

		h.interfaces[survivor] = netif("192.0.2.14");
		delete h.interfaces[modem];
		await h.applier.apply(previous, await h.readState());
		await h.applier.retryPendingCleanup();
		await h.applier.retryPendingCleanup();

		const installed = h.rules();
		expect(installed).toContain(
			'vmap @uplink_verdicts comment "select client uplink"',
		);
		expect(installed).toContain(`oifname "${survivor}" masquerade`);
		expect(installed).not.toContain(`oifname "${modem}"`);
		expect(h.forwarding()).toBe(true);
		expect(h.support.get(h.survivorMark)?.ifname).toBe(survivor);
		expect(h.support.has(h.modemMark)).toBe(true);
		expect(h.flushed).toEqual([h.modemMark, h.modemMark, h.modemMark]);
		expect(h.resets).toEqual([]);

		h.controls.failure = undefined;
		await h.applier.retryPendingCleanup();
		await h.applier.retryPendingCleanup();

		expect(h.rules()).toBe(installed);
		expect([...h.support.keys()]).toEqual([h.survivorMark]);
		expect(h.flushed).toEqual(Array<number>(4).fill(h.modemMark));
		expect(h.resets).toEqual([
			{ iface: modem, linkId: mintLinkId(`port:${modem}`) },
		]);
	},
);

test.each([
	{ withdrawal: "first", refusals: 1 },
	{ withdrawal: "second", refusals: 1 },
	{ withdrawal: "second", refusals: 3 },
] as const)(
	"retries $withdrawal withdrawal despite pending readiness after $refusals reload refusal(s)",
	async ({ withdrawal, refusals }) => {
		const { applyNftablesRules } = await import(
			"../modules/network/uplink-sharing.ts"
		);
		const { SHARE_RULESET_PATH } = await import(
			"../modules/network/uplink-steering/contracts.ts"
		);
		const { UplinkSteeringCoordinator } = await import(
			"../modules/network/uplink-steering/coordinator.ts"
		);
		const { isDesiredSteeringStateCurrent } = await import(
			"../modules/network/uplink-steering/state-builder.ts"
		);
		const files = new Map<string, string>();
		const clientRule = `iifname "${zone}"`;
		const uplinkRule = `oifname "${sibling}"`;
		const healthyNat = `oifname "${survivor}" masquerade`;
		const availability: SteeringAvailability[] = [];
		const scheduled: Array<() => Promise<void>> = [];
		let active = "";
		let pendingRead = false;
		let armed = false;
		let denied = 0;
		let now = 0;
		const h = harness({
			carrier: (ruleset, mode, current, restore) =>
				applyNftablesRules(
					ruleset,
					{
						readFile: async (path) => files.get(path),
						writeFile: async (path, text) => {
							files.set(path, text);
						},
						renameFile: async (from, to) => {
							const text = files.get(from);
							if (text === undefined) throw new Error("missing staged rules");
							files.set(to, text);
							files.delete(from);
						},
						removeFile: async (path) => {
							files.delete(path);
						},
						run: async (command, args) => {
							if (command !== "systemctl" || args[0] !== "reload") return "";
							const text = files.get(SHARE_RULESET_PATH);
							if (text === undefined)
								throw new Error("missing published rules");
							if (armed && !text.includes(clientRule)) {
								if (withdrawal === "second" && text.includes(uplinkRule)) {
									retireNetdev(sibling);
								} else if (denied < refusals) {
									denied++;
									throw new Error("fixture: withdrawal reload refused");
								}
							}
							active = text;
							return "";
						},
					},
					mode,
					{ current, restore },
				),
		});
		h.interfaces[otherZone] = netif("10.91.0.1");
		h.interfaces[sibling] = netif("203.0.113.3");
		const coordinator = new UplinkSteeringCoordinator({
			readDesiredState: () =>
				pendingRead
					? Promise.resolve({
							pending: true,
							netifReady: false,
							reason: "netif",
						})
					: h.readState(),
			apply: (previous, next) => h.applier.apply(previous, next),
			retryCleanup: () => h.applier.retryPendingCleanup(),
			isCurrent: isDesiredSteeringStateCurrent,
			publishAvailability: (status) => availability.push(status),
			retryWithdrawal: () => h.applier.retryPendingWithdrawal?.(),
			now: () => now,
			waitBeforeRetry: async () => {},
			schedule: (callback) => {
				scheduled.push(callback);
				return () => {};
			},
		});
		await coordinator.requestReconcile();
		delete h.interfaces[modem];
		await coordinator.requestReconcile();
		h.controls.failure = undefined;
		now += 60_000;
		h.controls.onCleanup = (step) => {
			if (step === "remove") {
				armed = true;
				pendingRead = true;
				retireNetdev(zone);
			}
		};
		await coordinator.requestReconcile();

		const snapshot = () => ({
			client: active.includes(clientRule),
			uplink: active.includes(uplinkRule),
			healthyNat: active.includes(healthyNat),
			published: files.has(SHARE_RULESET_PATH),
			available: availability.at(-1)?.available,
			denied,
		});
		const refusal = {
			client: withdrawal === "first",
			uplink: true,
			healthyNat: true,
			published: false,
			available: false,
		};
		const first = snapshot();
		const reread = async () => {
			const callback = scheduled.shift();
			if (callback === undefined) return;
			await callback();
		};
		await reread();
		const second = snapshot();
		const restricted = {
			client: false,
			uplink: withdrawal === "first",
			healthyNat: true,
			published: true,
			available: false,
		};
		expect({ first, second }).toEqual({
			first: { ...refusal, denied: 1 },
			second:
				refusals > 1 ? { ...refusal, denied: 2 } : { ...restricted, denied: 1 },
		});

		for (let attempt = 2; attempt < refusals; attempt++) {
			await reread();
			expect(snapshot()).toEqual({ ...refusal, denied: attempt + 1 });
		}
		if (refusals > 1) await reread();
		expect(snapshot()).toEqual({ ...restricted, denied: refusals });
		expect(h.resets).toEqual([]);
		expect(h.support.get(h.survivorMark)?.ifname).toBe(survivor);
		pendingRead = false;
		await coordinator.requestReconcile();
		expect(availability.at(-1)).toEqual({ available: true });
		expect(active).toContain(healthyNat);
	},
);

test("leaves no selection, flow restore, or NAT when the vanished modem was the only uplink", async () => {
	const h = harness({ withSurvivor: false });
	const previous = await h.readState();
	await h.applier.apply(undefined, previous);

	delete h.interfaces[modem];
	await h.applier.apply(previous, await h.readState());
	await h.applier.retryPendingCleanup();

	expect(h.rules()).not.toContain("vmap @uplink_verdicts");
	expect(h.rules()).not.toContain("restore client flow");
	expect(h.rules()).not.toContain("masquerade");
	expect(h.flushed).toEqual([h.modemMark, h.modemMark]);
});

test("a modem replacement under the same name gets only its own rules and keeps its support", async () => {
	const h = harness();
	const previous = await h.readState();
	await h.applier.apply(undefined, previous);

	retireNetdev(modem);
	h.controls.modemIdentity = "port:replacement";
	const replacementMark = stableUplinkMark(h.controls.modemIdentity);
	await h.applier.apply(previous, await h.readState());
	const installed = h.rules();
	const hex = (mark: number) => `0x${mark.toString(16)}`;
	expect(installed).not.toContain(hex(h.modemMark));
	expect(installed).toContain(
		`${hex(replacementMark)} oifname "${modem}" masquerade`,
	);
	expect(installed).toContain(`oifname "${survivor}" masquerade`);

	h.controls.failure = undefined;
	await h.applier.retryPendingCleanup();

	expect(h.rules()).toBe(installed);
	expect(h.flushed).toEqual([h.modemMark, h.modemMark]);
	expect([...h.support.keys()]).toEqual([h.survivorMark, replacementMark]);
});

test("keeps survivor steering if the modem disappears during a live hard-down flush", async () => {
	const h = harness();
	const previous = await h.readState();
	await h.applier.apply(undefined, previous);

	// The modem is no longer an uplink candidate, but its netdev is still current
	// when the hard-down transition begins.
	const next = await h.readState(modem);
	h.controls.onCleanup = () => {
		delete h.interfaces[modem];
	};
	await h.applier.apply(previous, next);

	expect(h.rules()).toContain(
		'vmap @uplink_verdicts comment "select client uplink"',
	);
	expect(h.rules()).toContain(`oifname "${survivor}" masquerade`);
	expect(h.rules()).not.toContain(`oifname "${modem}"`);
	expect(h.support.get(h.survivorMark)?.ifname).toBe(survivor);
	expect(h.support.has(h.modemMark)).toBe(true);
	expect(h.resets).toEqual([]);
});

test("does not announce a flow reset after the client zone is replaced during route removal", async () => {
	const { InterfaceReplacedError } = await import(
		"../modules/network/interface-effect.ts"
	);
	const h = harness();
	h.controls.failure = undefined;
	const previous = await h.readState();
	await h.applier.apply(undefined, previous);

	delete h.interfaces[modem];
	const next = await h.readState();
	h.controls.onCleanup = (step) => {
		if (step === "remove") retireNetdev(zone);
	};

	await expect(h.applier.apply(previous, next)).rejects.toBeInstanceOf(
		InterfaceReplacedError,
	);
	expect(h.rules()).not.toContain(`iifname "${zone}"`);
	expect(h.resets).toEqual([]);
});

test("retires deferred support once when the interface reread succeeds before the cleanup retry", async () => {
	const { InterfaceReplacedError } = await import(
		"../modules/network/interface-effect.ts"
	);
	const h = harness();
	h.controls.failure = undefined;
	const previous = await h.readState();
	await h.applier.apply(undefined, previous);

	delete h.interfaces[modem];
	const next = await h.readState();
	h.controls.onCleanup = (step) => {
		if (step === "flush") retireNetdev(zone);
	};
	await expect(h.applier.apply(previous, next)).rejects.toBeInstanceOf(
		InterfaceReplacedError,
	);
	expect(h.support.has(h.modemMark)).toBe(true);

	h.controls.onCleanup = () => {};
	await h.applier.apply(previous, await h.readState());
	await h.applier.retryPendingCleanup();

	expect([...h.support.keys()]).toEqual([h.survivorMark]);
	expect(h.flushed).toEqual([h.modemMark, h.modemMark]);
	expect(h.resets).toEqual([
		{ iface: modem, linkId: mintLinkId(`port:${modem}`) },
	]);
});

test("does not announce a stale reset if a pending cleanup retry loses its client zone", async () => {
	const { InterfaceReplacedError } = await import(
		"../modules/network/interface-effect.ts"
	);
	const h = harness();
	const previous = await h.readState();
	await h.applier.apply(undefined, previous);

	delete h.interfaces[modem];
	await h.applier.apply(previous, await h.readState());
	h.controls.failure = undefined;
	h.controls.onCleanup = (step) => {
		if (step === "remove") retireNetdev(zone);
	};

	await expect(h.applier.retryPendingCleanup()).rejects.toBeInstanceOf(
		InterfaceReplacedError,
	);
	expect(h.support.has(h.modemMark)).toBe(false);
	expect(h.resets).toEqual([]);
});

test("does not reflush a completed retirement when a different retirement forces a reread", async () => {
	const { InterfaceReplacedError } = await import(
		"../modules/network/interface-effect.ts"
	);
	const h = harness();
	const siblingMark = stableUplinkMark(`port:${sibling}`);
	h.controls.failure = undefined;
	h.interfaces[sibling] = netif("203.0.113.3");
	const previous = await h.readState();
	await h.applier.apply(undefined, previous);

	delete h.interfaces[modem];
	delete h.interfaces[sibling];
	h.controls.onCleanup = (step, mark) => {
		if (step === "flush" && mark === siblingMark) retireNetdev(zone);
	};

	const next = await h.readState();
	await expect(h.applier.apply(previous, next)).rejects.toBeInstanceOf(
		InterfaceReplacedError,
	);
	expect([...h.support.keys()]).toEqual([h.survivorMark, siblingMark]);
	h.controls.onCleanup = () => {};
	await h.applier.apply(previous, await h.readState());
	await h.applier.retryPendingCleanup();

	expect([...h.support.keys()]).toEqual([h.survivorMark]);
	expect(h.flushed).toEqual([h.modemMark, siblingMark, siblingMark]);
	expect(h.resets).toEqual([
		{ iface: modem, linkId: mintLinkId(`port:${modem}`) },
		{ iface: sibling, linkId: mintLinkId(`port:${sibling}`) },
	]);
});

test.each([
	{
		loss: "replaced client",
		ifname: zone,
		vanished: false,
		duringReload: false,
	},
	{
		loss: "vanished client",
		ifname: zone,
		vanished: true,
		duringReload: false,
	},
	{
		loss: "replaced uplink",
		ifname: sibling,
		vanished: false,
		duringReload: false,
	},
	{
		loss: "replaced client and then uplink",
		ifname: zone,
		vanished: false,
		duringReload: true,
	},
])(
	"withdraws a $loss during queued cleanup before the coordinator rereads",
	async ({ ifname, vanished, duringReload }) => {
		const { UplinkSteeringCoordinator } = await import(
			"../modules/network/uplink-steering/coordinator.ts"
		);
		const { isDesiredSteeringStateCurrent } = await import(
			"../modules/network/uplink-steering/state-builder.ts"
		);
		const h = harness();
		h.interfaces[otherZone] = netif("10.91.0.1");
		h.interfaces[sibling] = netif("203.0.113.3");
		const scheduled: Array<() => Promise<void>> = [];
		const coordinator = new UplinkSteeringCoordinator({
			readDesiredState: () => h.readState(),
			apply: (previous, next) => h.applier.apply(previous, next),
			retryCleanup: () => h.applier.retryPendingCleanup(),
			isCurrent: isDesiredSteeringStateCurrent,
			publishAvailability: () => {},
			schedule: (callback) => {
				scheduled.push(callback);
				return () => {};
			},
		});
		await coordinator.requestReconcile();
		delete h.interfaces[modem];
		await coordinator.requestReconcile();

		const ingress = `iifname "${ifname}"`;
		const egress = `oifname "${ifname}"`;
		const staleMatch = ifname === zone ? ingress : egress;
		const staleMark = `0x${stableUplinkMark(`port:${sibling}`).toString(16)}`;
		expect(h.rules()).toContain(staleMatch);
		expect(h.support.has(h.modemMark)).toBe(true);

		h.controls.failure = undefined;
		h.controls.onCleanup = (step) => {
			if (step !== "remove") return;
			if (vanished) delete h.interfaces[ifname];
			else retireNetdev(ifname);
			if (duringReload)
				h.controls.onRuleset = () => {
					h.controls.onRuleset = () => {};
					retireNetdev(sibling);
				};
		};
		await coordinator.requestReconcile();

		expect(scheduled).toHaveLength(1);
		const restricted = h.rules();
		expect(restricted).not.toContain(staleMatch);
		if (ifname === sibling || duringReload) {
			expect(restricted).not.toContain(`oifname "${sibling}"`);
			expect(restricted).not.toContain(staleMark);
		}
		const healthyRules = restricted
			.split("\n")
			.filter((line) => line.includes(`iifname "${otherZone}"`));
		expect(
			healthyRules.some((rule) => rule.includes("vmap @uplink_verdicts")),
		).toBe(true);
		expect(
			healthyRules.some((rule) =>
				rule.includes(`oifname "${survivor}" masquerade`),
			),
		).toBe(true);
		expect(h.support.get(h.survivorMark)?.ifname).toBe(survivor);
		expect(h.forwarding()).toBe(true);
		expect(h.resets).toEqual([]);

		const reread = scheduled[0];
		if (reread === undefined) throw new Error("missing coordinator reread");
		await reread();

		if (vanished) expect(h.rules()).not.toContain(staleMatch);
		else expect(h.rules()).toContain(staleMatch);
		if (duringReload) expect(h.rules()).toContain(`oifname "${sibling}"`);
		expect(h.rules()).toContain(`oifname "${survivor}" masquerade`);
		expect(h.support.has(h.modemMark)).toBe(false);
		expect(scheduled).toHaveLength(1);
	},
);
