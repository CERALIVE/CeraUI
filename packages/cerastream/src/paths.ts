import { execSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
	CERASTREAM_BIN,
	CONTROL_SOCKET_NAME,
	DEFAULT_IPC_DIR,
	IPC_DIR_ENV,
	PREVIEW_SOCKET_NAME,
} from './constants.js';

// Socket-path + engine-exec helpers (ADR-0002 §3). They resolve the runtime IPC
// dir from the CERASTREAM_IPC_DIR override (then the explicit arg), defaulting to
// /run/cerastream. cerastream is a systemd-owned service (ADR-0005) — CeraUI
// connects to these sockets, it never spawns the engine, so getCerastreamExec
// exists only for parity/tooling.

/** Resolve the IPC runtime dir: explicit override → {@link IPC_DIR_ENV} → default. */
export function resolveIpcDir(override?: string): string {
	if (override) return override;
	const fromEnv = process.env[IPC_DIR_ENV];
	return fromEnv && fromEnv.length > 0 ? fromEnv : DEFAULT_IPC_DIR;
}

/** Resolve the control-plane socket path within the (possibly overridden) IPC dir. */
export function controlSocketPath(dir?: string): string {
	return join(resolveIpcDir(dir), CONTROL_SOCKET_NAME);
}

/** Resolve the legacy v1 path only. The engine does not bind this socket. */
export function previewSocketPath(dir?: string): string {
	return join(resolveIpcDir(dir), PREVIEW_SOCKET_NAME);
}

/**
 * Resolve the cerastream engine executable path. Resolution order: an explicit
 * file path → a directory containing the binary → `which cerastream` →
 * `/usr/bin/cerastream` → the bare name (let PATH decide).
 */
export function getCerastreamExec(execPath?: string): string {
	if (execPath) {
		if (isFile(execPath)) return execPath;
		const inDir = join(execPath, CERASTREAM_BIN);
		if (isFile(inDir)) return inDir;
		return execPath.endsWith(CERASTREAM_BIN) ? execPath : join(execPath, CERASTREAM_BIN);
	}
	const onPath = findInPath(CERASTREAM_BIN);
	if (onPath) return onPath;
	const systemPath = `/usr/bin/${CERASTREAM_BIN}`;
	if (existsSync(systemPath)) return systemPath;
	return CERASTREAM_BIN;
}

function isFile(p: string): boolean {
	try {
		return statSync(p).isFile();
	} catch {
		return false;
	}
}

function findInPath(name: string): string | undefined {
	try {
		const out = execSync(`command -v ${name}`, {
			encoding: 'utf-8',
			stdio: ['pipe', 'pipe', 'pipe'],
		}).trim();
		const first = out.split('\n')[0]?.trim();
		if (first && existsSync(first)) return first;
	} catch {
		// not found on PATH
	}
	return undefined;
}

export { CONTROL_SOCKET_NAME, DEFAULT_IPC_DIR, PREVIEW_SOCKET_NAME };
