import { afterEach, expect, spyOn, test } from "bun:test";
import * as runner from "../helpers/run.ts";
import { resetGsmAutoconfigProbe } from "../modules/modems/gsm-autoconfig.ts";
import { resetGsmConnections } from "../modules/modems/gsm-connections.ts";
import { registerModemSafe } from "../modules/modems/modem-registration.ts";
import { getModem, removeModem } from "../modules/modems/modems-state.ts";
import {
	discoverCandidates,
	rankTransports,
} from "../modules/system/update-transport/core.ts";

const uuid = "00000000-0000-4000-8000-000000000034";
const device = "synthetic-modem";
const sim = "synthetic-sim";

afterEach(() => {
	spyOn(runner, "run").mockRestore();
	removeModem(0);
	resetGsmConnections();
	resetGsmAutoconfigProbe();
});

function registration(method?: string) {
	const profile: Record<string, string> = {
		"gsm.device-id": device,
		"gsm.sim-id": sim,
		"gsm.sim-operator-id": "",
		"gsm.apn": "saved",
		"gsm.username": "",
		"gsm.password": "",
		"gsm.home-only": "yes",
		"gsm.network-id": "",
		"gsm.auto-config": "no",
		"connection.autoconnect": "yes",
		"connection.timestamp": "42",
		"ipv6.method": method ?? "auto",
	};
	const commands: string[][] = [];
	spyOn(runner, "run").mockImplementation(async (binary, args) => {
		const line = args.join(" ");
		if (binary === "mmcli" && line === "-K -i 0")
			return `sim.properties.iccid : ${sim}`;
		if (binary === "mmcli" && line === "-K -m 0")
			return `modem.generic.model : Fixture
modem.generic.state : enabled
modem.generic.device-identifier : ${device}
modem.generic.sim : /org/freedesktop/ModemManager1/SIM/0
modem.generic.ports.length : 1
modem.generic.ports.value[1] : wwan0 (net)`;
		if (binary === "nmcli") {
			if (line === "--terse --fields uuid,type,state connection show")
				return method === undefined ? "" : `${uuid}:gsm:`;
			if (
				args[0] === "--terse" &&
				args.includes("--get-values") &&
				args.slice(-3).join(" ") === `connection show ${uuid}`
			) {
				const fields = args[args.indexOf("--get-values") + 1]?.split(",");
				if (fields?.every((key) => Object.hasOwn(profile, key)))
					return `${fields.map((key) => profile[key]).join("\n")}\n`;
			}
		}
		// Registration catches runner errors. Record every non-read before replying.
		commands.push([binary, ...args]);
		if (binary === "nmcli" && args[0] === "connection" && args[1] === "add")
			return `Connection 'gsm' (${uuid}) successfully added.`;
		throw new Error("Unexpected registration command");
	});
	return async () => {
		removeModem(0);
		resetGsmConnections();
		await registerModemSafe(0);
		expect(getModem(0)?.config?.conn).toBe(uuid);
		return commands.splice(0);
	};
}

test("new GSM profile requests automatic IPv6 without overriding IPv4 or reactivating", async () => {
	const register = registration();
	expect(await register()).toEqual([
		[
			"nmcli",
			"connection",
			"add",
			"type",
			"gsm",
			"ifname",
			"",
			"autoconnect",
			"yes",
			"connection.autoconnect-retries",
			"2",
			"ipv6.method",
			"auto",
			"gsm.device-id",
			device,
			"gsm.sim-id",
			sim,
			"gsm.apn",
			"internet",
			"gsm.username",
			"",
			"gsm.password",
			"",
			"gsm.password-flags",
			"4",
			"gsm.home-only",
			"no",
			"gsm.network-id",
			"",
			"gsm.auto-config",
			"no",
		],
	]);
});

test.each(["ignore", "disabled", "manual", "auto"])(
	"registration reuses an unmarked %s profile without any write on either pass",
	async (method) => {
		const register = registration(method);
		expect(await register()).toEqual([]);
		expect(await register()).toEqual([]);
		expect(getModem(0)?.config?.apn).toBe("saved");
		expect(getModem(0)?.config?.roaming).toBe(false);
	},
);

test.each([
	["ethernet", "eth0"],
	["wifi", "wlan0"],
] as const)(
	"ranked updates prefer healthy unmetered %s to faster cellular IPv6 and retain fallback",
	(kind, ifname) => {
		const candidates = discoverCandidates(
			["wwan0", ifname],
			`wwan0:gsm:connected:no\n${ifname}:${kind}:connected:no`,
			[],
			[],
		);
		const select = (blocked: boolean) =>
			rankTransports(
				candidates.map((candidate) => {
					const modem = candidate.ifname === "wwan0";
					return {
						candidate,
						family: modem ? 6 : 4,
						hosts: [
							{
								host: "updates.example",
								state: !modem && blocked ? "blocked" : "clear",
								latencyMs: modem ? 1 : 100,
							},
						],
					};
				}),
			);
		const primary = select(false);
		expect(primary.status === "selected" && primary.selected.candidate).toEqual(
			{
				ifname,
				kind,
				metered: false,
			},
		);
		const fallback = select(true);
		expect(fallback.status === "selected" && fallback.selected).toMatchObject({
			candidate: { ifname: "wwan0", kind: "cellular", metered: true },
			family: 6,
		});
	},
);
