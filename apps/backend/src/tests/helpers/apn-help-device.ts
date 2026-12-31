import { mock, spyOn } from "bun:test";
import assert from "node:assert/strict";
import * as exec from "../../helpers/exec.ts";
import { clearRecentLogLines } from "../../helpers/logger.ts";
import * as mockService from "../../mocks/mock-service.ts";
import * as mocks from "../../mocks/providers/modems.ts";
import { resetBandCapabilityCache } from "../../modules/modems/band-capability.ts";
import {
	resetFccUnlockDeps,
	setFccUnlockDeps,
} from "../../modules/modems/fcc-unlock.ts";
import { resetGsmAutoconfigProbe } from "../../modules/modems/gsm-autoconfig.ts";
import { resetGsmConnections } from "../../modules/modems/gsm-connections.ts";
import { mmcliBinary } from "../../modules/modems/mmcli.ts";
import { setModemReadyActivationDepsForTest } from "../../modules/modems/modem-ready-activation.ts";
import {
	initModemUpdateLoop,
	stopModemUpdateLoop,
} from "../../modules/modems/modem-update-loop.ts";
import {
	resetModemWireProducer,
	setModemIdPathReader,
} from "../../modules/modems/modem-wire-producer.ts";
import { getModemIds, removeModem } from "../../modules/modems/modems-state.ts";
import { resetRadioHealthForTest } from "../../modules/modems/radio-health-runtime.ts";
import { resetRoamingAdvisoryState } from "../../modules/modems/roaming-advisory.ts";
import { setModemsState } from "../../modules/modems/state/modems-state-cache.ts";
import { resetUsagePolicyState } from "../../modules/modems/usage-policy.ts";
import * as detection from "../../modules/system/device-detection.ts";
import { handleORPCMessage } from "../../rpc/adapter.ts";
import { statusClient } from "./status-client.ts";

const donor = "00000000-0000-4000-8000-000000000001";
export const createdProfile = "00000000-0000-4000-8000-000000000002";
const saved: Readonly<Record<string, string>> = {
	"gsm.device-id": "other-modem",
	"gsm.sim-id": "other-card",
	"gsm.sim-operator-id": "26221",
	"gsm.auto-config": "no",
	"gsm.apn": "saved.example",
	"gsm.username": "saved-user",
	"gsm.password": "saved-password",
	"gsm.password-flags": "0",
	"gsm.home-only": "yes",
	"gsm.network-id": "",
};

// The real runner, registration, profile selection and RPCs see only synthetic
// command replies. Help's published example differs from the saved profile.
function reply(binary: string, args: readonly string[]) {
	if (binary === mmcliBinary) {
		switch (args.join(" ")) {
			case "-K -L":
				return "modem-list.length : 1\nmodem-list.value[1] : /org/freedesktop/ModemManager1/Modem/0";
			case "-K -m 0":
				return `modem.generic.model : Synthetic
modem.generic.state : registered
modem.generic.device-identifier : device-a
modem.generic.sim : /org/freedesktop/ModemManager1/SIM/7
modem.generic.ports.length : 1
modem.generic.ports.value[1] : wwan0 (net)
modem.generic.unlock-required : none`;
			case "-K -i 7":
				return "sim.properties.iccid : card-a\nsim.properties.operator-code : 26221";
		}
	}
	if (binary === "nmcli") {
		if (args.includes("uuid,type,state")) return `${donor}:gsm:\n`;
		if (args.includes("--get-values") && args.at(-1) === donor) {
			const fields = args[args.indexOf("--get-values") + 1]?.split(",");
			return `${fields?.map((name) => saved[name]).join("\n")}\n`;
		}
		if (args[0] === "connection" && args[1] === "add")
			return `Connection 'gsm' (${createdProfile}) successfully added.`;
	}
	throw new Error(`Unexpected ${binary} command`);
}

function resetDeviceState() {
	// Publish removal before unsubscribing. An empty roster alone leaves the
	// previous radio sample and the lazily opened policy store alive.
	for (const modem of getModemIds()) removeModem(modem);
	setModemsState({});
	stopModemUpdateLoop();
	setModemReadyActivationDepsForTest(null);
	resetFccUnlockDeps();
	resetModemWireProducer();
	resetGsmConnections();
	resetGsmAutoconfigProbe();
	resetBandCapabilityCache();
	resetRoamingAdvisoryState();
	resetRadioHealthForTest();
	resetUsagePolicyState();
	clearRecentLogLines();
}

export function apnHelpDevice() {
	resetDeviceState();
	const idle = () => undefined;
	const commands: string[] = [];
	const activations: string[] = [];
	let now = 0;
	let id = 0;
	const frames = new Map<number, unknown>();
	const socket = statusClient((text) => {
		const frame: unknown = JSON.parse(text);
		assert(
			frame &&
				typeof frame === "object" &&
				"id" in frame &&
				typeof frame.id === "number",
		);
		assert(!frames.has(frame.id), "Duplicate RPC reply");
		frames.set(frame.id, frame);
	});

	spyOn(mockService, "shouldUseMocks").mockReturnValue(false);
	spyOn(mocks, "shouldMockModems").mockReturnValue(false);
	spyOn(detection, "isRealDevice").mockResolvedValue(false);
	spyOn(exec, "execFileP").mockImplementation(async (binary, args = []) => {
		commands.push([binary, ...args].join(" "));
		return { stdout: reply(binary, args), stderr: "" };
	});
	setFccUnlockDeps({ loadPolicy: async () => ({}) });
	setModemIdPathReader(async () => new Map([["wwan0", "platform-usb-1:2"]]));
	setModemReadyActivationDepsForTest({
		now: () => now,
		resolveDevice: async () => "cdc-wdm0",
		readDevice: async () => ["30"],
		readAutoconnect: async () => "yes",
		connect: async (uuid) => {
			activations.push(uuid);
			return true;
		},
	});
	return {
		commands,
		activations,
		advanceClock() {
			now += 600_000;
		},
		init: () =>
			initModemUpdateLoop({
				monitor: { on: idle, off: idle, start: idle, stop: idle },
				autoDiscover: false,
				autoUnlock: false,
				startPoll: false,
			}),
		async rpc(method: string, input: unknown) {
			const request = ++id;
			await handleORPCMessage(socket, {
				id: request,
				path: ["modems", method],
				input,
			});
			const frame = frames.get(request);
			frames.delete(request);
			assert(
				frame && typeof frame === "object" && "result" in frame,
				`${method} failed`,
			);
			return frame.result;
		},
		[Symbol.dispose]() {
			resetDeviceState();
			mock.restore();
		},
	};
}
