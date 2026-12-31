import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as cli from "../helpers/run.ts";
import * as stack from "../modules/cellular/cellular-stack.ts";
import { getDbusModemCache } from "../modules/cellular/dbus-modem-cache.ts";
import { foldDbusModemViews } from "../modules/cellular/dbus-view-fold.ts";
import { modemNetworkScan } from "../modules/modems/modem-network-scan.ts";
import { buildModemsWireMessage } from "../modules/modems/modem-status.ts";
import {
	discoverModems,
	runModemStatusPoll,
} from "../modules/modems/modem-update-loop.ts";
import { setModemIdPathReader } from "../modules/modems/modem-wire-producer.ts";
import { getModem } from "../modules/modems/modems-state.ts";
import { modemStableKeyForId } from "../modules/modems/mutation-identity.ts";
import {
	resetMutationJournalDeps,
	setMutationJournalDeps,
} from "../modules/modems/mutation-journal.ts";
import { beginModemMutation } from "../modules/modems/mutation-lease.ts";
import { apnHelpDevice, createdProfile } from "./helpers/apn-help-device.ts";
import { modemObjects } from "./support/mm-tree-fixture.ts";

let scratch: string;
beforeEach(async () => {
	scratch = await mkdtemp(join(tmpdir(), "save-scan-"));
	setMutationJournalDeps({ dir: scratch });
});
afterEach(async () => {
	getDbusModemCache().reset();
	resetMutationJournalDeps();
	await rm(scratch, { recursive: true, force: true });
});

function simulatedModem() {
	const device = apnHelpDevice();
	const writes: string[] = [];
	const scans: string[] = [];
	const adds: string[] = [];
	const state = {
		card: "card-a",
		port: "wwan0",
		refuseAdd: false,
		refuseDown: false,
		dropBeforeDown: false,
		adds,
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
				if (state.dropBeforeDown) {
					state.live = "";
					throw new Error("Not an active connection");
				}
				if (state.refuseDown) throw new Error("Disconnect refused");
				state.live = state.saved;
				return "Connection 'gsm' successfully deactivated";
		}
		if (args.includes("--3gpp-scan")) {
			state.scans.push(state.port);
			return "modem.3gpp.scan-networks.length : 0";
		}
		if (args[1] === "add") {
			if (state.refuseAdd) throw new Error("Add refused");
			adds.push(args[args.indexOf("gsm.sim-id") + 1] ?? "");
		}
		if (args.includes("GENERAL.STATE"))
			return state.live ? "activated\n" : "\n";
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

test("a replacement SIM on another interface waits for that port's lease", async () => {
	using modem = simulatedModem();
	await modem.init();
	await discoverModems();
	const a = "platform-usb-1:2";
	const b = "platform-usb-1:3";
	modem.state.card = "card-b";
	modem.state.port = "wwan1";
	setModemIdPathReader(
		async () =>
			new Map([
				["wwan0", a],
				["wwan1", b],
			]),
	);
	const busy = beginModemMutation(b);
	if (!busy.ok) throw new Error(busy.refusal);
	try {
		await runModemStatusPoll();
		expect(modem.state.adds).toEqual(["card-a"]);
		expect(modem.state.writes).toEqual([]);
		expect(getModem(0)?.config).toBeUndefined();
		expect(modemStableKeyForId(0)).toBe(b);
	} finally {
		busy.lease.release();
	}
	const other = beginModemMutation(a);
	if (!other.ok) throw new Error(other.refusal);
	try {
		await runModemStatusPoll();
		expect(modem.state.adds).toEqual(["card-a", "card-b"]);
		expect(getModem(0)?.config?.conn).toBe(createdProfile);
		expect(await modem.save()).toMatchObject({ success: true });
	} finally {
		other.lease.release();
	}
});

for (const failure of [
	"bus-error",
	"source-unavailable",
	"same service",
] as const)
	test(`a copy made during ${failure} survives a path-only reading`, async () => {
		using modem = simulatedModem();
		await modem.init();
		spyOn(stack, "getCellularStack").mockReturnValue({
			backend: "dbus",
			ready: true,
			degraded: false,
		});
		const bus = getDbusModemCache();
		if (failure === "same service") bus.applySnapshot("service", []);
		bus.applyFailure(failure === "same service" ? "bus-error" : failure);
		await discoverModems();
		expect(getModem(0)?.apnCopy?.uuid).toBe(createdProfile);
		bus.applySnapshot(
			"service",
			foldDbusModemViews(
				modemObjects({
					path: "/org/freedesktop/ModemManager1/Modem/0",
					ifname: "wwan0",
					physdev: "platform-usb-1:2",
					simPath: "/org/freedesktop/ModemManager1/SIM/7",
					iccid: "",
				}),
			),
		);
		expect(buildModemsWireMessage()[0]?.config?.apn_copied).toBe(true);
	});

test("Save succeeds if the connection drops before the disconnect", async () => {
	using modem = simulatedModem();
	await modem.init();
	await discoverModems();
	modem.state.dropBeforeDown = true;
	const saved = await modem.save();
	expect(modem.state.live).toBe("");
	expect(modem.state.saved).toBe("edited");
	expect(saved).toMatchObject({ success: true, reconnected: false });
	expect(getModem(0)?.config?.apn).toBe("edited");
});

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
