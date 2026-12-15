import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConfig } from "../modules/config.ts";
import * as dns from "../modules/network/dns.ts";
import * as gateways from "../modules/network/gateways.ts";
import {
	getRemoteWebSocket,
	setRemoteConfig,
} from "../modules/remote/remote.ts";
import {
	buildRelaysMsg,
	updateCachedRelays,
} from "../modules/remote/remote-relays.ts";
import { configPatchOp } from "../modules/remote-control/self-fencing-config.ts";
import * as deviceDetection from "../modules/system/device-detection.ts";
import { addClient, removeClient } from "../rpc/events.ts";
import { usePrivacyConfig } from "./helpers/remote-privacy-config.ts";
import {
	connectRemote,
	useRemotePrivacySocket,
} from "./helpers/remote-privacy-socket.ts";
import { StubRemoteSocket, statusClient } from "./helpers/status-client.ts";

usePrivacyConfig();
useRemotePrivacySocket();

type DnsAnswer = Awaited<ReturnType<typeof dns.dnsCacheResolve>>;
const LOOPBACK: DnsAnswer = { addrs: ["127.0.0.1"], fromCache: false };
const catalog = {
	servers: {
		previous: {
			type: "srtla",
			name: "Previous relay",
			addr: "192.0.2.8",
			port: 5000,
		},
	},
	accounts: {},
} as const;

/** The live connection; replacing it terminates it, and the test delivers its close. */
async function connectReplaceable(): Promise<StubRemoteSocket> {
	return Object.assign(await connectRemote(), { terminate() {} });
}

function current(): StubRemoteSocket {
	const socket = getRemoteWebSocket();
	if (!(socket instanceof StubRemoteSocket)) throw new Error("missing remote");
	return socket;
}

for (const change of [
	{ remote_key: "replacement" },
	{ provider: "belabox" },
	{ custom_provider: { name: "New endpoint", host: "new.example" } },
] as const) {
	test(`a ${Object.keys(change)[0]} change retires the catalog before the replacement connects`, async () => {
		const cwd = process.cwd();
		const scratch = mkdtempSync(join(tmpdir(), "remote-catalog-"));
		process.chdir(scratch);
		try {
			const config = getConfig();
			config.remote_provider = "custom";
			const customProvider = { name: "Old endpoint", host: "old.example" };
			config.custom_provider = customProvider;
			const key = config.remote_key;
			if (key === undefined) throw new Error("Missing remote key fixture");
			const retired = await connectReplaceable();
			await updateCachedRelays(catalog);
			const persisted = join(scratch, "relays_cache.json");
			expect(existsSync(persisted)).toBe(true);

			const lookup = Promise.withResolvers<DnsAnswer>();
			spyOn(dns, "dnsCacheResolve").mockReturnValueOnce(lookup.promise);
			const replacing = setRemoteConfig({
				remote_key: key,
				provider: "custom",
				custom_provider: customProvider,
				...change,
			});
			try {
				retired.emit(
					"message",
					Buffer.from(JSON.stringify({ remote: { relays: catalog } })),
				);
				expect(buildRelaysMsg()).toEqual({ servers: {}, accounts: {} });
				expect(existsSync(persisted)).toBe(false);
			} finally {
				lookup.resolve(LOOPBACK);
				await replacing;
			}
		} finally {
			await updateCachedRelays(undefined);
			process.chdir(cwd);
			rmSync(scratch, { recursive: true, force: true });
		}
	});
}

test("reconnecting the same provider and credential retains its last catalog during an outage", async () => {
	const cwd = process.cwd();
	const scratch = mkdtempSync(join(tmpdir(), "remote-catalog-"));
	process.chdir(scratch);
	try {
		const config = getConfig();
		config.remote_provider = "ceralive";
		const key = config.remote_key;
		if (key === undefined) throw new Error("Missing remote key fixture");
		await connectReplaceable();
		await updateCachedRelays(catalog);
		const persisted = Bun.file("relays_cache.json");
		const before = await persisted.text();
		spyOn(dns, "dnsCacheResolve").mockImplementationOnce(async () => {
			throw new Error("Fixture DNS outage");
		});

		await reconnectsQueuedBy(() => setRemoteConfig({ remote_key: key }));

		expect(buildRelaysMsg().servers.previous?.name).toBe("Previous relay");
		expect(await persisted.text()).toBe(before);
	} finally {
		await updateCachedRelays(undefined);
		process.chdir(cwd);
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("a provisional key and its rollback each retire the previous relay catalog", async () => {
	const cwd = process.cwd();
	const directory = mkdtempSync(join(tmpdir(), "remote-catalog-"));
	process.chdir(directory);
	const frames: string[] = [];
	const client = statusClient((frame) => frames.push(frame));
	addClient(client);
	try {
		const previousSocket = await connectReplaceable();
		await updateCachedRelays(catalog);
		const path = join(directory, "relays_cache.json");
		const rotation = configPatchOp("device.remoteKeyChange");
		const snapshot = await rotation.snapshot(undefined);

		await rotation.apply({ remote_key: "provisional" });
		previousSocket.emit(
			"message",
			Buffer.from(JSON.stringify({ remote: { relays: catalog } })),
		);
		expect(buildRelaysMsg().servers).toEqual({});
		expect(existsSync(path)).toBe(false);
		expect(frames.map((frame) => JSON.parse(frame))).toContainEqual(
			expect.objectContaining({ relays: { servers: {}, accounts: {} } }),
		);

		frames.length = 0;
		const provisionalSocket = await connectReplaceable();
		await updateCachedRelays(catalog);
		await rotation.revert(snapshot);
		provisionalSocket.emit(
			"message",
			Buffer.from(JSON.stringify({ remote: { relays: catalog } })),
		);
		expect(buildRelaysMsg().servers).toEqual({});
		expect(existsSync(path)).toBe(false);
		expect(frames.map((frame) => JSON.parse(frame))).toContainEqual(
			expect.objectContaining({ relays: { servers: {}, accounts: {} } }),
		);
	} finally {
		removeClient(client);
		await updateCachedRelays(undefined);
		process.chdir(cwd);
		rmSync(directory, { recursive: true, force: true });
	}
});

/** Reconnects `deliver` queued (each re-elects the gateway first), cancelled so none outlives the test. */
async function reconnectsQueuedBy(
	deliver: () => void | Promise<void>,
): Promise<number> {
	const timers = spyOn(globalThis, "setTimeout");
	const election = spyOn(gateways, "queueUpdateGw").mockReturnValue(undefined);
	try {
		await deliver();
		return election.mock.calls.length;
	} finally {
		for (const result of timers.mock.results)
			if (result.type === "return") clearTimeout(result.value);
		timers.mockRestore();
		election.mockRestore();
	}
}

test("a late close from the replaced connection leaves its replacement connected", async () => {
	const replaced = await connectReplaceable();
	await setRemoteConfig({ remote_key: "key-2" });
	const replacement = current();
	expect(replacement).not.toBe(replaced);

	const reconnects = await reconnectsQueuedBy(() => {
		replaced.emit("close");
	});

	expect(reconnects).toBe(0);
	expect(current()).toBe(replacement);
});

test("a close from the replaced connection while its replacement awaits DNS queues no second reconnect", async () => {
	const replaced = await connectReplaceable();
	const lookup = Promise.withResolvers<DnsAnswer>();
	spyOn(dns, "dnsCacheResolve").mockReturnValueOnce(lookup.promise);
	const replacing = setRemoteConfig({ remote_key: "key-2" });

	const reconnects = await reconnectsQueuedBy(() => {
		replaced.emit("close");
	});
	lookup.resolve(LOOPBACK);
	await replacing;

	expect(reconnects).toBe(0);
	expect(current()).not.toBe(replaced);
});

test("a late message from the replaced connection is not handled as its replacement's", async () => {
	const replaced = await connectReplaceable();
	await setRemoteConfig({ remote_key: "key-2" });
	const replacement = current();

	replaced.emit("message", Buffer.from('{"remote":{"auth/encoder":true}}'));

	expect(replacement.sent).toEqual([]);
});

test("an open the replaced connection finishes after its replacement sends no credential", async () => {
	const replaced = await connectReplaceable();
	const probe = Promise.withResolvers<boolean>();
	spyOn(deviceDetection, "isRealDevice").mockReturnValueOnce(probe.promise);
	spyOn(dns, "dnsCacheValidate").mockResolvedValue(undefined);
	replaced.emit("open");
	await setRemoteConfig({ remote_key: "key-2" });

	probe.resolve(false);
	// The open handler awaited the probe first, so it resumes before this does.
	await probe.promise;

	expect(replaced.sent).toEqual([]);
});

type Lookup = ReturnType<typeof Promise.withResolvers<DnsAnswer>>;
const settlements: [string, (lookup: Lookup) => void][] = [
	["resolves", (lookup) => lookup.resolve(LOOPBACK)],
	["fails", (lookup) => lookup.reject(new Error("lookup timed out"))],
];

for (const [outcome, settle] of settlements)
	test(`a superseded reconnect whose DNS lookup ${outcome} last leaves the newer connection alone`, async () => {
		const older = Promise.withResolvers<DnsAnswer>();
		const newer = Promise.withResolvers<DnsAnswer>();
		spyOn(dns, "dnsCacheResolve")
			.mockReturnValueOnce(older.promise)
			.mockReturnValueOnce(newer.promise);
		const superseded = setRemoteConfig({ remote_key: "key-2" });
		const latest = setRemoteConfig({ remote_key: "key-3" });
		newer.resolve(LOOPBACK);
		await latest;
		const connection = current();

		const reconnects = await reconnectsQueuedBy(async () => {
			settle(older);
			await superseded;
		});

		expect(reconnects).toBe(0);
		expect(current()).toBe(connection);
	});
