import { expect, spyOn, test } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as configLoader from "../helpers/config-loader.ts";
import { dnsCacheSchema } from "../helpers/config-schemas.ts";
import * as textFiles from "../helpers/text-files.ts";
import type * as dns from "../modules/network/dns.ts";
import {
	dnsNotFound,
	installFakeResolvers,
	queriesFor,
	settleAll,
} from "./helpers/dns-resolver-fixture.ts";

const HOST = "rollback-relay.test.invalid";
const OLD_ADDRESS = "192.0.2.1";
const LEGACY_IPV6 = "2001:db8::1";
const NEW_ADDRESS = "203.0.113.9";
const ROLLBACK_ADDRESS = "198.51.100.10";
const loadCacheFile = configLoader.loadCacheFile;
const writeTextFileAtomic = textFiles.writeTextFileAtomic;

async function reloadDns(path: string): Promise<typeof dns> {
	const load = spyOn(configLoader, "loadCacheFile").mockImplementation(
		(_file, schema, defaults) => loadCacheFile(path, schema, defaults),
	);
	try {
		return await import(`../modules/network/dns.ts?${crypto.randomUUID()}`);
	} finally {
		load.mockRestore();
	}
}

function resolveA(instance: typeof dns, address: string | undefined) {
	const hub = installFakeResolvers(instance.setDnsResolverFactoryForTest);
	const pending = instance.dnsCacheResolve(HOST, "a");
	settleAll(queriesFor(hub, "wellknown.belabox.net"), null, ["127.1.33.7"]);
	settleAll(
		queriesFor(hub, HOST),
		address ? null : dnsNotFound(),
		address ? [address] : [],
	);
	return pending;
}

async function learnA(path: string, untypedFirst = false) {
	const instance = await reloadDns(path);
	const write = spyOn(textFiles, "writeTextFileAtomic").mockImplementation(
		(_file, contents) => writeTextFileAtomic(path, contents),
	);
	try {
		if (untypedFirst) {
			const hub = installFakeResolvers(instance.setDnsResolverFactoryForTest);
			const pending = instance.dnsCacheResolve(HOST);
			settleAll(queriesFor(hub, "wellknown.belabox.net"), null, ["127.1.33.7"]);
			for (const query of queriesFor(hub, HOST)) {
				query.settle(null, query.method === "resolve4" ? [NEW_ADDRESS] : []);
			}
			await pending;
			await instance.dnsCacheValidate(HOST);
		}
		await resolveA(instance, NEW_ADDRESS);
		await instance.dnsCacheValidate(HOST, "a");
	} finally {
		write.mockRestore();
	}
}

test.each([
	["new hostname", undefined, false],
	["moved hostname", [OLD_ADDRESS, LEGACY_IPV6], false],
	["same new address already in memory", [OLD_ADDRESS], true],
] as const)(
	"main can recover an A address persisted by the upgrade: %s",
	async (_case, previous, untypedFirst) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "dns-cache-"));
		const path = join(scratch.path, "dns_cache.json");
		if (previous) {
			await Bun.write(
				path,
				JSON.stringify({ [HOST]: { ts: Date.now(), results: previous } }),
			);
		}

		await learnA(path, untypedFirst);

		// Main's offline branch reads only the bare hostname, with the same schema.
		const cache = await loadCacheFile(path, dnsCacheSchema);
		expect(cache[HOST]?.results).toEqual([NEW_ADDRESS]);
		if (previous?.some((address) => address === LEGACY_IPV6)) {
			const instance = await reloadDns(path);
			const hub = installFakeResolvers(instance.setDnsResolverFactoryForTest);
			const cached = instance.dnsCacheResolve(HOST, "aaaa");
			settleAll(hub.queries, dnsNotFound(), []);
			await expect(cached).resolves.toEqual({
				addrs: [LEGACY_IPV6],
				fromCache: true,
			});
		}
	},
);

test("re-upgrade uses the A address main persisted during rollback", async () => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "dns-cache-"));
	const path = join(scratch.path, "dns_cache.json");
	await learnA(path);

	// Main's validate path updates the bare hostname and serializes the whole cache.
	const cache = await loadCacheFile(path, dnsCacheSchema);
	cache[HOST] = { ts: Date.now(), results: [ROLLBACK_ADDRESS] };
	await Bun.write(path, JSON.stringify(cache));

	const instance = await reloadDns(path);
	await expect(resolveA(instance, undefined)).resolves.toEqual({
		addrs: [ROLLBACK_ADDRESS],
		fromCache: true,
	});
});

test("an AAAA-only untyped success keeps cached IPv4 but replaces cached IPv6", async () => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "dns-cache-"));
	const path = join(scratch.path, "dns_cache.json");
	await Bun.write(
		path,
		JSON.stringify({
			[HOST]: { ts: 1, results: [OLD_ADDRESS, "2001:db8::2"] },
		}),
	);
	const instance = await reloadDns(path);
	const write = spyOn(textFiles, "writeTextFileAtomic").mockImplementation(
		(_file, contents) => writeTextFileAtomic(path, contents),
	);
	try {
		const hub = installFakeResolvers(instance.setDnsResolverFactoryForTest);
		const pending = instance.dnsCacheResolve(HOST);
		settleAll(queriesFor(hub, "wellknown.belabox.net"), null, ["127.1.33.7"]);
		for (const query of queriesFor(hub, HOST)) {
			if (query.method === "resolve4") query.settle(dnsNotFound(), []);
			else query.settle(null, [LEGACY_IPV6]);
		}
		await expect(pending).resolves.toEqual({
			addrs: [LEGACY_IPV6],
			fromCache: false,
		});
		await instance.dnsCacheValidate(HOST);
	} finally {
		write.mockRestore();
	}

	await expect(resolveA(instance, undefined)).resolves.toEqual({
		addrs: [OLD_ADDRESS],
		fromCache: true,
	});
	const cache = await loadCacheFile(path, dnsCacheSchema);
	expect(cache[HOST]?.results).toEqual([OLD_ADDRESS, LEGACY_IPV6]);
	const reloaded = await reloadDns(path);
	await expect(resolveA(reloaded, undefined)).resolves.toEqual({
		addrs: [OLD_ADDRESS],
		fromCache: true,
	});
});
