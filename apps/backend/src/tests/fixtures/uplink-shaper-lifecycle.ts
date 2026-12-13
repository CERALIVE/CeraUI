import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as runner from "../../helpers/run.ts";
import type { NetworkInterface } from "../../modules/network/network-interfaces.ts";
import type { RootQdisc } from "../../modules/network/uplink-shaper/applier.ts";
import { SHAPER_OWNERSHIP_PATH } from "../../modules/network/uplink-shaper/contracts.ts";
import * as ownership from "../../modules/network/uplink-shaper/ownership-authority.ts";
import { getUplinkShaperStatus } from "../../modules/network/uplink-shaper/status.ts";
import * as steering from "../../modules/network/uplink-steering/state-builder.ts";
import {
	publishUplinkSteeringAvailability,
	resetUplinkSteeringStatusForTest,
} from "../../modules/network/uplink-steering/status.ts";
import * as lifecycle from "../../modules/streaming/stream-lifecycle-status.ts";
import { bindStreamLiveness } from "../../modules/streaming/stream-liveness.ts";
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
	["stop pending", "keeps fallback through Stop and successor adoption"],
	[
		"restart handoff",
		"inherits fallback before adopting a stream and losing a collider",
	],
	["foreign table", "does not delete a table it did not install"],
	["wifi identity", "an unresolved radio does not hide a reported clash"],
	[
		"pending route",
		"retires a removed egress and turns off sharing without a route plan",
	],
	[
		"reused target",
		"does not cap a foreign root on a reused fallback egress name",
	],
	["reused omitted", "does not restore a recorded default over a foreign root"],
	[
		"nft refusal",
		"does not mutate qdiscs when classifier installation is refused",
	],
] as const)("%s: %s", async (event, _) => {
	const { run } = runner;
	const parentNetns = process.env.CERALIVE_SHAPER_PARENT_NETNS;
	if (!parentNetns || (await fs.readlink("/proc/self/ns/net")) === parentNetns)
		throw new Error(
			"the shaper lifecycle fixture requires a private network namespace",
		);
	const uplinks = [
		"wwan0",
		"wwan1",
		"wwan2",
		...(event === "wifi identity" ? ["wlan9"] : []),
	];
	const addUplink = async (iface: string, index: number) => {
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
	};
	for (const [index, iface] of uplinks.entries()) await addUplink(iface, index);
	const interfaces: Record<string, NetworkInterface> = {
		"clap-wlan0": netif("10.42.0.1"),
		wwan0: netif("192.0.2.2"),
		wwan1: netif("198.51.100.2"),
		wwan2: netif("203.0.113.2"),
	};
	let ready = true;
	let marksClash = true;
	let parkRouteRead = false;
	const routeReadStarted = Promise.withResolvers<void>();
	const releaseRouteRead = Promise.withResolvers<void>();
	const wifiPending = event === "wifi identity";
	let published: ReturnType<typeof lifecycle.getStreamLifecycleState> =
		"streaming";
	const desired = steering.readDesiredSteeringState;
	const deps: steering.SteeringStateBuilderDeps = {
		netifReady: () => ready,
		zonesReady: () => true,
		identityCovered: () => true,
		identityDeadlineExpired: () => false,
		interfaces: () => interfaces,
		health: () => [],
		wifiIdentity: (ifname) =>
			ifname === "wlan9" && wifiPending ? null : undefined,
		physicalIdentity: (ifname) => `id-path:${ifname}`,
		markForIdentity: (identity) =>
			marksClash ? 0xca000100 : 0xca000100 + 256 * Number(identity.at(-1)),
		isBondCandidate: () => false,
		isClientZone: (ifname) => ifname === "clap-wlan0",
		planRoute: async (candidate) => {
			if (marksClash) throw new Error("collision must not plan a route");
			if (parkRouteRead) {
				routeReadStarted.resolve();
				await releaseRouteRead.promise;
			}
			return { ...candidate, table: candidate.ifname, managed: false };
		},
	};
	const live = spyOn(lifecycle, "getStreamLifecycleState").mockImplementation(
		() => published,
	);
	const restoreLiveness = bindStreamLiveness(() =>
		published === "idle" || published === "streaming" ? published : "unknown",
	);
	let recorded: Record<string, RootQdisc> = {};
	let staged = "{}";
	const mocks: { mockRestore(): void }[] = [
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
	const forward = runner.runWithStdin;
	try {
		const runtime = await import(
			`../../modules/network/uplink-shaper/runtime.ts?phase=active-${event}`
		);
		if (event === "foreign table") {
			published = "idle";
			ready = false;
			await run("nft", ["add", "table", "ip", "ceralive_shaper"]);
			await run("nft", ["add", "chain", "ip", "ceralive_shaper", "foreign"]);
			try {
				await runtime.initUplinkShaper();
				expect(await tables()).toContain("table ip ceralive_shaper");
				expect(await classifier()).toContain("chain foreign");
				ready = true;
				published = "streaming";
				await runtime.tickUplinkShaper();
				expect(await classifier()).toContain("chain foreign");
				expect(await root()).not.toContain("ca00: root");
			} finally {
				if ((await tables()).includes("table ip ceralive_shaper"))
					await run("nft", ["delete", "table", "ip", "ceralive_shaper"]);
			}
			return;
		}
		if (event === "wifi identity") {
			interfaces.wlan9 = netif("192.0.3.2");
			publishUplinkSteeringAvailability({
				available: false,
				reason: "mark_collision",
			});
			expect(await desired(deps, { hasAppliedState: true })).toMatchObject({
				pending: true,
				reason: "identity",
			});
		}
		if (event === "nft refusal") {
			const before = await root();
			mocks.push(
				spyOn(runner, "runWithStdin").mockImplementation((bin, argv, input) =>
					forward(
						bin,
						argv,
						input.includes("meta priority set") ? "not valid nft\n" : input,
					),
				),
			);
			await runtime.initUplinkShaper();
			expect(getUplinkShaperStatus().state).toBe("shaper_unavailable");
			expect(await tables()).not.toContain("table ip ceralive_shaper");
			expect(await root()).toBe(before);
			expect(recorded).toEqual({});
			return;
		}
		await runtime.initUplinkShaper();
		expect(await tables()).toContain("table ip ceralive_shaper");
		expect(await classifier()).toContain('"wwan1"');
		expect(await root()).toContain("prio ca00: root");
		if (event === "restart") {
			ready = false;
			const adopted = await import(
				`../../modules/network/uplink-shaper/runtime.ts?phase=${event}-live`
			);
			await adopted.initUplinkShaper();
			expect(await classifier()).toContain('"wwan1"');
			published = "idle";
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
			published = "idle";
			await runtime.tickUplinkShaper();
			expect(await tables()).not.toContain("table ip ceralive_shaper");
		} else if (event === "stop pending") {
			marksClash = false;
			for (const phase of ["stopping", "reconciling", "streaming"] as const) {
				published = phase;
				await runtime.tickUplinkShaper();
				expect(await tables(), phase).toContain("table ip ceralive_shaper");
				expect(await root(), phase).toContain("prio ca00: root");
			}
			published = "idle";
			await runtime.tickUplinkShaper();
			expect(await tables()).not.toContain("table ip ceralive_shaper");
		} else if (event === "restart handoff") {
			published = "reconciling";
			ready = false;
			const adopted = await import(
				`../../modules/network/uplink-shaper/runtime.ts?phase=${event}-adopting`
			);
			await adopted.initUplinkShaper();
			expect(await tables(), "before adoption").toContain(
				"table ip ceralive_shaper",
			);
			published = "streaming";
			ready = true;
			marksClash = false;
			await run("ip", ["link", "del", "wwan1"]);
			delete interfaces.wwan1;
			await adopted.tickUplinkShaper();
			expect(await classifier()).not.toContain('"wwan1"');
			expect(await root()).toContain("prio ca00: root");
			published = "idle";
			await adopted.tickUplinkShaper();
			expect(await tables()).not.toContain("table ip ceralive_shaper");
		} else if (event === "pending route") {
			parkRouteRead = true;
			marksClash = false;
			await run("ip", ["link", "del", "wwan1"]);
			delete interfaces.wwan1;
			const tick = runtime.tickUplinkShaper();
			try {
				expect(
					await Promise.race([
						tick.then(() => "shaper finished"),
						routeReadStarted.promise.then(() => "route read started"),
					]),
				).toBe("shaper finished");
			} finally {
				releaseRouteRead.resolve();
				await tick;
			}
			expect(await classifier()).not.toContain('"wwan1"');
			expect(await root()).toContain("prio ca00: root");
			delete interfaces["clap-wlan0"];
			await runtime.tickUplinkShaper();
			expect(await tables()).not.toContain("table ip ceralive_shaper");
			expect(await root()).not.toContain("ca00: root");
		} else if (event === "reused target" || event === "reused omitted") {
			await run("ip", ["link", "del", "wwan2"]);
			await addUplink("wwan2", 2);
			await run("tc", [
				"qdisc",
				"replace",
				"dev",
				"wwan2",
				"root",
				"handle",
				"42:",
				"fq_codel",
			]);
			if (event === "reused omitted") interfaces.wwan2 = netif("");
			await runtime.tickUplinkShaper();
			expect(await root()).toContain("fq_codel 42: root");
			if (event === "reused omitted")
				expect(await classifier()).not.toContain('"wwan2"');
			else expect(getUplinkShaperStatus().state).toBe("shaper_unavailable");
		} else if (event === "wifi identity") {
			expect(await classifier()).toContain('"wwan2"');
		} else {
			await run("ip", ["link", "del", "wwan1"]);
			delete interfaces.wwan1;
			await runtime.tickUplinkShaper();
			const classifierAfterUnplug = await classifier();
			published = "idle";
			await runtime.tickUplinkShaper();
			const idleRoot = await root();
			published = "streaming";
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
		restoreLiveness();
		resetUplinkSteeringStatusForTest();
		for (const mock of mocks) mock.mockRestore();
		if ((await tables()).includes("table ip ceralive_shaper"))
			await run("nft", ["delete", "table", "ip", "ceralive_shaper"]);
		for (const iface of Object.keys(interfaces).filter((name) =>
			uplinks.includes(name),
		))
			await run("ip", ["link", "del", iface]);
	}
});
