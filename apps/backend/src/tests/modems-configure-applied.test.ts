import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { modemConfigOutputSchema } from "@ceraui/rpc/schemas";
import { call } from "@orpc/server";

import {
	getMockState,
	initMockService,
	stopMockService,
} from "../mocks/mock-service.ts";
import {
	refreshModemIdPaths,
	resetModemWireProducer,
} from "../modules/modems/modem-wire-producer.ts";
import { getModemIds, removeModem } from "../modules/modems/modems-state.ts";
import { setModemsState } from "../modules/modems/state/modems-state-cache.ts";
import { resetUsagePolicyState } from "../modules/modems/usage-policy.ts";
import { configureModemProcedure } from "../rpc/procedures/modems.procedure.ts";
import type { AppWebSocket, RPCContext } from "../rpc/types.ts";

function makeContext(): RPCContext {
	const ws = {
		send: () => {},
		data: { isAuthenticated: true, lastActive: Date.now() },
	} as unknown as AppWebSocket;
	return {
		ws,
		isAuthenticated: () => true,
		authenticate: () => {},
		deauthenticate: () => {},
		markActive: () => {},
		getLastActive: () => 0,
		setSenderId: () => {},
		getSenderId: () => undefined,
		clearSenderId: () => {},
	};
}

describe("modems.configure — applied echo", () => {
	let priorMockMode: string | undefined;

	beforeAll(async () => {
		priorMockMode = process.env.MOCK_MODE;
		process.env.MOCK_MODE = "true";
		initMockService("multi-modem-wifi");
		// A modem config write now takes the per-device mutation lease, which is
		// keyed on the ID_PATH-derived stable key — so the scenario's id-path map
		// has to be in the cache, exactly as the discovery loop puts it there on a
		// real device.
		await refreshModemIdPaths();
	});

	afterAll(() => {
		stopMockService();
		// configureModemProcedure mutates any pre-registered modem in the shared
		// modemsState singleton; clear it so a mutated config doesn't leak.
		for (const id of getModemIds()) {
			removeModem(id);
		}
		setModemsState({});
		resetModemWireProducer();
		if (priorMockMode === undefined) {
			delete process.env.MOCK_MODE;
		} else {
			process.env.MOCK_MODE = priorMockMode;
		}
	});

	test("echoes the persisted post-normalisation config in `applied`", async () => {
		const result = await call(
			configureModemProcedure,
			{
				device: "0",
				network_type: "4g",
				roaming: true,
				network: "310260",
				autoconfig: false,
				apn: "internet",
				username: "user",
				password: "secret",
			},
			{ context: makeContext() },
		);

		const parsed = modemConfigOutputSchema.safeParse(result);
		expect(parsed.success).toBe(true);
		expect(result.success).toBe(true);
		expect(result.applied).toEqual({
			device: "0",
			network_type: "4g",
			roaming: true,
			network: "310260",
			autoconfig: false,
			apn: "internet",
			username: "user",
			password: "secret",
		});
	});

	test("normalises absent optionals in `applied` (roaming/network/autoconfig default)", async () => {
		const result = await call(
			configureModemProcedure,
			{
				device: "1",
				network_type: "5g",
				autoconfig: true,
				apn: "",
				username: "",
				password: "",
			},
			{ context: makeContext() },
		);

		expect(result.success).toBe(true);
		expect(result.applied).toEqual({
			device: "1",
			network_type: "5g",
			roaming: false,
			network: "",
			autoconfig: true,
			apn: "",
			username: "",
			password: "",
		});
	});

	// The dialog tells the operator that this refusal left them stored.
	test("a refused usage policy leaves the connection settings stored", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ceraui-usage-refused-"));
		const priorPath = process.env.CERALIVE_MODEM_USAGE_POLICY_PATH;
		// A file where the policy's directory belongs, so the real write fails.
		await writeFile(join(dir, "blocked"), "");
		process.env.CERALIVE_MODEM_USAGE_POLICY_PATH = join(
			dir,
			"blocked",
			"policy.json",
		);
		resetUsagePolicyState();
		try {
			const result = await call(
				configureModemProcedure,
				{
					device: "0",
					network_type: "4g",
					autoconfig: false,
					apn: "stored.before.the.refusal",
					username: "",
					password: "",
					data_usage_threshold_bytes: 20,
				},
				{ context: makeContext() },
			);

			expect(result).toEqual({
				success: false,
				error: "usage_policy_write_failed",
			});
			expect(getMockState().modemConfigs.get("0")?.apn).toBe(
				"stored.before.the.refusal",
			);
		} finally {
			if (priorPath === undefined) {
				delete process.env.CERALIVE_MODEM_USAGE_POLICY_PATH;
			} else {
				process.env.CERALIVE_MODEM_USAGE_POLICY_PATH = priorPath;
			}
			resetUsagePolicyState();
			await rm(dir, { recursive: true, force: true });
		}
	});
});
