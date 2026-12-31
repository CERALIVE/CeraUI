import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROVIDER_CATALOG_SHA256 } from "../modules/modems/provider-catalog-digest.ts";
import * as storage from "../modules/system/update-orchestrator/stored-state-file.ts";
import * as json from "../modules/system/update-orchestrator/strict-authority-json.ts";

const installed = "/usr/share/ceralive/carriers/v1.json";
const catalog = await readFile(
	new URL("../../../../deployment/carriers/v1.json", import.meta.url),
);
const published = { kind: "example", apn: "web", plan: "unspecified" };

test("only explicit Help reads the catalog, without blocking control or changing live activation", async () => {
	// Install the I/O probe before importing the reader or the router. A read
	// during startup must fail even if the caller discards the result.
	const read = storage.readStoredStateBytes;
	const reads: number[] = [];
	const release = Promise.withResolvers<void>();
	let hold = false;
	spyOn(storage, "readStoredStateBytes").mockImplementation(
		async (path, limit) => {
			if (path !== installed) return read(path, limit);
			reads.push(limit);
			if (hold) await release.promise;
			return catalog;
		},
	);
	const parse = spyOn(json, "parseAuthorityJson");
	const text = catalog.toString();
	const parses = () => parse.mock.calls.filter(([raw]) => raw === text).length;
	const provider = await import("../modules/modems/provider-apn.ts");
	// Another test file may have already imported the singleton. Bind a
	// cold instance of the same reader to this test's observed file boundary.
	const reader = provider.createProviderApnReader(
		PROVIDER_CATALOG_SHA256,
		storage.readStoredStateBytes,
	);
	const both = Promise.withResolvers<void>();
	let requests = 0;
	const load = spyOn(provider, "loadProviderApnCatalog").mockImplementation(
		() => {
			if (++requests === 2) both.resolve();
			return reader();
		},
	);
	const untouched = () => {
		expect(load).not.toHaveBeenCalled();
		expect(reads).toEqual([]);
		expect(parses()).toBe(0);
	};
	const { apnHelpDevice, createdProfile } = await import(
		"./helpers/apn-help-device.ts"
	);
	const { discoverModems, runModemStatusPoll } = await import(
		"../modules/modems/modem-update-loop.ts"
	);
	const { getModem } = await import("../modules/modems/modems-state.ts");
	const { evidenceHarness } = await import(
		"./helpers/stream-engine-evidence.ts"
	);
	const lifecycle = await import(
		"../modules/streaming/stream-lifecycle-status.ts"
	);
	const streaming = await import("../modules/streaming/streaming.ts");
	using device = apnHelpDevice();
	using _previous = lifecycle.preserveStreamLifecycleForTest();
	const engine = evidenceHarness();
	try {
		await device.init();
		untouched();
		await discoverModems();
		expect(getModem(0)?.config).toMatchObject({
			conn: createdProfile,
			apn: "saved.example",
			username: "saved-user",
			password: "saved-password",
		});
		expect(getModem(0)?.apnCopy?.uuid).toBe(createdProfile);
		expect(
			device.commands.filter((cmd) => cmd.startsWith("nmcli connection add ")),
		).toHaveLength(1);
		untouched();
		await runModemStatusPoll();
		expect(device.activations).toEqual([createdProfile]);
		untouched();

		expect(await engine.start()).toMatchObject({ result: "started" });
		lifecycle.seedStreamLifecycleState("streaming");
		spyOn(streaming, "getIsStreaming").mockImplementation(
			() => engine.view().live,
		);
		expect(streaming.getIsStreaming()).toBe(true);
		engine.status(0, true);
		await runModemStatusPoll();
		untouched();

		// Ordinary open loads these three controls. The mounted dialog test
		// separately observes its actual request list before the first click.
		for (const method of ["getUsbModeOptions", "getBands", "getFccUnlock"])
			await device.rpc(method, { device: "0" });
		const roster = await device.rpc("getAll", {});
		expect(roster).toMatchObject({ 0: { config: { apn_copied: true } } });
		untouched();
		const status = await import("../modules/modems/modem-status.ts");
		const broadcast = spyOn(status, "broadcastModems");
		const before = structuredClone(getModem(0));
		device.commands.length = 0;
		hold = true;
		const help = () => device.rpc("getApnHelp", { device: 0 });
		const replies = [help(), help()];
		try {
			await Promise.race([both.promise, ...replies]);
			expect(load).toHaveBeenCalledTimes(2);
			expect(reads).toEqual([128 * 1024]);
			expect(parses()).toBe(0);
			for (let i = 0; i < 3; i++)
				expect(await device.rpc("getAll", {})).toEqual(roster);
			expect(device.commands).toEqual([]);
		} finally {
			release.resolve();
		}
		expect(await Promise.all(replies)).toEqual([published, published]);
		expect(await help()).toEqual(published);
		expect(reads).toHaveLength(1);
		expect(parses()).toBe(1);
		expect([...device.commands].sort()).toEqual([
			"mmcli -K -i 7",
			"mmcli -K -i 7",
			"mmcli -K -i 7",
			"mmcli -K -m 0",
			"mmcli -K -m 0",
			"mmcli -K -m 0",
		]);
		expect(getModem(0)).toEqual(before);
		expect(broadcast).not.toHaveBeenCalled();
		expect(engine.view()).toMatchObject({ engine: "streaming", live: true });
		expect(lifecycle.getStreamLifecycleState()).toBe("streaming");
		// A fresh activation intent must not be hidden by the cooldown.
		device.advanceClock();
		await runModemStatusPoll();
		expect(device.activations).toEqual([createdProfile]);
		expect(load).toHaveBeenCalledTimes(3);
		expect(reads).toHaveLength(1);
		expect(parses()).toBe(1);
	} finally {
		engine.dispose();
	}
});

test("a corrupt or mismatched cold catalog never reaches the modem or poisons a later Help", async () => {
	const { apnHelpDevice, createdProfile } = await import(
		"./helpers/apn-help-device.ts"
	);
	const { discoverModems, runModemStatusPoll } = await import(
		"../modules/modems/modem-update-loop.ts"
	);
	const provider = await import("../modules/modems/provider-apn.ts");
	using device = apnHelpDevice();
	await device.init();
	await discoverModems();
	device.commands.length = 0;
	const help = () => device.rpc("getApnHelp", { device: 0 });
	const broken = Buffer.from('{"version":1,"entries":');
	const load = spyOn(provider, "loadProviderApnCatalog");
	load.mockImplementation(
		provider.createProviderApnReader(
			createHash("sha256").update(broken).digest("hex"),
			async () => broken,
		),
	);
	expect(await help()).toEqual({ kind: "unavailable" });
	// Valid JSON, identical examples, wrong bytes for this build.
	let data: Buffer = Buffer.concat([catalog, Buffer.from("\n")]);
	load.mockImplementation(
		provider.createProviderApnReader(PROVIDER_CATALOG_SHA256, async () => data),
	);
	expect(await help()).toEqual({ kind: "unavailable" });
	expect(device.commands).toEqual([]);
	data = catalog;
	expect(await help()).toEqual(published);
	// Help neither dispatches nor consumes a still-pending first activation.
	expect(device.activations).toEqual([]);
	await runModemStatusPoll();
	expect(device.activations).toEqual([createdProfile]);
});

test("a later modem can reuse the ID and read its own usage policy", async () => {
	const { apnHelpDevice } = await import("./helpers/apn-help-device.ts");
	const { discoverModems, runModemStatusPoll } = await import(
		"../modules/modems/modem-update-loop.ts"
	);
	const { radioNeedsReset } = await import(
		"../modules/modems/radio-health-runtime.ts"
	);
	const policy = await import("../modules/modems/usage-policy.ts");
	const original = process.env.CERALIVE_MODEM_USAGE_POLICY_PATH;
	const dir = await mkdtemp(join(tmpdir(), "apn-policy-"));
	const other = join(dir, "other.json");
	const key = "modem:0";
	try {
		process.env.CERALIVE_MODEM_USAGE_POLICY_PATH = other;
		policy.resetUsagePolicyState();
		expect((await policy.writeUsagePolicy(key, { cycleDay: 7 })).ok).toBe(true);
		process.env.CERALIVE_MODEM_USAGE_POLICY_PATH = join(dir, "device.json");
		{
			using device = apnHelpDevice();
			await device.init();
			expect(policy.getCachedUsagePolicy(key)).toBeUndefined();
			await discoverModems();
			await runModemStatusPoll();
		}
		expect(radioNeedsReset("0", {})).toBe(false);
		process.env.CERALIVE_MODEM_USAGE_POLICY_PATH = other;
		await policy.refreshUsagePolicies();
		expect(policy.getCachedUsagePolicy(key)).toEqual({ cycleDay: 7 });
	} finally {
		policy.resetUsagePolicyState();
		if (original === undefined)
			delete process.env.CERALIVE_MODEM_USAGE_POLICY_PATH;
		else process.env.CERALIVE_MODEM_USAGE_POLICY_PATH = original;
		await rm(dir, { recursive: true, force: true });
	}
});
