import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { run } from "../../helpers/run.ts";
import type { NetworkInterface } from "../../modules/network/network-interfaces.ts";
import type { RootQdisc } from "../../modules/network/uplink-shaper/applier.ts";
import { SHAPER_OWNERSHIP_PATH } from "../../modules/network/uplink-shaper/contracts.ts";
import * as ownership from "../../modules/network/uplink-shaper/ownership-authority.ts";
import * as steering from "../../modules/network/uplink-steering/state-builder.ts";
import * as lifecycle from "../../modules/streaming/stream-lifecycle-status.ts";
import * as detection from "../../modules/system/device-detection.ts";

// This fixture is launched only by uplink-shaper-netns.test.ts in a private netns.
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

test.each([
	[
		"unplug",
		"updates the classifier on unplug and withdraws it at Stop and hotspot-off",
	],
	[
		"restart",
		"keeps classification on live restart but withdraws it on idle restart",
	],
	[
		"live handoff",
		"keeps the fallback while live clients are not marked by steering",
	],
] as const)("%s: %s", async (event, _) => {
	const parentNetns = process.env.CERALIVE_SHAPER_PARENT_NETNS;
	if (!parentNetns || (await fs.readlink("/proc/self/ns/net")) === parentNetns)
		throw new Error(
			"the shaper lifecycle fixture requires a private network namespace",
		);
	const uplinks = ["wwan0", "wwan1", "wwan2"];
	for (const [index, iface] of uplinks.entries()) {
		await run("ip", [
			"link",
			"add",
			iface,
			"type",
			"veth",
			"peer",
			"name",
			`peer${index}`,
		]);
		await run("ip", ["link", "set", iface, "up"]);
	}
	const interfaces: Record<string, NetworkInterface> = {
		"clap-wlan0": netif("10.42.0.1"),
		wwan0: netif("192.0.2.2"),
		wwan1: netif("198.51.100.2"),
		wwan2: netif("203.0.113.2"),
	};
	let ready = true;
	let marksClash = true;
	const desired = steering.readDesiredSteeringState;
	const deps: steering.SteeringStateBuilderDeps = {
		netifReady: () => ready,
		zonesReady: () => true,
		identityCovered: () => true,
		identityDeadlineExpired: () => false,
		interfaces: () => interfaces,
		health: () => [],
		wifiIdentity: () => undefined,
		physicalIdentity: (ifname) => `id-path:${ifname}`,
		markForIdentity: (identity) =>
			marksClash ? 0xca000100 : 0xca000100 + 256 * Number(identity.at(-1)),
		isBondCandidate: () => false,
		isClientZone: (ifname) => ifname === "clap-wlan0",
		planRoute: async (candidate) => {
			if (marksClash) throw new Error("collision must not plan a route");
			return { ...candidate, table: candidate.ifname, managed: false };
		},
	};
	const live = spyOn(lifecycle, "getStreamLifecycleState").mockReturnValue(
		"streaming",
	);
	let recorded: Record<string, RootQdisc> = {};
	let staged = "{}";
	const mocks = [
		live,
		spyOn(detection, "isRealDevice").mockResolvedValue(true),
		spyOn(steering, "readDesiredSteeringState").mockImplementation(
			(_, context) => desired(deps, context),
		),
		spyOn(ownership, "readShaperOwnership").mockImplementation(
			async () => recorded,
		),
		spyOn(Bun, "write").mockImplementation(
			new Proxy(Bun.write, {
				apply(target, receiver, argv) {
					const [path, bytes] = argv;
					if (
						path !== `${SHAPER_OWNERSHIP_PATH}.${process.pid}.tmp` ||
						typeof bytes !== "string"
					)
						return Reflect.apply(target, receiver, argv);
					staged = bytes;
					return Promise.resolve(bytes.length);
				},
			}),
		),
		spyOn(fs, "rename").mockImplementation(async (_from, to) => {
			expect(to).toBe(SHAPER_OWNERSHIP_PATH);
			recorded = JSON.parse(staged);
		}),
	];
	const tables = () => run("nft", ["list", "tables"]);
	const classifier = () =>
		run("nft", ["list", "table", "ip", "ceralive_shaper"]);
	const root = () => run("tc", ["qdisc", "show", "dev", "wwan2"]);
	try {
		const runtime = await import(
			`../../modules/network/uplink-shaper/runtime.ts?phase=active-${event}`
		);
		await runtime.initUplinkShaper();
		expect(await classifier()).toContain('"wwan1"');
		expect(await root()).toContain("prio ca00: root");
		if (event === "restart") {
			ready = false;
			const adopted = await import(
				`../../modules/network/uplink-shaper/runtime.ts?phase=${event}-live`
			);
			await adopted.initUplinkShaper();
			expect(await classifier()).toContain('"wwan1"');
			live.mockReturnValue("idle");
			const restarted = await import(
				`../../modules/network/uplink-shaper/runtime.ts?phase=${event}`
			);
			await restarted.initUplinkShaper();
			expect(await tables()).not.toContain("table ip ceralive_shaper");
		} else if (event === "live handoff") {
			// The desired plan no longer collides, but no steering table has
			// been installed and live clients are still unmarked.
			marksClash = false;
			await runtime.tickUplinkShaper();
			expect(await tables()).toContain("table ip ceralive_shaper");
			expect(await root()).toContain("prio ca00: root");
			expect(await tables()).not.toContain("table inet ceralive_share");
			live.mockReturnValue("idle");
			await runtime.tickUplinkShaper();
			expect(await tables()).not.toContain("table ip ceralive_shaper");
		} else {
			await run("ip", ["link", "del", "wwan1"]);
			delete interfaces.wwan1;
			await runtime.tickUplinkShaper();
			const classifierAfterUnplug = await classifier();
			live.mockReturnValue("idle");
			await runtime.tickUplinkShaper();
			const idleRoot = await root();
			live.mockReturnValue("streaming");
			await runtime.tickUplinkShaper();
			const resumedRoot = await root();
			delete interfaces["clap-wlan0"];
			await runtime.tickUplinkShaper();
			await runtime.tickUplinkShaper();
			expect(classifierAfterUnplug).not.toContain('"wwan1"');
			expect(idleRoot).toContain("fq_codel ca00: root");
			expect(resumedRoot).toContain("prio ca00: root");
			expect(await tables()).not.toContain("table ip ceralive_shaper");
			expect(await root()).not.toContain("ca00: root");
			expect(recorded).toEqual({});
		}
	} finally {
		for (const mock of mocks) mock.mockRestore();
		for (const iface of Object.keys(interfaces).filter((name) =>
			uplinks.includes(name),
		))
			await run("ip", ["link", "del", iface]);
	}
});
