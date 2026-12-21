import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as runner from "../../helpers/run.ts";
import { SHAPER_OWNERSHIP_PATH } from "../../modules/network/uplink-shaper/contracts.ts";
import * as ownership from "../../modules/network/uplink-shaper/ownership-authority.ts";
import {
	getUplinkShaperStatus,
	resetUplinkShaperStatusForTest,
} from "../../modules/network/uplink-shaper/status.ts";
import * as sharing from "../../modules/network/uplink-sharing.ts";
import * as steering from "../../modules/network/uplink-steering/state-builder.ts";
import * as lifecycle from "../../modules/streaming/stream-lifecycle-status.ts";
import * as detection from "../../modules/system/device-detection.ts";

test.each(["healthy", "all classifier reads fail"] as const)(
	"%s: ordinary trace matches origin/main",
	async (scenario) => {
		const { run } = runner;
		const parent = process.env.CERALIVE_SHAPER_PARENT_NETNS;
		if (!parent || (await fs.readlink("/proc/self/ns/net")) === parent)
			throw new Error("This fixture requires a private netns");
		const iface = "wan0";
		await run("ip", [
			"link",
			"add",
			iface,
			"type",
			"veth",
			"peer",
			"name",
			"peer0",
		]);
		await run("ip", ["link", "set", iface, "up"]);
		const trace: unknown[] = [];
		const tc = sharing.applyTrafficControl;
		const write = Bun.write;
		const rename = fs.rename;
		let current: ReturnType<typeof lifecycle.getStreamLifecycleState> = "idle";
		let refuseKindSwitch = true;
		const mocks = [
			spyOn(lifecycle, "getStreamLifecycleState").mockImplementation(
				() => current,
			),
			spyOn(detection, "isRealDevice").mockResolvedValue(true),
			spyOn(steering, "readDesiredSteeringState").mockImplementation(
				async () => ({
					clientZones: [],
					routes: [],
					uplinks: [
						{
							identity: iface,
							ifname: iface,
							mark: 0xca001100,
							selectable: true,
							weight: 100,
						},
					],
				}),
			),
			spyOn(ownership, "readShaperOwnership").mockResolvedValue({}),
			spyOn(Bun, "write").mockImplementation(
				new Proxy(write, {
					apply(target, receiver, args) {
						if (args[0] === `${SHAPER_OWNERSHIP_PATH}.${process.pid}.tmp`)
							return Promise.resolve(String(args[1]).length);
						return Reflect.apply(target, receiver, args);
					},
				}),
			),
			spyOn(fs, "rename").mockImplementation(async (from, to) => {
				if (to !== SHAPER_OWNERSHIP_PATH) await rename(from, to);
			}),
			spyOn(sharing, "applyTrafficControl").mockImplementation((argv) => {
				trace.push(["tc", ...argv]);
				// Pin main's same-handle failure deterministically, independent of kernel tc version.
				if (
					refuseKindSwitch &&
					argv[1] === "replace" &&
					argv[4] === "root" &&
					argv[7] === "prio"
				)
					return Promise.reject(
						new Error("test refuses same-handle root kind switch"),
					);
				if (argv[7] === "cake")
					return Promise.reject(new Error("test refuses optional CAKE module"));
				return tc(argv);
			}),
			spyOn(runner, "run").mockImplementation((bin, argv, opts) => {
				if (bin === "nft") {
					trace.push([bin, ...argv]);
					if (scenario === "all classifier reads fail")
						return Promise.reject(new Error("classifier inventory refused"));
				}
				return run(bin, argv, opts);
			}),
			spyOn(runner, "runWithStdin").mockImplementation(async (bin, argv) => {
				trace.push([bin, ...argv]);
				throw new Error("ordinary shaping must never write nft");
			}),
		];
		const record = async (phase: string) => {
			const root = (await run("tc", ["qdisc", "show", "dev", iface]))
				.split("\n")[0]
				?.split(" ")
				.slice(0, 4);
			const { state } = getUplinkShaperStatus();
			const status = getUplinkShaperStatus();
			trace.push([
				phase,
				root,
				state,
				status.state === "available" ? status.mode : status.reason,
			]);
		};
		try {
			const runtime = await import(
				`../../modules/network/uplink-shaper/runtime.ts?ordinary=${scenario}`
			);
			await runtime.initUplinkShaper();
			await record("idle");
			current = "streaming";
			await runtime.tickUplinkShaper();
			await record("start refusal");
			current = "stopping";
			await runtime.tickUplinkShaper();
			await record("stopping");
			await runtime.stopUplinkShaper();
			await record("shutdown");
			refuseKindSwitch = false;
			current = "streaming";
			const fresh = await import(
				`../../modules/network/uplink-shaper/runtime.ts?ordinary-foreign=${scenario}`
			);
			await fresh.initUplinkShaper();
			await record("direct streaming");
			await fresh.stopUplinkShaper();
			await record("streaming shutdown");
			expect(JSON.stringify(trace, null, 2)).toMatchSnapshot(
				"origin/main 210732c5",
			);
		} finally {
			for (const mock of mocks) mock.mockRestore();
			resetUplinkShaperStatusForTest();
			await run("ip", ["link", "del", iface]);
		}
	},
);
