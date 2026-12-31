import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as cli from "../helpers/run.ts";
import { modemNetworkScan } from "../modules/modems/modem-network-scan.ts";
import { discoverModems } from "../modules/modems/modem-update-loop.ts";
import { setModemIdPathReader } from "../modules/modems/modem-wire-producer.ts";
import { getModem } from "../modules/modems/modems-state.ts";
import {
	resetMutationJournalDeps,
	setMutationJournalDeps,
} from "../modules/modems/mutation-journal.ts";
import { apnHelpDevice, createdProfile } from "./helpers/apn-help-device.ts";

let scratch: string;
beforeEach(async () => {
	scratch = await mkdtemp(join(tmpdir(), "save-scan-"));
	setMutationJournalDeps({ dir: scratch });
});
afterEach(async () => {
	resetMutationJournalDeps();
	await rm(scratch, { recursive: true, force: true });
});

function simulatedModem() {
	const device = apnHelpDevice();
	const writes: string[] = [];
	const scans: string[] = [];
	const state = {
		card: "card-a",
		port: "wwan0",
		refuseAdd: false,
		refuseDown: false,
		writes,
		scans,
		live: "saved.example",
		saved: "saved.example",
	};
	const run = cli.run;
	spyOn(cli, "run").mockImplementation(async (bin, args, options) => {
		switch (args.join(" ")) {
			case "-K -m 0": {
				const modem = await run(bin, args, options);
				return `${modem.replace("wwan0", state.port)}\nmodem.generic.current-modes : allowed: 4g; preferred: none`;
			}
			case "-K -i 7":
				return `sim.properties.iccid : ${state.card}\nsim.properties.operator-code : 26221`;
			case `conn down ${createdProfile}`:
				if (state.refuseDown) throw new Error("Disconnect refused");
				state.live = state.saved;
				return "Connection 'gsm' successfully deactivated";
		}
		if (args.includes("--3gpp-scan")) {
			state.scans.push(state.port);
			return "modem.3gpp.scan-networks.length : 0";
		}
		if (state.refuseAdd && args[1] === "add") throw new Error("Add refused");
		if (args.includes("GENERAL.STATE")) return "activated\n";
		if (args[1] === "modify") {
			state.writes.push(args[2] ?? "");
			state.saved = args[args.indexOf("gsm.apn") + 1] ?? "";
			return "";
		}
		return run(bin, args, options);
	});
	return {
		...device,
		state,
		save: () =>
			device.rpc("configure", {
				device: "0",
				network_type: "4g",
				autoconfig: false,
				apn: "edited",
				username: "",
				password: "",
				network: "",
				roaming: false,
			}),
	};
}

test("a refused disconnect fails Save and the same edit can be applied again", async () => {
	using modem = simulatedModem();
	await modem.init();
	await discoverModems();
	modem.state.refuseDown = true;
	const first = await modem.save();
	expect(modem.state.saved).toBe("edited");
	expect(modem.state.live).toBe("saved.example");
	modem.state.refuseDown = false;
	const second = await modem.save();
	expect([first, second, modem.state.live]).toMatchObject([
		{ success: false, error: "write_failed" },
		{ success: true, reconnected: true },
		"edited",
	]);
});

for (const resync of [false, true])
	test(`Save refuses a changed SIM with reused numbers, resync=${resync}`, async () => {
		using modem = simulatedModem();
		await modem.init();
		await discoverModems();
		expect(getModem(0)?.apnCopy?.uuid).toBe(createdProfile);
		modem.state.card = "card-b";
		if (resync) await discoverModems();
		const result = await modem.save();
		expect(modem.state.writes).toEqual([]);
		expect(result).toMatchObject({ success: false });
		if (resync) {
			expect(getModem(0)?.iccid).toBe("card-b");
			expect(getModem(0)?.apnCopy).toBeUndefined();
			expect(getModem(0)?.config).toBeUndefined();
		}
	});

test("a reused interface on another USB port cannot inherit the scan lease", async () => {
	using modem = simulatedModem();
	await modem.init();
	modem.state.refuseAdd = true;
	await discoverModems();
	setModemIdPathReader(async () => new Map([["wwan0", "platform-usb-1:3"]]));
	expect(await modemNetworkScan(0)).toEqual({ ok: false, reason: "failed" });
	expect(modem.state.scans).toEqual([]);
});

test("after a refused profile add, scan only the registered modem", async () => {
	using modem = simulatedModem();
	await modem.init();
	modem.state.refuseAdd = true;
	await discoverModems();
	expect(getModem(0)?.config?.conn).toBeUndefined();
	expect(await modemNetworkScan(0)).toEqual({ ok: true, count: 0 });
	modem.state.port = "wwan1";
	const result = await modemNetworkScan(0);
	expect(modem.state.scans).toEqual(["wwan0"]);
	expect(result).toEqual({ ok: false, reason: "failed" });
	expect(getModem(0)?.network_scan?.phase).toBe("failed");
});
