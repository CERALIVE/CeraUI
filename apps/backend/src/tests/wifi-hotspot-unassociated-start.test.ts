import { expect, test } from "bun:test";
import type { WifiAdapterMode } from "@ceraui/rpc/schemas";
import { getConfig } from "../modules/config.ts";
import * as concurrent from "../modules/wifi/wifi-concurrent-interface.ts";
import { startHotspotLocked } from "../modules/wifi/wifi-hotspot-activation.ts";
import { hybridFixture, MAC } from "./helpers/wifi-hybrid-start.ts";

async function startUnassociated(saved: WifiAdapterMode | undefined) {
	const f = await hybridFixture();
	concurrent.setConcurrentInterfaceDepsForTest(
		async (command, args) => {
			const output = await f.target.run(command, args);
			return command === "iw" && args.at(-1) === "link"
				? "Not connected."
				: output;
		},
		async () => true,
	);
	f.row.conn = null;
	delete f.row.activeConn;
	const previous = getConfig().wifi_modes;
	getConfig().wifi_modes = saved ? { [MAC]: saved } : {};
	const activated: (string | undefined)[] = [];
	const recorded: WifiAdapterMode[] = [];
	try {
		const result = await startHotspotLocked(
			MAC,
			f.row,
			{
				...f.activationDeps,
				nmConnect: async (_uuid, _timeout, _receipt, _onTimeout, ifname) => {
					activated.push(ifname);
					return true;
				},
			},
			{ recordIntent: (mode) => recorded.push(mode) },
		);
		return {
			result,
			activated,
			recorded,
			createdLeg: f.target.calls.some(
				(args) => args.includes("interface") && args.includes("add"),
			),
		};
	} finally {
		getConfig().wifi_modes = previous;
		await f.restore();
	}
}

test.each([undefined, "station"] as const)(
	"Enable Hotspot with no Wi-Fi link starts a plain hotspot (saved mode: %s)",
	async (saved) => {
		const run = await startUnassociated(saved);

		expect(run.result).toMatchObject({ success: true });
		// A plain start names no interface; a Hybrid leg would be activated on `clap-wlan0`.
		expect(run.activated).toEqual([undefined]);
		expect(run.recorded).toEqual(["hotspot"]);
		expect(run.createdLeg).toBe(false);
	},
);

test("an explicit Hybrid choice still refuses without a Wi-Fi link", async () => {
	const run = await startUnassociated("hybrid");

	expect(run.result).toEqual({
		success: false,
		error: "activation-failed",
		reason: "hybrid-channel-not-permitted",
	});
	expect(run.activated).toEqual([]);
	expect(run.createdLeg).toBe(false);
});
