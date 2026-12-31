import { heapStats } from "bun:jsc";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import pins from "../../../../scripts/carrier-catalog/sources.lock.json";
import { createProviderApnReader } from "../../src/modules/modems/provider-apn.ts";
import { PROVIDER_CATALOG_SHA256 } from "../../src/modules/modems/provider-catalog-digest.ts";
import { readStoredStateBytes } from "../../src/modules/system/update-orchestrator/stored-state-file.ts";

const root = resolve(import.meta.dir, "../../../..");
const catalog = resolve(root, "deployment/carriers/v1.json");
const xmlDigest = pins.sources.debian.xmlSha256;
const cached = resolve(root, ".cache/carriers/sha256", xmlDigest);
const xml = existsSync(cached)
	? cached
	: "/usr/share/mobile-broadband-provider-info/serviceproviders.xml";
const hit = "20605";
const miss = "00000";
const clock = Bun.nanoseconds;

async function verified(file: string, digest: string) {
	const bytes = await readStoredStateBytes(file, 4 * 1024 * 1024);
	assert(bytes, `Missing offline fixture: ${file}`);
	assert.equal(createHash("sha256").update(bytes).digest("hex"), digest, file);
	return bytes;
}

export async function sizes() {
	const size = (data: Buffer) => [
		data.length,
		gzipSync(data, { level: 9 }).length,
	];
	return {
		control: [0, 0],
		json: size(await verified(catalog, PROVIDER_CATALOG_SHA256)),
		xml: size(await verified(xml, xmlDigest)),
	};
}

function elements(value: Bun.XML.Value | Bun.XML.Value[] | undefined) {
	const list = Array.isArray(value) ? value : [value];
	return list.filter(
		(item): item is Bun.XML.Element => typeof item === "object",
	);
}

// Comparison only: first Internet APN per exact MCC/MNC. Not the production
// multi-source selection policy, and never fetched from a provider.
async function xmlIndex() {
	const bytes = await verified(xml, xmlDigest);
	const tree = Bun.XML.parse(bytes.toString());
	const entries = new Map<string, string>();
	for (const country of elements(tree.serviceproviders).flatMap((s) =>
		elements(s.country),
	)) {
		for (const provider of elements(country.provider)) {
			for (const group of elements(provider.gsm)) {
				const apn = elements(group.apn).find((row) =>
					elements(row.usage).some((usage) => usage["@type"] === "internet"),
				)?.["@value"];
				if (typeof apn !== "string" || !apn) continue;
				for (const id of elements(group["network-id"])) {
					const code = `${id["@mcc"]}${id["@mnc"]}`;
					if (/^\d{5,6}$/.test(code) && !entries.has(code))
						entries.set(code, apn);
				}
			}
		}
	}
	return (code: string) => entries.get(code);
}

function resolution() {
	let min = Infinity;
	for (let i = 0; i < 300; i++) {
		const start = clock();
		const delta = clock() - start;
		if (delta > 0) min = Math.min(min, delta);
	}
	assert(Number.isFinite(min));
	return min;
}

// Include the turn after the load. A synchronous parse at the end of an
// asynchronous read must count even if it is the only blocked turn.
async function timed<T>(load: () => Promise<T>) {
	const end = Promise.withResolvers<void>();
	let done = false;
	let max = 0;
	let previous = clock();
	function beat() {
		const now = clock();
		max = Math.max(max, now - previous);
		previous = now;
		if (done) end.resolve();
		else setImmediate(beat);
	}
	setImmediate(beat);
	const start = clock();
	try {
		const result = await load();
		const elapsed = clock() - start;
		done = true;
		await end.promise;
		return { result, elapsed, max };
	} finally {
		done = true;
	}
}

function memory() {
	Bun.gc(true);
	return { heap: heapStats().heapSize, rss: process.memoryUsage.rss() };
}

const jsonIndex = () =>
	createProviderApnReader(PROVIDER_CATALOG_SHA256, (_, limit) =>
		readStoredStateBytes(catalog, limit),
	);

async function sample(arm: "control" | "json" | "xml") {
	const tick = resolution();
	const reader = jsonIndex();
	const before = memory();
	const {
		result: lookup,
		elapsed,
		max,
	} = await timed(async () => {
		if (arm === "json") return reader();
		if (arm === "xml") return xmlIndex();
		return undefined;
	});
	const after = memory();
	const base = {
		tick,
		cold: elapsed,
		gap: max,
		heap: after.heap - before.heap,
		rss: after.rss - before.rss,
		rssAfter: after.rss,
	};
	if (arm === "control") return base;
	assert(lookup, "Cold read failed");
	// Prime both paths once before measuring the warm index.
	const expected = lookup(hit);
	const missing = lookup(miss);
	const start = clock();
	const found = lookup(hit);
	const hitNs = clock() - start;
	const next = clock();
	const absent = lookup(miss);
	const missNs = clock() - next;
	assert.equal(found, expected);
	assert.equal(absent, missing);
	assert.equal(
		typeof found === "object" && found.kind === "example" ? found.apn : found,
		"telenetwap.be",
	);
	assert.deepStrictEqual(
		absent,
		arm === "json" ? { kind: "unavailable" } : undefined,
	);
	return { ...base, hit: hitNs, miss: missNs };
}

// The router and its dependencies must not warm the standalone reader arm.
async function rpcSample() {
	const { spyOn } = await import("bun:test");
	const { apnHelpDevice } = await import(
		"../../src/tests/helpers/apn-help-device.ts"
	);
	const provider = await import("../../src/modules/modems/provider-apn.ts");
	const registration = await import(
		"../../src/modules/modems/modem-registration.ts"
	);
	const { discoverModems } = await import(
		"../../src/modules/modems/modem-update-loop.ts"
	);
	const { seedStreamLifecycleState } = await import(
		"../../src/modules/streaming/stream-lifecycle-status.ts"
	);
	using device = apnHelpDevice();
	await device.init();
	await discoverModems();
	seedStreamLifecycleState("streaming");
	device.commands.length = 0;
	let reads = 0;
	const reader = provider.createProviderApnReader(
		PROVIDER_CATALOG_SHA256,
		(_, limit) => {
			reads++;
			return readStoredStateBytes(catalog, limit);
		},
	);
	spyOn(provider, "loadProviderApnCatalog").mockImplementation(reader);
	const request = () => device.rpc("getApnHelp", { device: 0 });
	const cold = await timed(request);
	const warm = await timed(request);
	const start = clock();
	const sim = await registration.readReadyModemSim(0, "private");
	const mm = clock() - start;
	assert(sim && sim !== "unreadable");
	assert.equal(reads, 1);
	assert.deepStrictEqual(
		device.commands,
		Array(3).fill(["mmcli -K -m 0", "mmcli -K -i 7"]).flat(),
	);
	assert.deepStrictEqual(cold.result, {
		kind: "example",
		apn: "web",
		plan: "unspecified",
	});
	assert.deepStrictEqual(warm.result, cold.result);
	return { cold: cold.elapsed, warm: warm.elapsed, gap: cold.max, mm };
}

if (import.meta.main) {
	const arm = Bun.argv[2];
	assert(arm === "control" || arm === "json" || arm === "xml" || arm === "rpc");
	const result = arm === "rpc" ? await rpcSample() : await sample(arm);
	console.log(JSON.stringify(result));
}
