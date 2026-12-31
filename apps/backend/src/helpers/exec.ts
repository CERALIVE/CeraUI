import fs from "node:fs";

import {
	type BoundedSpawnOptions,
	collectBoundedChild,
	SpawnAbortError,
	SpawnTimeoutError,
} from "./bounded-spawn.ts";
import { logger } from "./logger.ts";
import { DEFAULT_SPAWN_TIMEOUT_MS } from "./spawn-policy.ts";

export type ExecResult = { stdout: string; stderr: string };
export type ChildExitObserver = Pick<
	BoundedSpawnOptions,
	"onChildExit" | "preserveChild"
>;

/** Argv tokens whose *following* token is a secret and must not be logged. */
const SECRET_FLAG_RE =
	/pass(word)?|gsm\.username|secret|psk|token|key|pin|puk/i;
const isSensitiveArg = (arg: string) =>
	SECRET_FLAG_RE.test(arg) || /^(?:802-11-wireless|wifi)\.ssid$/i.test(arg);

/**
 * Produce a log-safe rendering of argv. Two shapes are redacted, because the
 * binaries this backend drives disagree about where a secret goes:
 *
 *  - `--pin <secret>` (mmcli/nmcli) — the token AFTER a secret-looking flag.
 *  - `--uim-verify-pin=PIN2,<secret>` (qmicli) — the secret rides INSIDE the
 *    token, so the separate-token rule alone would log a live PIN verbatim.
 *
 * Best-effort only — callers handling secrets should also prefer runWithStdin().
 */
export function redactArgs(args: readonly string[]): string {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		const prev = i > 0 ? args[i - 1] : undefined;
		if (prev !== undefined && isSensitiveArg(prev)) {
			out.push("***");
			continue;
		}
		const eq = arg.indexOf("=");
		if (eq > 0 && isSensitiveArg(arg.slice(0, eq))) {
			out.push(`${arg.slice(0, eq)}=***`);
			continue;
		}
		out.push(arg);
	}
	return out.join(" ");
}

// util.promisify(exec) replacement: runs cmd through Bun's shell (string parsed
// as written) and REJECTS on non-zero exit (Bun.$ throws ShellError).
export const execP = async (cmd: string): Promise<ExecResult> => {
	const res = await Bun.$`${{ raw: cmd }}`.quiet();
	return { stdout: res.stdout.toString(), stderr: res.stderr.toString() };
};

// util.promisify(execFile) replacement: argv-only (NO shell) via Bun.spawn.
// REJECTS on non-zero exit with an error carrying stdout/stderr/code, the shape
// ssh.ts probeSshActive reads off the rejection. Aborting `signal` kills the
// child (run() maps that rejection to RunTimeoutError/RunAbortError).
export const execFileP = async (
	file: string,
	args: readonly string[] = [],
	opts?: {
		/** The runner's safe rendering, never used to launch the child. */
		readonly commandLabel?: string;
		maxBuffer?: number;
		timeout?: number;
		signal?: AbortSignal;
	} & ChildExitObserver,
): Promise<ExecResult> => {
	const maxBuffer = opts?.maxBuffer ?? 1024 * 1024;
	const timeout = opts?.timeout ?? DEFAULT_SPAWN_TIMEOUT_MS;
	const signal = opts?.signal;

	const command = opts?.commandLabel ?? `${file} ${redactArgs(args)}`.trim();
	if (signal?.aborted) {
		throw Object.assign(new SpawnAbortError(command), {
			stdout: "",
			stderr: "",
			code: 1,
		});
	}
	const proc = Bun.spawn([file, ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});

	let stdout: string;
	let stderr: string;
	let exitCode: number;
	try {
		const result = collectBoundedChild(proc, command, {
			timeoutMs: timeout,
			maxBuffer,
			...(opts?.onChildExit ? { onChildExit: opts.onChildExit } : {}),
			...(opts?.preserveChild ? { preserveChild: true } : {}),
			...(signal ? { signal } : {}),
		});
		({ stdout, stderr, exitCode } = await result);
	} catch (error) {
		if (error instanceof SpawnTimeoutError) {
			Object.assign(error, {
				stdout: error.partialStdout,
				stderr: error.partialStderr,
				code: proc.exitCode || 1,
			});
		}
		throw error;
	}

	if (exitCode !== 0) {
		throw Object.assign(new Error(`Command failed: ${command}`), {
			stdout,
			stderr,
			code: exitCode,
		});
	}

	return { stdout, stderr };
};

// Promise-based exec(), but without rejections
export async function execPNR(cmd: string) {
	try {
		const res = await execP(cmd);
		return { stdout: res.stdout, stderr: res.stderr, code: 0 };
	} catch (err) {
		// Bun.$ throws on non-zero exit but the ShellError still carries the
		// captured streams + real exit code: preserve them rather than blanking
		// the output, and log so the failure is never silently swallowed.
		const shellErr = err as {
			stdout?: unknown;
			stderr?: unknown;
			exitCode?: unknown;
		};
		const stdout = shellErr.stdout != null ? String(shellErr.stdout) : "";
		const stderr = shellErr.stderr != null ? String(shellErr.stderr) : "";
		const code = typeof shellErr.exitCode === "number" ? shellErr.exitCode : 1;
		logger.debug(`execPNR: command exited non-zero: ${cmd}`, { code, stderr });
		return { stdout, stderr, code };
	}
}

export function checkExecPathSafe(path: string) {
	try {
		fs.accessSync(path, fs.constants.R_OK);
		return true;
	} catch (_err) {
		logger.error(
			`\n\n${path} not found, double check the settings in setup.json`,
		);
		return false;
	}
}

export function checkExecPath(path: string) {
	if (!checkExecPathSafe(path)) process.exit(1);
}
