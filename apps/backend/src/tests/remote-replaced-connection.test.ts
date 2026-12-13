import { expect, spyOn, test } from "bun:test";
import * as dns from "../modules/network/dns.ts";
import * as gateways from "../modules/network/gateways.ts";
import {
	getRemoteWebSocket,
	setRemoteConfig,
} from "../modules/remote/remote.ts";
import * as deviceDetection from "../modules/system/device-detection.ts";
import { usePrivacyConfig } from "./helpers/remote-privacy-config.ts";
import {
	connectRemote,
	useRemotePrivacySocket,
} from "./helpers/remote-privacy-socket.ts";
import { StubRemoteSocket } from "./helpers/status-client.ts";

usePrivacyConfig();
useRemotePrivacySocket();

type DnsAnswer = Awaited<ReturnType<typeof dns.dnsCacheResolve>>;
const LOOPBACK: DnsAnswer = { addrs: ["127.0.0.1"], fromCache: false };

/** The live connection; replacing it terminates it, and the test delivers its close. */
async function connectReplaceable(): Promise<StubRemoteSocket> {
	return Object.assign(await connectRemote(), { terminate() {} });
}

function current(): StubRemoteSocket {
	const socket = getRemoteWebSocket();
	if (!(socket instanceof StubRemoteSocket)) throw new Error("missing remote");
	return socket;
}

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
