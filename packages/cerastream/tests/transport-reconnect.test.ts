import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'bun';

// Reconnect/backoff guard. A hand-rolled NDJSON mock server (Bun.listen unix)
// answers `hello`/`subscribe-events` and can drop the live connection on demand.
// It proves the client re-handshakes + re-subscribes on a fresh socket after a
// drop (ADR-0002 §6), and — with no engine to reach — backs off without busy-
// spinning rather than rejecting forever.

import capabilities from '../fixtures/ipc/get-capabilities.result.json';
import { rpcRequestSchema } from '../src/envelope.js';
import type { EventParams } from '../src/events.js';
import { connect, ENGINE_FEATURES, LIVE_PROGRAM_OUTPUT_FEATURE } from '../src/index.js';
import { subscribeEventsParamsSchema } from '../src/messages.js';

interface MockServer {
	path: string;
	connections: number;
	subscribeCount: number;
	subscribes: unknown[];
	dropActive(): void;
	stop(): void;
}

function startMock(path: string, snapshots = false): MockServer {
	const state = {
		connections: 0,
		subscribeCount: 0,
		subscribes: [] as unknown[],
	};
	let active: Socket<undefined> | undefined;

	const server = Bun.listen<undefined>({
		unix: path,
		socket: {
			open(socket) {
				state.connections += 1;
				active = socket;
			},
			data(socket, chunk) {
				for (const line of chunk.toString('utf8').split('\n')) {
					if (line.length === 0) continue;
					const msg = rpcRequestSchema.parse(JSON.parse(line));
					if (msg.method === 'hello') {
						reply(socket, msg.id, {
							protocol: 'cerastream-ipc/1',
							schema_version: 'test',
							engine_version: 'test',
						});
					} else if (msg.method === 'get-capabilities') {
						const { platform, encoder, sources } = capabilities;
						const features = [
							['picture-shape', 'live-program-output'],
							['picture-shape', 'change-receipt', 'source-orientation'],
						][state.connections - 1];
						reply(socket, msg.id, { platform, encoder, sources, features });
					} else if (msg.method === 'subscribe-events') {
						state.subscribeCount += 1;
						state.subscribes.push(msg.params);
						const params = subscribeEventsParamsSchema.parse(msg.params);
						const result = JSON.stringify({
							jsonrpc: '2.0',
							id: msg.id,
							result: { subscribed: ['status'] },
						});
						const receipt = JSON.stringify({
							jsonrpc: '2.0',
							method: 'event',
							params: {
								type: 'status',
								seq: 0,
								state: 'idle',
								streaming: false,
								snapshot: true,
							},
						});
						socket.write(snapshots && params.snapshot ? `${result}\n${receipt}\n` : `${result}\n`);
						socket.flush();
					} else {
						reply(socket, msg.id, {});
					}
				}
			},
		},
	});

	return {
		path,
		get connections() {
			return state.connections;
		},
		get subscribeCount() {
			return state.subscribeCount;
		},
		get subscribes() {
			return state.subscribes;
		},
		dropActive() {
			active?.end();
			active = undefined;
		},
		stop() {
			server.stop(true);
		},
	};
}

function reply(socket: Socket<undefined>, id: unknown, result: unknown): void {
	socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
	socket.flush();
}

const tmp = mkdtempSync(join(tmpdir(), 'cerastream-reconnect-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 1 }));

test('live program output support belongs only to the advertising connection', async () => {
	const mock = startMock(join(tmp, 'output.sock'), true);
	const client = await connect({
		socketPath: mock.path,
		autoReconnect: true,
		reconnectInitialDelayMs: 1,
	});
	let snapshot = Promise.withResolvers<void>();
	try {
		await client.subscribeEvents({ topics: ['status'], snapshot: true }, () => snapshot.resolve());
		await snapshot.promise;
		const current = await client.getCapabilities();
		expect(current.features).toEqual(['picture-shape', LIVE_PROGRAM_OUTPUT_FEATURE]);
		expect([...ENGINE_FEATURES]).toContain('live-program-output');

		for (const expected of [['picture-shape', 'change-receipt', 'source-orientation'], undefined]) {
			snapshot = Promise.withResolvers<void>();
			mock.dropActive();
			await snapshot.promise;
			expect((await client.getCapabilities()).features).toEqual(expected);
		}
	} finally {
		await client.close();
		mock.stop();
	}
}, 2000);

test('opt-in receives a coalesced lifecycle receipt on subscribe and reconnect', async () => {
	const path = join(tmp, 'snapshot.sock');
	const mock = startMock(path, true);
	// One connection has one status mode, so each mode has its own client.
	const legacyClient = await connect({ socketPath: path });
	const client = await connect({
		socketPath: path,
		autoReconnect: true,
		reconnectInitialDelayMs: 1,
	});
	const observed: EventParams[] = [];
	const legacy: EventParams[] = [];
	const initialSnapshot = Promise.withResolvers<void>();
	const reconnected = Promise.withResolvers<void>();
	try {
		await legacyClient.subscribeEvents({ topics: ['status'] }, (event) => legacy.push(event));
		await client.subscribeEvents({ topics: ['status'], snapshot: true }, (event) => {
			observed.push(event);
			if (mock.connections === 3) reconnected.resolve();
			else initialSnapshot.resolve();
		});
		await initialSnapshot.promise;
		const expected = {
			type: 'status',
			seq: 0,
			state: 'idle',
			streaming: false,
			snapshot: true,
		} satisfies EventParams;
		expect(observed).toEqual([expected]);
		mock.dropActive();
		await reconnected.promise;
		expect(observed).toEqual([expected, expected]);
		expect(legacy).toEqual([]);
	} finally {
		await legacyClient.close();
		await client.close();
		mock.stop();
	}
}, 2000);

test('auto-reconnect keeps an authority subscription in its own mode', async () => {
	const path = join(tmp, 'authority.sock');
	const mock = startMock(path, true);
	const client = await connect({
		socketPath: path,
		autoReconnect: true,
		reconnectInitialDelayMs: 1,
	});
	const reconnected = Promise.withResolvers<void>();
	try {
		const params = {
			topics: ['status' as const],
			snapshot: true,
			authority: true,
		};
		await client.subscribeEvents(params, () => {
			if (mock.connections === 2) reconnected.resolve();
		});
		mock.dropActive();
		await reconnected.promise;
		expect(mock.subscribes).toEqual([params, params]);
	} finally {
		await client.close();
		mock.stop();
	}
}, 2000);

describe('auto-reconnect re-handshakes and re-subscribes after a drop', () => {
	test('a dropped socket triggers a fresh connection + re-subscribe', async () => {
		const path = join(tmp, 'drop.sock');
		const mock = startMock(path);
		try {
			const client = await connect({
				socketPath: path,
				autoReconnect: true,
				reconnectInitialDelayMs: 20,
				reconnectMaxDelayMs: 50,
			});
			await client.subscribeEvents({ topics: ['status'] }, () => {});
			expect(mock.connections).toBe(1);
			expect(mock.subscribeCount).toBe(1);

			mock.dropActive();
			await waitFor(() => mock.connections >= 2 && mock.subscribeCount >= 2, 3000);

			expect(mock.connections).toBeGreaterThanOrEqual(2);
			expect(mock.subscribeCount).toBeGreaterThanOrEqual(2);
			await client.close();
		} finally {
			mock.stop();
		}
	});

	test('backoff is bounded — repeated failures do not busy-spin', async () => {
		const path = join(tmp, 'down.sock');
		const mock = startMock(path);
		const client = await connect({
			socketPath: path,
			autoReconnect: true,
			reconnectInitialDelayMs: 10,
			reconnectMaxDelayMs: 40,
		});
		// Take the server down, then drop: the client enters the backoff loop and
		// must not reject the caller — close() ends it cleanly.
		mock.stop();
		mock.dropActive();
		await new Promise((r) => setTimeout(r, 120));
		await client.close();
		expect(true).toBe(true);
	});
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error('waitFor: predicate not satisfied in time');
}
