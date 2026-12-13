import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as runner from "../helpers/run.ts";
import type { NetworkInterface } from "../modules/network/network-interfaces.ts";
import { CollisionApplier } from "../modules/network/uplink-shaper/collision-applier.ts";
import type { ShaperApplyRequest } from "../modules/network/uplink-shaper/contracts.ts";
import * as sharing from "../modules/network/uplink-sharing.ts";
import * as steering from "../modules/network/uplink-steering/state-builder.ts";
import {
	publishUplinkSteeringAvailability,
	resetUplinkSteeringStatusForTest,
} from "../modules/network/uplink-steering/status.ts";
import * as detection from "../modules/system/device-detection.ts";
import * as liveness from "../modules/system/stream-liveness-source.ts";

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

test("starting during a steering mark collision applies the client bootstrap cap", async () => {
	await exerciseStart(false);
});

test("an unrelated modem awaiting identity does not hide an established collision from the shaper", async () => {
	await exerciseStart(true);
});

async function exerciseStart(warm: boolean) {
	const deps: steering.SteeringStateBuilderDeps = {
		netifReady: () => true,
		zonesReady: () => true,
		identityCovered: (ifname) => ifname !== "wwan3",
		identityDeadlineExpired: () => false,
		interfaces: () => ({
			"clap-wlan0": netif("10.42.0.1"),
			wwan0: netif("192.0.2.2"),
			wwan1: netif("198.51.100.2"),
			wwan2: netif("203.0.113.2"),
			...(warm ? { wwan3: netif("192.0.3.2") } : {}),
		}),
		health: () => [
			{
				iface: "wwan2",
				kind: "cellular",
				state: "down",
				weight: 0,
				lastTransition: 1,
				staleAt: 10,
				probes: { successes: 0, failures: 2 },
				signals: {},
			},
		],
		wifiIdentity: () => undefined,
		physicalIdentity: (ifname) => `id-path:${ifname}`,
		markForIdentity: () => 0xca000100,
		isBondCandidate: () => false,
		isClientZone: (ifname) => ifname === "clap-wlan0",
		planRoute: async () => {
			throw new Error("a collision must not plan a route");
		},
	};
	const readDesired = steering.readDesiredSteeringState;
	if (warm)
		expect(
			await readDesired(
				{
					...deps,
					identityCovered: () => true,
					markForIdentity: (identity) =>
						0xca000100 + 256 * Number(identity.at(-1)),
				},
				{ shaping: { knownCollision: true, retainFallback: false } },
			),
		).toMatchObject({ pending: true, reason: "identity" });
	if (warm)
		expect(await readDesired(deps)).toMatchObject({
			pending: true,
			reason: "identity",
		});
	await expect(
		readDesired(deps, { hasAppliedState: warm }),
	).rejects.toMatchObject({
		reason: "mark_collision",
	});
	const requests: ShaperApplyRequest[] = [];
	const nft: string[] = [];
	const live = spyOn(liveness, "getStreamLiveness").mockReturnValue("idle");
	const scratch = await mkdtemp(join(tmpdir(), "clash-shaper-unit-"));
	const marker = process.env.CERALIVE_STREAMING_MARKER;
	const receipt = process.env.CERALIVE_SHAPER_COLLISION_STATE;
	process.env.CERALIVE_STREAMING_MARKER = join(scratch, "streaming");
	process.env.CERALIVE_SHAPER_COLLISION_STATE = join(scratch, "clash.json");
	await writeFile(process.env.CERALIVE_STREAMING_MARKER, "");
	let installed = false;
	const apply = CollisionApplier.prototype.apply;
	const mocks = [
		live,
		spyOn(detection, "isRealDevice").mockResolvedValue(true),
		spyOn(steering, "readDesiredSteeringState").mockImplementation(
			(_, context) => readDesired(deps, context),
		),
		spyOn(CollisionApplier.prototype, "apply").mockImplementation(function (
			this: CollisionApplier,
			request,
		) {
			requests.push(request);
			return apply.call(this, request);
		}),
		spyOn(sharing, "applyTrafficControl").mockImplementation(async (argv) =>
			argv[1] === "show" ? "qdisc noqueue 0: root" : "",
		),
		spyOn(runner, "run").mockImplementation(async (_bin, argv) =>
			!installed
				? ""
				: argv[0] === "--handle"
					? 'table ip ceralive_shaper { # handle 17\n\tcomment "CeraUI uplink shaper"\n}\n'
					: "table ip ceralive_shaper\n",
		),
		spyOn(runner, "runWithStdin").mockImplementation(
			async (_bin, _argv, rules) => {
				installed = rules.includes("meta priority set");
				nft.push(rules);
				return "";
			},
		),
	];
	try {
		if (warm)
			publishUplinkSteeringAvailability({
				available: false,
				reason: "mark_collision",
			});
		const runtime = await import(
			`../modules/network/uplink-shaper/runtime.ts?case=${warm ? "warm" : "cold"}`
		);
		await runtime.initUplinkShaper();
		live.mockReturnValue("streaming");
		await runtime.tickUplinkShaper();
		expect(requests.at(-1)?.mode).toBe("streaming");
		expect(
			requests.at(-1)?.uplinks.map(({ ifname, capBps }) => [ifname, capBps]),
		).toEqual([
			["wwan0", 4_000_000],
			["wwan1", 4_000_000],
			["wwan2", 4_000_000],
			...(warm ? [["wwan3", 4_000_000]] : []),
		]);
		expect(nft.at(-1)).toContain('iifname "clap-wlan0" ip saddr 10.42.0.0/24');
		expect(runtime.getUplinkShaperMode()).toBe("streaming");
		live.mockReturnValue("idle");
		await runtime.tickUplinkShaper();
		expect(runtime.getUplinkShaperMode()).toBe("idle");
		expect(nft.at(-1)).toBe("delete table ip handle 17\n");
	} finally {
		resetUplinkSteeringStatusForTest();
		for (const mock of mocks) mock.mockRestore();
		if (marker === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
		else process.env.CERALIVE_STREAMING_MARKER = marker;
		if (receipt === undefined)
			delete process.env.CERALIVE_SHAPER_COLLISION_STATE;
		else process.env.CERALIVE_SHAPER_COLLISION_STATE = receipt;
		await rm(scratch, { recursive: true, force: true });
	}
}
