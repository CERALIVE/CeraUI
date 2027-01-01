import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
	SpawnAbortError,
	SpawnTimeoutError,
} from "../helpers/bounded-spawn.ts";
import * as exec from "../helpers/exec.ts";
import { clearRecentLogLines, getRecentLogLines } from "../helpers/logger.ts";
import { run } from "../helpers/run.ts";
import * as wifi from "../mocks/providers/wifi.ts";
import {
	nmConnAdd,
	nmConnGetFields,
	nmConnSetFields,
} from "../modules/network/network-manager.ts";

const uuid = "00000000-0000-4000-8000-000000000050";
const login = {
	"gsm.username": "PrivateUser_one: u",
	"gsm.password": "PrivateValue_two=; p",
};
const echo = Object.values(login).join("\n");

beforeEach(() => {
	clearRecentLogLines();
	spyOn(wifi, "shouldMockWifi").mockReturnValue(false);
});
afterEach(() => {
	mock.restore();
	clearRecentLogLines();
});

function checkDiagnostics(operation: string) {
	const log = getRecentLogLines().join("\n");
	expect(log).toContain(operation);
	expect(log).not.toContain("PrivateUser_one");
	expect(log).not.toContain("PrivateValue_two");
}

test("real add, read and edit diagnostics hide both fields without changing the child values", async () => {
	const child = spyOn(exec, "execFileP")
		.mockResolvedValueOnce({
			stdout: `Connection 'gsm' (${uuid}) successfully added.`,
			stderr: "",
		})
		.mockResolvedValueOnce({ stdout: `${echo}\n`, stderr: "" })
		.mockResolvedValue({ stdout: "", stderr: "" });
	const created = await nmConnAdd({
		type: "gsm",
		ifname: "",
		autoconnect: "yes",
		"connection.autoconnect-retries": 2,
		"ipv6.method": "ignore",
		"gsm.device-id": "device",
		"gsm.sim-id": "card",
		"gsm.apn": "manual",
		"gsm.auto-config": "no",
		"gsm.home-only": "yes",
		"gsm.network-id": "",
		"gsm.password-flags": "0",
		...login,
	});
	expect(created).toBe(uuid);
	expect(child.mock.calls[0]?.[1]?.slice(-4)).toEqual(
		Object.entries(login).flat(),
	);
	expect(await nmConnGetFields(uuid, ["gsm.username", "gsm.password"])).toEqual(
		Object.values(login),
	);
	expect(await nmConnSetFields(uuid, login)).toBe(true);
	expect(child.mock.calls[2]?.[1]).toEqual([
		"con",
		"modify",
		uuid,
		...Object.entries(login).flat(),
	]);
	await run("nmcli", [
		"con",
		"modify",
		uuid,
		...Object.entries(login).map(([key, value]) => `${key}=${value}`),
	]);
	checkDiagnostics("run: nmcli connection add");
});

for (const failure of [
	new SpawnTimeoutError(echo, echo, echo),
	new SpawnAbortError(echo, echo, echo),
	Object.assign(new Error(echo), { code: 17, stdout: echo, stderr: echo }),
]) {
	test(`${failure.constructor.name} leaves read and edit failures visible without credential echoes`, async () => {
		spyOn(exec, "execFileP").mockRejectedValue(failure);
		expect(
			await nmConnGetFields(uuid, ["gsm.username", "gsm.password"]),
		).toBeUndefined();
		checkDiagnostics("nmConnGetFields: profile read failed");
		clearRecentLogLines();
		expect(await nmConnSetFields(uuid, login)).toBe(false);
		checkDiagnostics("nmConnSetFields: connection update failed");
	});
}
