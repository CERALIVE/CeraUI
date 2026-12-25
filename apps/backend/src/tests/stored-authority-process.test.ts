import { afterAll, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useImportReadyChild } from "./helpers/import-ready-child.ts";

const root = mkdtempSync(join(tmpdir(), "authority-process-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The real module in a process and a folder of its own, `run` once its file is stored. */
async function child(module: "setup" | "auth", name: string) {
	const dir = join(root, name);
	mkdirSync(dir);
	if (module === "setup")
		writeFileSync(join(dir, "setup.json"), '{"hw":"rk3588"}');
	const script = new URL("./helpers/stored-authority-child.ts", import.meta.url)
		.pathname;
	return {
		dir,
		run: await useImportReadyChild([script, module], { cwd: dir }),
	};
}

const [twice, wrongType, login] = await Promise.all([
	child("setup", "twice"),
	child("setup", "wrong-type"),
	child("auth", "login"),
]);

test.each([
	[
		'{"hw":"rk3588","apt_update_enabled":false,"apt_update_enabled":true}',
		twice,
	],
	['{"hw":"rk3588","apt_update_enabled":"bad"}', wrongType],
] as const)(
	"packaged setup ambiguity grants zero update permission: %s",
	async (bytes, { dir, run }) => {
		// Given the real packaged setup module, isolated by child CWD rather than reader mocks.
		writeFileSync(join(dir, "setup.json"), bytes);
		// When that module determines whether the child can submit an update.
		const result = await run("");
		// Then ambiguous presence does not acquire the safe-absence default.
		expect(result.exitCode).toBe(1);
		expect(existsSync(join(dir, "grant"))).toBe(false);
		expect(readFileSync(join(dir, "setup.json"), "utf8")).toBe(bytes);
	},
);

test("contradictory stored token grants zero authenticated sessions", async () => {
	// Given a known token digest with contradictory membership.
	const { dir, run } = login;
	const token = "private-test-token";
	const digest = new Bun.CryptoHasher("sha256").update(token).digest("hex");
	const bytes = `{"${digest}":false,"${digest}":true}`;
	writeFileSync(join(dir, "auth_tokens.json"), bytes);
	// When the actual login procedure evaluates membership in a fresh process.
	const result = await run(token);
	// Then the loader must deny instead of selecting the final duplicate.
	expect(result.exitCode).toBe(0);
	expect(existsSync(join(dir, "grant"))).toBe(false);
	expect(readFileSync(join(dir, "auth_tokens.json"), "utf8")).toBe(bytes);
});
