import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as cli from "../helpers/run.ts";
import { modemNetworkScan } from "../modules/modems/modem-network-scan.ts";
import { buildModemsWireMessage } from "../modules/modems/modem-status.ts";
import {
	discoverModems,
	initModemUpdateLoop,
	runModemStatusPoll,
	setModemPresenceDepsForTest,
	whenModemUpdatesSettled,
} from "../modules/modems/modem-update-loop.ts";
import { setModemIdPathReader } from "../modules/modems/modem-wire-producer.ts";
import { modemStableKeyForId } from "../modules/modems/mutation-identity.ts";
import {
	resetMutationJournalDeps,
	setMutationJournalDeps,
} from "../modules/modems/mutation-journal.ts";
import { beginModemMutation } from "../modules/modems/mutation-lease.ts";
import { apnHelpDevice, createdProfile } from "./helpers/apn-help-device.ts";

const a = "platform-usb-1:2";
const b = "platform-usb-1:3";
let scratch: string;
beforeEach(async () => {
	scratch = await mkdtemp(join(tmpdir(), "interface-rebind-"));
	setMutationJournalDeps({ dir: scratch });
});
afterEach(async () => {
	setModemPresenceDepsForTest(null);
	resetMutationJournalDeps();
	await rm(scratch, { recursive: true, force: true });
});

for (const swap of [false, true])
	for (const trigger of ["poll", "failed list", "device-state"])
		test(`${trigger}: ${swap ? "swapped names" : "one rename"} preserves physical ownership`, async () => {
			using device = apnHelpDevice();
			const monitor = new EventEmitter();
			await initModemUpdateLoop({
				monitor: Object.assign(monitor, { start() {}, stop() {} }),
				autoDiscover: false,
				autoUnlock: false,
				startPoll: false,
			});
			let first = "wwan0";
			let second = "wwan1";
			const writes: string[] = [];
			const run = cli.run;
			spyOn(cli, "run").mockImplementation(async (bin, args, options) => {
				switch (args.join(" ")) {
					case "-K -m 0":
					case "-K -m 1": {
						const base = await run(bin, ["-K", "-m", "0"], options);
						const row =
							args[2] === "0"
								? base.replace("wwan0", first)
								: base
										.replace("wwan0", second)
										.replace("device-a", "device-b")
										.replace("SIM/7", "SIM/8");
						return `${row}\nmodem.generic.current-modes : allowed: 4g; preferred: none`;
					}
					case "-K -i 8":
						return "sim.properties.iccid : card-b\nsim.properties.operator-code : 26221";
				}
				if (args[1] === "add" && args.includes("card-b"))
					return "Connection 'gsm' (00000000-0000-4000-8000-000000000003) successfully added.";
				if (args[1] === "modify") {
					writes.push(args[2] ?? "");
					return "";
				}
				if (args.includes("GENERAL.STATE")) return "\n";
				if (args[1] === "down")
					return "Connection 'gsm' successfully deactivated";
				if (args.includes("--3gpp-scan"))
					return "modem.3gpp.scan-networks.length : 0";
				return run(bin, args, options);
			});
			const roster = swap ? [0, 1] : [0];
			setModemPresenceDepsForTest({ listModems: async () => roster });
			setModemIdPathReader(async () => {
				const paths = new Map([[first, a]]);
				if (swap) paths.set(second, b);
				return paths;
			});
			await discoverModems();
			expect(roster.map(modemStableKeyForId)).toEqual(swap ? [a, b] : [a]);
			first = swap ? "wwan1" : "wwan2";
			if (swap && trigger === "poll") {
				// Only the first modem has reported its new name so far.
				await runModemStatusPoll();
				expect(roster.map(modemStableKeyForId)).toEqual([a, b]);
			}
			second = "wwan0";
			if (trigger === "failed list")
				setModemPresenceDepsForTest({ listModems: async () => undefined });
			if (trigger === "device-state") {
				monitor.emit("monitor-event", {
					type: "device-state",
					device: "wwan0",
					state: "connected",
				});
				await whenModemUpdatesSettled();
			} else {
				await runModemStatusPoll();
			}
			const rows = buildModemsWireMessage();
			expect(rows[0]).toMatchObject({ ifname: first, stable_key: a });
			if (swap)
				expect(rows[1]).toMatchObject({ ifname: second, stable_key: b });
			const held = beginModemMutation(a);
			if (!held.ok) throw new Error(held.refusal);
			try {
				const other = beginModemMutation(modemStableKeyForId(0));
				if (other.ok) other.lease.release();
				expect(other).toMatchObject({
					ok: false,
					refusal: "mutation_in_progress",
				});
			} finally {
				held.lease.release();
			}
			expect(
				await device.rpc("configure", {
					device: "0",
					network_type: "4g",
					autoconfig: false,
					apn: "edited",
					username: "",
					password: "",
					network: "",
					roaming: false,
				}),
			).toMatchObject({ success: true });
			expect(writes).toEqual([createdProfile]);
			expect(await modemNetworkScan(0)).toEqual({ ok: true, count: 0 });
		});
