/*
 * The registration gate of scripts/check-exec-guard.sh, run on a fixture tree.
 *
 * The gate once piped the registry into `grep -q`. On a busy machine that called
 * a registered file missing. This registry is longer than a pipe holds, so a
 * writer whose reader stops at the first hit is cut off on every run.
 */
import { expect, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const GUARD = join(import.meta.dir, "../../scripts/check-exec-guard.sh");
const SITE = "a/watcher.ts";
const OTHER_SITES = Array.from(
	{ length: 8192 },
	(_, i) => `z/${String(i).padStart(60, "0")}.ts`,
);

async function runGuard(registered: readonly string[]) {
	const root = await mkdtemp(join(tmpdir(), "exec-guard-"));
	try {
		const guard = join(root, "scripts/check-exec-guard.sh");
		await cp(GUARD, guard);
		await Bun.write(
			join(root, "src/helpers/spawn-policy.ts"),
			registered.map((file) => `file: "${file}",\n`).join(""),
		);
		await Bun.write(join(root, "src", SITE), 'spawnWatcher(["sleep"]);\n');
		const proc = Bun.spawn(["bash", guard], {
			stdout: "ignore",
			stderr: "pipe",
		});
		const stderr = await proc.stderr.text();
		return { exitCode: await proc.exited, stderr };
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test("a registered site passes however long the rest of the registry is", async () => {
	expect(await runGuard([SITE, ...OTHER_SITES])).toEqual({
		exitCode: 0,
		stderr: "",
	});
});

test("an unregistered site fails and is named", async () => {
	const { exitCode, stderr } = await runGuard(OTHER_SITES);
	expect(exitCode).toBe(1);
	expect(stderr).toContain(`    ${SITE}\n`);
});
