import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { modemListSchema } from "@ceraui/rpc/schemas";
import * as mocks from "../mocks/mock-service.ts";
import * as cellular from "../modules/cellular/cellular-stack.ts";
import { getDbusModemCache } from "../modules/cellular/dbus-modem-cache.ts";
import { noteCopyOrigin } from "../modules/modems/apn-copy.ts";
import {
	broadcastModems,
	buildModemsMessage,
	buildModemsWireMessage,
	getCommittedModemsWireMessage as committed,
} from "../modules/modems/modem-status.ts";
import type { DbusModemView } from "../modules/modems/modem-wire-adapters.ts";
import {
	observeCopyRoster,
	refreshModemIdPaths,
	resetModemWireProducer,
	setModemIdPathReader,
} from "../modules/modems/modem-wire-producer.ts";
import {
	getModem,
	getModemIds,
	type Modem,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import { reconcileModems } from "../modules/modems/state/modems-state-cache.ts";
import { addClient, removeClient } from "../rpc/events.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";

const port = "platform-xhci-hcd.0.auto-usb-0:1.4";
const path = "/org/freedesktop/ModemManager1/SIM/7";
const config = {
	conn: "profile-7",
	autoconfig: false,
	apn: "copied.net",
	username: "",
	password: "",
	network: "",
	roaming: true,
};
const copy = { uuid: config.conn, apn: config.apn, iccid: "card-7" };
function row(): Modem {
	const apnCopy = { ...copy };
	noteCopyOrigin(apnCopy, getDbusModemCache().latest());
	return {
		name: "Test",
		ifname: "wwan0",
		device_identifier: "modem-7",
		sim_object: path,
		sim_network: "Test",
		sim_presence: "present",
		iccid: copy.iccid,
		network_type: { supported: {}, active: null },
		status: {
			connection: "registered",
			signal: 80,
			network_type: "4G",
			roaming: false,
		},
		config: { ...config },
		apnCopy,
	};
}
const view: DbusModemView = {
	runtimeId: 0,
	ifname: "wwan0",
	idPath: `${port}:1.4`,
	mmState: "registered",
	registration: { status: "home", activeRats: new Set(["lte"]) },
	signal: 80,
	supportedNetworkTypes: [],
	activeNetworkType: null,
	simPresence: "present",
	simPresenceEvidence: { kind: "sim-object-path", field: "sim", value: path },
};

function observe(source: DbusModemView) {
	spyOn(cellular, "getCellularStack").mockReturnValue({
		backend: "dbus",
		ready: true,
		degraded: false,
	});
	getDbusModemCache().applySnapshot("wire", [source]);
}

beforeEach(async () => {
	spyOn(mocks, "shouldUseMocks").mockReturnValue(false);
	spyOn(cellular, "getCellularStack").mockReturnValue({
		backend: "mmcli",
		ready: true,
		degraded: false,
	});
	resetModemWireProducer();
	getDbusModemCache().subscribe(() => {}, observeCopyRoster);
	for (const id of getModemIds()) removeModem(id);
	setModem(0, row());
	setModemIdPathReader(async () => new Map([["wwan0", `${port}:1.2`]]));
	await refreshModemIdPaths();
});

afterEach(() => {
	getDbusModemCache().reset();
	mock.restore();
	for (const id of getModemIds()) removeModem(id);
	resetModemWireProducer();
});

for (const username of ["", "user"])
	test(`equivalent full producers report the same copy, username=${username}`, () => {
		removeModem(0);
		setModem(0, { ...row(), config: { ...config, username } });
		const legacy = buildModemsMessage()[0]?.config;
		expect(legacy).toHaveProperty("apn_copied", true);
		expect(legacy).not.toHaveProperty("conn");
		expect(buildModemsWireMessage()[0]?.config).toEqual(legacy);
		expect(buildModemsMessage({})[0]).not.toHaveProperty("config");
		observe(view);
		const bus = buildModemsWireMessage();
		expect(bus[0]?.stable_key).toBe(port);
		expect(modemListSchema.parse(bus)[0]?.config).toEqual(legacy);
		expect(buildModemsWireMessage({})[0]).not.toHaveProperty("config");
	});

test("a matching observed ICCID also identifies the SIM without a path", () => {
	const { simPresenceEvidence: _path, ...withoutPath } = view;
	observe({ ...withoutPath, iccid: copy.iccid });
	expect(buildModemsWireMessage()[0]?.config?.apn_copied).toBe(true);
});

for (const [reason, override] of Object.entries({
	"other ICCID": { iccid: "other" },
	"other interface": { ifname: "wwan1", iccid: copy.iccid },
	"other port": { idPath: `${port}.1`, iccid: copy.iccid },
	"unknown port": { idPath: "" },
	"absent card": { simPresence: "absent" },
	"only inferred ICCID": {
		simPresenceEvidence: { kind: "no-evidence", inspected: [] },
	},
	"conflicting path": {
		iccid: copy.iccid,
		simPresenceEvidence: {
			kind: "sim-object-path",
			field: "sim",
			value: `${path}0`,
		},
	},
	"stale observation": { availabilityReason: "mm-unavailable" },
	"separate profile": { config: { ...config } },
} satisfies Record<string, Partial<DbusModemView>>))
	test(`the numeric slot cannot prove a copy with ${reason}`, () => {
		observe({ ...view, ...override });
		const result = buildModemsWireMessage()[0];
		expect(result?.ifname).toBe(override.ifname ?? view.ifname);
		expect(result?.config?.apn).toBe(config.apn);
		expect(result?.config).not.toHaveProperty("apn_copied");
	});

for (const [reason, change] of Object.entries({
	interface: { ifname: "wwan1" },
	device: { device_identifier: "replacement" },
	path: { sim_object: `${path}0` },
	SIM: { iccid: "other" },
	removal: { sim_presence: "absent" },
	profile: { config: { ...config, conn: "new-profile" } },
	APN: { config: { ...config, apn: "other" } },
	mode: { config: { ...config, autoconfig: true } },
	username: { config: { ...config, username: "edited" } },
	password: { config: { ...config, password: "edited" } },
} satisfies Record<string, Partial<Modem>>))
	test(`a change of ${reason} retires the mark rather than hiding it`, () => {
		const original = getModem(0);
		if (!original) throw new Error("Missing modem");
		setModem(0, { ...original, ...change });
		expect(getModem(0)?.apnCopy).toBeUndefined();
		expect(buildModemsMessage()[0]?.config).not.toHaveProperty("apn_copied");
	});

test("a reused index and identical manual login cannot recreate evidence", () => {
	removeModem(0);
	const { apnCopy: _proof, ...manual } = row();
	setModem(0, manual);
	expect(buildModemsWireMessage()[0]?.config).not.toHaveProperty("apn_copied");
});

test("a confirmed change of SIM cannot resurrect a notice when the old SIM returns", () => {
	observe({ ...view, iccid: "replacement" });
	broadcastModems();
	expect(committed()[0]?.config).not.toHaveProperty("apn_copied");
	observe(view);
	broadcastModems();
	expect(committed()[0]?.config).not.toHaveProperty("apn_copied");
});

test("a new registration on a recycled interface does not inherit the old port", async () => {
	removeModem(0);
	setModem(1, { ...row(), device_identifier: "new-device" });
	// A synchronous reader can arrive before discovery refreshes the path map.
	buildModemsWireMessage();
	setModemIdPathReader(async () => new Map([["wwan0", `${port}.2:1.2`]]));
	await refreshModemIdPaths();
	expect(buildModemsWireMessage()[1]?.config?.apn_copied).toBe(true);
});

test("a port change retires the old binding even if the interface is reused", async () => {
	const before = getModem(0);
	if (!before) throw new Error("Missing modem");
	setModemIdPathReader(async () => new Map([["wwan0", `${port}.2:1.2`]]));
	await refreshModemIdPaths();
	const after = getModem(0);
	if (!after) throw new Error("Missing modem");
	expect(after.apnCopy).toBeUndefined();
	expect(
		reconcileModems({ 0: after }, { 0: before }).changed.map(({ id }) => id),
	).toEqual([0]);
	expect(buildModemsWireMessage()[0]?.config).not.toHaveProperty("apn_copied");
});

test("an inconclusive bus observation withdraws the notice with a full frame, not the saved login", () => {
	observe(view);
	broadcastModems();
	expect(committed()[0]?.config?.apn_copied).toBe(true);
	const frames: string[] = [];
	const { ws } = makeRpcContext(frames);
	addClient(ws);
	try {
		observe({
			...view,
			simPresenceEvidence: { kind: "no-evidence", inspected: ["sim"] },
		});
		broadcastModems({});
		const full = JSON.parse(frames.pop() ?? "{}").status.modems["0"];
		expect(full.ifname).toBe("wwan0");
		expect(full.config.apn).toBe(config.apn);
		expect(full.config).not.toHaveProperty("apn_copied");
		observe(view);
		broadcastModems({});
		expect(
			JSON.parse(frames.pop() ?? "{}").status.modems["0"].config.apn_copied,
		).toBe(true);
	} finally {
		removeClient(ws);
	}
});

test("a status-only broadcast preserves the notice, but withdrawal sends a full descriptor", () => {
	broadcastModems();
	expect(committed()[0]?.config?.apn_copied).toBe(true);
	const frames: string[] = [];
	const { ws } = makeRpcContext(frames);
	addClient(ws);
	try {
		broadcastModems({});
		const partial = JSON.parse(frames.pop() ?? "{}").status.modems["0"];
		expect(partial).not.toHaveProperty("config");
		setModem(0, { ...row(), config: { ...config, conn: "replacement" } });
		broadcastModems({});
		const full = JSON.parse(frames.pop() ?? "{}").status.modems["0"];
		expect(full.ifname).toBe("wwan0");
		expect(full.config.apn).toBe(config.apn);
		expect(full.config).not.toHaveProperty("apn_copied");
	} finally {
		removeClient(ws);
	}
});
