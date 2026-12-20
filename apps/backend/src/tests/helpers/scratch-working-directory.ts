import { afterAll, beforeAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Production resolves its state files against the working directory on every operation. */
export function scratchWorkingDirectory(): Disposable {
	const cwd = process.cwd();
	const directory = mkdtempSync(join(tmpdir(), "ceraui-cwd-"));
	process.chdir(directory);
	return {
		[Symbol.dispose]() {
			process.chdir(cwd);
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

/**
 * For a suite that checks such a file: parallel test processes share the package
 * directory, and each one clears the files there when it finishes.
 */
export function useScratchWorkingDirectory(): void {
	let scratch: Disposable;
	beforeAll(() => {
		scratch = scratchWorkingDirectory();
	});
	afterAll(() => scratch[Symbol.dispose]());
}
