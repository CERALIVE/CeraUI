import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as exec from "../helpers/exec.ts";
import { onLogLine } from "../helpers/logger.ts";
import * as cli from "../helpers/run.ts";
import * as mocks from "../mocks/providers/modems.ts";
import {
	initCellularStack,
	stopCellularStack,
} from "../modules/cellular/cellular-stack.ts";
import { mmcliBinary } from "../modules/modems/mmcli.ts";
import { readReadyModemSim } from "../modules/modems/modem-registration.ts";
import * as status from "../modules/modems/modem-status.ts";
import type { WireModemEntry } from "../modules/modems/modem-wire-projection.ts";
import {
	getModem,
	type Modem,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import * as identity from "../modules/modems/mutation-identity.ts";
import * as provider from "../modules/modems/provider-apn.ts";
import * as nm from "../modules/network/network-manager.ts";
import { handleORPCMessage } from "../rpc/adapter.ts";
import { statusClient } from "./helpers/status-client.ts";

const simPath = "/org/freedesktop/ModemManager1/SIM/7";
const bytes = Buffer.from(
	JSON.stringify({
		version: 1,
		entries: {
			"23217": ["web", "published", "public-pass", "postpaid"],
			"01234": ["data", "listed", "", "both"],
		},
	}),
);
const digest = createHash("sha256").update(bytes).digest("hex");
const unavailable = { id: 1, result: { kind: "unavailable" } };
const example = {
	id: 1,
	result: {
		kind: "example",
		apn: "web",
		providerUsername: "published",
		providerPassword: "public-pass",
		plan: "postpaid",
	},
};
const pair = ["catalog", "-K -m 0", "-K -i 7"];
let previous: Modem | undefined;
let row: Modem;
let published: WireModemEntry;
let calls: string[];
let modemReply: string;
let simReply: string;
let duringSim: (() => void) | undefined;
let stable: string | undefined;
let missing: boolean;
let failedCommand: string | undefined;

beforeEach(() => {
	previous = getModem(0);
	row = {
		ifname: "wwan0",
		name: "Managed modem",
		model: "HIMI_U01_MODEM_TEST",
		sim_network: "Synthetic",
		network_type: { supported: {}, active: null },
		home_network: "01234",
		iccid: "card-a",
		sim_object: simPath,
		device_identifier: "device-a",
		sim_presence: "present",
		status: {
			connection: "searching",
			network_type: "4g",
			signal: 70,
			roaming: false,
			himi_ufi_router: true,
		},
	};
	setModem(0, row);
	published = { ifname: "wwan0", iccid: "card-a" };
	calls = [];
	stable = undefined;
	duringSim = undefined;
	missing = false;
	modemReply = `modem.generic.ports.value[1]: wwan0 (net)
modem.generic.device-identifier: device-a
modem.generic.sim: ${simPath}
modem.generic.state: searching
modem.generic.unlock-required: sim-pin2`;
	simReply =
		"sim.properties.iccid: card-a\nsim.properties.operator-code: 23217";
	spyOn(mocks, "shouldMockModems").mockReturnValue(false);
	spyOn(identity, "modemStableKeyForId").mockImplementation(() => stable);
	spyOn(status, "getCommittedModemsWireMessage").mockReturnValue({
		0: published,
	});
	spyOn(provider, "loadProviderApnCatalog").mockImplementation(
		provider.createProviderApnReader(digest, async () => {
			calls.push("catalog");
			return missing ? null : bytes;
		}),
	);
	failedCommand = undefined;
	// Exercise the runner's own debug output, not just the MM wrappers.
	spyOn(exec, "execFileP").mockImplementation(async (bin, args = []) => {
		const command = args.join(" ");
		calls.push(command);
		if (command === failedCommand) {
			throw Object.assign(new Error(`Command failed: ${bin} ${command}`), {
				code: 1,
				stderr: "PRIVATE_STDERR",
			});
		}
		if (bin === mmcliBinary && command === "-K -m 0")
			return { stdout: modemReply, stderr: "" };
		if (bin === mmcliBinary && command === "-K -i 7") {
			duringSim?.();
			return { stdout: simReply, stderr: "" };
		}
		throw new Error("unexpected command");
	});
	spyOn(nm, "nmConnSetFields").mockResolvedValue(false);
	spyOn(nm, "nmConnect").mockResolvedValue(false);
	spyOn(status, "broadcastModems").mockImplementation(() => {});
});

afterEach(() => {
	try {
		expect(nm.nmConnSetFields).not.toHaveBeenCalled();
		expect(nm.nmConnect).not.toHaveBeenCalled();
		expect(status.broadcastModems).not.toHaveBeenCalled();
	} finally {
		mock.restore();
		removeModem(0);
		if (previous) setModem(0, previous);
	}
});

async function dispatch(input: unknown = { device: 0 }, authenticated = true) {
	const frames: unknown[] = [];
	const socket = statusClient((frame) => frames.push(JSON.parse(frame)));
	socket.data.isAuthenticated = authenticated;
	await handleORPCMessage(socket, {
		id: 1,
		path: ["modems", "getApnHelp"],
		input,
	});
	expect(frames).toHaveLength(1);
	return frames[0];
}

async function debugLog(action: () => Promise<void>) {
	const level = process.env.LOG_LEVEL;
	const records: string[] = [];
	const unsubscribe = onLogLine((line) => {
		records.push(line);
	});
	try {
		process.env.LOG_LEVEL = "debug";
		await action();
		return records.join("\n");
	} finally {
		unsubscribe();
		if (level === undefined) delete process.env.LOG_LEVEL;
		else process.env.LOG_LEVEL = level;
	}
}

test("Help omits selectors and input even on successful debug traces", async () => {
	const logs = await debugLog(async () => {
		expect(await dispatch()).toStrictEqual(example);
	});
	expect(calls).toEqual(pair);
	expect(logs).toContain("RPC modems.getApnHelp ok");
	expect(logs).not.toContain("-m 0");
	expect(logs).not.toContain("-i 7");
	expect(logs).not.toContain('"args"');
});

test("validation errors never trace rejected ICCID values", async () => {
	const logs = await debugLog(async () => {
		const reply = await dispatch({ device: 0, iccid: "PRIVATE_ICCID" });
		expect(reply).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
	});
	expect(calls).toEqual([]);
	expect(logs).toContain("RPC modems.getApnHelp err");
	expect(logs).not.toContain("PRIVATE_ICCID");
	expect(logs).not.toContain('"args"');
});

for (const stage of ["modem", "SIM"]) {
	const modem = stage === "modem";
	const command = modem ? "-K -m 0" : "-K -i 7";
	const reads = modem ? pair.slice(0, 2) : pair;

	test(`Help withholds ${stage} runner exceptions`, async () => {
		const run = cli.run;
		spyOn(cli, "run").mockImplementation(async (bin, args, opts) => {
			if (args.join(" ") !== command) return run(bin, args, opts);
			calls.push(command);
			throw new Error("PRIVATE_FAULT");
		});
		const logs = await debugLog(async () => {
			expect(await dispatch()).toStrictEqual(unavailable);
		});
		expect(calls).toEqual(reads);
		expect(logs).not.toContain("PRIVATE_FAULT");
	});

	test(`Help logs only the ${stage} exit outcome`, async () => {
		failedCommand = command;
		const logs = await debugLog(async () => {
			expect(await dispatch()).toStrictEqual(unavailable);
		});
		expect(calls).toEqual(reads);
		expect(logs).toContain("exit=1");
		expect(logs).not.toContain("PRIVATE_STDERR");
		expect(logs).not.toContain(command);
	});

	test.each([
		"PRIVATE_LINE",
		"PRIVATE_KEY: value",
		"PRIVATE_MIX: scalar\nPRIVATE_MIX.value[1]: value",
	])(`Help omits malformed ${stage} output: %s`, async (output) => {
		if (modem) modemReply = output;
		else simReply = output;
		const logs = await debugLog(async () => {
			expect(await dispatch()).toStrictEqual(unavailable);
		});
		expect(calls).toEqual(reads);
		expect(logs).not.toContain("PRIVATE_");
		expect(logs).not.toContain('"raw"');
	});
}

test("ordinary registration retains diagnostics after a private read", async () => {
	failedCommand = "-K -i 7";
	expect(await dispatch()).toStrictEqual(unavailable);
	const logs = await debugLog(async () => {
		expect(await readReadyModemSim(0)).toBeUndefined();
	});
	expect(logs).toContain("run: mmcli -K -i 7");
	expect(logs).toContain("stderr: PRIVATE_STDERR");
});

test("searching managed HiMI without profile or stable key uses the fresh home code", async () => {
	expect(await dispatch()).toStrictEqual(example);
	expect(calls).toEqual(pair);
});

test("registered SIM never fills an unlisted field from saved settings", async () => {
	row.config = {
		apn: "private",
		username: "saved-user",
		password: "saved-pass",
		autoconfig: false,
		network: "",
		roaming: false,
	};
	modemReply = modemReply.replace("searching", "registered");
	simReply = simReply.replace("23217", "01234");
	duringSim = () => {
		stable = "newly-known";
	};
	expect(await dispatch()).toStrictEqual({
		id: 1,
		result: {
			kind: "example",
			apn: "data",
			providerUsername: "listed",
			plan: "both",
		},
	});
	expect(calls).toEqual(pair);
});

test("authentication and input validation precede all reads", async () => {
	expect(await dispatch({ device: 0 }, false)).toMatchObject({
		error: { code: "UNAUTHORIZED" },
	});
	for (const input of [{ device: "-m 1" }, { device: 0, iccid: "card-b" }]) {
		expect(await dispatch(input)).toMatchObject({
			error: { code: "VALIDATION_ERROR" },
		});
	}
	expect(calls).toEqual([]);
});

test("cellular initialization rejects help before I/O", async () => {
	const ready = Promise.withResolvers<{ ok: boolean }>();
	const started = initCellularStack({
		backend: "dbus",
		createDbusBackend: () => ({
			start: () => ready.promise,
			stop: async () => {},
		}),
	});
	try {
		expect(await dispatch()).toMatchObject({
			error: { message: "Cellular stack is still initializing" },
		});
		expect(calls).toEqual([]);
	} finally {
		ready.resolve({ ok: true });
		await started;
		await stopCellularStack();
	}
});

test("router, mock, absent, locked and unidentified rows never start a lookup", async () => {
	published.device_class = "router-ethernet";
	expect(await dispatch()).toStrictEqual(unavailable);
	delete published.device_class;
	spyOn(mocks, "shouldMockModems").mockReturnValueOnce(true);
	expect(await dispatch()).toStrictEqual(unavailable);
	for (const change of [
		{ sim_presence: "absent" },
		{ sim_lock: { required: "sim-puk" } },
		{ iccid: " " },
		{ removed: true },
	] as const) {
		setModem(0, { ...row, ...change });
		expect(await dispatch()).toStrictEqual(unavailable);
	}
	removeModem(0);
	expect(await dispatch()).toStrictEqual(unavailable);
	expect(calls).toEqual([]);
});

test("missing catalog avoids MM and retries only on another request", async () => {
	missing = true;
	expect(await dispatch()).toStrictEqual(unavailable);
	expect(calls).toEqual(["catalog"]);
	missing = false;
	expect(await dispatch()).toStrictEqual(example);
	expect(calls).toEqual(["catalog", ...pair]);
});

test.each(["45400", "23217x", "--"])(
	"no example for home code %s",
	async (code) => {
		simReply = simReply.replace("23217", code);
		expect(await dispatch()).toStrictEqual(unavailable);
		expect(calls).toEqual(pair);
	},
);

test("unreadable modem and missing SIM never trigger another probe", async () => {
	modemReply = "";
	expect(await dispatch()).toStrictEqual(unavailable);
	modemReply = "modem.generic.sim: /";
	expect(await dispatch()).toStrictEqual(unavailable);
	expect(calls).toEqual(["catalog", "-K -m 0", "-K -m 0"]);
});

test.each(["card-b", "--"])(
	"fresh ICCID %s cannot identify the captured SIM",
	async (value) => {
		simReply = simReply.replace("card-a", value);
		expect(await dispatch()).toStrictEqual(unavailable);
		expect(calls).toEqual(pair);
	},
);

test.each([
	["sim-pin2", "sim-pin"],
	["wwan0", "wwan1"],
	["device-a", "device-b"],
])("reject a changed MM observation: %s to %s", async (before, after) => {
	modemReply = modemReply.replace(before, after);
	expect(await dispatch()).toStrictEqual(unavailable);
	expect(calls).toEqual(pair);
});

test.each([
	["removal", () => removeModem(0)],
	["SIM swap", () => Object.assign(row, { iccid: "card-b" })],
	["interface swap", () => Object.assign(row, { ifname: "wwan1" })],
	[
		"lost key",
		() => {
			stable = undefined;
		},
	],
	[
		"replacement",
		() => {
			stable = "other";
		},
	],
	["published swap", () => Object.assign(published, { iccid: "card-b" })],
	[
		"published removal before MM cleanup",
		() => {
			spyOn(status, "getCommittedModemsWireMessage").mockReturnValue({});
		},
	],
] as const)("discard a late answer after %s", async (_, change) => {
	stable = "known";
	duringSim = change;
	expect(await dispatch()).toStrictEqual(unavailable);
	expect(calls).toEqual(pair);
});
