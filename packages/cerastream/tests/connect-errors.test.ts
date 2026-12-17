import { afterAll, describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { existsSync, linkSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Connect-phase failure classification (device-quality-wave2 Todo 30). Each of the
// three connect-error shapes the engine's systemd lifecycle produces must surface a
// distinct, machine-readable code so CeraUI's start-failure taxonomy can route it:
//   - ENOENT (absent socket)      -> CerastreamConnectionError.code === "absent"
//   - ECONNREFUSED (stale socket) -> CerastreamConnectionError.code === "refused"
//   - hello rejected              -> CerastreamRpcError (numeric + string dataCode)
// The mock is a hand-rolled Bun.listen unix server, mirroring transport-reconnect.

import { connect } from '../src/client.js';
import { MAX_LINE_BYTES } from '../src/constants.js';
import {
	CerastreamConnectionError,
	CerastreamRpcError,
	CerastreamTimeoutError,
} from '../src/errors.js';

const tmp = mkdtempSync(join(tmpdir(), 'cerastream-connect-err-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 1 }));

async function expectRejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error('expected the promise to reject');
		},
		(err: unknown) => err,
	);
}

describe('connect classifies control-socket failures with a machine-readable code', () => {
	test('ENOENT — an absent control socket is classified `absent`', async () => {
		const path = join(tmp, 'does-not-exist.sock');
		expect(existsSync(path)).toBe(false);

		const err = await expectRejection(connect({ socketPath: path }));

		expect(err).toBeInstanceOf(CerastreamConnectionError);
		expect((err as CerastreamConnectionError).code).toBe('absent');
	});

	test('ECONNREFUSED — a stale socket with no listener is classified `refused`', async () => {
		// Leave a genuine stale AF_UNIX socket inode: bind a listener, hardlink its
		// socket file to a sibling path, then stop the server. The server unlinks its
		// own path, but the hardlink keeps the (now unlistened) socket inode alive, so
		// connecting to it is refused — the crash leftover a restart must recover from.
		const live = join(tmp, 'refused-live.sock');
		const stale = join(tmp, 'refused-stale.sock');
		const server = Bun.listen<undefined>({
			unix: live,
			socket: { open() {}, data() {}, close() {} },
		});
		linkSync(live, stale);
		server.stop(true);
		expect(existsSync(stale)).toBe(true);

		const err = await expectRejection(connect({ socketPath: stale }));

		expect(err).toBeInstanceOf(CerastreamConnectionError);
		expect((err as CerastreamConnectionError).code).toBe('refused');
	});

	test('handshake-reject — an engine that refuses `hello` surfaces a typed RPC code', async () => {
		const path = join(tmp, 'handshake-reject.sock');
		const closed = Promise.withResolvers<void>();
		const server = startRejectingEngine(path, closed.resolve);

		try {
			const err = await expectRejection(connect({ socketPath: path }));

			expect(err).toBeInstanceOf(CerastreamRpcError);
			const rpc = err as CerastreamRpcError;
			expect(rpc.code).toBe(-32000);
			expect(rpc.dataCode).toBe('cerastream.protocol.unsupported_version');
			await closed.promise;
		} finally {
			server.stop(true);
		}
	});

	test('a timed-out Hello closes the socket that the engine accepted', async () => {
		const path = join(tmp, 'handshake-timeout.sock');
		const closed = Promise.withResolvers<void>();
		const server = Bun.listen<undefined>({
			unix: path,
			socket: {
				data() {},
				close: () => closed.resolve(),
			},
		});
		try {
			await expect(connect({ socketPath: path, requestTimeoutMs: 100 })).rejects.toBeInstanceOf(
				CerastreamTimeoutError,
			);
			await closed.promise;
		} finally {
			server.stop(true);
		}
	});

	test('fatal Hello framing preserves the framing error and gives the peer EOF', async () => {
		const path = join(tmp, 'handshake-framing.sock');
		const eof = Promise.withResolvers<void>();
		let peer: Socket | undefined;
		const server = createServer({ allowHalfOpen: true }, (socket) => {
			peer = socket;
			socket.once('end', () => eof.resolve());
			socket.once('data', () => socket.write(`${'x'.repeat(MAX_LINE_BYTES + 1)}\n`));
		});
		const listening = once(server, 'listening');
		server.listen(path);
		try {
			await listening;
			const error = await expectRejection(connect({ socketPath: path, requestTimeoutMs: 1000 }));
			if (!(error instanceof CerastreamConnectionError)) throw error;
			expect(error.code).toBe('lost');
			expect(error.cause).toBeInstanceOf(Error);
			expect(error.cause).toHaveProperty('message', expect.stringContaining('framing cap'));
			await Promise.race([
				eof.promise,
				once(server, 'close', { signal: AbortSignal.timeout(1000) }).catch(() => {
					throw new Error('peer did not receive EOF after the fatal Hello frame');
				}),
			]);
		} finally {
			peer?.destroy();
			server.close();
		}
	});
});

// A mock engine that accepts the connection but answers `hello` with a JSON-RPC
// error — the protocol-version-mismatch handshake rejection.
function startRejectingEngine(path: string, onClose: () => void) {
	return Bun.listen<undefined>({
		unix: path,
		socket: {
			open() {},
			close: onClose,
			data(socket, chunk) {
				for (const line of chunk.toString('utf8').split('\n')) {
					if (line.length === 0) continue;
					const msg = JSON.parse(line) as {
						id?: number | string;
						method?: string;
					};
					if (msg.method !== 'hello') continue;
					const reply = {
						jsonrpc: '2.0',
						id: msg.id ?? null,
						error: {
							code: -32000,
							message: 'unsupported protocol version',
							data: { code: 'cerastream.protocol.unsupported_version' },
						},
					};
					socket.write(`${JSON.stringify(reply)}\n`);
					socket.flush();
				}
			},
		},
	});
}
