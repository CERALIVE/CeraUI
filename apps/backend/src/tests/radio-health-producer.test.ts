import { afterEach, expect, spyOn, test } from "bun:test";
import * as runner from "../helpers/run.ts";
import { initMockService, stopMockService } from "../mocks/mock-service.ts";
import { DbusModemCache } from "../modules/cellular/dbus-modem-cache.ts";
import { foldDbusModemViews } from "../modules/cellular/dbus-view-fold.ts";
import * as mm from "../modules/modems/mmcli.ts";
import { refreshModemStatus } from "../modules/modems/modem-registration.ts";
import { fromDbusView } from "../modules/modems/modem-wire-adapters.ts";
import { projectModemWire } from "../modules/modems/modem-wire-projection.ts";
import {
	getModem,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import {
	commitRadioRoster,
	getRadioHealth,
	refreshRadioHealth,
	resetRadioHealthForTest,
} from "../modules/modems/radio-health-runtime.ts";
import { modemObjects } from "./support/mm-tree-fixture.ts";

afterEach(resetRadioHealthForTest);

test("the default sampler in demo mode never reads the host journal or network counters", async () => {
	const previous = process.env.MOCK_MODE;
	process.env.MOCK_MODE = "true";
	initMockService("multi-modem-wifi");
	const run = spyOn(runner, "run").mockResolvedValue("");
	try {
		const rows = { "1": { ifname: "wwan0", stable_key: "slot1" } };
		commitRadioRoster(rows);
		await refreshRadioHealth();
		expect(run).not.toHaveBeenCalled();
		expect(getRadioHealth(rows)).toEqual({});
	} finally {
		run.mockRestore();
		stopMockService();
		if (previous === undefined) delete process.env.MOCK_MODE;
		else process.env.MOCK_MODE = previous;
	}
});

test("a new SIM object at the same modem index cannot inherit the old account", async () => {
	const fixture = new URL(
		"./fixtures/network/mmcli-modem-real-quectel-rm530n-gl.txt",
		import.meta.url,
	);
	const parsed = mm.parseModemInfo(
		mm.mmcliParseSep(await Bun.file(fixture).text()),
	);
	if (!parsed.ok) throw new Error(parsed.reason);
	const info = { ...parsed.value };
	const modemRead = spyOn(mm, "mmGetModem").mockImplementation(
		async () => info,
	);
	const simRead = spyOn(mm, "mmGetSim").mockResolvedValue({
		"sim.properties.iccid": "89002",
		"sim.properties.operator-code": "00202",
		"sim.properties.operator-name": "Second",
	});
	setModem(14, {
		ifname: "wwan3",
		name: "Quectel",
		network_type: { supported: {}, active: null },
		sim_network: "First",
		iccid: "89001",
		home_network: "00101",
	});
	try {
		await refreshModemStatus(14);
		expect(getModem(14)?.iccid).toBe("89001");
		info["modem.generic.sim"] = "/org/freedesktop/ModemManager1/SIM/2";
		info["modem.generic.sim-slots"] = ["/", info["modem.generic.sim"]];
		await refreshModemStatus(14);
		expect(getModem(14)).toMatchObject({
			iccid: "89002",
			home_network: "00202",
			sim_network: "Second",
		});
		expect(simRead).toHaveBeenCalledTimes(1);
		info["modem.generic.sim"] = "/";
		info["modem.generic.sim-slots"] = ["/", "/"];
		info["modem.generic.state-failed-reason"] = "sim-missing";
		await refreshModemStatus(14);
		expect(getModem(14)?.iccid).toBeUndefined();
		expect(getModem(14)?.home_network).toBeUndefined();
	} finally {
		removeModem(14);
		modemRead.mockRestore();
		simRead.mockRestore();
	}
});

test("the panel follows the selected bus snapshot, not the earlier home reading from the status poll", async () => {
	const cache = new DbusModemCache();
	let now = 1000;
	cache.setClock(() => now);
	const deps = {
		enabled: async () => true,
		modem: () => ({
			ifname: "wwan0",
			name: "test",
			network_type: { active: null, supported: {} },
			sim_network: "Example",
		}),
		registration: () => ({ value: "home", capturedAt: 1000 }),
		readText: async () => "0",
		realpath: async () => "",
		run: async () => "",
		health: () => undefined,
	};
	function observe(registrationState: number) {
		const views = foldDbusModemViews(
			modemObjects({
				path: "/org/freedesktop/ModemManager1/Modem/1",
				ifname: "wwan0",
				registrationState,
				extendedSignal: {
					Nr5g: { rsrp: -106, rsrq: -12, snr: 0 },
					Lte: { rsrp: -91, snr: 7 },
				},
			}),
		);
		cache.applySnapshot(":1.2", views);
	}
	function publish(registrationState: number) {
		observe(registrationState);
		const { message } = projectModemWire(cache.readViews().map(fromDbusView), {
			hasGsmAutoconfig: true,
			previousSyntheticIds: new Map(),
		});
		commitRadioRoster(message, deps, now);
		return message;
	}
	const rows = publish(1);
	await refreshRadioHealth(now, deps);
	expect(getRadioHealth(rows, now)["1"]?.registration.value).toBe("home");
	const readings = getRadioHealth(rows, now)["1"]?.metrics;
	expect(readings?.["lte.rsrp"]).toMatchObject({
		value: -91,
		capturedAt: 1000,
	});
	expect(readings?.["nr.rsrp"]).toMatchObject({
		value: -106,
		capturedAt: 1000,
	});
	expect(readings?.["nr.snr"]?.value).toBe(0);
	expect(readings?.["lte.rsrq"]).toBeUndefined();
	expect(rows["1"]?.signal_detail?.rsrp).toEqual({
		state: "known",
		value: -106,
	});
	now = 2000;
	const changed = publish(2);
	expect(getRadioHealth(changed, now)["1"]?.registration).toMatchObject({
		value: "searching",
		capturedAt: 2000,
	});
	now = 3000;
	await refreshRadioHealth(now, deps);
	expect(getRadioHealth(changed, now)["1"]?.registration.value).toBe(
		"searching",
	);
	now = 72000;
	observe(2);
	await refreshRadioHealth(now, deps);
	expect(getRadioHealth(changed, now)["1"]?.registration).toMatchObject({
		value: "searching",
		capturedAt: 72000,
	});
	expect(
		getRadioHealth(changed, now)["1"]?.metrics["nr.rsrp"]?.capturedAt,
	).toBe(72000);
});
