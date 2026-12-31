// allow: SIZE_OK One discovery fixture owns the scripted profiles, journal and poll interleavings.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DbusTransport, variant } from "@ceralive/modem-control/transport";
import { call } from "@orpc/server";
import { SpawnTimeoutError } from "../helpers/bounded-spawn.ts";
import * as exec from "../helpers/exec.ts";
import { clearRecentLogLines, getRecentLogLines } from "../helpers/logger.ts";
import * as runner from "../helpers/run.ts";
import * as mockService from "../mocks/mock-service.ts";
import * as stack from "../modules/cellular/cellular-stack.ts";
import { getDbusModemCache } from "../modules/cellular/dbus-modem-cache.ts";
import { foldDbusModemViews } from "../modules/cellular/dbus-view-fold.ts";
import {
	recordGsmAutoconfigProbe,
	resetGsmAutoconfigProbe,
} from "../modules/modems/gsm-autoconfig.ts";
import * as gsm from "../modules/modems/gsm-connections.ts";
import {
	getGsmConnections,
	resetGsmConnections,
	withGsmProfiles,
} from "../modules/modems/gsm-connections.ts";
import { setModemReadyActivationDepsForTest } from "../modules/modems/modem-ready-activation.ts";
import {
	buildModemsMessage,
	buildModemsWireMessage,
	getCommittedModemsWireMessage,
} from "../modules/modems/modem-status.ts";
import {
	discoverModems,
	initModemUpdateLoop,
	runModemStatusPoll,
	stopModemUpdateLoop,
} from "../modules/modems/modem-update-loop.ts";
import {
	resetModemWireProducer,
	setModemIdPathReader,
} from "../modules/modems/modem-wire-producer.ts";
import {
	getModem,
	getModemIds,
	removeModem,
	setModem,
} from "../modules/modems/modems-state.ts";
import {
	defaultMutationJournalFs,
	resetMutationJournalDeps,
	setMutationJournalDeps,
} from "../modules/modems/mutation-journal.ts";
import { beginModemMutation } from "../modules/modems/mutation-lease.ts";
import { setModemsState } from "../modules/modems/state/modems-state-cache.ts";
import { nmActivationBus } from "../modules/network/network-manager-profile-instance.ts";
import {
	resetLifecycleInterlock,
	tryAcquireLifecycle,
} from "../modules/streaming/lifecycle-admission.ts";
import {
	beginRecoveryBarrier,
	resetRecoveryBarrier,
} from "../modules/streaming/recovery-barrier.ts";
import { bindLaunchProof } from "../modules/streaming/stream-launch-guard.ts";
import type { LaunchProof } from "../modules/streaming/stream-launch-proof.ts";
import { addClient, removeClient } from "../rpc/events.ts";
import {
	configureModemProcedure,
	getAllModemsProcedure,
} from "../rpc/procedures/modems.procedure.ts";
import { makeRpcContext } from "./helpers/bond-toggle-fixture.ts";
import {
	type ModemFixture,
	managedObjectsTree,
} from "./support/mm-tree-fixture.ts";

type Profile = Record<string, string>;
const uuid = (n: number) =>
	`00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
const saved = (over: Profile = {}): Profile => ({
	"connection.autoconnect": "yes",
	"connection.timestamp": "5",
	"gsm.device-id": "elsewhere",
	"gsm.sim-id": "card-9",
	"gsm.sim-operator-id": "00101",
	"gsm.apn": "data.one",
	"gsm.username": "me",
	"gsm.password": "pw-one",
	"gsm.password-flags": "0",
	"gsm.home-only": "no",
	"gsm.network-id": "",
	"gsm.auto-config": "no",
	...over,
});
const other = {
	"gsm.sim-id": "card-8",
	"gsm.sim-operator-id": "00102",
	"gsm.apn": "other.net",
	"gsm.username": "them",
	"gsm.password": "pw-other",
};
const automatic = {
	"gsm.auto-config": "yes",
	"gsm.apn": "",
	"gsm.username": "",
	"gsm.password": "",
	"gsm.password-flags": "4",
};

let dir: string;
let profiles: Record<string, Profile>;
let cards: Array<{
	iccid: string;
	code: string;
	path?: number;
	device?: string;
	active?: string;
}>;
let active: Set<string>;
let onJournal: ((data: string) => unknown) | undefined;
let keyed: boolean;
let next: number;
let commands: string[];
let journal: string[];
let extraRows: string[];
let onCommand: ((command: string, args: string[]) => unknown) | undefined;
let state: string;
let onAnswered: ((command: string) => unknown) | undefined;
let onUnlink: (() => Promise<unknown>) | undefined;
const runCommand = runner.run;

const count = (part: string) =>
	commands.filter((command) => command.includes(part)).length;
const added = () => Object.entries(profiles).filter(([id]) => id >= uuid(50));

beforeEach(async () => {
	for (const id of getModemIds()) removeModem(id);
	setModemsState({});
	resetModemWireProducer();
	resetLifecycleInterlock();
	resetRecoveryBarrier();
	resetGsmConnections();
	resetGsmAutoconfigProbe();
	dir = await mkdtemp(join(tmpdir(), "apn-create-"));
	profiles = { [uuid(1)]: saved() };
	cards = [{ iccid: "card-2", code: "00101" }];
	keyed = true;
	next = 50;
	commands = [];
	journal = [];
	extraRows = [];
	active = new Set();
	onJournal = undefined;
	onAnswered = undefined;
	state = "registered";
	onCommand = undefined;
	onUnlink = undefined;
	setMutationJournalDeps({
		dir,
		fs: {
			...defaultMutationJournalFs,
			writeTemp: async (path, data) => {
				journal.push(data);
				await onJournal?.(data);
				await defaultMutationJournalFs.writeTemp(path, data);
			},
			unlink: async (path) => {
				await defaultMutationJournalFs.unlink(path);
				await onUnlink?.();
			},
		},
	});
	setModemIdPathReader(
		async () =>
			new Map(
				keyed
					? cards.map((_, i) => [
							`wwan${i}`,
							`platform-xhci-hcd.0.auto-usb-0:1.${i + 1}`,
						])
					: [],
			),
	);
	setModemReadyActivationDepsForTest({
		resolveDevice: async () => undefined,
		connect: async () => true,
	});
	spyOn(mockService, "shouldUseMocks").mockReturnValue(false);
	spyOn(runner, "run").mockImplementation(async (binary, args) => {
		const command = `${binary} ${args.join(" ")}`;
		commands.push(command);
		const forced = await onCommand?.(command, args);
		if (forced instanceof Error) throw forced;
		if (typeof forced === "string") return forced;
		if (command === "mmcli -K -L") {
			const ids = cards.map((_, i) => i);
			return [
				`modem-list.length : ${ids.length}`,
				...ids.map(
					(modem, i) =>
						`modem-list.value[${i + 1}] : /org/freedesktop/ModemManager1/Modem/${modem}`,
				),
			].join("\n");
		}
		const id = args.at(-1) ?? "";
		if (command.startsWith("mmcli -K -m"))
			return `modem.generic.model : Synthetic
modem.generic.state : ${state}
modem.generic.device-identifier : ${cards[Number(id)]?.device ?? `device-${id}`}
modem.generic.sim : /org/freedesktop/ModemManager1/SIM/${cards[Number(id)]?.path ?? id}
modem.generic.ports.length : 1
modem.generic.ports.value[1] : wwan${id} (net)
modem.generic.current-modes : allowed: 4g; preferred: none`;
		if (command.startsWith("mmcli -K -i")) {
			const card = cards.find((entry, i) => String(entry.path ?? i) === id);
			return `sim.properties.iccid : ${card?.iccid}
sim.properties.operator-code : ${card?.code}
sim.properties.operator-name : Synthetic${card?.active ? `\nsim.properties.active : ${card.active}` : ""}`;
		}
		if (command === "nmcli --terse --fields uuid,type,state connection show")
			return [
				...Object.keys(profiles).map(
					(key) => `${key}:gsm:${active.has(key) ? "activated" : ""}`,
				),
				...extraRows,
				"",
			].join("\n");
		const pairs = (from: number) => {
			const fields: Profile = {};
			for (let i = from; i < args.length; i += 2)
				fields[args[i] ?? ""] = args[i + 1] ?? "";
			return fields;
		};
		if (command.startsWith("nmcli connection add")) {
			const key = uuid(next++);
			profiles[key] = {
				"gsm.sim-operator-id": "",
				"connection.autoconnect": "yes",
				"connection.timestamp": "0",
				...pairs(2),
			};
			return `Connection 'gsm' (${key}) successfully added.`;
		}
		if (command.startsWith("nmcli con modify")) {
			Object.assign(profiles[args[2] ?? ""] ?? {}, pairs(3));
			return "";
		}
		if (command.startsWith("nmcli conn down")) {
			active.delete(id);
			return "Connection 'gsm' successfully deactivated (D-Bus active path: /org/freedesktop/NetworkManager/ActiveConnection/5)";
		}
		const asked = args[args.indexOf("--get-values") + 1]?.split(",");
		if (args.includes("--get-values") && asked?.[0] === "GENERAL.STATE")
			return active.has(id) ? "activated\n" : "\n";
		const found = args
			.slice(args.lastIndexOf("show") + 1)
			.map((key) => profiles[key.toLowerCase()]);
		if (args.includes("--get-values") && asked && !found.includes(undefined)) {
			// One line per field and, as nmcli prints it, an empty line in between.
			const answer = `${found
				.map((entry) => asked.map((field) => entry?.[field]).join("\n"))
				.join("\n\n")}\n`;
			await onAnswered?.(command);
			return answer;
		}
		throw new Error(`unexpected command: ${command}`);
	});
	await initModemUpdateLoop({
		monitor: { on() {}, off() {}, start() {}, stop() {} },
		autoDiscover: false,
		autoUnlock: false,
		startPoll: false,
	});
});

afterEach(async () => {
	stopModemUpdateLoop();
	spyOn(nmActivationBus, "open").mockRestore();
	spyOn(runner, "run").mockRestore();
	spyOn(mockService, "shouldUseMocks").mockRestore();
	setModemReadyActivationDepsForTest(null);
	for (const id of getModemIds()) removeModem(id);
	setModemsState({});
	resetGsmConnections();
	resetGsmAutoconfigProbe();
	resetMutationJournalDeps();
	setModemIdPathReader(null);
	resetModemWireProducer();
	await rm(dir, { recursive: true, force: true });
});

const save = (over: object, device = "0") =>
	call(
		configureModemProcedure,
		{
			device,
			network_type: "4g",
			roaming: true,
			network: "",
			autoconfig: false,
			apn: "data.one",
			username: "me",
			password: "pw-one",
			...over,
		},
		{ context: makeRpcContext() },
	);

const locked = { iccid: "--", code: "00101" };
const exact = (over: Profile = {}) =>
	saved({
		"gsm.device-id": "device-0",
		"gsm.sim-id": "card-2",
		"gsm.apn": "existing",
		...over,
	});
/** Modem 0 owns profile 3 and fills the list; modem 1 is the new one. */
const twoModems = (second: (typeof cards)[number]) => {
	profiles[uuid(3)] = saved({
		"gsm.device-id": "device-0",
		"gsm.sim-id": "card-1",
		"gsm.sim-operator-id": "",
	});
	cards = [{ iccid: "card-1", code: "" }, second];
};
const once = (when: (command: string) => boolean, act: () => unknown) => {
	let done = false;
	onCommand = async (command) => {
		if (done || !when(command)) return undefined;
		done = true;
		await act();
		return undefined;
	};
	return () => done;
};
const listing = "uuid,type,state connection show";
const loginRead = (command: string, id: string) =>
	command.includes("gsm.password-flags") &&
	command.includes("--get-values") &&
	command.includes(id);

for (const timing of ["before listing", "after listing", "after poll"])
	test(`Save after a late unlock never edits another SIM's profile, change ${timing}`, async () => {
		cards = [{ ...locked }, { ...locked }];
		const old = { "gsm.sim-id": "old", "gsm.sim-operator-id": "00102" };
		profiles[uuid(3)] = saved(old);
		const unrelated = saved({ ...old, "gsm.apn": "unrelated" });
		profiles[uuid(4)] = { ...unrelated };
		profiles[uuid(5)] = saved({ "gsm.sim-id": "temporary" });
		await discoverModems();
		cards[0] = { iccid: "card-2", code: "00101" };
		let executing = false;
		let changed = false;
		let result: Awaited<ReturnType<typeof save>> | undefined;
		const reassign = () => {
			changed = true;
			profiles[uuid(3)] = exact();
			profiles[uuid(5)] = exact({ "connection.autoconnect": "no" });
		};
		onJournal = (data) => {
			if (!data.includes('"executing"')) return;
			executing = true;
			if (timing === "before listing") reassign();
		};
		onAnswered = (command) => {
			if (
				executing &&
				!changed &&
				command.includes("gsm.password,") &&
				command.endsWith(uuid(5)) &&
				!command.includes("password-flags")
			)
				reassign();
		};
		const edit = { apn: "my.edit", password: "new-login", roaming: false };
		onCommand = async (command) => {
			if (
				changed &&
				!result &&
				command === "mmcli -K -i 1" &&
				timing !== "after poll"
			)
				result = await save(edit);
		};
		await runModemStatusPoll();
		if (timing === "after poll") result = await save(edit);
		expect(result?.success).toBe(true);
		const chosen = 3;
		expect(getModem(0)?.config?.conn).toBe(uuid(chosen));
		expect(added()).toEqual([]);
		expect(profiles[uuid(4)]).toEqual(unrelated);
		for (const n of [chosen, 5])
			expect(profiles[uuid(n)]).toMatchObject({
				"gsm.apn": edit.apn,
				"gsm.password": edit.password,
				"gsm.home-only": "yes",
			});
	});

test("the child failure label itself never includes a modem login", async () => {
	const error = await exec
		.execFileP("/usr/bin/false", [
			"connection",
			"add",
			"gsm.username",
			"PlainLogin",
			"gsm.password",
			"HiddenValue",
		])
		.catch((reason: unknown) => reason);
	expect(error).toMatchObject({ code: 1 });
	expect(String(error)).toContain("Command failed");
	expect(String(error).includes("PlainLogin")).toBe(false);
	expect(String(error).includes("HiddenValue")).toBe(false);
});

for (const failure of ["nonzero", "timeout"])
	test(`modem write ${failure} reports failure without echoed credentials`, async () => {
		const args = [
			"con",
			"modify",
			uuid(3),
			"gsm.username",
			"PlainLogin",
			"gsm.password",
			"HiddenValue",
		];
		const echo = args.join(" ");
		clearRecentLogLines();
		const child = spyOn(exec, "execFileP").mockRejectedValue(
			failure === "timeout"
				? new SpawnTimeoutError(echo, echo, echo)
				: Object.assign(new Error(echo), {
						code: 7,
						stdout: echo,
						stderr: echo,
					}),
		);
		try {
			const error = await runCommand("nmcli", args).catch(
				(reason: unknown) => reason,
			);
			if (failure === "timeout")
				expect(error).toBeInstanceOf(runner.RunTimeoutError);
			else expect(error).toMatchObject({ code: 7 });
			expect(child.mock.calls[0]?.[1]).toEqual(args);
			const diagnostic = `${String(error)} ${JSON.stringify(error)} ${getRecentLogLines().join("\n")}`;
			expect(diagnostic.includes("PlainLogin")).toBe(false);
			expect(diagnostic.includes("HiddenValue")).toBe(false);
		} finally {
			child.mockRestore();
		}
	});

for (const late of [false, true])
	for (const outcome of ["refused", "echo", "malformed", "success"])
		test(`moved SIM login stays out of logs on ${outcome}, late=${late}`, async () => {
			const username = "PrivateUser_one";
			const password = "PrivateValue_two";
			profiles[uuid(1)] = saved({
				"gsm.sim-id": "card-2",
				"gsm.username": username,
				"gsm.password": password,
			});
			const moved = { iccid: "card-2", code: late ? "00102" : "" };
			cards[0] = late ? { ...locked } : moved;
			await symlink("/usr/bin/false", join(dir, "nmcli"));
			clearRecentLogLines();
			let rejection = "";
			onCommand = async (command, args) => {
				if (!command.startsWith("nmcli connection add")) return undefined;
				if (outcome === "success") return undefined;
				if (outcome === "echo") return new Error(`${username} ${password}`);
				if (outcome === "malformed") return `${username} ${password}`;
				const path = process.env.PATH;
				try {
					process.env.PATH = dir;
					return await runCommand("nmcli", args);
				} catch (error) {
					rejection = String(error);
					throw error;
				} finally {
					if (path === undefined) delete process.env.PATH;
					else process.env.PATH = path;
				}
			};
			await discoverModems();
			if (late) {
				cards[0] = moved;
				await runModemStatusPoll();
			}
			expect(count("nmcli connection add")).toBe(1);
			expect(getModem(0)?.apnCopy).toBeUndefined();
			const lines = getRecentLogLines();
			if (outcome === "success") {
				expect(profiles[uuid(50)]?.["gsm.password"]).toBe(password);
			} else {
				expect(added()).toEqual([]);
				expect(
					lines.some((line) => /"level":"(?:error|warn)"/.test(line)),
				).toBe(true);
			}
			if (outcome === "refused") expect(rejection).toContain("Command failed");
			for (const secret of [username, password]) {
				expect(rejection.includes(secret)).toBe(false);
				expect(lines.some((line) => line.includes(secret))).toBe(false);
			}
		});

for (const hasPath of [false, true])
	for (const repair of ["none", "written", "refused"])
		test(`a failed fresh listing leaves a new modem for the next poll, path=${hasPath}, repair=${repair}`, async () => {
			if (!hasPath)
				setModemIdPathReader(
					async () =>
						new Map([["wwan0", "platform-xhci-hcd.0.auto-usb-0:1.1"]]),
				);
			const pair = { "gsm.sim-operator-id": "00102" };
			profiles[uuid(3)] = exact(pair);
			if (repair !== "none")
				profiles[uuid(4)] = exact({ ...pair, "connection.autoconnect": "no" });
			cards = [
				{ iccid: "card-2", code: "00102" },
				{ iccid: "target", code: "00101" },
			];
			let newcomer = false;
			let failed = false;
			onCommand = (command) => {
				if (command === "mmcli -K -m 1") newcomer = true;
				if (command.startsWith("nmcli con modify") && repair === "refused")
					return new Error("refused");
				if (newcomer && !failed && command.endsWith(listing)) {
					failed = true;
					return new runner.RunTimeoutError("nmcli", "", "");
				}
				return undefined;
			};
			await discoverModems();
			expect(failed).toBe(true);
			expect(added()).toEqual([]);
			expect(buildModemsWireMessage()[1]?.ifname).toBe("wwan1");
			onCommand = undefined;
			await runModemStatusPoll();
			expect(getModem(1)?.config?.conn).toBe(uuid(50));
			expect(getModem(1)?.apnCopy?.iccid).toBe("target");
			await runModemStatusPoll();
			await discoverModems();
			expect(added()).toHaveLength(1);
			expect(profiles[uuid(50)]?.["gsm.apn"]).toBe("data.one");
		});

for (const [name, previous, proof, username, flags, copy] of [
	["nonempty then refused", "pw-one", "refused", "me", "0", false],
	["masked then blank", "<hidden>", "absent", "me", "0", false],
	["both reads refused", "", "refused", "", "0", false],
	["password exists", "", "present", "me", "0", false],
	["malformed answer", "", "malformed", "me", "0", false],
	["APN alone", "", "absent", "", "0 (none)", true],
	["explicit empty password", "", "empty", " me ", "0", true],
	["not required", "", "refused", "", "4 (not required)", true],
] as const)
	test(`blank password on a manual profile: ${name}`, async () => {
		profiles[uuid(1)] = saved({
			"gsm.username": username,
			"gsm.password": previous,
			"gsm.password-flags": flags,
		});
		onCommand = (command) => {
			if (loginRead(command, uuid(1)))
				return `elsewhere\ncard-9\n00101\ndata.one\n${username}\n\nno\n\nno\n${flags}\n`;
			return undefined;
		};
		const path = "/org/freedesktop/NetworkManager/Settings/7";
		spyOn(nmActivationBus, "open").mockImplementation(
			() =>
				({
					connect: async () => {},
					disconnect: async () => {},
					isConnected: () => true,
					on() {},
					off() {},
					subscriptionCount: () => 0,
					subscribeSignal: async () => {
						throw new Error("Unexpected subscription");
					},
					callMethod: async (call) => {
						if (call.member === "GetNameOwner")
							return { signature: "s", body: [":1.7"] };
						if (
							call.member === "GetConnectionByUuid" &&
							call.args?.[0] === uuid(1)
						)
							return { signature: "o", body: [path] };
						if (
							call.member !== "GetSecrets" ||
							call.args?.[0] !== "gsm" ||
							call.path !== path ||
							call.destination !== ":1.7" ||
							proof === "refused"
						)
							throw new Error("Secret unavailable");
						const password = variant("s", proof === "empty" ? "" : "pw-one");
						return {
							signature: "a{sa{sv}}",
							body: [
								proof === "absent"
									? []
									: [
											[
												"gsm",
												proof === "malformed" ? "" : [["password", password]],
											],
										],
							],
						};
					},
				}) satisfies DbusTransport,
		);
		await discoverModems();
		expect(added()).toHaveLength(1);
		expect(added()[0]?.[1]).toMatchObject(
			copy
				? {
						"gsm.apn": "data.one",
						"gsm.username": username,
						"gsm.password": "",
						"gsm.password-flags": "4",
						"gsm.auto-config": "no",
					}
				: automatic,
		);
		expect(getModem(0)?.apnCopy?.uuid).toBe(copy ? uuid(50) : undefined);
		expect(buildModemsWireMessage()[0]?.config?.apn_copied).toBe(
			copy ? true : undefined,
		);
	});

function expectNoCopyFields(value: unknown): void {
	if (!value || typeof value !== "object") return;
	for (const [key, child] of Object.entries(value)) {
		expect(key).not.toMatch(/apn_?copy|copied/i);
		expectNoCopyFields(child);
	}
}

test("an agreed login is copied whole and marked for exactly this row", async () => {
	profiles[uuid(2)] = saved({ "gsm.sim-id": "card-7" });
	await discoverModems();
	expect(added()).toHaveLength(1);
	expect(added()[0]?.[1]).toMatchObject({
		"gsm.apn": "data.one",
		"gsm.username": "me",
		"gsm.password": "pw-one",
		"gsm.password-flags": "0",
		"gsm.auto-config": "no",
		"gsm.sim-id": "card-2",
	});
	const row = getModem(0);
	expect(row?.apnCopy).toEqual({
		iccid: "card-2",
		uuid: uuid(50),
		apn: "data.one",
	});
	expect(buildModemsMessage()[0]?.config?.apn_copied).toBe(true);
	expect(getCommittedModemsWireMessage()[0]?.config?.apn_copied).toBe(true);
	expect(Object.keys(row?.config ?? {})).not.toContain("apnCopied");
	expect(row?.config).not.toHaveProperty("apnCopy");
	const receipt = await save({ apn: "copied.net" });
	expect(receipt.success).toBe(true);
	expect(receipt.applied?.apn).toBe("copied.net");
	expect(profiles[uuid(50)]?.["gsm.apn"]).toBe("copied.net");
	expect(getModem(0)?.apnCopy).toBeUndefined();
	expect(receipt.applied).not.toHaveProperty("apn_copied");
	expect(journal).not.toHaveLength(0);
	expectNoCopyFields(receipt);
	for (const entry of journal) expectNoCopyFields(JSON.parse(entry));
	expectNoCopyFields(profiles);
	expect(getModem(0)?.config).not.toHaveProperty("apnCopy");
	cards[0] = { iccid: "card-3", code: "00101", path: 5 };
	await runModemStatusPoll();
	expect(getModem(0)?.iccid).toBe("card-3");
	expect(getModem(0)?.apnCopy?.uuid).not.toBe(uuid(50));
});

for (const field of ["apn", "username", "password"])
	test(`one saved card that disagrees on the ${field} stops the copy`, async () => {
		profiles[uuid(2)] = saved({
			"gsm.sim-id": "card-7",
			[`gsm.${field}`]: "different",
		});
		await discoverModems();
		expect(added()[0]?.[1]).toMatchObject(automatic);
		expect(getModem(0)?.apnCopy).toBeUndefined();
	});

for (const code of ["00101", ""])
	test(`a profile that changed hands never gives its new login, home=${code}`, async () => {
		profiles[uuid(3)] = saved({
			"gsm.device-id": "device-0",
			"gsm.sim-id": "card-1",
			...(code ? { "gsm.sim-operator-id": "" } : {}),
		});
		cards = [
			{ iccid: "card-1", code: "00101" },
			{ iccid: code ? "card-2" : "card-9", code },
		];
		onCommand = (command) => {
			if (command === "mmcli -K -m 1")
				Object.assign(profiles[uuid(1)] ?? {}, other);
		};
		await discoverModems();
		expect(added()).toHaveLength(1);
		expect(added()[0]?.[1]?.["gsm.password"]).not.toBe("pw-other");
		expect(added()[0]?.[1]).toMatchObject(automatic);
	});

test("adding a profile for one SIM leaves another modem's Save able to find its duplicate", async () => {
	const pair = {
		"gsm.device-id": "device-0",
		"gsm.sim-id": "card-1",
		"gsm.sim-operator-id": "",
	};
	profiles[uuid(3)] = saved(pair);
	profiles[uuid(4)] = saved({ ...pair, "connection.autoconnect": "no" });
	cards = [
		{ iccid: "card-1", code: "" },
		{ iccid: "--", code: "00101" },
	];
	await discoverModems();
	cards[1] = { iccid: "card-2", code: "00101" };
	let result: Awaited<ReturnType<typeof save>> | undefined;
	onUnlink = async () => {
		if (result || !added().length) return;
		onUnlink = undefined;
		onCommand = (command) =>
			command.includes("gsm.password") && command.endsWith(uuid(1))
				? new runner.RunTimeoutError("nmcli", "", "")
				: undefined;
		result = await save({ apn: "edited", roaming: false });
		onCommand = undefined;
	};
	await runModemStatusPoll();
	expect(added()).toHaveLength(1);
	expect(result?.success).toBe(true);
	expect(
		[3, 4].map((n) => [
			profiles[uuid(n)]?.["gsm.home-only"],
			profiles[uuid(n)]?.["gsm.apn"],
		]),
	).toEqual([
		["yes", "edited"],
		["yes", "edited"],
	]);
});

test("a modem without a USB path gets its profile even if a second SIM read would fail", async () => {
	keyed = false;
	let reads = 0;
	onCommand = (command) =>
		command.startsWith("mmcli -K -i") && ++reads === 2
			? new runner.RunTimeoutError("mmcli", "", "")
			: undefined;
	await discoverModems();
	await runModemStatusPoll();
	await runModemStatusPoll();
	expect(getModem(0)?.config?.conn).toBe(uuid(50));
	expect(added()[0]?.[1]?.["gsm.apn"]).toBe("data.one");
});

test("a copy that cannot be checked still creates a profile at once, with no path", async () => {
	keyed = false;
	onCommand = (command) =>
		command.includes("gsm.password-flags") && command.includes("--get-values")
			? new runner.RunTimeoutError("nmcli", "", "")
			: undefined;
	await discoverModems();
	expect(getModem(0)?.config?.conn).toBe(uuid(50));
	expect(added()[0]?.[1]).toMatchObject(automatic);
});

for (const owner of ["--", ""])
	test(`a login whose card is unknown (${owner || "blank"}) is not borrowed`, async () => {
		profiles[uuid(1)] = saved({ "gsm.sim-id": owner });
		await discoverModems();
		expect(added()[0]?.[1]).toMatchObject(automatic);
		expect(getModem(0)?.apnCopy).toBeUndefined();
	});

for (const row of [`${uuid(1)}:gsm:`, `${uuid(9)}:vpn:x:y`, "broken"]) {
	test(`an existing profile and its Save still work with the row ${row}`, async () => {
		const pair = { "gsm.device-id": "device-0", "gsm.sim-id": "card-2" };
		profiles[uuid(3)] = saved(pair);
		profiles[uuid(4)] = saved({ ...pair, "connection.autoconnect": "no" });
		extraRows = [row];
		await discoverModems();
		expect(getModem(0)?.config?.conn).toBe(uuid(3));
		expect((await save({ roaming: false })).success).toBe(true);
		expect(profiles[uuid(4)]?.["gsm.home-only"]).toBe("yes");
	});
}

test("a new SIM gets the login as last saved, not as first listed", async () => {
	profiles = {
		[uuid(3)]: saved({ "gsm.device-id": "device-0", "gsm.sim-id": "card-2" }),
	};
	await discoverModems();
	await save({ password: "pw-two" });
	await save({ password: "pw-three" });
	cards.push({ iccid: "card-4", code: "00101" });
	await discoverModems();
	expect(added()[0]?.[1]?.["gsm.password"]).toBe("pw-three");
	expect(getModem(1)?.apnCopy?.iccid).toBe("card-4");
});

test("a modem still searching is listed once per poll, as before", async () => {
	cards[0] = { iccid: "--", code: "" };
	await discoverModems();
	cards[0] = { iccid: "card-2", code: "00101" };
	state = "searching";
	await runModemStatusPoll();
	const before = count("uuid,type,state connection show");
	await runModemStatusPoll();
	expect(count("uuid,type,state connection show") - before).toBe(1);
	expect(added()).toEqual([]);
	state = "registered";
	await runModemStatusPoll();
	expect(added()).toHaveLength(1);
	expect(getModem(0)?.config?.conn).toBe(uuid(50));
});

test("a refused add earns no marker", async () => {
	onCommand = (command) =>
		command.startsWith("nmcli connection add")
			? new Error("refused")
			: undefined;
	await discoverModems();
	expect(count("nmcli connection add")).toBe(1);
	expect(getModem(0)?.apnCopy).toBeUndefined();
});

// Finding 1: the profile list is read after the SIM, and after admission.
for (const held of [true, false])
	test(`a profile that appears while the SIM is read is used, active=${held}`, async () => {
		const seen = once(
			(command) => command === "mmcli -K -i 0",
			() => {
				profiles[uuid(7)] = exact();
				if (held) active.add(uuid(7));
			},
		);
		await discoverModems();
		expect(seen()).toBe(true);
		expect(added()).toEqual([]);
		expect(getModem(0)?.config?.conn).toBe(uuid(7));
		expect(getModem(0)?.apnCopy).toBeUndefined();
		const result = await save({ apn: "changed" });
		expect(result.success).toBe(true);
		expect(count("nmcli conn down")).toBe(held ? 1 : 0);
		expect(profiles[uuid(7)]?.["gsm.apn"]).toBe("changed");
	});

const lateUnlock = async (
	at: "second SIM read" | "executing",
	change: () => void,
) => {
	cards[0] = { ...locked };
	await discoverModems();
	cards[0] = { iccid: "card-2", code: "00101" };
	let reads = 0;
	let done = false;
	onCommand = (command) => {
		if (at !== "second SIM read" || command !== "mmcli -K -i 0") return;
		if (++reads === 2) {
			done = true;
			change();
		}
	};
	onJournal = (data) => {
		if (at !== "executing" || done || !data.includes('"executing"')) return;
		done = true;
		change();
	};
	await runModemStatusPoll();
	expect(done).toBe(true);
};

for (const at of ["second SIM read", "executing"] as const)
	test(`late: a profile that appears at the ${at} is used`, async () => {
		await lateUnlock(at, () => {
			profiles[uuid(7)] = exact();
		});
		expect(added()).toEqual([]);
		expect(getModem(0)?.config?.conn).toBe(uuid(7));
		expect(getModem(0)?.apnCopy).toBeUndefined();
	});

test("late: a profile that vanishes at executing is replaced", async () => {
	profiles[uuid(7)] = exact();
	await lateUnlock("executing", () => {
		delete profiles[uuid(7)];
	});
	expect(added()).toHaveLength(1);
	expect(getModem(0)?.config?.conn).toBe(uuid(50));
});

test("late: a profile edited at executing is published as edited", async () => {
	profiles[uuid(7)] = exact();
	await lateUnlock("executing", () => {
		Object.assign(profiles[uuid(7)] ?? {}, { "gsm.apn": "edited" });
	});
	expect(getModem(0)?.config).toMatchObject({ conn: uuid(7), apn: "edited" });
});

for (const late of [false, true])
	test(`a disagreeing profile that appears before the list stops the copy, late=${late}`, async () => {
		const join = () => {
			profiles[uuid(2)] = saved({
				"gsm.sim-id": "card-7",
				"gsm.password": "different",
			});
		};
		if (late) await lateUnlock("executing", join);
		else {
			once((command) => command === "mmcli -K -i 0", join);
			await discoverModems();
		}
		expect(added()[0]?.[1]).toMatchObject(automatic);
		expect(getModem(0)?.apnCopy).toBeUndefined();
	});

test("a locked SIM costs no profile listing and a failed one is not repeated", async () => {
	cards[0] = { ...locked };
	await discoverModems();
	expect(count(listing)).toBe(0);
	for (const id of getModemIds()) removeModem(id);
	setModemsState({});
	cards[0] = { iccid: "card-2", code: "00101" };
	onCommand = (command) =>
		command.endsWith(listing)
			? new runner.RunTimeoutError("nmcli", "", "")
			: undefined;
	await discoverModems();
	expect(count(listing)).toBe(1);
	expect(added()).toEqual([]);
});

test("a modem that starts searching at the last check costs one listing", async () => {
	cards[0] = { ...locked };
	await discoverModems();
	cards[0] = { iccid: "card-2", code: "00101" };
	const before = count(listing);
	let reads = 0;
	onCommand = (command) => {
		if (command === "mmcli -K -i 0" && ++reads === 1) state = "searching";
	};
	onJournal = () => {
		state = "searching";
	};
	await runModemStatusPoll();
	expect(count(listing) - before).toBe(1);
	expect(added()).toEqual([]);
});

// Finding 2: a login is stored only with proof that it may be.
test("a moved card keeps its own readable manual settings", async () => {
	profiles = {
		[uuid(1)]: saved({ "gsm.sim-id": "card-2", "gsm.apn": "plan+one" }),
	};
	await discoverModems();
	expect(added()[0]?.[1]).toMatchObject({
		"gsm.apn": "plan+one",
		"gsm.password": "pw-one",
		"gsm.password-flags": "0",
		"gsm.auto-config": "no",
	});
	expect(getModem(0)?.apnCopy).toBeUndefined();
});

for (const [name, source] of Object.entries({
	"flag 0": {},
	"flag 1": { "gsm.password-flags": "1" },
	"flag 2": { "gsm.password-flags": "2" },
	masked: { "gsm.password": "<hidden>" },
	"unknown mode": { "gsm.auto-config": "unknown" },
}))
	for (const answer of ["healthy", "timeout", "truncated"])
		if (name !== "flag 0" || answer !== "healthy")
			test(`a moved card's login is not stored: ${name}, ${answer}`, async () => {
				profiles = {
					[uuid(1)]: saved({
						"gsm.sim-id": "card-2",
						"gsm.apn": "plan+one",
						...source,
					}),
				};
				cards[0] = { iccid: "card-2", code: "" };
				onCommand = (command) => {
					if (!loginRead(command, uuid(1)) || answer === "healthy") return;
					return answer === "timeout"
						? new runner.RunTimeoutError("nmcli", "", "")
						: "elsewhere\ncard-2\n";
				};
				await discoverModems();
				expect(added()).toHaveLength(1);
				expect(added()[0]?.[1]).toMatchObject(automatic);
			});

// Finding 3: a choice made across one of our own changes is made again.
test("a new SIM follows the roaming choice as last saved", async () => {
	profiles = { [uuid(3)]: exact() };
	await discoverModems();
	await save({ apn: "second" });
	await save({ apn: "third", roaming: false });
	cards.push({ iccid: "card-4", code: "00101" });
	await discoverModems();
	expect(added()[0]?.[1]).toMatchObject({
		"gsm.apn": "third",
		"gsm.home-only": "yes",
	});
});

test("a save during admission reaches the new profile whole", async () => {
	profiles = { [uuid(3)]: exact() };
	cards.push({ ...locked });
	await discoverModems();
	cards[1] = { iccid: "card-4", code: "00101" };
	let result: Awaited<ReturnType<typeof save>> | undefined;
	onJournal = async (data) => {
		if (result || !data.includes('"executing"')) return;
		onJournal = undefined;
		result = await save({ apn: "third", password: "pw-3", roaming: false });
	};
	await runModemStatusPoll();
	expect(result?.success).toBe(true);
	expect(added()[0]?.[1]).toMatchObject({
		"gsm.apn": "third",
		"gsm.password": "pw-3",
		"gsm.home-only": "yes",
	});
});

// Finding 4: who owns each profile is decided from the same answers.
for (const operator of ["00102", "00101"])
	test(`a profile that became this card's own is used, not another card's, network=${operator}`, async () => {
		twoModems({ iccid: "card-2", code: "00101" });
		profiles[uuid(2)] = saved({ "gsm.sim-id": "card-7" });
		once(
			(command) => command === "mmcli -K -m 1",
			() =>
				Object.assign(profiles[uuid(1)] ?? {}, {
					...other,
					"gsm.sim-id": "card-2",
					"gsm.sim-operator-id": operator,
				}),
		);
		await discoverModems();
		expect(added()).toHaveLength(1);
		expect(added()[0]?.[1]).toMatchObject({
			"gsm.apn": "other.net",
			"gsm.password": "pw-other",
		});
		expect(getModem(1)?.apnCopy).toBeUndefined();
	});

test("a profile that joined this network with another login stops the copy", async () => {
	twoModems({ iccid: "card-2", code: "00101" });
	profiles[uuid(2)] = saved(other);
	once(
		(command) => command === "mmcli -K -m 1",
		() =>
			Object.assign(profiles[uuid(2)] ?? {}, {
				"gsm.sim-operator-id": "00101",
			}),
	);
	await discoverModems();
	expect(added()[0]?.[1]).toMatchObject(automatic);
	expect(getModem(1)?.apnCopy).toBeUndefined();
});

test("a profile that became exactly this modem and card after the list is adopted, not cloned", async () => {
	twoModems({ iccid: "card-2", code: "00101" });
	const changed = once(
		(command) => loginRead(command, uuid(1)),
		() => {
			Object.assign(profiles[uuid(1)] ?? {}, {
				"gsm.device-id": "device-1",
				"gsm.sim-id": "card-2",
				"gsm.password": "pw-own",
			});
		},
	);
	await discoverModems();
	expect(changed()).toBe(true);
	expect(added()).toEqual([]);
	expect(getModem(1)?.config).toMatchObject({
		conn: uuid(1),
		password: "pw-own",
	});
	expect(getModem(1)?.apnCopy).toBeUndefined();
});

// Finding 5: a login goes only into a profile tied to this modem and card.
for (const late of [false, true])
	for (const [name, target] of Object.entries({
		"no modem identifier": { device: "--" },
		"card reported inactive": { active: "no" },
	}))
		test(`no login without a sure target: ${name}, late=${late}`, async () => {
			profiles = { [uuid(1)]: saved({ "gsm.sim-id": "card-2" }) };
			cards[0] = { iccid: late ? "--" : "card-2", code: "", ...target };
			await discoverModems();
			if (late) {
				cards[0] = { iccid: "card-2", code: "", ...target };
				await runModemStatusPoll();
			}
			expect(added()).toHaveLength(1);
			expect(added()[0]?.[1]).toMatchObject(automatic);
		});

test("a keyless modem that names itself still gets a copy", async () => {
	keyed = false;
	cards[0] = { iccid: "card-2", code: "00101", active: "yes" };
	await discoverModems();
	expect(added()[0]?.[1]?.["gsm.password"]).toBe("pw-one");
	expect(getModem(0)?.apnCopy?.uuid).toBe(uuid(50));
});

const letters = uuid(0).replace(/0$/, "a");
for (const [name, corrupt] of Object.entries({
	"an extra column": () => {
		extraRows = [`${uuid(9)}:vpn:x:y`];
	},
	"a missing column": () => {
		extraRows = ["broken"];
	},
	"one ID twice": () => {
		extraRows = [`${uuid(1)}:vpn:`];
	},
	"one ID in two cases": () => {
		profiles[letters] = saved();
		extraRows = [`${letters.toUpperCase()}:vpn:`];
	},
	"a shifted value": () => {
		profiles[uuid(1)] = saved({ "gsm.home-only": "private" });
	},
}))
	for (const start of ["early", "early, no USB path", "late"])
		test(`a list with ${name} creates nothing until it is whole again, ${start}`, async () => {
			keyed = start !== "early, no USB path";
			const target = cards[0];
			if (!target) throw new Error("card missing");
			if (start === "late") {
				cards[0] = { ...locked };
				await discoverModems();
				cards[0] = target;
			}
			corrupt();
			await (start === "late" ? runModemStatusPoll() : discoverModems());
			expect(added()).toEqual([]);
			expect(journal).toEqual([]);
			expect(buildModemsWireMessage()[0]?.ifname).toBe("wwan0");
			extraRows = [];
			profiles = { [uuid(1)]: saved() };
			await runModemStatusPoll();
			expect(added()).toHaveLength(1);
			expect(getModem(0)?.apnCopy?.uuid).toBe(uuid(50));
			expect(getCommittedModemsWireMessage()[0]?.config?.apn).toBe("data.one");
		});

test("an exact profile still works beside a shifted one", async () => {
	profiles[uuid(1)] = saved({ "gsm.home-only": "private" });
	profiles[uuid(3)] = exact();
	await discoverModems();
	expect(getModem(0)?.config?.conn).toBe(uuid(3));
	expect((await save({ apn: "changed" })).success).toBe(true);
});

test("a shifted answer is no proof of a login", async () => {
	profiles = { [uuid(1)]: saved({ "gsm.sim-id": "card-2" }) };
	onCommand = (command) =>
		loginRead(command, uuid(1))
			? "elsewhere\ncard-2\n00101\ndata.one\nme\npw-one\nprivate\n\nno\n0\n"
			: undefined;
	await discoverModems();
	expect(added()[0]?.[1]).toMatchObject(automatic);
});

test("an exact profile is still found when listing again after a save fails", async () => {
	profiles = {
		[uuid(3)]: exact(),
		[uuid(5)]: saved({ "gsm.device-id": "device-1", "gsm.sim-id": "card-4" }),
	};
	await discoverModems();
	await save({ apn: "first" });
	await save({ apn: "second" });
	cards.push({ iccid: "card-4", code: "00101" });
	onCommand = (command) =>
		command.endsWith(listing)
			? new runner.RunTimeoutError("nmcli", "", "")
			: undefined;
	await discoverModems();
	expect(getModem(1)?.config?.conn).toBe(uuid(5));
	expect(added()).toEqual([]);
});

for (const apn of ["plan+one", "a".repeat(65), ""])
	test(`another card's APN outside the plan's rule is not copied: ${apn.slice(0, 9) || "blank"}`, async () => {
		profiles[uuid(1)] = saved({ "gsm.apn": apn });
		await discoverModems();
		expect(added()[0]?.[1]).toMatchObject(automatic);
	});

for (const code of ["0010", "0010123", "00x01"])
	test(`a malformed home network copies nothing: ${code}`, async () => {
		profiles[uuid(1)] = saved({ "gsm.sim-operator-id": code });
		cards[0] = { iccid: "card-2", code };
		await discoverModems();
		expect(added()[0]?.[1]).toMatchObject(automatic);
	});

test("answers for two profiles that do not line up prove nothing", async () => {
	profiles[uuid(2)] = saved({ "gsm.sim-id": "card-7" });
	const lines = Object.entries({
		"gsm.device-id": "elsewhere",
		"gsm.sim-id": "card-9",
		"gsm.sim-operator-id": "00101",
		"gsm.apn": "data.one",
		"gsm.username": "me",
		"gsm.password": "pw-one",
		"gsm.home-only": "no",
		"gsm.network-id": "",
		"gsm.auto-config": "no",
		"gsm.password-flags": "0",
	}).map(([, value]) => value);
	onCommand = (command) =>
		loginRead(command, uuid(1))
			? [...lines, "extra", ...lines, ""].join("\n")
			: undefined;
	await discoverModems();
	expect(added()[0]?.[1]).toMatchObject(automatic);
});

test("a device with no saved profile reads no secrets", async () => {
	profiles = {};
	recordGsmAutoconfigProbe(true);
	await discoverModems();
	expect(added()[0]?.[1]).toMatchObject(automatic);
	expect(count("--show-secrets")).toBe(0);
});

test("saved logins are read together, once per new profile", async () => {
	for (const n of [2, 4, 5])
		profiles[uuid(n)] = saved({ "gsm.sim-id": `card-1${n}` });
	await discoverModems();
	expect(
		commands.filter((command) => loginRead(command, uuid(1))),
	).toHaveLength(1);
	expect(getModem(0)?.apnCopy?.uuid).toBe(uuid(50));
});

// The login read serves one new profile. Nothing else may see its answer.
for (const outcome of ["blank", "masked"])
	test(`a ${outcome} answer for another modem's profile reaches neither its row nor its duplicate`, async () => {
		cards.push({ iccid: "card-7", code: "00102" });
		const pair = {
			"gsm.device-id": "device-1",
			"gsm.sim-id": "card-7",
			"gsm.sim-operator-id": "00102",
			"gsm.password": "pw-seven",
		};
		profiles[uuid(3)] = saved(pair);
		profiles[uuid(4)] = saved({ ...pair, "connection.autoconnect": "no" });
		active.add(uuid(3));
		let forced = 0;
		onCommand = (command, args) => {
			if (!loginRead(command, uuid(3))) return undefined;
			forced++;
			const fields = args[args.indexOf("--get-values") + 1]?.split(",") ?? [];
			return `${args
				.slice(args.lastIndexOf("show") + 1)
				.map((id) =>
					fields
						.map((field) =>
							id === uuid(3) && field === "gsm.password"
								? outcome === "blank"
									? ""
									: "<hidden>"
								: profiles[id]?.[field],
						)
						.join("\n"),
				)
				.join("\n\n")}\n`;
		};
		await discoverModems();
		expect(forced).toBe(1);
		expect(getModem(1)?.config).toMatchObject({
			conn: uuid(3),
			password: "pw-seven",
		});
		expect(profiles[uuid(4)]?.["gsm.password"]).toBe("pw-seven");
	});

test("two activities never interleave their profile reads and writes", async () => {
	cards = [{ ...locked }];
	await discoverModems();
	cards[0] = { iccid: "card-2", code: "00102" };
	let discovery: Promise<void> | undefined;
	onAnswered = (command) => {
		if (
			discovery ||
			!command.includes("gsm.password,") ||
			!command.endsWith(uuid(1))
		)
			return;
		profiles[uuid(7)] = saved({
			"gsm.device-id": "device-1",
			"gsm.sim-id": "card-7",
		});
		active.add(uuid(7));
		cards.push({ iccid: "card-7", code: "00101" });
		discovery = discoverModems();
	};
	await runModemStatusPoll();
	await discovery;
	await runModemStatusPoll();
	expect(discovery).toBeDefined();
	expect(getModem(1)?.config?.conn).toBe(uuid(7));
	expect(getModem(1)?.apnCopy).toBeUndefined();
	expect(added()).toHaveLength(1);
});

for (const failure of ["list", "detail"])
	for (const hasPath of [true, false])
		test(`a connected modem stays visible while its ${failure} read fails, path=${hasPath}`, async () => {
			state = "connected";
			keyed = hasPath;
			profiles[uuid(3)] = exact();
			active.add(uuid(3));
			onCommand = (command) =>
				(
					failure === "list"
						? command.endsWith(listing)
						: command.includes("gsm.password,") && command.endsWith(uuid(1))
				)
					? new runner.RunTimeoutError("nmcli", "", "")
					: undefined;
			for (const look of [discoverModems, runModemStatusPoll, discoverModems]) {
				await look();
				expect(buildModemsWireMessage()[0]?.ifname).toBe("wwan0");
			}
			expect(added()).toEqual([]);
		});

for (const guard of [
	"none",
	"barrier",
	"lease",
	"journal",
	"searching",
	"connected",
	"connected with a duplicate",
])
	test(`the retry after a failed first listing keeps its guard: ${guard}`, async () => {
		if (guard === "connected with a duplicate") {
			profiles[uuid(3)] = exact();
			profiles[uuid(4)] = exact({ "gsm.apn": "other" });
			active.add(uuid(3));
		}
		const seen = once(
			(command) => command.endsWith(listing),
			() => {
				throw new runner.RunTimeoutError("nmcli", "", "");
			},
		);
		await discoverModems();
		expect(seen()).toBe(true);
		if (guard === "searching") state = guard;
		if (guard.startsWith("connected")) state = "connected";
		if (guard === "journal")
			onJournal = () => {
				throw new Error("journal refused");
			};
		if (guard === "barrier") beginRecoveryBarrier();
		const lease =
			guard === "lease"
				? beginModemMutation("platform-xhci-hcd.0.auto-usb-0:1.1")
				: undefined;
		if (lease) expect(lease.ok).toBe(true);
		try {
			await runModemStatusPoll();
		} finally {
			if (guard === "barrier") resetRecoveryBarrier();
			if (lease?.ok) lease.lease.release();
		}
		const creates = ["none", "connected", "searching"].includes(guard);
		expect(count("nmcli connection add") + count("nmcli con modify")).toBe(
			creates ? 1 : 0,
		);
		if (creates)
			expect(journal.map((entry) => JSON.parse(entry).state)).toEqual([
				"armed",
				"executing",
				"completed",
			]);
	});

for (const event of ["a late unlock", "a reset"])
	test(`a first Save still finds its duplicate during ${event}`, async () => {
		const pair = {
			"gsm.device-id": "device-0",
			"gsm.sim-id": "card-1",
			"gsm.sim-operator-id": "",
		};
		profiles[uuid(3)] = saved(pair);
		profiles[uuid(4)] = saved({ ...pair, "connection.autoconnect": "no" });
		cards = [{ iccid: "card-1", code: "" }, { ...locked }];
		await discoverModems();
		resetGsmConnections();
		const edit = { roaming: false, apn: "edited" };
		let saving: ReturnType<typeof save> | undefined;
		let hit = event !== "a reset";
		if (event === "a reset") {
			onAnswered = (command) => {
				if (hit || !command.endsWith(uuid(4))) return;
				hit = true;
				resetGsmConnections();
			};
			saving = save(edit);
		} else {
			cards[1] = { iccid: "card-2", code: "00101" };
			onCommand = (command) => {
				if (!saving && command.endsWith(listing)) saving = save(edit);
			};
			await runModemStatusPoll();
			expect(added()).toHaveLength(1);
		}
		expect((await saving)?.success).toBe(true);
		expect(hit).toBe(true);
		for (const n of [3, 4])
			expect(profiles[uuid(n)]).toMatchObject({
				"gsm.home-only": "yes",
				"gsm.apn": "edited",
			});
	});

test("creating a profile lists once and reads the saved logins once", async () => {
	const calls = spyOn(runner, "run").mock.calls;
	await discoverModems();
	expect(count(listing)).toBe(1);
	expect(commands.filter((entry) => loginRead(entry, uuid(1)))).toHaveLength(1);
	const read = calls.find(([, args]) => loginRead(args.join(" "), uuid(1)));
	expect(read?.[2]?.timeout).toBe(10_000);
	expect(getModem(0)?.apnCopy?.uuid).toBe(uuid(50));
});

test("a card whose own login cannot be stored never takes another card's", async () => {
	profiles[uuid(2)] = saved({
		"gsm.sim-id": "card-2",
		"gsm.password-flags": "1",
	});
	await discoverModems();
	expect(added()[0]?.[1]).toMatchObject(automatic);
	expect(getModem(0)?.apnCopy).toBeUndefined();
});

test("late unlock publishes copied settings and an unchanged Save keeps them without reconnecting", async () => {
	cards[0] = { ...locked };
	await discoverModems();
	cards[0] = { iccid: "card-2", code: "00101" };
	await runModemStatusPoll();
	active.add(uuid(50));
	expect(getCommittedModemsWireMessage()[0]?.config?.apn_copied).toBe(true);
	const receipt = await save({});
	expect(receipt).toMatchObject({ success: true, reconnected: false });
	expect(receipt.applied).not.toHaveProperty("apn_copied");
	expect(count("nmcli conn down")).toBe(0);
	expect((await save({ roaming: false })).success).toBe(true);
	expect(getCommittedModemsWireMessage()[0]?.config?.apn_copied).toBe(true);
	setModemIdPathReader(async () => new Map([["wwan0", "replacement-port"]]));
	await discoverModems();
	expect(getModem(0)?.apnCopy).toBeUndefined();
	expect(getCommittedModemsWireMessage()[0]?.config).not.toHaveProperty(
		"apn_copied",
	);
});

for (const edit of [
	{ username: "other" },
	{ password: "new-secret" },
	{ apn: "other" },
	{ autoconfig: true },
])
	test(`a saved ${Object.keys(edit)[0]} change permanently withdraws the copy notice`, async () => {
		await discoverModems();
		expect((await save(edit)).success).toBe(true);
		expect(getModem(0)?.apnCopy).toBeUndefined();
		expect((await save({})).success).toBe(true);
		expect(getCommittedModemsWireMessage()[0]?.config).not.toHaveProperty(
			"apn_copied",
		);
	});

test("a refused profile write keeps the notice and never logs the attempted login", async () => {
	await discoverModems();
	clearRecentLogLines();
	onCommand = (command) =>
		command.startsWith("nmcli con modify") ? new Error(command) : undefined;
	const result = await save({
		username: "AttemptUser",
		password: "AttemptPassword",
	});
	expect(result.success).toBe(false);
	expect(getCommittedModemsWireMessage()[0]?.config?.apn_copied).toBe(true);
	const log = getRecentLogLines().join("\n");
	expect(log).toContain("nmConnSetFields");
	expect(log).not.toContain("AttemptUser");
	expect(log).not.toContain("AttemptPassword");
});

test("a successful password write revokes the notice even if the radio change fails", async () => {
	await discoverModems();
	const row = getModem(0);
	if (!row) throw new Error("Missing registration");
	row.network_type.supported["3g"] = { allowed: "3g", preferred: "none" };
	onCommand = (command) =>
		command.includes("--set-allowed-modes")
			? new Error("radio refused")
			: undefined;
	const result = await save({ network_type: "3g", password: "edited" });
	expect(result).toMatchObject({ success: false, error: "write_failed" });
	expect(count("--set-allowed-modes")).toBe(1);
	expect(profiles[uuid(50)]?.["gsm.password"]).toBe("edited");
	expect(getModem(0)?.apnCopy).toBeUndefined();
	expect(getCommittedModemsWireMessage()[0]?.config).not.toHaveProperty(
		"apn_copied",
	);
});

const busPort = "platform-xhci-hcd.0.auto-usb-0:1.1";
const busRow = {
	path: "/org/freedesktop/ModemManager1/Modem/0",
	ifname: "wwan0",
	physdev: `${busPort}:1.5`,
	simPath: "/org/freedesktop/ModemManager1/SIM/0",
	iccid: "card-2",
};
const { simPath: _path, iccid: _card, ...noCard } = busRow;
const replacement = {
	...busRow,
	iccid: "new-card",
	simPath: "/org/freedesktop/ModemManager1/SIM/5",
	state: 7,
};
const neighbor = {
	...replacement,
	path: "/org/freedesktop/ModemManager1/Modem/1",
	ifname: "wwan1",
	physdev: "platform-xhci-hcd.0.auto-usb-0:1.3",
};
const observeRoster = (...rows: ModemFixture[]) =>
	getDbusModemCache().applySnapshot(
		"same",
		foldDbusModemViews(managedObjectsTree(rows)),
	);
function liveBus() {
	const radio = spyOn(stack, "getCellularStack").mockReturnValue({
		backend: "dbus",
		ready: true,
		degraded: false,
	});
	const frames: string[] = [];
	const { ws } = makeRpcContext(frames);
	addClient(ws);
	return {
		last: (id = 0) =>
			frames
				.map((frame) => JSON.parse(frame).status?.modems)
				.filter(Boolean)
				.at(-1)?.[id],
		/** Clients keep the last full row; a status-only frame leaves it alone. */
		held: (id = 0) =>
			frames
				.map((frame) => JSON.parse(frame).status?.modems?.[id])
				.filter((row) => row?.ifname)
				.at(-1),
		sent: () =>
			frames.map((frame) => JSON.parse(frame).status?.modems).filter(Boolean),
		[Symbol.dispose]() {
			removeClient(ws);
			radio.mockRestore();
			getDbusModemCache().reset();
		},
	};
}

for (const [event, gap] of Object.entries({
	"empty roster": [],
	"remaining neighbor": [neighbor],
	"changed ICCID": [{ ...busRow, iccid: "other" }],
	"changed primary path": [{ ...busRow, simPath: replacement.simPath }],
	"missing SIM": [{ ...noCard, stateFailedReason: 2 }],
	"unknown SIM": [{ ...noCard, state: 7 }],
}))
	test(`observed copy through ${event}`, async () => {
		profiles[uuid(1)] = saved({
			"gsm.username": "",
			"gsm.password": "",
			"gsm.password-flags": "4",
		});
		await discoverModems();
		using feed = liveBus();
		const rest = event === "remaining neighbor" ? [neighbor] : [];
		observeRoster(busRow, ...rest);
		const before = feed.last();
		expect(before.config.apn_copied).toBe(true);
		observeRoster(...gap);
		const middle = feed.last();
		const retained = getModem(0)?.apnCopy;
		observeRoster(
			{ ...busRow, state: event === "unknown SIM" ? 11 : 7 },
			...rest,
		);
		const after = feed.last();
		const pulled = (
			await call(getAllModemsProcedure, undefined, {
				context: makeRpcContext(),
			})
		)[0];
		expect(added()).toHaveLength(1);
		expect(
			[after, pulled, buildModemsMessage()[0]].map(
				(row) => row?.config?.apn_copied === true,
			),
		).toEqual(Array(3).fill(event === "unknown SIM"));
		if (event !== "unknown SIM") expect(retained).toBeUndefined();
		if (event === "empty roster")
			expect(middle.config).not.toHaveProperty("apn_copied");
		if (event === "remaining neighbor") expect(middle).toBeUndefined();
	});

async function startOldSim() {
	profiles[uuid(3)] = exact({ "gsm.sim-operator-id": "00102" });
	cards[0] = { iccid: "card-2", code: "00102" };
	await discoverModems();
	expect(getModem(0)?.config?.conn).toBe(uuid(3));
}

test("observed copy survives a cached SIM from before the successful add", async () => {
	await startOldSim();
	using feed = liveBus();
	observeRoster(busRow);
	cards[0] = { iccid: "new-card", code: "00101", path: 5 };
	await runModemStatusPoll();
	expect(feed.last().config).not.toHaveProperty("apn_copied");
	expect(buildModemsMessage()[0]?.config).not.toHaveProperty("apn_copied");
	observeRoster(replacement);
	expect(feed.last().config.apn_copied).toBe(true);
	await runModemStatusPoll();
	expect(added()).toHaveLength(1);
	expect(profiles[uuid(50)]?.["gsm.sim-id"]).toBe("new-card");
	expect(getCommittedModemsWireMessage()[0]?.config?.apn_copied).toBe(true);
	expect(buildModemsMessage()[0]?.config?.apn_copied).toBe(true);
});

test("observed copy survives a bus publication before recycled interface refresh", async () => {
	await startOldSim();
	cards[1] = { iccid: "new-card", code: "00101", path: 5 };
	onCommand = (command) => {
		if (command === "mmcli -K -L")
			return `modem-list.length : 1\nmodem-list.value[1] : ${neighbor.path}`;
		if (command === "mmcli -K -m 1")
			return `modem.generic.model : Synthetic
modem.generic.state : registered
modem.generic.device-identifier : device-1
modem.generic.sim : ${neighbor.simPath}
modem.generic.ports.length : 1
modem.generic.ports.value[1] : wwan0 (net)
modem.generic.current-modes : allowed: 4g; preferred: none`;
		return undefined;
	};
	using feed = liveBus();
	const during: boolean[] = [];
	setModemIdPathReader(async () => {
		observeRoster({ ...neighbor, ifname: "wwan0" });
		during.push(feed.last(1).config.apn_copied === true);
		return new Map([["wwan0", neighbor.physdev]]);
	});
	await discoverModems();
	expect(feed.last()).toBeUndefined();
	expect(during).toEqual([false]);
	expect(feed.last(1).config.apn_copied).toBe(true);
	expect(added()).toHaveLength(1);
	expect(getModem(1)?.config?.conn).toBe(uuid(50));
	for (const rows of [
		buildModemsMessage(),
		buildModemsWireMessage(),
		getCommittedModemsWireMessage(),
	])
		expect(rows[1]?.config?.apn_copied).toBe(true);
});

test("observed copy is hidden but not retired by a missing port reading", async () => {
	await discoverModems();
	keyed = false;
	await discoverModems();
	expect(buildModemsMessage()[0]?.config).not.toHaveProperty("apn_copied");
	expect(getCommittedModemsWireMessage()[0]?.config).not.toHaveProperty(
		"apn_copied",
	);
	keyed = true;
	await discoverModems();
	expect(buildModemsWireMessage()[0]?.config?.apn_copied).toBe(true);
	expect(getCommittedModemsWireMessage()[0]?.config?.apn_copied).toBe(true);
});

test("observed copy survives settling, demotion and an inactive bus", async () => {
	await discoverModems();
	using feed = liveBus();
	observeRoster(busRow);
	const cache = getDbusModemCache();
	cache.applyFailure("source-unavailable");
	expect(feed.last().config).not.toHaveProperty("apn_copied");
	cache.applySnapshot("restarting", []);
	expect(cache.authority()).toBe("settling");
	cache.applyFailure("bus-error");
	// The restart was seen, and nothing has read this card's number since.
	expect(buildModemsWireMessage()[0]?.config).not.toHaveProperty("apn_copied");
	spyOn(stack, "getCellularStack").mockReturnValue({
		backend: "mmcli",
		ready: true,
		degraded: false,
	});
	observeRoster(replacement);
	expect(buildModemsMessage()[0]?.config?.apn_copied).toBe(true);
});

test("observed copy waits for a missing SIM identifier without inferring a swap", async () => {
	await discoverModems();
	const row = getModem(0);
	if (!row) throw new Error("Registration missing");
	const { iccid, ...pending } = row;
	if (!iccid) throw new Error("Registered SIM missing");
	setModem(0, pending);
	expect(buildModemsMessage()[0]?.config).not.toHaveProperty("apn_copied");
	setModem(0, { ...pending, iccid });
	expect(buildModemsWireMessage()[0]?.config?.apn_copied).toBe(true);
});

const observeAs = (epoch: string, ...rows: ModemFixture[]) =>
	getDbusModemCache().applySnapshot(
		epoch,
		foldDbusModemViews(managedObjectsTree(rows)),
	);
const { physdev: _port, ...noPort } = busRow;
// What a real modem reports: ModemManager's tree carries no SIM number.
const pathOnly = { ...busRow, iccid: "" };

/** What a client can see: both builders, the pull, and the last full frame. */
async function notices(feed: ReturnType<typeof liveBus>) {
	const pulled = await call(getAllModemsProcedure, undefined, {
		context: makeRpcContext(),
	});
	return [
		buildModemsMessage()[0],
		buildModemsWireMessage()[0],
		pulled[0],
		feed.held(),
	].map((row) => row?.config?.apn_copied === true);
}
const shown = Array(4).fill(true);
const hidden = Array(4).fill(false);

for (const [start, before] of Object.entries({
	"an empty roster": [],
	"another SIM": [{ ...busRow, iccid: "old-card" }],
	"an unknown SIM": [{ ...noCard, state: 7 }],
}))
	for (const port of ["moved", "missing"])
		test(`a ${port} port withdraws the notice the bus revealed after ${start}`, async () => {
			using feed = liveBus();
			observeRoster(...before);
			await discoverModems();
			expect(await notices(feed)).toEqual(hidden);
			observeRoster(busRow);
			expect(await notices(feed)).toEqual(shown);
			setModemIdPathReader(
				async () =>
					new Map(port === "moved" ? [["wwan0", `${busPort}.2`]] : []),
			);
			await discoverModems();
			expect(await notices(feed)).toEqual(hidden);
			await runModemStatusPoll();
			expect(await notices(feed)).toEqual(hidden);
			expect(added()).toHaveLength(1);
		});

test("the notice returns when the port map catches up with the bus", async () => {
	keyed = false;
	using feed = liveBus();
	observeRoster(noPort);
	await discoverModems();
	expect(await notices(feed)).toEqual(shown);
	observeRoster(busRow);
	expect(await notices(feed)).toEqual(hidden);
	keyed = true;
	await discoverModems();
	expect(await notices(feed)).toEqual(shown);
});

test("a bus error over an empty roster reveals the notice at once, in one frame", async () => {
	using feed = liveBus();
	observeRoster();
	await discoverModems();
	expect(await notices(feed)).toEqual(hidden);
	const sent = feed.sent().length;
	getDbusModemCache().applyFailure("bus-error");
	expect(await notices(feed)).toEqual(shown);
	expect(feed.sent()).toHaveLength(sent + 1);
	await runModemStatusPoll();
	expect(await notices(feed)).toEqual(shown);
});

for (const hasPath of [true, false])
	test(`an empty roster from a restarted service proves nothing, path=${hasPath}`, async () => {
		keyed = hasPath;
		using feed = liveBus();
		observeRoster(noPort);
		await discoverModems();
		expect(await notices(feed)).toEqual(hasPath ? hidden : shown);
		getDbusModemCache().applyFailure("source-unavailable");
		expect(await notices(feed)).toEqual(hidden);
		observeAs("restarted");
		expect(getDbusModemCache().authority()).toBe("settling");
		expect(await notices(feed)).toEqual(hidden);
		observeAs("restarted", hasPath ? busRow : noPort);
		expect(await notices(feed)).toEqual(shown);
	});

test("losing the modem service over an empty roster reveals nothing", async () => {
	using feed = liveBus();
	observeRoster();
	await discoverModems();
	getDbusModemCache().applyFailure("source-unavailable");
	expect(await notices(feed)).toEqual(hidden);
	await runModemStatusPoll();
	expect(await notices(feed)).toEqual(hidden);
});

for (const outage of [true, false])
	test(`a SIM path reused after a restart needs the SIM's own number, outage=${outage}`, async () => {
		using feed = liveBus();
		observeRoster(pathOnly);
		await discoverModems();
		expect(await notices(feed)).toEqual(shown);
		const before = feed.sent().length;
		if (outage) getDbusModemCache().applyFailure("source-unavailable");
		observeAs("restarted", { ...pathOnly, state: 7 });
		expect(getDbusModemCache().authority()).toBe("authoritative");
		expect(await notices(feed)).toEqual(hidden);
		const since = feed.sent().slice(before);
		expect(since.length).toBeGreaterThan(0);
		expect(since.some((rows) => rows[0]?.config?.apn_copied)).toBe(false);
		observeAs("restarted", busRow);
		expect(await notices(feed)).toEqual(shown);
	});

test("a notice change during discovery announces a new modem in full", async () => {
	using feed = liveBus();
	observeRoster();
	await discoverModems();
	expect(await notices(feed)).toEqual(hidden);
	cards.push({ iccid: "card-7", code: "00102" });
	let first: { ifname?: string } | undefined;
	setModemIdPathReader(async () => {
		// Registered by this discovery, but not announced to clients yet.
		getDbusModemCache().applyFailure("bus-error");
		first = feed.last(1);
		return new Map([["wwan0", busPort]]);
	});
	await discoverModems();
	expect(first?.ifname).toBe("wwan1");
	expect(await notices(feed)).toEqual(shown);
});

test("two rows under one number after a restart prove nothing", async () => {
	using feed = liveBus();
	observeRoster(busRow, neighbor);
	await discoverModems();
	expect(await notices(feed)).toEqual(shown);
	// The modem is back on another USB interface, beside its own carried row.
	const moved = { ...busRow, physdev: `${busPort}:1.4` };
	observeAs("restarted", moved);
	const rows = getDbusModemCache().readViews();
	expect(rows.map((row) => row.runtimeId)).toEqual([0, 0, 1]);
	expect(await notices(feed)).toEqual(hidden);
	observeAs("restarted", moved, neighbor);
	expect(await notices(feed)).toEqual(shown);
});

const third = {
	...neighbor,
	path: "/org/freedesktop/ModemManager1/Modem/2",
	ifname: "wwan2",
	physdev: "platform-xhci-hcd.0.auto-usb-0:1.4",
};
const lostSim = { ...noCard, stateFailedReason: 2 };
/** One modem is back after a restart; the bus still waits for the others. */
const expectSettling = () =>
	expect(getDbusModemCache().authority()).toBe("settling");

for (const [change, contradiction] of Object.entries({
	"losing its SIM": lostSim,
	"switching SIM slot": { ...pathOnly, simPath: replacement.simPath },
}))
	for (const next of ["the same card returns", "a bus error"])
		test(`a new copy stays withdrawn after ${change} while others settle, then ${next}`, async () => {
			using feed = liveBus();
			observeAs("old", neighbor, third);
			observeAs("new", pathOnly);
			await discoverModems();
			expectSettling();
			expect(await notices(feed)).toEqual(shown);
			observeAs("new", contradiction);
			expectSettling();
			expect(await notices(feed)).toEqual(hidden);
			if (next === "a bus error") getDbusModemCache().applyFailure("bus-error");
			else {
				observeAs("new", pathOnly);
				expectSettling();
				expect(await notices(feed)).toEqual(hidden);
				observeAs("new", pathOnly, neighbor);
				expect(getDbusModemCache().authority()).toBe("authoritative");
			}
			expect(await notices(feed)).toEqual(hidden);
			await runModemStatusPoll();
			expect(await notices(feed)).toEqual(hidden);
			expect(added()).toHaveLength(1);
		});

test("a lost SIM counts while an older row still carries the same number", async () => {
	using feed = liveBus();
	observeAs("old", { ...third, path: busRow.path }, neighbor);
	observeAs("new", pathOnly);
	await discoverModems();
	expect(await notices(feed)).toEqual(hidden);
	observeAs("new", lostSim);
	expectSettling();
	observeAs("new", pathOnly, neighbor);
	expect(await notices(feed)).toEqual(hidden);
	expect(added()).toHaveLength(1);
});

test("a copy from before the restart is withdrawn by a SIM lost after it", async () => {
	using feed = liveBus();
	observeAs("old", busRow, neighbor);
	await discoverModems();
	expect(await notices(feed)).toEqual(shown);
	observeAs("new", lostSim);
	expectSettling();
	observeAs("new", busRow);
	getDbusModemCache().applyFailure("bus-error");
	expect(await notices(feed)).toEqual(hidden);
});

for (const [doubt, row, restarted] of [
	["an unknown SIM", { ...noCard, state: 7 }, false],
	[
		"another modem under its old number",
		{ ...neighbor, path: busRow.path },
		true,
	],
	["a renumbered SIM path", { ...busRow, simPath: replacement.simPath }, true],
] as const)
	test(`while others settle, ${doubt} only hides the notice`, async () => {
		using feed = liveBus();
		observeAs("old", ...(restarted ? [busRow, neighbor] : [neighbor, third]));
		if (!restarted) observeAs("new", pathOnly);
		await discoverModems();
		expect(await notices(feed)).toEqual(shown);
		observeAs("new", row);
		expectSettling();
		expect(await notices(feed)).toEqual(hidden);
		observeAs("new", busRow, neighbor);
		expect(await notices(feed)).toEqual(shown);
	});

test("in a complete roster, another modem under the old number ends the notice", async () => {
	using feed = liveBus();
	observeAs("old", busRow);
	await discoverModems();
	expect(await notices(feed)).toEqual(shown);
	observeAs("new", { ...neighbor, path: busRow.path });
	expect(getDbusModemCache().authority()).toBe("authoritative");
	getDbusModemCache().applyFailure("bus-error");
	expect(await notices(feed)).toEqual(hidden);
});

for (const event of ["switches slot and back", "only loses its number"])
	for (const restart of ["at once", "after the service was gone"])
		test(`a card proved again after a restart (${restart}), then ${event} while others settle`, async () => {
			using feed = liveBus();
			observeAs("old", busRow, neighbor);
			await discoverModems();
			if (restart !== "at once")
				getDbusModemCache().applyFailure("source-unavailable");
			observeAs("new", busRow);
			expectSettling();
			expect(await notices(feed)).toEqual(shown);
			const lost = event === "only loses its number";
			observeAs(
				"new",
				lost ? pathOnly : { ...pathOnly, simPath: replacement.simPath },
			);
			expectSettling();
			expect(await notices(feed)).toEqual(hidden);
			observeAs("new", busRow);
			observeAs("new", busRow, neighbor);
			await runModemStatusPoll();
			expect(await notices(feed)).toEqual(lost ? shown : hidden);
			expect(added()).toHaveLength(1);
		});

test("a modem returning under a new number shows and enforces its settings as last saved", async () => {
	profiles = {
		[uuid(3)]: exact(),
		[uuid(4)]: exact({ "connection.autoconnect": "no" }),
	};
	await discoverModems();
	// The first Save reads the list after writing; the second finds it warm.
	expect((await save({ apn: "first" })).success).toBe(true);
	expect((await save({ apn: "second", roaming: false })).success).toBe(true);
	const [card] = cards;
	if (!card) throw new Error("card missing");
	onCommand = (command) => {
		if (command === "mmcli -K -L")
			return "modem-list.length : 1\nmodem-list.value[1] : /org/freedesktop/ModemManager1/Modem/7";
		if (command === "mmcli -K -m 7")
			return "modem.generic.model : Synthetic\nmodem.generic.state : registered\nmodem.generic.device-identifier : device-0\nmodem.generic.sim : /org/freedesktop/ModemManager1/SIM/0\nmodem.generic.ports.length : 1\nmodem.generic.ports.value[1] : wwan0 (net)\nmodem.generic.current-modes : allowed: 4g; preferred: none";
		return undefined;
	};
	await discoverModems();
	expect(getModem(7)?.config).toMatchObject({
		conn: uuid(3),
		apn: "second",
		roaming: false,
	});
	for (const n of [3, 4])
		expect(profiles[uuid(n)]).toMatchObject({
			"gsm.apn": "second",
			"gsm.home-only": "yes",
		});
});

test("a different login another program added stops the copy, even with a warm list", async () => {
	profiles = { [uuid(3)]: exact({ "gsm.apn": "data.one" }) };
	await discoverModems();
	await save({});
	profiles[uuid(5)] = saved({
		"gsm.sim-id": "card-9",
		"gsm.password": "different",
	});
	cards.push({ iccid: "card-7", code: "00101" });
	await discoverModems();
	expect(added()[0]?.[1]).toMatchObject(automatic);
	expect(getModem(1)?.apnCopy).toBeUndefined();
});

test("roaming stays off for a new SIM as last saved, even when the logins cannot be read", async () => {
	profiles = { [uuid(3)]: exact() };
	await discoverModems();
	await save({ apn: "second", roaming: false });
	cards.push({ iccid: "card-4", code: "00101" });
	onCommand = (command) =>
		loginRead(command, uuid(3))
			? new runner.RunTimeoutError("nmcli", "", "")
			: undefined;
	await discoverModems();
	expect(added()[0]?.[1]).toMatchObject({
		...automatic,
		"gsm.home-only": "yes",
	});
});

for (const point of ["list", "logins"])
	test(`a Save while a new SIM reads the ${point} waits until its profile exists`, async () => {
		const reached = Promise.withResolvers<void>();
		profiles = { [uuid(3)]: exact({ "gsm.apn": "data.one" }) };
		cards.push({ ...locked });
		await discoverModems();
		cards[1] = { iccid: "card-4", code: "00101" };
		let executing = false;
		let saving: ReturnType<typeof save> | undefined;
		onJournal = (data) => {
			if (data.includes('"executing"')) executing = true;
		};
		onAnswered = async (command) => {
			if (
				saving ||
				!executing ||
				!command.includes("gsm.password,") ||
				!command.endsWith(uuid(3)) ||
				command.includes("password-flags") !== (point === "logins")
			)
				return;
			saving = save({ password: "pw-new" });
			// Until the Save asks for its turn or, unserialized, writes at once.
			await reached.promise;
			await new Promise((resolve) => setImmediate(resolve));
		};
		const real = gsm.withGsmProfiles;
		const spy = spyOn(gsm, "withGsmProfiles").mockImplementation(
			<T>(run: () => Promise<T>): Promise<T> => {
				if (saving) reached.resolve();
				return real(run);
			},
		);
		onCommand = (command) => {
			if (command.startsWith("nmcli con modify")) reached.resolve();
		};
		try {
			await runModemStatusPoll();
			await saving;
		} finally {
			spy.mockRestore();
		}
		expect((await saving)?.success).toBe(true);
		const order = commands.flatMap((entry) =>
			/^nmcli connection add/.test(entry)
				? ["add"]
				: /^nmcli con modify/.test(entry)
					? ["save"]
					: [],
		);
		expect(order.slice(0, 2)).toEqual(["add", "save"]);
		expect(added()[0]?.[1]?.["gsm.password"]).toBe("pw-one");
		expect(profiles[uuid(3)]?.["gsm.password"]).toBe("pw-new");
	});

test("profile turns run in order, and a failed one does not block the next", async () => {
	const gate = Promise.withResolvers<void>();
	const order: string[] = [];
	const first = withGsmProfiles(async () => {
		order.push("first starts");
		await gate.promise;
		order.push("first ends");
		throw new Error("refused");
	});
	const second = withGsmProfiles(async () => order.push("second"));
	gate.resolve();
	await expect(first).rejects.toThrow("refused");
	await second;
	expect(order).toEqual(["first starts", "first ends", "second"]);
});

for (const guard of ["none", "nothing to copy", "barrier"])
	test(`a modem without a USB path retries and publishes its profile: ${guard}`, async () => {
		keyed = false;
		if (guard === "nothing to copy") profiles = {};
		once(
			(command) => command.endsWith(listing),
			() => {
				throw new runner.RunTimeoutError("nmcli", "", "");
			},
		);
		await discoverModems();
		expect(added()).toEqual([]);
		if (guard === "barrier") beginRecoveryBarrier();
		using feed = liveBus();
		spyOn(stack, "getCellularStack").mockReturnValue({
			backend: "mmcli",
			ready: true,
			degraded: false,
		});
		try {
			await runModemStatusPoll();
		} finally {
			if (guard === "barrier") resetRecoveryBarrier();
		}
		expect(added()).toHaveLength(guard === "barrier" ? 0 : 1);
		if (guard === "barrier") return;
		expect(feed.held()?.config?.apn_copied).toBe(
			guard === "none" ? true : undefined,
		);
		expect(feed.held()?.config).toBeDefined();
	});

test("a copy made just before a restart is not taken for the new service's own", async () => {
	using feed = liveBus();
	observeAs("old", neighbor, third);
	await discoverModems();
	expect(getModem(0)?.apnCopy).toBeDefined();
	// Same number and SIM path, but no reading of the card's own number yet.
	observeAs("new", pathOnly);
	expect(await notices(feed)).toEqual(hidden);
	observeAs("new", busRow);
	expect(await notices(feed)).toEqual(shown);
});

for (const [doubt, row] of Object.entries({
	"another SIM path": { ...pathOnly, simPath: replacement.simPath },
	"only a reused SIM path": pathOnly,
}))
	test(`a restarted service that showed ${doubt} still hides the notice after a bus error`, async () => {
		using feed = liveBus();
		observeAs("old", busRow, neighbor);
		await discoverModems();
		expect(await notices(feed)).toEqual(shown);
		observeAs("new", row);
		expectSettling();
		expect(await notices(feed)).toEqual(hidden);
		getDbusModemCache().applyFailure("bus-error");
		expect(await notices(feed)).toEqual(hidden);
		await runModemStatusPoll();
		expect(await notices(feed)).toEqual(hidden);
		observeAs("new", busRow, neighbor);
		expect(await notices(feed)).toEqual(shown);
	});

test("a second new SIM counts the Automatic profile the first one just got", async () => {
	cards.push({ iccid: "card-4", code: "00101" });
	const failed = once(
		(command) => loginRead(command, uuid(1)),
		() => {
			throw new runner.RunTimeoutError("nmcli", "", "");
		},
	);
	await discoverModems();
	expect(failed()).toBe(true);
	expect(added()).toHaveLength(2);
	for (const [, fields] of added()) expect(fields).toMatchObject(automatic);
	expect([getModem(0)?.apnCopy, getModem(1)?.apnCopy]).toEqual([
		undefined,
		undefined,
	]);
});

test("a profile another program already made for a new modem is adopted, even with a warm list", async () => {
	profiles = { [uuid(3)]: exact({ "gsm.apn": "data.one" }) };
	await discoverModems();
	await save({});
	profiles[uuid(5)] = saved({
		"gsm.device-id": "device-1",
		"gsm.sim-id": "card-7",
		"gsm.password": "its-own",
	});
	cards.push({ iccid: "card-7", code: "00101" });
	await discoverModems();
	expect(added()).toEqual([]);
	expect(getModem(1)?.config).toMatchObject({
		conn: uuid(5),
		password: "its-own",
	});
	expect(getModem(1)?.apnCopy).toBeUndefined();
});

test("a stuck command that ignores termination still ends its profile turn", async () => {
	const stuck = withGsmProfiles(() =>
		exec.execFileP("/bin/sh", ["-c", "trap '' TERM; exec sleep 60"], {
			timeout: 20,
		}),
	);
	const next = withGsmProfiles(async () => "next");
	await expect(stuck).rejects.toThrow("timed out");
	expect(await next).toBe("next");
});

/** Queues the given turn behind another one, runs `act` while it waits there,
 * then lets both go. Turn 1 only looks for a profile; turn 2 creates one. */
function whileTurnWaits(turn: number, act: () => unknown) {
	const real = gsm.withGsmProfiles;
	let turns = 0;
	let waited = false;
	const spy = spyOn(gsm, "withGsmProfiles").mockImplementation(
		async <T>(run: () => Promise<T>): Promise<T> => {
			if (++turns !== turn) return real(run);
			const gate = Promise.withResolvers<void>();
			const held = real(() => gate.promise);
			const queued = real(run);
			try {
				await act();
				waited = true;
			} finally {
				// Even if this case fails, later ones need the lock.
				gate.resolve();
				await Promise.allSettled([held, queued]);
			}
			return queued;
		},
	);
	return {
		happened: () => waited,
		[Symbol.dispose]: () => spy.mockRestore(),
	};
}

/** A new SIM that still needs its profile when the next poll runs. */
async function profileOwed(hasPath: boolean) {
	keyed = hasPath;
	if (hasPath) {
		cards = [{ ...locked }];
		await discoverModems();
		cards = [{ iccid: "card-2", code: "00101" }];
		return;
	}
	once(
		(command) => command.endsWith(listing),
		() => {
			throw new runner.RunTimeoutError("nmcli", "", "");
		},
	);
	await discoverModems();
	onCommand = undefined;
}

let unbindLaunch = () => {};
for (const [event, act] of Object.entries({
	"the modem leaves": () => removeModem(0),
	"a recovery begins": () => beginRecoveryBarrier(),
	"a stream begins to start": () => {
		expect(tryAcquireLifecycle("streaming").admitted).toBe(true);
	},
	"a stream launch stays unconfirmed": () => {
		const proof: Pick<LaunchProof, "held"> = { held: true };
		unbindLaunch = bindLaunchProof(proof as LaunchProof);
	},
	"another card answers": () => {
		cards = [{ iccid: "card-9", code: "00101" }];
	},
	"the SIM moves to another path": () => {
		cards = [{ iccid: "card-2", code: "00101", path: 5 }];
	},
	"another modem answers": () => {
		cards = [{ iccid: "card-2", code: "00101", device: "device-9" }];
	},
	"it starts searching": () => {
		state = "searching";
	},
}))
	for (const [path, hasPath, turn] of [
		["USB path, creating", true, 2],
		["no USB path, looking", false, 1],
		["no USB path, creating", false, 2],
	] as const) {
		// As on main, a lease lets its owner finish, and it keeps a stream out.
		if (hasPath && /recovery|stream/.test(event)) continue;
		// Without a path the first registration is still owed, in any state.
		if (!hasPath && event === "it starts searching") continue;
		test(`nothing is written when ${event} while the turn waits: ${path}`, async () => {
			await profileOwed(hasPath);
			expect(added()).toEqual([]);
			using wait = whileTurnWaits(turn, act);
			try {
				await runModemStatusPoll();
			} finally {
				resetRecoveryBarrier();
				unbindLaunch();
			}
			expect(wait.happened()).toBe(true);
			expect(added()).toEqual([]);
			expect(count("nmcli con modify")).toBe(0);
			expect(getModem(0)?.config).toBeUndefined();
			expect(await withGsmProfiles(async () => "free")).toBe("free");
		});
	}

for (const [event, change] of Object.entries({
	"another card answers": { iccid: "card-9" },
	"the SIM moves to another path": { path: 5 },
	"another modem answers": { device: "device-9" },
}))
	for (const hasPath of [true, false])
		test(`an existing profile is not attached when ${event} while the turn waits, path=${hasPath}`, async () => {
			profiles[uuid(3)] = exact();
			active.add(uuid(3));
			await profileOwed(hasPath);
			state = "connected";
			using wait = whileTurnWaits(1, () => {
				cards = [{ iccid: "card-2", code: "00101", ...change }];
			});
			await runModemStatusPoll();
			expect(wait.happened()).toBe(true);
			expect(getModem(0)?.config).toBeUndefined();
			expect(added()).toEqual([]);
			expect(count("nmcli con modify")).toBe(0);
		});

test("without a USB path, a row that names another card gets no profile", async () => {
	await profileOwed(false);
	cards = [{ iccid: "card-9", code: "00101" }];
	await runModemStatusPoll();
	await runModemStatusPoll();
	expect(added()).toEqual([]);
	expect(getModem(0)?.config).toBeUndefined();
});

for (const [name, first, then] of [
	["unlocked", { ...locked }, { iccid: "card-2", code: "00101" }],
	[
		"replaced",
		{ iccid: "card-1", code: "00102" },
		{ iccid: "card-2", code: "00101", path: 5 },
	],
] as const)
	test(`without a USB path, a SIM ${name} after registration still waits for one, as before`, async () => {
		keyed = false;
		cards = [first];
		await discoverModems();
		const before = added().length;
		cards = [then];
		await runModemStatusPoll();
		await runModemStatusPoll();
		expect(added()).toHaveLength(before);
		expect(getModem(0)?.config).toBeUndefined();
		keyed = true;
		await discoverModems();
		await runModemStatusPoll();
		expect(getModem(0)?.config?.conn).toBe(uuid(50 + before));
	});

for (const current of ["registered", "connected", "searching"])
	test(`without a USB path, an existing profile is found again and never edited, ${current}`, async () => {
		profiles[uuid(3)] = exact({ "gsm.apn": "mine" });
		profiles[uuid(4)] = exact({ "connection.autoconnect": "no" });
		active.add(uuid(3));
		await profileOwed(false);
		state = current;
		const before = structuredClone(profiles);
		await runModemStatusPoll();
		expect(getModem(0)?.config).toMatchObject({ conn: uuid(3), apn: "mine" });
		expect(getModem(0)?.apnCopy).toBeUndefined();
		expect(profiles).toEqual(before);
	});

test("without a USB path, a profile that appears while the turn waits is used, never edited", async () => {
	await profileOwed(false);
	const theirs = {
		[uuid(3)]: exact({ "gsm.apn": "mine" }),
		[uuid(4)]: exact({ "connection.autoconnect": "no" }),
	};
	using wait = whileTurnWaits(2, () => {
		profiles = structuredClone(theirs);
		active.add(uuid(3));
	});
	await runModemStatusPoll();
	expect(wait.happened()).toBe(true);
	expect(getModem(0)?.config).toMatchObject({ conn: uuid(3), apn: "mine" });
	expect(getModem(0)?.apnCopy).toBeUndefined();
	expect(profiles).toEqual(theirs);
});

test("without a USB path, a searching modem gets its profile at the next poll", async () => {
	await profileOwed(false);
	state = "searching";
	await runModemStatusPoll();
	expect(added()).toHaveLength(1);
	state = "registered";
	await runModemStatusPoll();
	expect(added()).toHaveLength(1);
	expect(getModem(0)?.apnCopy?.uuid).toBe(uuid(50));
});

for (const late of [true, false])
	for (const start of ["a known service", "no service yet"])
		for (const [change, act] of Object.entries({
			replaced: () => observeAs("new", pathOnly),
			"gone and back": () => {
				getDbusModemCache().applyFailure("source-unavailable");
				observeAs("new", pathOnly);
			},
		}))
			for (const at of late ? ["add"] : ["SIM read", "add"])
				test(`a service ${change} during creation did not make the copy: ${start}, ${at}, late=${late}`, async () => {
					using feed = liveBus();
					if (late) {
						cards = [{ ...locked }];
						await discoverModems();
						cards = [{ iccid: "card-2", code: "00101" }];
					}
					if (start === "a known service") observeAs("old", neighbor, third);
					const changed = once(
						(command) =>
							at === "add"
								? command.startsWith("nmcli connection add")
								: command === "mmcli -K -i 0",
						() => {
							if (start !== "a known service")
								observeAs("old", neighbor, third);
							act();
						},
					);
					await (late ? runModemStatusPoll() : discoverModems());
					expect(changed()).toBe(true);
					expect(added()).toHaveLength(1);
					expect(getModem(0)?.apnCopy).toBeDefined();
					observeAs("new", pathOnly);
					expect(await notices(feed)).toEqual(hidden);
					observeAs("new", busRow);
					expect(await notices(feed)).toEqual(shown);
				});

for (const late of [true, false])
	test(`a copy shows on its own service's row, which carries no SIM number, late=${late}`, async () => {
		using feed = liveBus();
		observeAs("old", neighbor, third);
		if (late) {
			cards = [{ ...locked }];
			await discoverModems();
			cards = [{ iccid: "card-2", code: "00101" }];
		}
		await (late ? runModemStatusPoll() : discoverModems());
		observeAs("old", pathOnly, neighbor, third);
		expect(await notices(feed)).toEqual(shown);
	});

test("the first service to appear after a copy counts as its maker, the next does not", async () => {
	using feed = liveBus();
	await discoverModems();
	observeAs("first", pathOnly);
	expect(await notices(feed)).toEqual(shown);
	observeAs("second", pathOnly);
	expect(await notices(feed)).toEqual(hidden);
});

test("a late unlock never adopts a list another reader started before it", async () => {
	cards.push({ ...locked });
	await discoverModems();
	cards[1] = { iccid: "card-4", code: "00102" };
	profiles[uuid(5)] = saved({
		"gsm.device-id": "device-1",
		"gsm.sim-id": "card-4",
	});
	active.add(uuid(5));
	state = "connected";
	const lateLook = Promise.withResolvers<void>();
	onCommand = (command) => {
		if (command === "mmcli -K -i 1") lateLook.resolve();
	};
	onAnswered = async (command) => {
		if (!command.includes("gsm.password,") || !command.endsWith(uuid(5)))
			return;
		onAnswered = undefined;
		// Edited elsewhere right after this other reader has read it.
		Object.assign(profiles[uuid(5)] ?? {}, { "gsm.apn": "edited" });
		await lateLook.promise;
		// The late unlock is now waiting for this reader's turn to end.
		await new Promise((resolve) => setImmediate(resolve));
	};
	const other = withGsmProfiles(() => {
		resetGsmConnections();
		return getGsmConnections();
	});
	await runModemStatusPoll();
	expect((await other)?.byUuid[uuid(5)]?.apn).toBe("data.one");
	expect(getModem(1)?.config).toMatchObject({ conn: uuid(5), apn: "edited" });
	expect(added()).toHaveLength(1);
});

test("a modem that leaves while its turn waits does not stop a real Save on the other", async () => {
	cards = [{ iccid: "card-1", code: "00102" }, { ...locked }];
	profiles[uuid(3)] = saved({
		"gsm.device-id": "device-0",
		"gsm.sim-id": "card-1",
		"gsm.sim-operator-id": "00102",
	});
	await discoverModems();
	cards[1] = { iccid: "card-2", code: "00101" };
	using wait = whileTurnWaits(2, () => removeModem(1));
	await runModemStatusPoll();
	expect(wait.happened()).toBe(true);
	expect(added()).toEqual([]);
	expect((await save({ apn: "still.works" })).success).toBe(true);
	expect(profiles[uuid(3)]?.["gsm.apn"]).toBe("still.works");
});

const repeated: Record<string, () => void> = {
	"an Ethernet profile active on two ports": () => {
		const row = `${uuid(9)}:802-3-ethernet:activated`;
		extraRows = [row, row];
	},
	"a mobile profile activating again": () => {
		active.add(uuid(1));
		extraRows = [`${uuid(1)}:gsm:deactivating`];
	},
};
for (const [name, repeat] of Object.entries(repeated))
	for (const start of ["early", "early, no USB path", "late"])
		test(`a list that repeats ${name} still creates, ${start}`, async () => {
			keyed = start !== "early, no USB path";
			const [target] = cards;
			if (!target) throw new Error("card missing");
			if (start === "late") {
				cards = [{ ...locked }];
				await discoverModems();
				cards = [target];
			}
			repeat();
			await (start === "late" ? runModemStatusPoll() : discoverModems());
			expect(added()).toHaveLength(1);
			expect(getModem(0)?.apnCopy?.uuid).toBe(uuid(50));
		});

test("a repeated profile is one entry: a Save reaches every index", async () => {
	profiles = { [uuid(3)]: exact() };
	active.add(uuid(3));
	extraRows = [`${uuid(3)}:gsm:deactivating`];
	await discoverModems();
	expect((await save({ apn: "first" })).success).toBe(true);
	expect((await save({ apn: "second" })).success).toBe(true);
	const list = await getGsmConnections();
	expect(list?.byUuid[uuid(3)]?.apn).toBe("second");
	expect(list?.byDevice["device-0"]?.["card-2"]?.apn).toBe("second");
});

test("a repeated profile counts with its strongest use", async () => {
	profiles = { [uuid(2)]: exact(), [uuid(3)]: exact() };
	active.add(uuid(3));
	extraRows = [`${uuid(2)}:gsm:activating`, `${uuid(3)}:gsm:deactivating`];
	await discoverModems();
	expect(getModem(0)?.config?.conn).toBe(uuid(3));
});

for (const restart of ["at once", "after the service was gone"])
	test(`a restart that showed no modem yet, then a new SIM and a bus error, keeps the notice hidden: ${restart}`, async () => {
		using feed = liveBus();
		observeAs("old", pathOnly, neighbor);
		await discoverModems();
		expect(await notices(feed)).toEqual(shown);
		const cache = getDbusModemCache();
		if (restart !== "at once") cache.applyFailure("source-unavailable");
		cards[0] = { iccid: "card-7", code: "00101" };
		observeAs("new");
		expect(await notices(feed)).toEqual(hidden);
		cache.applyFailure("bus-error");
		expect(await notices(feed)).toEqual(hidden);
		await runModemStatusPoll();
		expect(await notices(feed)).toEqual(hidden);
	});

test("a service replaced while the card is read again did not make the copy", async () => {
	using feed = liveBus();
	observeAs("old", neighbor, third);
	cards = [{ ...locked }];
	await discoverModems();
	cards = [{ iccid: "card-2", code: "00101" }];
	let executing = false;
	let replaced = false;
	onJournal = (data) => {
		executing ||= data.includes('"executing"');
	};
	onCommand = (command) => {
		if (!executing || replaced || command !== "mmcli -K -i 0") return;
		replaced = true;
		observeAs("new", pathOnly);
	};
	await runModemStatusPoll();
	expect(replaced).toBe(true);
	expect(getModem(0)?.apnCopy).toBeDefined();
	expect(await notices(feed)).toEqual(hidden);
	getDbusModemCache().applyFailure("bus-error");
	expect(await notices(feed)).toEqual(hidden);
});

/** Runs `act` during `nmcli connection add`, before the copy has a record. */
async function duringAdd(late: boolean, act: () => unknown) {
	observeAs("old", neighbor, third);
	if (late) {
		cards = [{ ...locked }];
		await discoverModems();
		cards = [{ iccid: "card-2", code: "00101" }];
	}
	const happened = once(
		(command) => command.startsWith("nmcli connection add"),
		act,
	);
	await (late ? runModemStatusPoll() : discoverModems());
	expect(happened()).toBe(true);
	expect(added()).toHaveLength(1);
}
for (const late of [true, false]) {
	for (const [change, act] of Object.entries({
		replaced: () => observeAs("new", pathOnly),
		"replaced, with no modem yet": () => observeAs("new"),
		"gone and back": () => {
			getDbusModemCache().applyFailure("source-unavailable");
			observeAs("new", pathOnly);
		},
	}))
		test(`a service ${change} during creation, then a bus error, never shows the copy, late=${late}`, async () => {
			using feed = liveBus();
			await duringAdd(late, act);
			getDbusModemCache().applyFailure("bus-error");
			expect(await notices(feed)).toEqual(hidden);
			await runModemStatusPoll();
			expect(await notices(feed)).toEqual(hidden);
			observeAs("new", busRow, neighbor, third);
			expect(await notices(feed)).toEqual(shown);
		});
	for (const [change, row, kept] of [
		["losing the SIM", lostSim, false],
		["another SIM slot", { ...pathOnly, simPath: replacement.simPath }, false],
		["another SIM number", { ...busRow, iccid: "card-9" }, false],
		["the same SIM", pathOnly, true],
	] as const)
		for (const then of ["the first card back", "a bus error"])
			test(`${change} during creation, then ${then}, decides the notice, late=${late}`, async () => {
				using feed = liveBus();
				await duringAdd(late, () => {
					observeAs("old", pathOnly, neighbor, third);
					observeAs("old", row, neighbor, third);
					if (then === "a bus error")
						getDbusModemCache().applyFailure("bus-error");
					else observeAs("old", pathOnly, neighbor, third);
				});
				expect(await notices(feed)).toEqual(kept ? shown : hidden);
				await runModemStatusPoll();
				expect(await notices(feed)).toEqual(kept ? shown : hidden);
			});
}

for (const hasPath of [true, false])
	test(`one failed second listing does not strand a connected modem, path=${hasPath}`, async () => {
		keyed = hasPath;
		state = "connected";
		cards = [
			{ iccid: "card-4", code: "00103" },
			{ iccid: "card-2", code: "00101" },
		];
		let lists = 0;
		onCommand = (command) => {
			if (command.endsWith(listing) && ++lists === 2)
				throw new runner.RunTimeoutError("nmcli", "", "");
		};
		await discoverModems();
		expect(added()).toHaveLength(1);
		await runModemStatusPoll();
		expect(added()).toHaveLength(2);
	});

test("a connected modem attaches a profile that appears while its turn waits, unedited", async () => {
	await profileOwed(true);
	state = "connected";
	const theirs = {
		[uuid(3)]: exact({ "gsm.apn": "mine" }),
		[uuid(4)]: exact({ "connection.autoconnect": "no" }),
	};
	using wait = whileTurnWaits(2, () => {
		profiles = structuredClone(theirs);
		active.add(uuid(3));
	});
	await runModemStatusPoll();
	expect(wait.happened()).toBe(true);
	expect(getModem(0)?.config).toMatchObject({ conn: uuid(3), apn: "mine" });
	expect(profiles).toEqual(theirs);
});

/** ModemManager's states. First registration creates in every one of them. */
const states = [
	"failed",
	"unknown",
	"initializing",
	"locked",
	"disabled",
	"disabling",
	"enabling",
	"enabled",
	"searching",
	"registered",
	"disconnecting",
	"connecting",
	"connected",
];
/** The list fails at the given read, once. */
const failListing = (at: number) => {
	let lists = 0;
	onCommand = (command) => {
		if (command.endsWith(listing) && ++lists === at)
			throw new runner.RunTimeoutError("nmcli", "", "");
	};
};
for (const current of states)
	for (const hasPath of [true, false]) {
		test(`one failed listing does not strand a modem that is ${current}, path=${hasPath}`, async () => {
			keyed = hasPath;
			state = current;
			cards = [
				{ iccid: "card-4", code: "00103" },
				{ iccid: "card-2", code: "00101" },
			];
			failListing(2);
			await discoverModems();
			await runModemStatusPoll();
			expect(added()).toHaveLength(2);
			expect(getModem(1)?.config?.conn).toBe(uuid(51));
			expect(count("con up")).toBe(0);
		});
		if (current !== "registered" && current !== "connected" && hasPath)
			test(`a SIM unlocked later still waits until it is registered: ${current}`, async () => {
				await profileOwed(true);
				state = current;
				await runModemStatusPoll();
				expect(added()).toEqual([]);
				state = "registered";
				await runModemStatusPoll();
				expect(added()).toHaveLength(1);
			});
		test(`an owed modem that is ${current} takes over its own profile, path=${hasPath}`, async () => {
			keyed = hasPath;
			state = current;
			profiles[uuid(3)] = exact({ "gsm.home-only": "yes" });
			profiles[uuid(4)] = exact();
			active.add(uuid(3));
			failListing(1);
			await discoverModems();
			expect(getModem(0)?.config).toBeUndefined();
			const before = structuredClone(profiles);
			await runModemStatusPoll();
			expect(getModem(0)?.config?.conn).toBe(uuid(3));
			expect(added()).toEqual([]);
			// Main's rule: duplicates follow, except under a running connection.
			if (!hasPath || current === "connected") expect(profiles).toEqual(before);
			else expect(profiles[uuid(4)]?.["gsm.home-only"]).toBe("yes");
		});
	}

for (const [hasPath, turn] of [
	[true, 1],
	[true, 2],
	[false, 1],
	[false, 2],
] as const)
	test(`a modem that starts searching while its turn waits gets the profile it is owed, path=${hasPath}, turn ${turn}`, async () => {
		keyed = hasPath;
		failListing(1);
		await discoverModems();
		expect(added()).toEqual([]);
		using wait = whileTurnWaits(turn, () => {
			state = "searching";
		});
		await runModemStatusPoll();
		expect(wait.happened()).toBe(true);
		expect(added()).toHaveLength(1);
		expect(getModem(0)?.apnCopy?.uuid).toBe(uuid(50));
	});

for (const [event, act] of Object.entries({
	"a recovery begins": () => beginRecoveryBarrier(),
	"a stream begins to start": () => {
		expect(tryAcquireLifecycle("streaming").admitted).toBe(true);
	},
	"a stream launch stays unconfirmed": () => {
		const proof: Pick<LaunchProof, "held"> = { held: true };
		unbindLaunch = bindLaunchProof(proof as LaunchProof);
	},
	"another card answers": () => {
		cards = [{ iccid: "card-9", code: "00101" }];
	},
	"another modem answers": () => {
		cards = [{ iccid: "card-2", code: "00101", device: "device-9" }];
	},
}))
	for (const hasPath of [true, false])
		test(`a searching modem that is owed a profile still waits when ${event}, path=${hasPath}`, async () => {
			keyed = hasPath;
			failListing(1);
			await discoverModems();
			state = "searching";
			act();
			try {
				await runModemStatusPoll();
			} finally {
				resetRecoveryBarrier();
				unbindLaunch();
			}
			expect(added()).toEqual([]);
			expect(getModem(0)?.config).toBeUndefined();
		});

for (const late of [true, false])
	for (const [first, listed, kept] of [
		["listed during creation", false, false],
		["listed before creation", true, false],
		["never listed", false, true],
		["retained only from the previous service", false, true],
	] as const)
		test(`a modem ${first}, then missing from a full list, decides the notice, late=${late}`, async () => {
			using feed = liveBus();
			if (late) {
				cards = [{ ...locked }];
				await discoverModems();
				cards = [{ iccid: "card-2", code: "00101" }];
			}
			if (first === "retained only from the previous service") {
				observeAs("previous", pathOnly, neighbor);
				observeAs("old", neighbor);
				expectSettling();
			} else observeAs("old", ...(listed ? [pathOnly] : []), neighbor, third);
			const happened = once(
				(command) => command.startsWith("nmcli connection add"),
				() => {
					if (first === "listed during creation")
						observeAs("old", pathOnly, neighbor, third);
					observeAs("old", neighbor, third);
				},
			);
			await (late ? runModemStatusPoll() : discoverModems());
			expect(happened()).toBe(true);
			expect(added()).toHaveLength(1);
			getDbusModemCache().applyFailure("bus-error");
			expect(await notices(feed)).toEqual(kept ? shown : hidden);
			await runModemStatusPoll();
			expect(await notices(feed)).toEqual(kept ? shown : hidden);
		});

test("a finished profile turn leaves nothing behind for the next", async () => {
	const seen: unknown[] = [];
	const look = async (...given: unknown[]) => {
		seen.push(given[0]);
		return "a saved login";
	};
	await withGsmProfiles(look);
	await withGsmProfiles(look);
	const failed = withGsmProfiles(async () => {
		throw new Error("refused");
	});
	await expect(failed).rejects.toThrow("refused");
	await withGsmProfiles(look);
	expect(seen).toEqual([undefined, undefined, undefined]);
});

for (const [reason, late] of [
	["the modem leaves", true],
	["the journal cannot be retired", true],
	["the modem has no network interface", false],
] as const)
	test(`a copy abandoned after its add releases the bus readings: ${reason}`, async () => {
		using _feed = liveBus();
		if (late) {
			cards = [{ ...locked }];
			await discoverModems();
			cards = [{ iccid: "card-2", code: "00101" }];
		}
		observeAs("old", neighbor, third);
		const reading = new WeakRef(getDbusModemCache().latest());
		let adding = false;
		onCommand = (command) => {
			if (command.startsWith("nmcli connection add")) {
				adding = true;
				observeAs("old", pathOnly, neighbor, third);
				if (reason === "the modem leaves") removeModem(0);
			}
			if (!late && command === "mmcli -K -m 0")
				return "modem.generic.model : Synthetic\nmodem.generic.state : registered\nmodem.generic.device-identifier : device-0\nmodem.generic.sim : /org/freedesktop/ModemManager1/SIM/0\nmodem.generic.ports.length : 1\nmodem.generic.ports.value[1] : cdc-wdm0 (qmi)\nmodem.generic.current-modes : allowed: 4g; preferred: none";
			return undefined;
		};
		if (reason === "the journal cannot be retired")
			onJournal = (data) => {
				if (adding && data.includes('"completed"'))
					throw new Error("disk full");
			};
		await (late ? runModemStatusPoll() : discoverModems());
		expect(added()).toHaveLength(1);
		expect(getModem(0)?.apnCopy).toBeUndefined();
		observeAs("old", neighbor, third);
		// A WeakRef made in this turn holds its target until the turn ends.
		await new Promise((resolve) => setImmediate(resolve));
		Bun.gc(true);
		expect(reading.deref()).toBeUndefined();
	});

test("a password check whose bus never closes still frees the profile lock", async () => {
	profiles[uuid(1)] = saved({ "gsm.password": "" });
	const calls: string[] = [];
	spyOn(nmActivationBus, "open").mockImplementation(
		() =>
			({
				connect: async () => {},
				disconnect: () => {
					calls.push("disconnect");
					return new Promise(() => {});
				},
				isConnected: () => true,
				on() {},
				off() {},
				subscriptionCount: () => 0,
				subscribeSignal: async () => {
					throw new Error("Unexpected subscription");
				},
				callMethod: async () => {
					calls.push("call");
					throw new Error("No answer");
				},
			}) satisfies DbusTransport,
	);
	await discoverModems();
	expect(calls).toEqual(["call", "disconnect"]);
	expect(added()[0]?.[1]).toMatchObject(automatic);
	expect(await withGsmProfiles(async () => "free")).toBe("free");
});
