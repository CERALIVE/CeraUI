import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createProviderApnReader } from "./provider-apn.ts";
import { PROVIDER_CATALOG_SHA256 } from "./provider-catalog-digest.ts";

const tuple = ["web", "", "", "both"];
const entries = {
	"01234": tuple,
	"001234": ["Net_1.a-b", " published ", "Pa:ss!", "postpaid"],
	"12345": ["x", "user", "", "unspecified"],
	"123456": ["x".repeat(64), "", "p".repeat(128), "prepaid"],
};
const bytes = Buffer.from(`${JSON.stringify({ version: 1, entries })}\n`);
const digest = (data: Buffer) =>
	createHash("sha256").update(data).digest("hex");

test("the compiled digest unlocks only reviewed examples in the shipped catalog", async () => {
	const shipped = await readFile(
		new URL("../../../../../deployment/carriers/v1.json", import.meta.url),
	);
	const lookup = await createProviderApnReader(
		PROVIDER_CATALOG_SHA256,
		async () => shipped,
	)();
	expect(lookup?.("26221")).toStrictEqual({
		kind: "example",
		apn: "web",
		plan: "unspecified",
	});
	for (const code of [
		"23217",
		"24204",
		"24207",
		"24208",
		"45400",
		"45412",
		"311588",
	]) {
		expect(lookup?.(code)).toStrictEqual({ kind: "unavailable" });
	}
});

test("first Help opens share one installed read and retain only immutable examples", async () => {
	const requests: [string, number][] = [];
	const load = createProviderApnReader(digest(bytes), async (path, limit) => {
		requests.push([path, limit]);
		return bytes;
	});
	expect(requests).toEqual([]);
	const [lookup, other] = await Promise.all([load(), load()]);
	if (!lookup || !other) throw new Error("catalog unavailable");
	const example = lookup("01234");
	expect(example).toStrictEqual({ kind: "example", apn: "web", plan: "both" });
	expect(Object.isFrozen(example)).toBe(true);
	expect(other("001234")).toStrictEqual({
		kind: "example",
		apn: "Net_1.a-b",
		providerUsername: " published ",
		providerPassword: "Pa:ss!",
		plan: "postpaid",
	});
	expect(lookup("12345")).toStrictEqual({
		kind: "example",
		apn: "x",
		providerUsername: "user",
		plan: "unspecified",
	});
	expect(lookup("123456")).toStrictEqual({
		kind: "example",
		apn: "x".repeat(64),
		providerPassword: "p".repeat(128),
		plan: "prepaid",
	});
	for (const code of [
		undefined,
		"1234",
		"01234 ",
		"99999",
		"__proto__",
		"constructor",
	]) {
		expect(lookup(code)).toStrictEqual({ kind: "unavailable" });
	}
	expect((await load())?.("01234")).toEqual(example);
	expect(requests).toEqual([["/usr/share/ceralive/carriers/v1.json", 131072]]);
});

test("failed opens share the failure and only a later opening retries", async () => {
	let reads = 0;
	const load = createProviderApnReader(digest(bytes), async () => {
		reads++;
		if (reads === 1) throw new Error("read failed");
		if (reads === 2) return null;
		if (reads === 3) return bytes.subarray(0, -1);
		return bytes;
	});
	expect(await Promise.all([load(), load()])).toEqual([undefined, undefined]);
	expect(reads).toBe(1);
	expect(await load()).toBeUndefined();
	expect(await load()).toBeUndefined();
	expect((await load())?.("01234")).toEqual({
		kind: "example",
		apn: "web",
		plan: "both",
	});
	expect(reads).toBe(4);
});

test("a running build cannot mix its digest with replacement data", async () => {
	let installed = bytes;
	const read = async () => installed;
	const running = createProviderApnReader(digest(bytes), read);
	await running();
	installed = Buffer.from(bytes.toString().replace("web", "new"));
	expect((await running())?.("01234")).toHaveProperty("apn", "web");
	expect(await createProviderApnReader(digest(bytes), read)()).toBeUndefined();
	expect(await createProviderApnReader(null, read)()).toBeUndefined();
	const restarted = createProviderApnReader(digest(installed), read);
	expect((await restarted())?.("01234")).toHaveProperty("apn", "new");
});

test("the byte limit includes whitespace and rejects one overflow byte", async () => {
	const exact = Buffer.from(bytes.toString().padEnd(131072));
	const over = Buffer.concat([exact, Buffer.from(" ")]);
	const load = createProviderApnReader(digest(exact), async () => exact);
	expect((await load())?.("01234")).toHaveProperty("apn", "web");
	const overflow = createProviderApnReader(digest(over), async () => over);
	expect(await overflow()).toBeUndefined();
});

for (const [name, bad] of Object.entries({
	nil: null,
	scalar: 1,
	list: [1, entries],
	noVersion: { entries, other: 1 },
	noEntries: { version: 1, other: {} },
	stringVersion: { version: "1", entries },
	nullEntries: { version: 1, entries: null },
	stringEntries: { version: 1, entries: "" },
	truncated: bytes.subarray(0, -2),
	utf8: Buffer.from(bytes.toString().replace("user", "usér"), "latin1"),
	duplicate: '{"version":2,"version":1,"entries":{}}',
	version: { version: 2, entries },
	extra: { version: 1, entries, username: "saved" },
	array: { version: 1, entries: [] },
	prototype: { version: 1, entries: { ["__proto__"]: tuple } },
	short: { version: 1, entries: { "1234": tuple } },
	long: { version: 1, entries: { "1234567": tuple } },
	unicode: { version: 1, entries: { "０1234": tuple } },
})) {
	test(`rejects ${name} even with matching digest`, async () => {
		const data = Buffer.isBuffer(bad)
			? bad
			: Buffer.from(typeof bad === "string" ? bad : JSON.stringify(bad));
		expect(
			await createProviderApnReader(digest(data), async () => data)(),
		).toBeUndefined();
	});
}

for (const [name, invalid] of Object.entries({
	object: { ...tuple, length: 4 },
	numericApn: [123, "", "", "both"],
	numericPassword: ["web", "", 123, "both"],
	planType: ["web", "", "", ["both"]],
	surrogate: ["web", "\ud800", "", "both"],
	paragraph: ["web", "", "\u2029", "both"],
	longUnicodeUser: ["web", "🚀".repeat(129), "", "both"],
	longUnicodePassword: ["web", "", "🚀".repeat(129), "both"],
	partial: ["web", "", ""],
	extra: [...tuple, "extra"],
	missing: ["", "", "", "both"],
	syntax: ["bad apn", "", "", "both"],
	length: ["a".repeat(65), "", "", "both"],
	type: ["web", null, "", "both"],
	login: ["web", "x".repeat(129), "", "both"],
	password: ["web", "", "x".repeat(129), "both"],
	control: ["web", "a\u0085b", "", "both"],
	newline: ["web", "", "p\n", "both"],
	separator: ["web", "\u2028", "", "both"],
	plan: ["web", "", "", "monthly"],
})) {
	test(`a tuple with invalid ${name} invalidates even the good rows`, async () => {
		const data = Buffer.from(
			JSON.stringify({
				version: 1,
				entries: { "01234": tuple, "12345": invalid },
			}),
		);
		const load = createProviderApnReader(digest(data), async () => data);
		expect(await load()).toBeUndefined();
	});
}

test("published logins allow 128 Unicode code points, not just 128 UTF-16 units", async () => {
	const login = "🚀".repeat(128);
	const data = Buffer.from(
		JSON.stringify({
			version: 1,
			entries: { "01234": ["web", login, login, "both"] },
		}),
	);
	const lookup = await createProviderApnReader(
		digest(data),
		async () => data,
	)();
	expect(lookup?.("01234")).toStrictEqual({
		kind: "example",
		apn: "web",
		providerUsername: login,
		providerPassword: login,
		plan: "both",
	});
});
