import { expect, test } from "bun:test";
import {
	aptKernelTestAvailability,
	checkAptReceipt,
	checkUidMap,
	selectAllocation,
} from "./helpers/apt-routing-kernel-probe.ts";

test("APT probe preserves the refusal diagnostic when id mapping is refused", () => {
	// Preserve the original probe diagnostic. Registration now fails on refusal.
	const probe = { code: 1, stderr: "  newuidmap: Operation not permitted\n" };
	const decision = aptKernelTestAvailability(probe);
	expect(decision).toEqual({
		available: false,
		suffix:
			" (SKIP: user/network namespace with id maps unavailable: newuidmap: Operation not permitted)",
	});
});

test("APT kernel cases run when the exact id-map namespace probe succeeds", () => {
	const probe = { code: 0, stderr: "namespace warning\n" };
	const decision = aptKernelTestAvailability(probe);
	expect(decision).toEqual({ available: true, suffix: "" });
});

const account = { name: "runner", uid: 1001 };
const allocation = (stdout: string) =>
	selectAllocation(account, { code: 0, stdout });

test("original delegated range keeps the exact UID map", () => {
	const outer = allocation("0: runner 100000 65536\n");
	expect(outer).toBe(100000);
	const map = "0 1001 1\n1 100000 65536\n";
	expect(map).toMatch(/^\s*1\s+100000\s+65536\s*$/m);
	checkUidMap(map, { uid: 1001, outer });
});

test("uses a complete delegated range, never combines short ranges", () => {
	const outer = allocation("0: runner 100000 32768\n1: runner 231072 70000\n");
	expect(outer).toBe(231072);
	checkUidMap("  0  1001  1\n  1 231072 65536\n", { uid: 1001, outer });
});

test.each([
	"",
	"0: other 100000 65536",
	"0: runner 100000 32768\n1: runner 132768 32768",
	"0: runner 100000 65536\nmalformed",
	"0: runner 100000 65536 trailing",
	"0: runner 4294967290 65536",
	"0: runner 1000 65536",
	"0: runner 0 65536",
])("refuses invalid or insufficient delegation: %s", (text) => {
	expect(() => allocation(text)).toThrow();
});

test("failed provider output cannot authorize a mapping", () => {
	expect(() =>
		selectAllocation(account, { code: 1, stdout: "0: runner 100000 65536" }),
	).toThrow();
});

test.each([
	"0 1001 1\n1 100000 65536",
	"0 1002 1\n1 231072 65536",
	"0 1001 1\n1 231072 65535",
	"0 1001 1\n2 231072 65536",
	"0 1001 1\n1 231072 65536\n65537 400000 1",
])("rejects unexpected kernel mappings: %s", (map) => {
	expect(() => checkUidMap(map, { uid: 1001, outer: 231072 })).toThrow();
});

const receipt =
	'KERNEL_RECEIPT {"file":"apt-routing-kernel.test.ts","scenario":"kernel K0: APT routing lifetime"}';
test.each([
	"",
	`${receipt} stale`,
	`(pass) ${receipt} fresh`,
	`${receipt} fresh\n${receipt} fresh`,
	`${receipt} fresh\n${receipt} stale`,
])("rejects missing, stale or misleading receipt: %s", (stdout) => {
	expect(() => checkAptReceipt(stdout, `${receipt} fresh`)).toThrow();
});

test("accepts one fresh receipt after child diagnostics", () => {
	checkAptReceipt(`K0 {}\n${receipt} fresh\n`, `${receipt} fresh`);
});
