import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

test("only test fixtures can import the prototype tty transport", async () => {
	const root = join(import.meta.dir, "..");
	const importers: string[] = [];
	for await (const path of new Bun.Glob("**/*.ts").scan(root)) {
		if (path.startsWith("tests/") || path.endsWith(".test.ts")) continue;
		const source = await readFile(join(root, path), "utf8");
		if (
			/(?:from\s*|import\s*(?:\(\s*)?|require\s*\(|export\s*[^;]*from\s*)["'][^"']*free-at-(?:tty|session|port)(?:\.[cm]?[jt]s)?["']/.test(
				source,
			)
		)
			importers.push(path);
	}
	expect(importers).toEqual([]);
});
