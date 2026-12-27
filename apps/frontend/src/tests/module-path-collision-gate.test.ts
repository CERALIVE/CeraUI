/**
 * MODULE PATH CASE-COLLISION GATE.
 *
 * Windows and the default macOS filesystem are case-insensitive, while Vite
 * resolves `./foo.svelte` by appending `.ts` to the specifier. A component
 * `Foo.svelte` beside a rune module `foo.svelte.ts` therefore makes the rune
 * import resolve to the component on those hosts, where every named export is
 * `undefined`. Linux CI is case-sensitive and cannot see the defect, so this
 * gate keeps the two names apart before it reaches a developer machine.
 *
 * The key also folds the `.ts` of a `.svelte.ts` module onto its `.svelte`
 * form, because that is the specifier the import uses.
 */
import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_ROOT = fileURLToPath(new URL("..", import.meta.url));

function collectFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) {
			collectFiles(full, out);
			continue;
		}
		out.push(relative(SRC_ROOT, full).split(sep).join("/"));
	}
	return out;
}

function collisionKey(file: string): string {
	return file.toLowerCase().replace(/\.ts$/, "");
}

describe("module path case-collision gate", () => {
	const files = collectFiles(SRC_ROOT);

	it("scans a non-trivial number of source files", () => {
		expect(files.length).toBeGreaterThan(500);
	});

	it("has no paths that collide on a case-insensitive filesystem", () => {
		const byKey = new Map<string, string[]>();
		for (const file of files) {
			const key = collisionKey(file);
			const bucket = byKey.get(key);
			if (bucket === undefined) byKey.set(key, [file]);
			else bucket.push(file);
		}
		const collisions = [...byKey.values()]
			.filter((bucket) => bucket.length > 1)
			.map((bucket) => bucket.sort().join(" vs "));
		expect(collisions).toEqual([]);
	});
});
