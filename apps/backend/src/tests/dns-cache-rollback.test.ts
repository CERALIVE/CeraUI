import { expect, spyOn, test } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as configLoader from "../helpers/config-loader.ts";
import { dnsCacheSchema } from "../helpers/config-schemas.ts";
import * as textFiles from "../helpers/text-files.ts";
import * as dns from "../modules/network/dns.ts";
import * as gateways from "../modules/network/gateways.ts";
import { createConnectivityTargetResolver } from "../modules/network/uplink-health/connectivity-target.ts";
import { resolveSrtla } from "../modules/streaming/srtla.ts";
import {
	dnsNotFound,
	installFakeResolvers,
	queriesFor,
	settleAll,
} from "./helpers/dns-resolver-fixture.ts";

const HOST = "rollback-relay.test.invalid";
const OTHER_HOST = "other-relay.test.invalid";
const OLD_ADDRESS = "192.0.2.1";
const LEGACY_IPV6 = "2001:db8::1";
const NEW_ADDRESS = "203.0.113.9";
const ROLLBACK_ADDRESS = "198.51.100.10";
const STALE_IPV6 = "2001:db8::2";
const DNS_MODULE = "../modules/network/dns.ts";
const MAIN = "9d8866f2547eceed08dd2d569946f460027b4321";
// v2026.11.7, pinned by commit so the test runs without tags.
const RELEASE = "3c400b3d320d99749f795a704c06a9c7120dbe2c";
const loadCacheFile = configLoader.loadCacheFile;
const writeTextFileAtomic = textFiles.writeTextFileAtomic;

function redirectWrites(path: string, failures = 0) {
	let attempts = 0;
	return spyOn(textFiles, "writeTextFileAtomic").mockImplementation(
		(_file, contents) =>
			++attempts > failures && writeTextFileAtomic(path, contents),
	);
}

async function reloadDns(
	path: string,
	modulePath = `${DNS_MODULE}?${crypto.randomUUID()}`,
): Promise<typeof dns> {
	const write = redirectWrites(path);
	try {
		return await loadDnsFrom(path, modulePath);
	} finally {
		write.mockRestore();
	}
}

async function loadDnsFrom(
	path: string,
	modulePath: string,
): Promise<typeof dns> {
	const load = spyOn(configLoader, "loadCacheFile").mockImplementation(
		(_file, schema, defaults) => loadCacheFile(path, schema, defaults),
	);
	try {
		return await import(modulePath);
	} finally {
		load.mockRestore();
	}
}

async function historicalModuleSource(ref: string, modulePath: string) {
	const file = `apps/backend/src/${modulePath.slice(3)}`;
	const { stdout } = await Bun.$`env GIT_MASTER=1 git show ${`${ref}:${file}`}`
		.cwd(import.meta.dir)
		.quiet();
	const original = new URL(modulePath, import.meta.url);
	return stdout
		.toString()
		.replaceAll(/from "(\.[^"]+)"/g, (_, specifier: string) => {
			return `from "${new URL(specifier, original).href}"`;
		});
}

async function bootHistoricalDns(path: string, ref: string) {
	const dnsCopy = pathToFileURL(`${path}.${crypto.randomUUID()}.dns.ts`);
	await Bun.write(dnsCopy, await historicalModuleSource(ref, DNS_MODULE));
	return { reader: await reloadDns(path, dnsCopy.href), dnsCopy };
}

async function bootPreviousRelease(path: string, options?: { selector: true }) {
	const { reader, dnsCopy } = await bootHistoricalDns(path, RELEASE);
	if (!options) return { reader, selector: undefined };

	const selectorCopy = pathToFileURL(`${path}.${crypto.randomUUID()}.srtla.ts`);
	const selectorSource = await historicalModuleSource(
		RELEASE,
		"../modules/streaming/srtla.ts",
	);
	await Bun.write(
		selectorCopy,
		selectorSource.replace(
			new URL(DNS_MODULE, import.meta.url).href,
			dnsCopy.href,
		),
	);
	const selector: typeof import("../modules/streaming/srtla.ts") = await import(
		selectorCopy.href
	);
	return { reader, selector };
}

async function offlineSrtla(instance: typeof dns, select: typeof resolveSrtla) {
	const gateway = spyOn(gateways, "queueUpdateGw").mockImplementation(() => {});
	const random = spyOn(Math, "random").mockReturnValue(0.99);
	try {
		const hub = installFakeResolvers(instance.setDnsResolverFactoryForTest);
		const selected = select(HOST);
		settleAll(hub.queries, dnsNotFound(), []);
		return await selected;
	} finally {
		random.mockRestore();
		gateway.mockRestore();
	}
}

async function offlineCurrentSrtla(instance: typeof dns) {
	const resolve = spyOn(dns, "dnsCacheResolve").mockImplementation(
		instance.dnsCacheResolve,
	);
	try {
		return await offlineSrtla(instance, resolveSrtla);
	} finally {
		resolve.mockRestore();
	}
}

async function offlineUntyped(instance: typeof dns) {
	const answer = await query(instance);
	const target = createConnectivityTargetResolver(
		{ resolve: instance.dnsCacheResolve, now: Date.now },
		HOST,
	);
	const hub = installFakeResolvers(instance.setDnsResolverFactoryForTest);
	const picked = target();
	settleAll(hub.queries, dnsNotFound(), []);
	return { answer, target: await picked };
}

function query(
	instance: typeof dns,
	rrtype?: string,
	live?: { a?: string; aaaa?: string },
	name = HOST,
) {
	const hub = installFakeResolvers(instance.setDnsResolverFactoryForTest);
	const pending = instance.dnsCacheResolve(name, rrtype);
	settleAll(
		queriesFor(hub, "wellknown.belabox.net"),
		live ? null : dnsNotFound(),
		live ? ["127.1.33.7"] : [],
	);
	for (const call of queriesFor(hub, name)) {
		const address = call.method === "resolve4" ? live?.a : live?.aaaa;
		call.settle(address ? null : dnsNotFound(), address ? [address] : []);
	}
	return pending;
}

async function learnA(path: string, untypedFirst = false) {
	const instance = await reloadDns(path);
	const write = redirectWrites(path);
	try {
		if (untypedFirst) {
			await query(instance, undefined, { a: NEW_ADDRESS });
			await instance.dnsCacheValidate(HOST);
		}
		await query(instance, "a", { a: NEW_ADDRESS });
		await instance.dnsCacheValidate(HOST, "a");
	} finally {
		write.mockRestore();
	}
}

test("keeps a fresh SRTLA hostname and validates only its A answer", async () => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "dns-cache-"));
	const path = join(scratch.path, "dns_cache.json");
	const instance = await reloadDns(path);
	const write = redirectWrites(path);
	const resolve = spyOn(dns, "dnsCacheResolve").mockImplementation(
		instance.dnsCacheResolve,
	);
	const validate = spyOn(dns, "dnsCacheValidate").mockImplementation(
		instance.dnsCacheValidate,
	);
	try {
		const hub = installFakeResolvers(instance.setDnsResolverFactoryForTest);
		const pending = resolveSrtla(HOST);
		const queries = queriesFor(hub, HOST);
		expect(queries.map((query) => query.method)).toEqual(["resolve4"]);
		settleAll(queriesFor(hub, "wellknown.belabox.net"), null, ["127.1.33.7"]);
		settleAll(queries, null, [NEW_ADDRESS]);
		await expect(pending).resolves.toBe(HOST);
		expect(write).toHaveBeenCalledTimes(1);
		const stored = await loadCacheFile(path, dnsCacheSchema);
		expect(stored[HOST]?.results).toEqual([NEW_ADDRESS]);
	} finally {
		validate.mockRestore();
		resolve.mockRestore();
		write.mockRestore();
	}
	const reloaded = await reloadDns(path);
	await expect(query(reloaded, "a")).resolves.toEqual({
		addrs: [NEW_ADDRESS],
		fromCache: true,
	});
	await expect(query(reloaded, "aaaa")).rejects.toBe(
		"DNS query failed and no cached value is available",
	);
});

test.each([
	["new hostname", undefined, false],
	["moved hostname", [OLD_ADDRESS, LEGACY_IPV6], false],
	["same new address already in memory", [OLD_ADDRESS], true],
] as const)(
	"the previous release can recover an A address persisted by the upgrade: %s",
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
		const { reader } = await bootPreviousRelease(path);
		await expect(query(reader, "a")).resolves.toEqual({
			addrs: [NEW_ADDRESS],
			fromCache: true,
		});
		if (previous?.some((address) => address === LEGACY_IPV6)) {
			const instance = await reloadDns(path);
			await expect(query(instance, "aaaa")).resolves.toEqual({
				addrs: [LEGACY_IPV6],
				fromCache: true,
			});
		}
	},
);

test.each([
	["IPv4 only", { a: ROLLBACK_ADDRESS }],
	["mixed", { a: ROLLBACK_ADDRESS, aaaa: LEGACY_IPV6 }],
] as const)(
	"rollback replacing the bare answer with %s invalidates carried AAAA",
	async (_kind, replacement) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "dns-cache-"));
		const path = join(scratch.path, "dns_cache.json");
		await Bun.write(
			path,
			JSON.stringify({ [HOST]: { ts: 1, results: [OLD_ADDRESS, STALE_IPV6] } }),
		);
		await learnA(path);
		await expect(query(await reloadDns(path), "aaaa")).resolves.toEqual({
			addrs: [STALE_IPV6],
			fromCache: true,
		});

		const { reader } = await bootPreviousRelease(path);
		const write = redirectWrites(path);
		const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
		try {
			await query(reader, undefined, replacement);
			await reader.dnsCacheValidate(HOST);
		} finally {
			clock.mockRestore();
			write.mockRestore();
		}

		const upgraded = await reloadDns(path);
		await expect(query(upgraded, "a")).resolves.toEqual({
			addrs: [ROLLBACK_ADDRESS],
			fromCache: true,
		});
		if ("aaaa" in replacement) {
			await expect(query(upgraded, "aaaa")).resolves.toEqual({
				addrs: [LEGACY_IPV6],
				fromCache: true,
			});
		} else {
			await expect(query(upgraded, "aaaa")).rejects.toBe(
				"DNS query failed and no cached value is available",
			);
		}
	},
);

test("validating the carried AAAA independently preserves it across rollback", async () => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "dns-cache-"));
	const path = join(scratch.path, "dns_cache.json");
	await Bun.write(
		path,
		JSON.stringify({ [HOST]: { ts: 1, results: [OLD_ADDRESS, LEGACY_IPV6] } }),
	);
	await learnA(path);
	const instance = await reloadDns(path);
	const write = redirectWrites(path);
	try {
		await query(instance, "aaaa", { aaaa: LEGACY_IPV6 });
		await instance.dnsCacheValidate(HOST, "aaaa");
	} finally {
		write.mockRestore();
	}
	const disk = await loadCacheFile(path, dnsCacheSchema);
	disk[HOST] = { ts: 2, results: [ROLLBACK_ADDRESS] };
	await Bun.write(path, JSON.stringify(disk));
	await expect(query(await reloadDns(path), "aaaa")).resolves.toEqual({
		addrs: [LEGACY_IPV6],
		fromCache: true,
	});
});

test("untyped validation replaces IPv6-first legacy order even with the same addresses", async () => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "dns-cache-"));
	const path = join(scratch.path, "dns_cache.json");
	await Bun.write(
		path,
		JSON.stringify({ [HOST]: { ts: 1, results: [LEGACY_IPV6, OLD_ADDRESS] } }),
	);
	const instance = await reloadDns(path);
	const write = redirectWrites(path);
	try {
		await query(instance, undefined, { a: OLD_ADDRESS, aaaa: LEGACY_IPV6 });
		await instance.dnsCacheValidate(HOST);
	} finally {
		write.mockRestore();
	}
	for (const reader of [instance, await reloadDns(path)]) {
		expect(await offlineUntyped(reader)).toEqual({
			answer: { addrs: [OLD_ADDRESS, LEGACY_IPV6], fromCache: true },
			target: OLD_ADDRESS,
		});
	}
});

test("re-upgrade uses the A address main persisted during rollback", async () => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "dns-cache-"));
	const path = join(scratch.path, "dns_cache.json");
	await Bun.write(
		path,
		JSON.stringify({ [HOST]: { ts: 1, results: [NEW_ADDRESS, STALE_IPV6] } }),
	);
	const firstUpgrade = await reloadDns(path);
	await expect(query(firstUpgrade)).resolves.toEqual({
		addrs: [NEW_ADDRESS, STALE_IPV6],
		fromCache: true,
	});
	const { reader: rollback } = await bootPreviousRelease(path);
	const write = redirectWrites(path);
	try {
		await query(rollback, "a", { a: ROLLBACK_ADDRESS });
		await rollback.dnsCacheValidate(HOST);
	} finally {
		write.mockRestore();
	}

	const instance = await reloadDns(path);
	await expect(query(instance, "a")).resolves.toEqual({
		addrs: [ROLLBACK_ADDRESS],
		fromCache: true,
	});
	await expect(query(instance)).resolves.toEqual({
		addrs: [ROLLBACK_ADDRESS],
		fromCache: true,
	});
});

test.each([
	["mixed", [OLD_ADDRESS, STALE_IPV6]],
	["IPv4-only", [OLD_ADDRESS]],
] as const)(
	"an AAAA-only untyped validation keeps IPv4 only for typed A and rollback: %s seed",
	async (_kind, seed) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "dns-cache-"));
		const path = join(scratch.path, "dns_cache.json");
		const original = JSON.stringify({ [HOST]: { ts: 1, results: seed } });
		const mainPath = join(scratch.path, "main.json");
		await Bun.write(path, original);
		await Bun.write(mainPath, original);
		const instance = await reloadDns(path);
		const { reader: main } = await bootHistoricalDns(mainPath, MAIN);
		for (const [reader, file] of [
			[main, mainPath],
			[instance, path],
		] as const) {
			const write = redirectWrites(file);
			try {
				await expect(
					query(reader, undefined, { aaaa: LEGACY_IPV6 }),
				).resolves.toEqual({
					addrs: [LEGACY_IPV6],
					fromCache: false,
				});
				await reader.dnsCacheValidate(HOST);
			} finally {
				write.mockRestore();
			}
		}

		const inMemory = await offlineUntyped(instance);
		await expect(query(instance, "a")).resolves.toEqual({
			addrs: [OLD_ADDRESS],
			fromCache: true,
		});
		const written = await Bun.file(path).text();
		const { reader: rollback, selector } = await bootPreviousRelease(path, {
			selector: true,
		});
		if (!selector) throw new Error("Previous release selector was not loaded");
		const rollbackAnswer = await query(rollback, "a");
		const rollbackSrtla = await offlineSrtla(rollback, selector.resolveSrtla);
		const cache = await loadCacheFile(path, dnsCacheSchema);
		expect(cache[HOST]?.results).toEqual([OLD_ADDRESS]);
		const reloaded = await reloadDns(path);
		await expect(query(reloaded, "a")).resolves.toEqual({
			addrs: [OLD_ADDRESS],
			fromCache: true,
		});
		await expect(query(reloaded, "aaaa")).resolves.toEqual({
			addrs: [LEGACY_IPV6],
			fromCache: true,
		});
		const candidateSrtla = await offlineCurrentSrtla(reloaded);
		const reUpgraded = await reloadDns(path);
		expect(await Bun.file(path).text()).toBe(written);
		const mainMemory = await offlineUntyped(main);
		const mainDisk = await offlineUntyped(
			(await bootHistoricalDns(mainPath, MAIN)).reader,
		);
		expect(mainMemory).toEqual({
			answer: { addrs: [LEGACY_IPV6], fromCache: true },
			target: LEGACY_IPV6,
		});
		expect({
			inMemory,
			reloaded: await offlineUntyped(reloaded),
			reUpgraded: await offlineUntyped(reUpgraded),
			candidateSrtla,
			reUpgradedSrtla: await offlineCurrentSrtla(reUpgraded),
			rollbackAnswer,
			rollbackSrtla,
		}).toEqual({
			inMemory: mainMemory,
			reloaded: mainDisk,
			reUpgraded: mainDisk,
			candidateSrtla: OLD_ADDRESS,
			reUpgradedSrtla: OLD_ADDRESS,
			rollbackAnswer: { addrs: [OLD_ADDRESS], fromCache: true },
			rollbackSrtla: OLD_ADDRESS,
		});
	},
);

test("typed validation and unrelated writes keep the last untyped answer", async () => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "dns-cache-"));
	const path = join(scratch.path, "dns_cache.json");
	const mainPath = join(scratch.path, "main.json");
	const seed = JSON.stringify({
		[HOST]: { ts: 1, results: [STALE_IPV6, NEW_ADDRESS] },
		[`aaaa:${HOST}`]: { ts: 1, results: [LEGACY_IPV6] },
	});
	await Bun.write(path, seed);
	await Bun.write(mainPath, seed);
	const { reader: main } = await bootHistoricalDns(mainPath, MAIN);
	const instance = await reloadDns(path);
	const mixed = { a: OLD_ADDRESS, aaaa: LEGACY_IPV6 };
	for (const [reader, file] of [
		[main, mainPath],
		[instance, path],
	] as const) {
		const write = redirectWrites(file);
		try {
			await query(reader, undefined, mixed);
			await reader.dnsCacheValidate(HOST);
		} finally {
			write.mockRestore();
		}
	}
	const stored = await Bun.file(path).text();
	const write = redirectWrites(path);
	try {
		for (const [rrtype, answer] of [
			["a", mixed],
			["aaaa", mixed],
		] as const) {
			await query(instance, rrtype, answer);
			await instance.dnsCacheValidate(HOST, rrtype);
		}
		expect(write).not.toHaveBeenCalled();
		expect(await Bun.file(path).text()).toBe(stored);
		await query(instance, "a", { a: NEW_ADDRESS });
		await instance.dnsCacheValidate(HOST, "a");
		await query(instance, "aaaa", { aaaa: STALE_IPV6 });
		await instance.dnsCacheValidate(HOST, "aaaa");
		expect(write).toHaveBeenCalledTimes(2);
	} finally {
		write.mockRestore();
	}
	for (const [reader, file] of [
		[main, mainPath],
		[instance, path],
	] as const) {
		const write = redirectWrites(file);
		try {
			await query(reader, undefined, { a: ROLLBACK_ADDRESS }, OTHER_HOST);
			await reader.dnsCacheValidate(OTHER_HOST);
			expect(write).toHaveBeenCalledTimes(1);
		} finally {
			write.mockRestore();
		}
	}
	const reloaded = await reloadDns(path);
	const { reader: mainReloaded } = await bootHistoricalDns(mainPath, MAIN);
	const mainFallback = await offlineUntyped(mainReloaded);
	expect(mainFallback).toEqual({
		answer: { addrs: [OLD_ADDRESS, LEGACY_IPV6], fromCache: true },
		target: OLD_ADDRESS,
	});
	expect(await offlineUntyped(instance)).toEqual(mainFallback);
	expect(await offlineUntyped(reloaded)).toEqual(mainFallback);
	for (const [rrtype, expected] of [
		["a", NEW_ADDRESS],
		["aaaa", STALE_IPV6],
	] as const) {
		await expect(query(reloaded, rrtype)).resolves.toEqual({
			addrs: [expected],
			fromCache: true,
		});
	}
	await expect(
		query(reloaded, undefined, undefined, OTHER_HOST),
	).resolves.toEqual(
		await query(mainReloaded, undefined, undefined, OTHER_HOST),
	);

	const { reader: rollback } = await bootPreviousRelease(path);
	const rollbackWrite = redirectWrites(path);
	const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
	try {
		await query(rollback, "a", { a: ROLLBACK_ADDRESS });
		await rollback.dnsCacheValidate(HOST);
		expect(rollbackWrite).toHaveBeenCalledTimes(1);
	} finally {
		clock.mockRestore();
		rollbackWrite.mockRestore();
	}
	const reUpgraded = await reloadDns(path);
	for (const rrtype of [undefined, "a"]) {
		await expect(query(reUpgraded, rrtype)).resolves.toEqual({
			addrs: [ROLLBACK_ADDRESS],
			fromCache: true,
		});
	}
});

test.each([
	["mixed", [OLD_ADDRESS, LEGACY_IPV6], [OLD_ADDRESS]],
	["mixed, IPv6 first", [LEGACY_IPV6, OLD_ADDRESS], [OLD_ADDRESS]],
	["IPv6-only", [LEGACY_IPV6], [LEGACY_IPV6]],
] as const)(
	"loads a legacy %s entry without losing lookups on rollback",
	async (_kind, cached, previous) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "dns-cache-"));
		const path = join(scratch.path, "dns_cache.json");
		await Bun.write(
			path,
			JSON.stringify({ [HOST]: { ts: 1, results: cached } }),
		);
		const instance = await reloadDns(path);
		await expect(query(instance)).resolves.toEqual({
			addrs: [...cached],
			fromCache: true,
		});
		const { reader: rollback } = await bootPreviousRelease(path);
		await expect(query(rollback)).resolves.toEqual({
			addrs: [...previous],
			fromCache: true,
		});
		await expect(query(await reloadDns(path))).resolves.toEqual({
			addrs: [...cached],
			fromCache: true,
		});
	},
);

test.each([1, 2])(
	"healthy validation retries compatibility persistence after %i write failure(s)",
	async (failures) => {
		await using scratch = await mkdtempDisposable(join(tmpdir(), "dns-cache-"));
		const path = join(scratch.path, "dns_cache.json");
		const cached = [OLD_ADDRESS, LEGACY_IPV6];
		const original = JSON.stringify({
			[HOST]: { ts: Date.now(), results: cached },
		});
		await Bun.write(path, original);

		const writer = redirectWrites(path, failures);
		let attempts: number;
		try {
			const instance = await loadDnsFrom(
				path,
				`${DNS_MODULE}?${crypto.randomUUID()}`,
			);
			expect(writer).toHaveBeenCalledTimes(1);
			await expect(query(instance)).resolves.toEqual({
				addrs: cached,
				fromCache: true,
			});
			await instance.dnsCacheValidate(HOST);
			expect(writer).toHaveBeenCalledTimes(1);

			for (let attempt = 0; attempt < failures; attempt++) {
				expect(await Bun.file(path).text()).toBe(original);
				await expect(
					query(instance, undefined, { a: OLD_ADDRESS, aaaa: LEGACY_IPV6 }),
				).resolves.toEqual({ addrs: cached, fromCache: false });
				await instance.dnsCacheValidate(HOST);
			}

			await query(instance, undefined, { a: OLD_ADDRESS, aaaa: LEGACY_IPV6 });
			await instance.dnsCacheValidate(HOST);
			await expect(query(instance)).resolves.toEqual({
				addrs: cached,
				fromCache: true,
			});
			attempts = writer.mock.calls.length;
		} finally {
			writer.mockRestore();
		}

		const { reader, selector } = await bootPreviousRelease(path, {
			selector: true,
		});
		const oldAnswer = await query(reader, "a");
		if (!selector) throw new Error("Previous release selector was not loaded");
		await expect(offlineSrtla(reader, selector.resolveSrtla)).resolves.toBe(
			OLD_ADDRESS,
		);
		expect(oldAnswer).toEqual({ addrs: [OLD_ADDRESS], fromCache: true });
		expect(attempts).toBe(failures + 1);
	},
);

test("retrying startup compatibility does not persist a throttled live answer", async () => {
	await using scratch = await mkdtempDisposable(join(tmpdir(), "dns-cache-"));
	const path = join(scratch.path, "dns_cache.json");
	await Bun.write(
		path,
		JSON.stringify({
			[HOST]: { ts: Date.now(), results: [OLD_ADDRESS, STALE_IPV6] },
		}),
	);
	const writer = redirectWrites(path, 1);
	try {
		const instance = await loadDnsFrom(
			path,
			`${DNS_MODULE}?${crypto.randomUUID()}`,
		);
		await query(instance, undefined, { a: NEW_ADDRESS, aaaa: LEGACY_IPV6 });
		await instance.dnsCacheValidate(HOST);
		await expect(query(instance)).resolves.toEqual({
			addrs: [NEW_ADDRESS, LEGACY_IPV6],
			fromCache: true,
		});
	} finally {
		writer.mockRestore();
	}
	const { reader } = await bootPreviousRelease(path);
	await expect(query(reader, "a")).resolves.toEqual({
		addrs: [OLD_ADDRESS],
		fromCache: true,
	});
});
