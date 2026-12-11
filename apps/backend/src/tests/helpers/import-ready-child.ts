import { afterAll } from "bun:test";

const IMPORT_READY = "IMPORT_READY\n";

/** Child side: every static import has evaluated; wait for this child's one input. */
export async function importReadyInput(): Promise<string> {
	process.stdout.write(IMPORT_READY);
	return Bun.stdin.text();
}

export type ChildRun = Pick<Bun.Subprocess, "exitCode" | "signalCode"> & {
	readonly stdout: string;
	readonly stderr: string;
};

/**
 * Spawn a fresh Bun VM at file load and wait until its imports finish. A cold
 * import is CPU work whose wall time follows host load, so it must never count
 * against a test timeout: the test only sends the input and awaits the exit.
 */
export async function useImportReadyChild(
	args: readonly string[],
	options: {
		readonly cwd?: string;
		readonly env?: Record<string, string | undefined>;
	} = {},
): Promise<(input: string) => Promise<ChildRun>> {
	const child = Bun.spawn([process.execPath, ...args], {
		...options,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	afterAll(async () => {
		child.kill("SIGKILL");
		await child.exited;
	});
	const stderr = new Response(child.stderr).text();
	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	let stdout = "";
	while (!stdout.includes(IMPORT_READY)) {
		const chunk = await reader.read();
		if (chunk.done)
			throw new Error(
				`child exited before its imports finished: ${await stderr}`,
			);
		stdout += decoder.decode(chunk.value, { stream: true });
	}
	stdout = stdout.slice(stdout.indexOf(IMPORT_READY) + IMPORT_READY.length);
	return async (input) => {
		child.stdin.write(input);
		await child.stdin.end();
		for (
			let chunk = await reader.read();
			!chunk.done;
			chunk = await reader.read()
		)
			stdout += decoder.decode(chunk.value, { stream: true });
		await child.exited;
		return {
			exitCode: child.exitCode,
			signalCode: child.signalCode,
			stdout,
			stderr: await stderr,
		};
	};
}
