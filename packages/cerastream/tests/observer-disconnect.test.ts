import { afterAll, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'bun';
import type { z } from 'zod';

// A quiet observer (no RPC in flight) must learn at once that its connection
// closed: before any later snapshot, and exactly once per closure, whether or
// not the client reconnects. Every peer here is a real Unix socket.

import { type ConnectOptions, connect } from '../src/client.js';
import { MAX_LINE_BYTES } from '../src/constants.js';
import { rpcRequestSchema } from '../src/envelope.js';
import {
	CerastreamConnectionError,
	CerastreamProtocolError,
	CerastreamRpcError,
} from '../src/errors.js';
import {
	eventTopicSchema,
	type SubscribeEventsParams,
	subscribeEventsParamsSchema,
} from '../src/messages.js';
import { LineSocket, type LineSocketHandlers } from '../src/transport.js';

type Request = z.infer<typeof rpcRequestSchema>;

interface Conn {
	readonly ordinal: number;
	send(...messages: object[]): void;
	/** Write `messages`, then close, in one go. */
	drop(...messages: object[]): void;
}

interface PeerState {
	conn: Conn;
	buffer: string;
	outgoing: Buffer;
}

const tmp = mkdtempSync(join(tmpdir(), 'cerastream-observer-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 1 }));

let peers = 0;

function startPeer(
	name: string,
	onRequest: (conn: Conn, request: Request) => void,
	onClose?: (conn: Conn) => void,
) {
	const path = join(tmp, `${name}-${++peers}.sock`);
	const conns: Conn[] = [];
	const frame = (messages: object[]): string =>
		messages.map((message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`).join('');
	const pump = (socket: Socket<PeerState>): void => {
		const written = socket.write(socket.data.outgoing);
		if (written > 0) socket.data.outgoing = socket.data.outgoing.subarray(written);
	};
	const server = Bun.listen<PeerState>({
		unix: path,
		socket: {
			open(socket) {
				const conn: Conn = {
					ordinal: conns.length + 1,
					send(...messages) {
						socket.data.outgoing = Buffer.concat([
							socket.data.outgoing,
							Buffer.from(frame(messages)),
						]);
						pump(socket);
					},
					drop(...messages) {
						socket.end(frame(messages));
					},
				};
				conns.push(conn);
				socket.data = { conn, buffer: '', outgoing: Buffer.alloc(0) };
			},
			drain: pump,
			close: (socket) => onClose?.(socket.data.conn),
			data(socket, chunk) {
				const lines = (socket.data.buffer + chunk.toString('utf8')).split('\n');
				socket.data.buffer = lines.pop() ?? '';
				for (const line of lines) {
					onRequest(socket.data.conn, rpcRequestSchema.parse(JSON.parse(line)));
				}
			},
		},
	});
	return {
		path,
		conn(ordinal: number): Conn {
			const conn = conns[ordinal - 1];
			if (!conn) throw new Error(`no connection ${ordinal}`);
			return conn;
		},
		get connections() {
			return conns.length;
		},
		stop: () => server.stop(true),
	};
}

const welcome = (conn: Conn, request: Request) => ({
	id: request.id,
	result: {
		protocol: 'cerastream-ipc/1',
		schema_version: 'test',
		engine_version: `${conn.ordinal}`,
	},
});
const subscribed = (request: Request) => ({
	id: request.id,
	result: { subscribed: ['status'] },
});
const refused = (request: Request) => ({
	id: request.id,
	error: { code: -32603, message: 'refused by the peer' },
});
const status = (seq: number, snapshot: boolean) => ({
	method: 'event',
	params: {
		type: 'status',
		seq,
		state: 'streaming',
		streaming: true,
		...(snapshot ? { snapshot } : {}),
	},
});

const bitrate = (seq: number) => ({
	method: 'event',
	params: { type: 'bitrate', seq, current_bitrate: 1000, max_bitrate: 1000 },
});

/** Answer Hello and subscribe; the snapshot's `seq` is the connection's ordinal. */
function serve(conn: Conn, request: Request): void {
	if (request.method === 'hello') conn.send(welcome(conn, request));
	else if (request.method === 'subscribe-events') {
		conn.send(subscribed(request), status(conn.ordinal, true));
	}
}

function recorder() {
	const entries: string[] = [];
	let wake = Promise.withResolvers<void>();
	return {
		entries,
		add(entry: string): void {
			entries.push(entry);
			wake.resolve();
			wake = Promise.withResolvers<void>();
		},
		async until(count: number): Promise<void> {
			while (entries.length < count) await wake.promise;
		},
	};
}

const OBSERVE = {
	topics: ['status' as const],
	snapshot: true,
	authority: true,
};

async function observe(
	path: string,
	options: Partial<ConnectOptions> = {},
	params: SubscribeEventsParams = OBSERVE,
) {
	const log = recorder();
	const losses: CerastreamConnectionError[] = [];
	const helloAtSnapshot: string[] = [];
	const client = await connect({
		socketPath: path,
		requestTimeoutMs: 1000,
		...options,
	});
	const subscription = await client.subscribeEvents(
		params,
		(event) => {
			if (event.type !== 'status') return;
			if (event.snapshot) helloAtSnapshot.push(client.hello.engine_version);
			log.add(`${event.snapshot ? 'snapshot' : 'event'} ${event.seq}`);
		},
		{
			onDisconnect(error) {
				losses.push(error);
				log.add('lost');
			},
		},
	);
	await log.until(1);
	return { client, subscription, log, losses, helloAtSnapshot };
}

const AUTO = {
	autoReconnect: true,
	reconnectInitialDelayMs: 1,
	reconnectMaxDelayMs: 2,
};

test('auto-reconnect: a quiet observer learns of each closure once, before any later snapshot', async () => {
	const third = Promise.withResolvers<() => void>();
	const peer = startPeer('auto', (conn, request) => {
		if (request.method === 'hello' && conn.ordinal === 2) {
			conn.send({
				id: request.id,
				error: { code: -32603, message: 'first reconnect refused' },
			});
		} else if (request.method === 'hello' && conn.ordinal === 3) {
			third.resolve(() => conn.send(welcome(conn, request)));
		} else serve(conn, request);
	});
	const { client, log, losses, helloAtSnapshot } = await observe(peer.path, AUTO);
	try {
		peer.conn(1).drop();
		const admit = await third.promise;
		// The first reconnect has failed and the second has not been admitted yet.
		expect(log.entries).toEqual(['snapshot 1', 'lost']);
		expect(losses[0]).toMatchObject({
			name: 'CerastreamConnectionError',
			code: 'lost',
		});
		admit();
		await log.until(3);
		expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 3']);

		peer.conn(3).drop();
		await log.until(5);
		expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 3', 'lost', 'snapshot 4']);
		expect(losses).toHaveLength(2);
		expect(helloAtSnapshot).toEqual(['1', '3', '4']);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test('auto-reconnect: only a re-subscribed connection can be lost again', async () => {
	const peer = startPeer('partial', (conn, request) => {
		if (request.method === 'subscribe-events' && conn.ordinal === 2) {
			conn.drop(); // never acknowledged: still the first closure
		} else if (request.method === 'subscribe-events' && conn.ordinal === 3) {
			conn.drop(subscribed(request)); // acknowledged, lost before its snapshot
		} else if (request.method === 'subscribe-events' && conn.ordinal === 4) {
			conn.drop(subscribed(request), status(4, true)); // snapshot and loss together
		} else serve(conn, request);
	});
	const { client, log } = await observe(peer.path, AUTO);
	try {
		peer.conn(1).drop();
		await log.until(6);
		expect(log.entries).toEqual(['snapshot 1', 'lost', 'lost', 'snapshot 4', 'lost', 'snapshot 5']);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test('manual reconnect: one loss after the last frame, and a new client starts with a snapshot', async () => {
	const peer = startPeer('manual', serve);
	const first = await observe(peer.path);
	try {
		peer.conn(1).drop(status(7, false));
		await first.log.until(3);
		expect(first.log.entries).toEqual(['snapshot 1', 'event 7', 'lost']);
		expect(first.losses[0]?.code).toBe('lost');
		expect(peer.connections).toBe(1);
		expect(await rejection(first.client.getCapabilities())).toMatchObject({
			code: 'closed',
		});

		const second = await observe(peer.path);
		expect(second.log.entries).toEqual(['snapshot 2']);
		expect(first.log.entries).toEqual(['snapshot 1', 'event 7', 'lost']);
		await second.client.close();
	} finally {
		await first.client.close();
		peer.stop();
	}
}, 5000);

test('the loss is delivered before a pending request rejects with the same error', async () => {
	const peer = startPeer('pending', (conn, request) => {
		if (request.method === 'get-capabilities') conn.drop();
		else serve(conn, request);
	});
	const { client, log, losses } = await observe(peer.path);
	try {
		const rejected = await client.getCapabilities().catch((error: unknown) => {
			log.add('rejected');
			return error;
		});
		expect(log.entries).toEqual(['snapshot 1', 'lost', 'rejected']);
		expect(rejected).toBe(losses[0]);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test('a fatal framing error is a loss that carries its cause', async () => {
	const peer = startPeer('framing', serve);
	const { client, log, losses } = await observe(peer.path);
	try {
		peer.conn(1).send({ filler: 'x'.repeat(MAX_LINE_BYTES) });
		await log.until(2);
		expect(log.entries).toEqual(['snapshot 1', 'lost']);
		expect(String(losses[0]?.cause)).toContain('framing cap');
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test('closing the client or the subscription is not a loss', async () => {
	const peer = startPeer('intentional', (conn, request) => {
		if (request.method === 'get-capabilities') conn.drop();
		else serve(conn, request);
	});
	const closedClient = await observe(peer.path, AUTO);
	await closedClient.client.close();

	const closedSubscription = await observe(peer.path);
	try {
		closedSubscription.subscription.close();
		// The rejection proves the client has processed the closure.
		expect(await rejection(closedSubscription.client.getCapabilities())).toMatchObject({
			code: 'lost',
		});
		expect(closedSubscription.log.entries).toEqual(['snapshot 2']);
		expect(closedClient.log.entries).toEqual(['snapshot 1']);
		expect(peer.connections).toBe(2);
	} finally {
		await closedSubscription.client.close();
		peer.stop();
	}
}, 5000);

const LATE: SubscribeEventsParams[] = [OBSERVE, { topics: ['bitrate'] }];

test.each(LATE)(
	'a subscription made during an abandoned reconnect learns nothing from it: %j',
	async (params) => {
		const held: Request[] = [];
		const restoring = Promise.withResolvers<void>();
		const third = Promise.withResolvers<() => void>();
		const peer = startPeer('abandoned', (conn, request) => {
			if (conn.ordinal === 2 && request.method === 'subscribe-events') {
				held.push(request);
				if (held.length === 1) restoring.resolve();
			} else if (conn.ordinal === 2 && request.method === 'get-capabilities') {
				// Everything the late subscriber sent has arrived: serve it, refuse the rest.
				const [restore, ...late] = held;
				for (const extra of late) conn.send(subscribed(extra), status(2, true));
				if (restore) conn.send(refused(restore));
				conn.send(refused(request));
			} else if (conn.ordinal === 3 && request.method === 'hello') {
				third.resolve(() => conn.send(welcome(conn, request)));
			} else serve(conn, request);
		});
		const { client, log } = await observe(peer.path, AUTO);
		try {
			peer.conn(1).drop();
			await restoring.promise;
			const late: string[] = [];
			const subscription = client
				.subscribeEvents(params, () => late.push('event'), {
					onDisconnect: () => late.push('lost'),
				})
				.catch((error: unknown) => error);
			await client.getCapabilities().catch(() => {});
			const admit = await third.promise;
			expect(log.entries).toEqual(['snapshot 1', 'lost']);
			expect(await subscription).toMatchObject({
				name: 'CerastreamConnectionError',
				code: 'lost',
			});
			expect(held).toHaveLength(1);
			admit();
			await log.until(3);
			expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 3']);
			expect(late).toEqual([]);
		} finally {
			await client.close();
			peer.stop();
		}
	},
	5000,
);

test.each(['hello', 'subscribe-events'])(
	'a same-mode subscription made while the reconnect awaits %s joins its one snapshot',
	async (phase) => {
		const held = Promise.withResolvers<() => void>();
		const subscribes: unknown[] = [];
		const peer = startPeer('joined', (conn, request) => {
			if (conn.ordinal === 2 && request.method === 'subscribe-events') {
				subscribes.push(request.params);
			}
			if (conn.ordinal === 2 && request.method === phase && subscribes.length < 2) {
				held.resolve(() => serve(conn, request));
			} else if (request.method === 'get-capabilities') conn.send(refused(request));
			else serve(conn, request);
		});
		const { client, log, helloAtSnapshot } = await observe(peer.path, AUTO);
		const late = recorder();
		const lateHello: string[] = [];
		try {
			peer.conn(1).drop();
			const release = await held.promise;
			const joined = client.subscribeEvents(
				OBSERVE,
				(event) => {
					if (event.type !== 'status') return;
					lateHello.push(client.hello.engine_version);
					late.add(`snapshot ${event.seq}`);
				},
				{ onDisconnect: () => late.add('lost') },
			);
			// The peer has seen everything sent so far once this is answered.
			await client.getCapabilities().catch(() => {});
			release();
			expect((await joined).result).toEqual({ subscribed: ['status'] });
			await late.until(1);
			// A second snapshot, if one had been requested, would precede this reply.
			await client.getCapabilities().catch(() => {});
			expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 2']);
			expect(late.entries).toEqual(['snapshot 2']);
			expect(subscribes).toEqual([OBSERVE]);
			expect(helloAtSnapshot).toEqual(['1', '2']);
			expect(lateHello).toEqual(['2']);

			peer.conn(2).drop();
			await late.until(3);
			expect(log.entries.slice(3)).toEqual(['lost', 'snapshot 3']);
			expect(late.entries.slice(1)).toEqual(['lost', 'snapshot 3']);
		} finally {
			await client.close();
			peer.stop();
		}
	},
	5000,
);

const SNAPSHOT: SubscribeEventsParams = { topics: ['status'], snapshot: true };
const LEGACY: SubscribeEventsParams = { topics: ['status'] };

interface Held {
	release(): void;
}

/** A peer with the daemon's rules: one replaceable topic set and one status mode per socket. */
function startDaemon(
	name: string,
	hold?: (conn: Conn, request: Request) => boolean,
	onClose?: (conn: Conn) => void,
) {
	const sockets = new Map<number, { topics: string[]; mode: string | undefined }>();
	const subscribes: { conn: number; id: number | string; params: unknown }[] = [];
	const held = Promise.withResolvers<Held>();
	const daemon = { state: 'streaming', snapshots: true };
	const snapshot = (conn: Conn) => ({
		method: 'event',
		params: {
			...status(conn.ordinal, true).params,
			state: daemon.state,
			streaming: daemon.state === 'streaming',
		},
	});
	const answer = (conn: Conn, request: Request): void => {
		if (request.method === 'hello') {
			conn.send(welcome(conn, request));
			return;
		}
		if (request.method !== 'subscribe-events') {
			conn.send(refused(request));
			return;
		}
		const params = subscribeEventsParamsSchema.parse(request.params ?? {});
		const topics = params.topics ?? [...eventTopicSchema.options];
		const socket = sockets.get(conn.ordinal);
		const mode = topics.includes('status')
			? `${params.snapshot === true}/${params.authority === true}`
			: undefined;
		const invalid = params.authority === true && !(mode && params.snapshot);
		if (invalid || (mode && socket?.mode && mode !== socket.mode)) {
			const error = {
				code: -32602,
				message: 'refused by the daemon',
				data: { code: 'cerastream.params.invalid' },
			};
			conn.send({ id: request.id, error });
			return;
		}
		sockets.set(conn.ordinal, { topics, mode: mode ?? socket?.mode });
		const reply = { id: request.id, result: { subscribed: topics } };
		const sends = mode && params.snapshot && daemon.snapshots;
		conn.send(reply, ...(sends ? [snapshot(conn)] : []));
	};
	const peer = startPeer(
		name,
		(conn, request) => {
			if (request.method === 'subscribe-events') {
				subscribes.push({
					conn: conn.ordinal,
					id: request.id,
					params: request.params,
				});
			}
			if (hold?.(conn, request)) held.resolve({ release: () => answer(conn, request) });
			else answer(conn, request);
		},
		onClose,
	);
	return {
		...peer,
		daemon,
		held: held.promise,
		lastId: (): number | string => subscribes.at(-1)?.id ?? 0,
		paramsOn: (ordinal: number) =>
			subscribes.filter(({ conn }) => conn === ordinal).map(({ params }) => params),
		/** Push a live lifecycle edge, if this socket is still subscribed to it. */
		edge(ordinal: number, seq: number): void {
			if (!sockets.get(ordinal)?.topics.includes('status')) return;
			peer.conn(ordinal).send(status(seq, false));
		},
	};
}

/** What `call` rejected with. `expect().rejects` would block on one that never settles. */
function rejection(call: Promise<unknown>): Promise<unknown> {
	return call.then(
		() => new Error('it did not reject'),
		(error: unknown) => error,
	);
}

/** Returns once the client has read everything the peer has sent so far. */
async function settled(client: { getCapabilities(): Promise<unknown> }): Promise<void> {
	const answer = await client.getCapabilities().catch((error: unknown) => error);
	expect(answer).toBeInstanceOf(CerastreamRpcError);
}

const holdOnce = (phase: string) => {
	let done = false;
	return (conn: Conn, request: Request): boolean => {
		if (done || conn.ordinal !== 2 || request.method !== phase) return false;
		done = true;
		return true;
	};
};

const ADDITIONS: [string, SubscribeEventsParams, string[]][] = [
	['bitrate', { topics: ['bitrate'] }, ['status', 'bitrate']],
	['no topics', { topics: [] }, ['status']],
	['status and bitrate', { ...OBSERVE, topics: ['status', 'bitrate'] }, ['status', 'bitrate']],
];

for (const phase of ['hello', 'subscribe-events']) {
	test.each(ADDITIONS)(
		`adding %s while the reconnect awaits ${phase} keeps the observer's lifecycle feed`,
		async (_name, params, union) => {
			const peer = startDaemon('addition', holdOnce(phase));
			const { client, log } = await observe(peer.path, AUTO);
			const late = recorder();
			try {
				peer.conn(1).drop();
				const { release } = await peer.held;
				const added = client.subscribeEvents(params, () => {}, {
					onDisconnect: () => late.add('lost'),
				});
				await settled(client);
				release();
				expect((await added).result.subscribed).toEqual(params.topics ?? []);
				peer.edge(2, 50);
				await settled(client);
				// One recovery snapshot, then the edge sent after the late subscription.
				expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 2', 'event 50']);
				expect(peer.paramsOn(2).at(-1)).toEqual({ ...OBSERVE, topics: union });
				if (phase === 'hello' && params.topics?.length) {
					expect(peer.paramsOn(2)).toHaveLength(1);
				}

				peer.conn(2).drop();
				await log.until(6);
				expect(log.entries.slice(4)).toEqual(['lost', 'snapshot 3']);
				expect(late.entries).toEqual(['lost']);
			} finally {
				await client.close();
				peer.stop();
			}
		},
		5000,
	);
}

test.each([true, false])(
	'a second subscription on a live socket keeps the first one fed (first awaited: %j)',
	async (awaited) => {
		const peer = startDaemon('live');
		const client = await connect({ socketPath: peer.path });
		const log = recorder();
		try {
			const first = client.subscribeEvents(OBSERVE, (event) => {
				if (event.type === 'status') log.add(event.snapshot ? 'snapshot' : 'edge');
			});
			if (awaited) await first;
			const second = await client.subscribeEvents({ topics: ['bitrate'] }, (event) => {
				log.add(`second ${event.type}`);
			});
			await first;
			expect(second.result).toEqual({ subscribed: ['bitrate'] });
			peer.edge(1, 50);
			await settled(client);
			expect(log.entries).toEqual(['snapshot', 'edge']);
			expect(peer.paramsOn(1)).toEqual([OBSERVE, { ...OBSERVE, topics: ['status', 'bitrate'] }]);
		} finally {
			await client.close();
			peer.stop();
		}
	},
	5000,
);

test.each([
	[OBSERVE, SNAPSHOT],
	[OBSERVE, LEGACY],
	[SNAPSHOT, OBSERVE],
	[SNAPSHOT, LEGACY],
	[OBSERVE, { topics: ['bitrate' as const], authority: true }],
])(
	'a %j observer refuses %j before the wire, live and during a restore',
	async (observed, params) => {
		const refusal = {
			name: 'CerastreamRpcError',
			code: -32602,
			dataCode: 'cerastream.params.invalid',
		};
		const peer = startDaemon('conflict', holdOnce('hello'));
		const { client, log } = await observe(peer.path, AUTO, observed);
		const attempt = () => client.subscribeEvents(params, () => {}).catch((error: unknown) => error);
		try {
			expect(await attempt()).toMatchObject(refusal);
			peer.conn(1).drop();
			const { release } = await peer.held;
			expect(await attempt()).toMatchObject(refusal);
			release();
			await log.until(3);
			peer.edge(2, 50);
			await settled(client);
			expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 2', 'event 50']);
			expect([peer.paramsOn(1), peer.paramsOn(2)]).toEqual([[observed], [observed]]);
		} finally {
			await client.close();
			peer.stop();
		}
	},
	5000,
);

test('authority without a status snapshot is refused even when a reconnect restores nothing', async () => {
	const peer = startDaemon('invalid', holdOnce('hello'));
	const client = await connect({ socketPath: peer.path, ...AUTO });
	const attempt = () =>
		client
			.subscribeEvents({ topics: ['status'], authority: true }, () => {})
			.catch((error: unknown) => error);
	try {
		peer.conn(1).drop();
		const { release } = await peer.held;
		const refusal = attempt();
		await settled(client);
		release();
		expect(await refusal).toMatchObject({
			name: 'CerastreamRpcError',
			code: -32602,
		});
		expect(peer.paramsOn(2)).toEqual([]);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

const PLAIN_FIRST = ['hello', 'subscribe-events'].flatMap((phase) =>
	[SNAPSHOT, OBSERVE].map((params) => [phase, params] as const),
);

test.each(PLAIN_FIRST)(
	'a plain status observer refuses another mode before the wire, live and while its restore awaits %s: %j',
	async (phase, params) => {
		const peer = startDaemon('plain', holdOnce(phase));
		const client = await connect({
			socketPath: peer.path,
			requestTimeoutMs: 1000,
			...AUTO,
		});
		const log = recorder();
		const attempt = () => client.subscribeEvents(params, () => {}).catch((error: unknown) => error);
		const refusal = {
			name: 'CerastreamRpcError',
			code: -32602,
			dataCode: 'cerastream.params.invalid',
		};
		try {
			await client.subscribeEvents(
				LEGACY,
				(event) => {
					if (event.type === 'status')
						log.add(`${event.snapshot ? 'snapshot' : 'event'} ${event.seq}`);
				},
				{ onDisconnect: () => log.add('lost') },
			);
			expect(await attempt()).toMatchObject(refusal);
			peer.conn(1).drop();
			const { release } = await peer.held;
			expect(await attempt()).toMatchObject(refusal);
			release();
			await settled(client); // Hello has been read, so the restore has been sent.
			await settled(client);
			peer.conn(2).send(status(40, true)); // A frame in a mode it never asked for.
			peer.edge(2, 50);
			await settled(client);
			expect(log.entries).toEqual(['lost', 'event 50']);
			expect([peer.paramsOn(1), peer.paramsOn(2)]).toEqual([[LEGACY], [LEGACY]]);
		} finally {
			await client.close();
			peer.stop();
		}
	},
	5000,
);

test.each([false, true])(
	'a closed observer leaves its status mode pinned to the socket (mid-restore: %j)',
	async (restoring) => {
		const peer = startDaemon('pinned', holdOnce('subscribe-events'));
		const { client, subscription } = await observe(peer.path, AUTO);
		const ordinal = restoring ? 2 : 1;
		try {
			let release = (): void => {};
			if (restoring) {
				peer.conn(1).drop();
				({ release } = await peer.held);
			}
			subscription.close();
			const late = client.subscribeEvents(LEGACY, () => {}).catch((error: unknown) => error);
			await settled(client);
			release();
			expect(await late).toMatchObject({
				name: 'CerastreamRpcError',
				message: 'Changing status snapshot or authority mode requires a new connection',
			});
			expect(peer.paramsOn(ordinal)).toEqual([OBSERVE]);
		} finally {
			await client.close();
			peer.stop();
		}
	},
	5000,
);

test('a new connection can take a new status mode', async () => {
	const peer = startDaemon('repinned', holdOnce('hello'));
	const { client, subscription } = await observe(peer.path, AUTO);
	try {
		subscription.close();
		peer.conn(1).drop();
		const { release } = await peer.held;
		const late = client.subscribeEvents(LEGACY, () => {});
		await settled(client);
		release();
		expect((await late).result).toEqual({ subscribed: ['status'] });
		expect(peer.paramsOn(2)).toEqual([LEGACY]);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test('a snapshot that changed while topics were added reaches the observer', async () => {
	const peer = startDaemon('changed', holdOnce('subscribe-events'));
	const { client, log } = await observe(peer.path, AUTO);
	const states: string[] = [];
	try {
		await client.subscribeEvents(OBSERVE, (event) => {
			if (event.type === 'status') states.push(event.state);
		});
		peer.conn(1).drop();
		const { release } = await peer.held;
		const added = client.subscribeEvents({ topics: ['bitrate'] }, () => {});
		await settled(client);
		release();
		peer.daemon.state = 'idle';
		await added;
		await settled(client);
		expect(states).toEqual(['streaming', 'streaming', 'idle']);
		expect(log.entries.slice(-2)).toEqual(['snapshot 2', 'snapshot 2']);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test('a reconnect still delivers its snapshot after an addition lost its own', async () => {
	const peer = startDaemon('owed');
	const { client, log } = await observe(peer.path, AUTO);
	try {
		peer.daemon.snapshots = false;
		await client.subscribeEvents({ topics: ['bitrate'] }, () => {});
		peer.daemon.snapshots = true;
		peer.conn(1).drop();
		await log.until(3);
		expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 2']);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

const DYING = ['lost', 'closed'].flatMap((code) =>
	[{ topics: ['bitrate' as const] }, OBSERVE].map((params) => [code, params] as const),
);

test.each(DYING)(
	'a waiter whose restored socket dies with the acknowledgement is told %s: %j',
	async (code, params) => {
		const peer = startDaemon('waiter', holdOnce('subscribe-events'));
		const client = await connect({ socketPath: peer.path, ...AUTO });
		const recovered = Promise.withResolvers<void>();
		const events: string[] = [];
		try {
			await client.subscribeEvents(OBSERVE, (event) => {
				if (event.type !== 'status') return;
				if (client.hello.engine_version === '3') recovered.resolve();
				if (client.hello.engine_version !== '2') return;
				if (code === 'lost') throw new Error('handler bug');
				void client.close();
			});
			peer.conn(1).drop();
			const { release } = await peer.held;
			const waiter = client
				.subscribeEvents(params, (event) => events.push(event.type))
				.catch((error: unknown) => error);
			await settled(client);
			release();
			expect(await waiter).toMatchObject({
				name: 'CerastreamConnectionError',
				code,
			});
			if (code === 'lost') {
				// A rejected subscription is not restored behind its caller's back.
				await recovered.promise;
				await settled(client);
				expect(peer.paramsOn(3)).toEqual([OBSERVE]);
			}
			expect(events).toEqual([]);
		} finally {
			await client.close();
			peer.stop();
		}
	},
	5000,
);

test.each(['lost', 'closed'])(
	'a waiter whose socket dies with its own follow-up acknowledgement is told %s',
	async (code) => {
		const peer = startDaemon('followup', holdOnce('subscribe-events'));
		const client = await connect({ socketPath: peer.path, ...AUTO });
		const recovered = Promise.withResolvers<void>();
		const late: string[] = [];
		try {
			await client.subscribeEvents(OBSERVE, (event) => {
				if (event.type !== 'status') return;
				if (client.hello.engine_version === '3') recovered.resolve();
				if (client.hello.engine_version !== '2' || event.state !== 'idle') return;
				if (code === 'lost') throw new Error('handler bug');
				void client.close();
			});
			peer.conn(1).drop();
			const { release } = await peer.held;
			const waiter = client
				.subscribeEvents({ topics: ['bitrate'] }, () => late.push('event'), {
					onDisconnect: () => {
						late.push('lost');
					},
				})
				.catch((error: unknown) => error);
			await settled(client);
			release();
			peer.daemon.state = 'idle'; // So the follow-up's snapshot is a changed one.
			expect(await waiter).toMatchObject({
				name: 'CerastreamConnectionError',
				code,
			});
			expect(peer.paramsOn(2)).toHaveLength(2);
			if (code === 'lost') {
				await recovered.promise;
				await settled(client);
				expect(peer.paramsOn(3)).toEqual([OBSERVE]);
			}
			expect(late).toEqual(code === 'lost' ? ['lost'] : []);
		} finally {
			await client.close();
			peer.stop();
		}
	},
	5000,
);

test('a direct call whose socket dies with its acknowledgement stays subscribed', async () => {
	const peer = startDaemon('direct');
	const client = await connect({ socketPath: peer.path, ...AUTO });
	const log = recorder();
	try {
		await client.subscribeEvents(
			OBSERVE,
			(event) => {
				if (event.type !== 'status') return;
				log.add(`snapshot ${event.seq}`);
				if (event.seq === 1) throw new Error('handler bug');
			},
			{ onDisconnect: () => log.add('lost') },
		);
		await log.until(3);
		expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 2']);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

/** A daemon that holds every subscribe on the first connection until it is answered by hand. */
function holdFirst(name: string, count = 2) {
	const asked: Request[] = [];
	const peer = startDaemon(name, (conn, request) => {
		const held =
			conn.ordinal === 1 && request.method === 'subscribe-events' && asked.length < count;
		if (held) asked.push(request);
		return held;
	});
	return { peer, asked };
}

const MODE_REFUSAL = {
	name: 'CerastreamRpcError',
	code: -32602,
	message: 'Changing status snapshot or authority mode requires a new connection',
};

const accepted = (id: number | string) => ({
	id,
	result: { subscribed: ['status'] },
});
const refusal = (id: number | string) => ({
	id,
	error: { code: -32602, message: 'refused by the peer' },
});

type Reply = (id: number | string) => object;

// Anything but a result-only acknowledgement or an error-only refusal.
const UNUSABLE: [string, Reply | undefined][] = [
	['no reply', undefined],
	['an unusable result', (id) => ({ id, result: null })],
	['a result with an unknown topic', (id) => ({ id, result: { subscribed: ['nope'] } })],
	['a result and an error', (id) => ({ ...accepted(id), ...refusal(id) })],
	['a result and a null error', (id) => ({ ...accepted(id), error: null })],
	['a null result and an error', (id) => ({ ...refusal(id), result: null })],
	['a null error', (id) => ({ id, error: null })],
	['neither field', (id) => ({ id })],
	['a result with a wrong version', (id) => ({ ...accepted(id), jsonrpc: '1.0' })],
	['a result without a version', (id) => ({ ...accepted(id), jsonrpc: undefined })],
	['an error with a wrong version', (id) => ({ ...refusal(id), jsonrpc: '1.0' })],
	['an error without a version', (id) => ({ ...refusal(id), jsonrpc: undefined })],
	['an event-tagged frame', (id) => ({ id, method: 'event' })],
	['an event carrying its id', (id) => ({ ...bitrate(62), id })],
	['an event-tagged result', (id) => ({ ...accepted(id), method: 'event' })],
	['an event-tagged error', (id) => ({ ...refusal(id), method: 'event' })],
	['a result with a method', (id) => ({ ...accepted(id), method: 'subscribe-events' })],
	['an error with a method', (id) => ({ ...refusal(id), method: 'subscribe-events' })],
];

const LOST = { name: 'CerastreamConnectionError', code: 'lost' };
const CLOSED = { name: 'CerastreamConnectionError', code: 'closed' };
/** A reply nobody can use, on a connection that stays. */
const PROTOCOL_ERROR = {
	...LOST,
	discardReason: undefined,
	cause: { name: 'CerastreamProtocolError', method: 'subscribe-events' },
};

/** What a client still holds about the socket it last had. */
function heldState(client: object) {
	const size = (key: string): number => Reflect.get(client, key).size;
	return {
		pending: size('pending'),
		subscriptions: size('subscriptions'),
		joining: size('joining'),
		statusMode: Reflect.get(client, 'statusMode'),
		socket: Reflect.get(client, 'socket'),
	};
}
const NOTHING_HELD = {
	pending: 0,
	subscriptions: 0,
	joining: 0,
	statusMode: undefined,
	socket: undefined,
};

test.each(UNUSABLE)(
	'manual reconnect: a status subscribe answered by %s discards the connection',
	async (_name, reply) => {
		const closed = Promise.withResolvers<void>();
		const asked: Request[] = [];
		const peer = startDaemon(
			'unusable',
			(conn, request) => {
				if (request.method === 'set-bitrate') return true;
				if (request.method !== 'subscribe-events' || conn.ordinal !== 1) return false;
				asked.push(request);
				return asked.length === 2; // The first one is the observer that is already there.
			},
			() => closed.resolve(),
		);
		const client = await connect({
			socketPath: peer.path,
			requestTimeoutMs: 300,
		});
		const log: string[] = [];
		const losses: CerastreamConnectionError[] = [];
		try {
			await client.subscribeEvents({ topics: ['bitrate'] }, () => log.push('event'), {
				onDisconnect: (error) => {
					log.push(error.code);
					losses.push(error);
				},
			});
			const attempt = client
				.subscribeEvents(LEGACY, () => log.push('revived'))
				.catch((error: unknown) => error);
			const other = client.setBitrate({ max_bitrate: 1 }).catch((error: unknown) => error);
			await peer.held;
			const id = asked[1]?.id ?? 0;
			// Everything after the unusable reply, in the same write, comes too late.
			if (reply) {
				peer.conn(1).send(reply(id), refusal(id), accepted(id), status(60, false), bitrate(61));
			}
			const discardReason = reply ? 'unusable-reply' : 'timeout';
			const failure = await attempt;
			expect(failure).toMatchObject({ ...LOST, discardReason });
			if (!reply)
				expect(failure).toMatchObject({
					cause: { name: 'CerastreamTimeoutError' },
				});
			expect(await other).toBe(failure); // As is whatever else was in flight.
			await closed.promise;
			expect(log).toEqual(['lost']);
			expect(losses).toEqual([failure as CerastreamConnectionError]);
			expect(heldState(client)).toEqual(NOTHING_HELD);
			expect(
				await client.subscribeEvents(OBSERVE, () => {}).catch((e: unknown) => e),
			).toMatchObject(CLOSED);
			expect(peer.paramsOn(1)).toHaveLength(2);
		} finally {
			await client.close();
			peer.stop();
		}
	},
	5000,
);

test.each(UNUSABLE)(
	'auto-reconnect: after %s the next connection takes any mode and does not revive the call',
	async (_name, reply) => {
		const asked: Request[] = [];
		const reopened = Promise.withResolvers<void>();
		const peer = startDaemon('recovers', (conn, request) => {
			if (conn.ordinal === 2 && request.method === 'hello') reopened.resolve();
			if (request.method !== 'subscribe-events' || conn.ordinal !== 1) return false;
			asked.push(request);
			return asked.length === 2;
		});
		const client = await connect({
			socketPath: peer.path,
			requestTimeoutMs: 300,
			...AUTO,
		});
		const log: string[] = [];
		try {
			await client.subscribeEvents({ topics: ['bitrate'] }, () => log.push('event'), {
				onDisconnect: (error) => {
					log.push(error.code);
				},
			});
			const attempt = client
				.subscribeEvents(LEGACY, () => log.push('revived'))
				.catch((error: unknown) => error);
			await peer.held;
			const id = asked[1]?.id ?? 0;
			if (reply) peer.conn(1).send(reply(id), refusal(id));
			expect(await attempt).toMatchObject(LOST);
			await reopened.promise;
			const other = await client.subscribeEvents(OBSERVE, () => {});
			expect(other.result).toEqual({ subscribed: ['status'] });
			peer.edge(2, 50);
			peer.conn(2).send(bitrate(51));
			await settled(client);
			expect(log).toEqual(['lost', 'event']);
			expect(peer.paramsOn(2)).toEqual([{ ...OBSERVE, topics: ['bitrate', 'status'] }]);
		} finally {
			await client.close();
			peer.stop();
		}
	},
	5000,
);

test.each(UNUSABLE)(
	'a subscribe without status answered by %s keeps the connection and its observers',
	async (_name, reply) => {
		const asked: Request[] = [];
		const peer = startDaemon('meter', (_conn, request) => {
			if (request.method !== 'subscribe-events') return false;
			asked.push(request);
			return asked.length === 2;
		});
		const client = await connect({
			socketPath: peer.path,
			requestTimeoutMs: 300,
		});
		const log: string[] = [];
		try {
			await client.subscribeEvents({ topics: ['bitrate'] }, () => log.push('event'), {
				onDisconnect: (error) => {
					log.push(error.code);
				},
			});
			const attempt = client
				.subscribeEvents({ topics: ['audio-level'] }, () => log.push('revived'))
				.catch((error: unknown) => error);
			await peer.held;
			if (reply) peer.conn(1).send(reply(asked[1]?.id ?? 0));
			const failed = await attempt;
			expect(failed).toMatchObject(reply ? PROTOCOL_ERROR : { name: 'CerastreamTimeoutError' });
			peer.conn(1).send(bitrate(61));
			await settled(client);
			expect(log).toEqual(['event']);
			await client.subscribeEvents(OBSERVE, () => {});
		} finally {
			await client.close();
			peer.stop();
		}
	},
	5000,
);

test('a malformed audio-level reply is a typed protocol error on a live connection', async () => {
	const { peer } = holdFirst('audio', 1);
	const client = await connect({ socketPath: peer.path });
	const losses: string[] = [];
	const meter = () =>
		client.subscribeEvents({ topics: ['audio-level'] }, () => {}, {
			onDisconnect: (error) => {
				losses.push(error.code);
			},
		});
	try {
		const first = rejection(meter());
		await peer.held;
		peer.conn(1).send({ id: peer.lastId(), result: { subscribed: 'audio-level' } });
		const error = await first;
		expect(error).toMatchObject(PROTOCOL_ERROR);
		expect(error).toBeInstanceOf(CerastreamConnectionError);
		expect((error as CerastreamConnectionError).cause).toBeInstanceOf(CerastreamProtocolError);
		expect((await meter()).result).toEqual({ subscribed: ['audio-level'] });
		expect(peer.paramsOn(1)).toEqual([{ topics: ['audio-level'] }, { topics: ['audio-level'] }]);
		expect(losses).toEqual([]);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test('a first status mode the engine refused is released', async () => {
	const { peer, asked } = holdFirst('released');
	const client = await connect({ socketPath: peer.path });
	try {
		const first = client.subscribeEvents(LEGACY, () => {}).catch((error: unknown) => error);
		await peer.held;
		const [request] = asked;
		if (request) peer.conn(1).send(refused(request));
		expect(await first).toMatchObject({ name: 'CerastreamRpcError' });
		asked.length = 2;
		await client.subscribeEvents(OBSERVE, () => {});
		expect(peer.paramsOn(1)).toEqual([LEGACY, OBSERVE]);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test('a refusal does not release a mode another request in flight carries', async () => {
	const { peer, asked } = holdFirst('shared');
	const client = await connect({ socketPath: peer.path });
	const attempt = (params: SubscribeEventsParams) =>
		client.subscribeEvents(params, () => {}).catch((error: unknown) => error);
	try {
		const first = attempt(OBSERVE);
		const second = attempt({ topics: ['bitrate'] });
		await peer.held;
		await settled(client);
		const [one, two] = asked;
		if (one) peer.conn(1).send(refused(one));
		expect(await first).toMatchObject({
			name: 'CerastreamRpcError',
			message: 'refused by the peer',
		});
		expect(await attempt(LEGACY)).toMatchObject(MODE_REFUSAL);
		expect(peer.paramsOn(1)).toEqual([OBSERVE, { ...OBSERVE, topics: ['status', 'bitrate'] }]);
		// What the refused request wanted is in nobody's union any more.
		await client.subscribeEvents({ topics: ['switch'] }, () => {});
		expect(peer.paramsOn(1).at(-1)).toEqual({ topics: ['bitrate', 'switch'] });
		if (two) peer.conn(1).send(refused(two));
		expect(await second).toMatchObject({ name: 'CerastreamRpcError' });
		expect(await attempt(LEGACY)).toMatchObject({
			result: { subscribed: ['status'] },
		});
		expect(peer.paramsOn(1).at(-1)).toEqual({ topics: ['switch', 'status'] });
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test('a refused request leaves the topic union before the next frame is dispatched', async () => {
	const asked: Request[] = [];
	const peer = startDaemon('coalesced', (_conn, request) => {
		if (request.method !== 'subscribe-events') return false;
		asked.push(request);
		return asked.length === 2;
	});
	const client = await connect({ socketPath: peer.path });
	const followUp = Promise.withResolvers<unknown>();
	try {
		await client.subscribeEvents({ topics: ['bitrate'] }, () => {
			followUp.resolve(client.subscribeEvents(LEGACY, () => {}).catch((error: unknown) => error));
		});
		const first = client.subscribeEvents(OBSERVE, () => {}).catch((error: unknown) => error);
		await peer.held;
		peer.conn(1).send(refusal(asked[1]?.id ?? 0), bitrate(61));
		expect(await first).toMatchObject({ name: 'CerastreamRpcError' });
		expect(await followUp.promise).toMatchObject({
			result: { subscribed: ['status'] },
		});
		expect(peer.paramsOn(1)).toEqual([
			{ topics: ['bitrate'] },
			{ ...OBSERVE, topics: ['bitrate', 'status'] },
			{ topics: ['bitrate', 'status'] },
		]);
		// And the next call in that mode is served too.
		await client.subscribeEvents(LEGACY, () => {});
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test('a write that fails reserves nothing and leaves the connection usable', async () => {
	const peer = startDaemon('unwritten');
	const client = await connect({ socketPath: peer.path });
	const send = spyOn(LineSocket.prototype, 'send').mockImplementationOnce(() => {
		throw new Error('write failed');
	});
	try {
		expect(
			await client.subscribeEvents(LEGACY, () => {}).catch((error: unknown) => error),
		).toMatchObject(LOST);
		await client.subscribeEvents(OBSERVE, () => {});
		expect(peer.paramsOn(1)).toEqual([OBSERVE]);
	} finally {
		send.mockRestore();
		await client.close();
		peer.stop();
	}
}, 5000);

test('a timed-out request without status reserves no mode', async () => {
	const { peer } = holdFirst('no-status', 1);
	const client = await connect({
		socketPath: peer.path,
		requestTimeoutMs: 300,
	});
	try {
		expect(
			await rejection(client.subscribeEvents({ topics: ['bitrate'] }, () => {})),
		).toMatchObject({
			name: 'CerastreamTimeoutError',
		});
		await client.subscribeEvents(OBSERVE, () => {});
		expect(peer.paramsOn(1).at(-1)).toEqual(OBSERVE);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test.each([1, 2])(
	'a status reservation is found behind a request without status (%d unanswered)',
	async (unanswered) => {
		const requests: Request[] = [];
		const peer = startDaemon('behind', (_conn, request) => {
			if (request.method !== 'subscribe-events') return false;
			requests.push(request);
			return requests.length > 2 - unanswered;
		});
		const client = await connect({ socketPath: peer.path });
		const attempt = (params: SubscribeEventsParams) =>
			client.subscribeEvents(params, () => {}).catch((error: unknown) => error);
		try {
			const first = attempt({ topics: ['bitrate'] });
			if (unanswered === 1) await first;
			void attempt(LEGACY);
			expect(await attempt(OBSERVE)).toMatchObject(MODE_REFUSAL);
			await settled(client);
			expect(peer.paramsOn(1)).toEqual([
				{ topics: ['bitrate'] },
				{ topics: ['bitrate', 'status'] },
			]);
		} finally {
			await client.close();
			peer.stop();
		}
	},
	5000,
);

test('an unanswered addition to a status observer discards their shared connection', async () => {
	const peer = startDaemon('addition-timeout', (conn, request) => {
		return (
			conn.ordinal === 1 && request.method === 'subscribe-events' && peer.paramsOn(1).length === 2
		);
	});
	const { client, log } = await observe(peer.path, {
		...AUTO,
		requestTimeoutMs: 300,
	});
	try {
		const added = client.subscribeEvents({ topics: ['bitrate'] }, () => {});
		expect(await rejection(added)).toMatchObject(LOST);
		await log.until(3);
		expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 2']);
		expect(peer.paramsOn(2)).toEqual([OBSERVE]);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test('replies from another socket, or with another id, do not settle a subscribe request', async () => {
	const transport = captureTransport();
	const asked: Request[] = [];
	const reopened = Promise.withResolvers<void>();
	const peer = startDaemon('elsewhere', (conn, request) => {
		if (conn.ordinal === 2 && request.method === 'hello') reopened.resolve();
		const held = conn.ordinal === 2 && request.method === 'subscribe-events' && !asked.length;
		if (held) asked.push(request);
		return held;
	});
	const client = await connect({ socketPath: peer.path, ...AUTO });
	const attempt = (params: SubscribeEventsParams) =>
		client.subscribeEvents(params, () => {}).catch((error: unknown) => error);
	const foreign = (message: object) =>
		transport.handlers[0]?.onLine(JSON.stringify({ jsonrpc: '2.0', ...message }));
	try {
		peer.conn(1).drop();
		await reopened.promise;
		await settled(client); // Hello has been read; nothing was subscribed, so the
		await settled(client); // restore ends without a request.
		const pending = attempt(LEGACY);
		await peer.held;
		const id = Number(asked[0]?.id ?? 0);
		for (const message of [refusal(id), accepted(id), { id }]) foreign(message);
		peer.conn(2).send(refusal(id + 1000), refusal(`${id}`), { ...refusal(id), id: null });
		await settled(client);
		expect(await attempt(OBSERVE)).toMatchObject(MODE_REFUSAL);
		peer.conn(2).send(refusal(id));
		expect(await pending).toMatchObject({ name: 'CerastreamRpcError' });
		expect(await attempt(OBSERVE)).toMatchObject({
			result: { subscribed: ['status'] },
		});
		expect(peer.paramsOn(2)).toEqual([LEGACY, OBSERVE]);
	} finally {
		transport.restore();
		await client.close();
		peer.stop();
	}
}, 5000);

test.each(['close', 'loss'])(
	'%s leaves nothing held about the socket',
	async (how) => {
		const { peer } = holdFirst('held', 2);
		const client = await connect({ socketPath: peer.path });
		try {
			const first = client.subscribeEvents(LEGACY, () => {}).catch((error: unknown) => error);
			await peer.held;
			if (how === 'close') await client.close();
			else peer.conn(1).drop();
			expect(await first).toMatchObject(how === 'close' ? CLOSED : LOST);
			expect(heldState(client)).toEqual(NOTHING_HELD);
		} finally {
			await client.close();
			peer.stop();
		}
		const pinned = startDaemon('pinned-state');
		const second = await connect({ socketPath: pinned.path });
		try {
			const lost = Promise.withResolvers<void>();
			await second.subscribeEvents(OBSERVE, () => {}, {
				onDisconnect: () => lost.resolve(),
			});
			expect(heldState(second).statusMode).toBeDefined();
			if (how === 'close') await second.close();
			else {
				pinned.conn(1).drop();
				await lost.promise;
			}
			expect(heldState(second)).toEqual(NOTHING_HELD);
		} finally {
			await second.close();
			pinned.stop();
		}
	},
	5000,
);

test('with no socket a subscription is told closed, whatever mode the last one had', async () => {
	const peer = startDaemon('gone', holdOnce('hello'));
	const client = await connect({ socketPath: peer.path, ...AUTO });
	const attempt = (params: SubscribeEventsParams) =>
		client.subscribeEvents(params, () => {}).catch((error: unknown) => error);
	const closed = { name: 'CerastreamConnectionError', code: 'closed' };
	const gap = Promise.withResolvers<unknown>();
	try {
		await client.subscribeEvents(LEGACY, () => {}, {
			onDisconnect: () => gap.resolve(attempt(OBSERVE)),
		});
		peer.conn(1).drop();
		expect(await gap.promise).toMatchObject(closed);
		await peer.held;
		await client.close();
		expect(await attempt(OBSERVE)).toMatchObject(closed);
		expect(await attempt({ topics: ['bitrate'], authority: true })).toMatchObject(closed);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test('a disposed client is told closed, whatever mode its last subscription had', async () => {
	const peer = startDaemon('disposed');
	const client = await connect({ socketPath: peer.path });
	await client.subscribeEvents(LEGACY, () => {});
	await client.close();
	try {
		expect(await rejection(client.subscribeEvents(OBSERVE, () => {}))).toMatchObject({
			name: 'CerastreamConnectionError',
			code: 'closed',
		});
	} finally {
		peer.stop();
	}
}, 5000);

test('every waiter of a discarded restored connection is told the one error, and none is restored', async () => {
	const requests: Request[] = [];
	const followUps = Promise.withResolvers<void>();
	const restore = holdOnce('subscribe-events');
	const peer = startDaemon('two-waiters', (conn, request) => {
		if (conn.ordinal !== 2 || request.method !== 'subscribe-events') return false;
		if (restore(conn, request)) return true;
		if (requests.push(request) === 2) followUps.resolve();
		return true;
	});
	const { client, log, losses } = await observe(peer.path, AUTO);
	const told: unknown[] = [];
	const add = (topic: 'bitrate' | 'switch') =>
		rejection(
			client.subscribeEvents({ topics: [topic] }, () => {}, {
				onDisconnect: (error) => {
					told.push(error);
				},
			}),
		);
	try {
		peer.conn(1).drop();
		const { release } = await peer.held;
		const first = add('bitrate');
		const second = add('switch');
		await settled(client);
		release();
		await followUps.promise;
		const [one, two] = requests;
		peer
			.conn(2)
			.send(
				{ id: one?.id ?? 0, result: { subscribed: ['status', 'bitrate'] } },
				{ id: two?.id ?? 0, result: null },
			);
		const error = await second;
		expect(error).toMatchObject({ ...LOST, discardReason: 'unusable-reply' });
		expect(await first).toBe(error);
		expect(losses.at(-1) as unknown).toBe(error);
		expect(told).toEqual([error]);
		await log.until(5);
		expect(log.entries.slice(2)).toEqual(['snapshot 2', 'lost', 'snapshot 3']);
		expect(peer.paramsOn(3)).toEqual([OBSERVE]);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test('a waiter is told closed when its loss made the caller close the client', async () => {
	const requests: Request[] = [];
	const followUps = Promise.withResolvers<void>();
	const restore = holdOnce('subscribe-events');
	const peer = startDaemon('closed-on-loss', (conn, request) => {
		if (conn.ordinal !== 2 || request.method !== 'subscribe-events') return false;
		if (restore(conn, request)) return true;
		if (requests.push(request) === 2) followUps.resolve();
		return true;
	});
	const client = await connect({ socketPath: peer.path, ...AUTO });
	const add = (topic: 'bitrate' | 'switch') =>
		rejection(client.subscribeEvents({ topics: [topic] }, () => {}));
	let losses = 0;
	try {
		await client.subscribeEvents(OBSERVE, () => {}, {
			onDisconnect() {
				losses += 1;
				if (losses === 2) void client.close();
			},
		});
		peer.conn(1).drop();
		const { release } = await peer.held;
		const first = add('bitrate');
		const second = add('switch');
		await settled(client);
		release();
		await followUps.promise;
		const [one, two] = requests;
		peer
			.conn(2)
			.send(
				{ id: one?.id ?? 0, result: { subscribed: ['status', 'bitrate'] } },
				{ id: two?.id ?? 0, result: null },
			);
		expect(await second).toMatchObject({
			...LOST,
			discardReason: 'unusable-reply',
		});
		expect(await first).toMatchObject(CLOSED);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

/** Every connection's transport callbacks, to replay what a misbehaving transport would. */
function captureTransport() {
	const handlers: LineSocketHandlers[] = [];
	const open = LineSocket.prototype.open;
	const spy = spyOn(LineSocket.prototype, 'open').mockImplementation(function (
		this: LineSocket,
		captured: LineSocketHandlers,
	) {
		handlers.push(captured);
		return open.call(this, captured);
	});
	return { handlers, restore: () => spy.mockRestore() };
}

test('a closure reported twice by the transport is one loss', async () => {
	const transport = captureTransport();
	const peer = startDaemon('twice');
	const client = await connect({ socketPath: peer.path, ...AUTO });
	const log = recorder();
	let repeated = false;
	try {
		await client.subscribeEvents(
			OBSERVE,
			(event) => {
				if (event.type === 'status') log.add(`snapshot ${event.seq}`);
			},
			{
				onDisconnect() {
					log.add('lost');
					if (repeated) return;
					repeated = true;
					transport.handlers[0]?.onClose();
				},
			},
		);
		await log.until(1);
		peer.conn(1).drop();
		await log.until(3);
		expect(repeated).toBe(true);
		expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 2']);
	} finally {
		transport.restore();
		await client.close();
		peer.stop();
	}
}, 5000);

test('an acknowledgement counts only from the socket that was asked', async () => {
	const transport = captureTransport();
	const hold = holdOnce('subscribe-events');
	const asked: Request[] = [];
	const peer = startDaemon('foreign', (conn, request) => {
		const held = hold(conn, request);
		if (held) asked.push(request);
		return held;
	});
	const { client, log } = await observe(peer.path, AUTO);
	try {
		peer.conn(1).drop();
		const { release } = await peer.held;
		const [request] = asked;
		expect(request?.id).toBeDefined();
		const reply = {
			jsonrpc: '2.0',
			id: request?.id,
			result: { subscribed: ['status'] },
		};
		transport.handlers[0]?.onLine(JSON.stringify(reply));
		peer.conn(2).send(status(40, false));
		await settled(client);
		expect(log.entries).toEqual(['snapshot 1', 'lost']);
		release();
		await log.until(3);
		expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 2']);
	} finally {
		transport.restore();
		await client.close();
		peer.stop();
	}
}, 5000);

test.each([{ jsonrpc: '1.0' }, { jsonrpc: undefined }])(
	'an acknowledgement with envelope %j does not subscribe an observer',
	async (envelope) => {
		const peer = startPeer('envelope', (conn, request) => {
			if (conn.ordinal === 2 && request.method === 'subscribe-events') {
				conn.drop({ ...subscribed(request), ...envelope }, status(2, true));
			} else if (conn.ordinal === 4 && request.method === 'subscribe-events') {
				conn.send({ ...subscribed(request), ...envelope }, status(4, true));
			} else serve(conn, request);
		});
		const { client, log } = await observe(peer.path, AUTO);
		try {
			peer.conn(1).drop();
			await log.until(3);
			expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 3']);

			const other = await connect({
				socketPath: peer.path,
				requestTimeoutMs: 1000,
			});
			const events: string[] = [];
			expect(
				await rejection(other.subscribeEvents(OBSERVE, (event) => events.push(event.type))),
			).toMatchObject({ name: 'CerastreamConnectionError' });
			expect(events).toEqual([]);
			await other.close();
		} finally {
			await client.close();
			peer.stop();
		}
	},
	5000,
);

test('client.close() while a reconnect opens its socket leaves nothing connected', async () => {
	const opened = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const second = Promise.withResolvers<string>();
	const peer = startPeer(
		'closing',
		(conn, request) => {
			if (conn.ordinal === 2) second.resolve(request.method);
			serve(conn, request);
		},
		(conn) => {
			if (conn.ordinal === 2) second.resolve('closed');
		},
	);
	const { client } = await observe(peer.path, AUTO);
	const open = LineSocket.prototype.open;
	const slow = spyOn(LineSocket.prototype, 'open').mockImplementation(async function (
		this: LineSocket,
		handlers,
	) {
		await open.call(this, handlers);
		opened.resolve();
		await gate.promise;
	});
	try {
		peer.conn(1).drop();
		await opened.promise;
		await client.close();
		gate.resolve();
		expect(await second.promise).toBe('closed');
		expect(await rejection(client.subscribeEvents(OBSERVE, () => {}))).toMatchObject({
			code: 'closed',
		});
	} finally {
		slow.mockRestore();
		await client.close();
		peer.stop();
	}
}, 5000);

test.each(['end', 'framing'])(
	'a connection the other side ends (%s) is lost without a discard reason',
	async (how) => {
		const { peer } = holdFirst('eof', 1);
		const client = await connect({ socketPath: peer.path });
		const pending = client.subscribeEvents(OBSERVE, () => {}).catch((error: unknown) => error);
		try {
			await peer.held;
			const loss = Promise.withResolvers<CerastreamConnectionError>();
			await client.subscribeEvents({ topics: [] }, () => {}, {
				onDisconnect: loss.resolve,
			});
			if (how === 'end') peer.conn(1).drop();
			else peer.conn(1).send({ filler: 'x'.repeat(MAX_LINE_BYTES) });
			const error = await loss.promise;
			expect(error).toMatchObject(LOST);
			expect(error.discardReason).toBeUndefined();
			expect(await pending).toBe(error);
		} finally {
			await client.close();
			peer.stop();
		}
	},
	5000,
);

test('a waiter on a refused restore is told that the client gave the connection up', async () => {
	const peer = startDaemon('given-up', (conn, request) => {
		return conn.ordinal === 2 && request.method === 'subscribe-events';
	});
	const { client, log } = await observe(peer.path, AUTO);
	try {
		peer.conn(1).drop();
		await peer.held;
		const waiter = client.subscribeEvents(OBSERVE, () => {}).catch((error: unknown) => error);
		peer.conn(2).send(refusal(peer.lastId()));
		expect(await waiter).toMatchObject({
			...LOST,
			discardReason: 'failed-restore',
			cause: { name: 'CerastreamRpcError' },
		});
		await log.until(3);
		expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 3']);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

const REFUSED_RESTORES: SubscribeEventsParams[] = [{ topics: ['bitrate'] }, OBSERVE];

test.each(REFUSED_RESTORES)(
	'a refused restore of %j rejects what else is in flight before the next attempt',
	async (params) => {
		const log = recorder();
		const requests: Request[] = [];
		const both = Promise.withResolvers<void>();
		const peer = startPeer('refused-restore', (conn, request) => {
			if (conn.ordinal === 2 && request.method !== 'hello') {
				requests.push(request);
				if (requests.length === 2) both.resolve();
				else void independent();
			} else if (request.method === 'hello') conn.send(welcome(conn, request));
			else {
				const reply = { id: request.id, result: { subscribed: params.topics } };
				conn.send(reply, conn.ordinal === 3 ? bitrate(3) : {}, status(3, true));
			}
		});
		const client = await connect({
			socketPath: peer.path,
			requestTimeoutMs: 1000,
			...AUTO,
		});
		const independent = () =>
			client.getCapabilities().catch((error: unknown) => {
				expect(error).toMatchObject({
					...LOST,
					discardReason: 'failed-restore',
				});
				log.add('rejected');
			});
		let restored = false;
		try {
			await client.subscribeEvents(
				params,
				() => {
					if (client.hello.engine_version !== '3' || restored) return;
					restored = true;
					log.add('restored');
				},
				{ onDisconnect: () => log.add('lost') },
			);
			peer.conn(1).drop();
			await both.promise;
			const [subscribe] = requests.filter(({ method }) => method === 'subscribe-events');
			if (subscribe) peer.conn(2).send(refused(subscribe));
			await log.until(3);
			expect(log.entries).toEqual(['lost', 'rejected', 'restored']);
		} finally {
			await client.close();
			peer.stop();
		}
	},
	5000,
);

test('auto-reconnect: an empty-topic subscription is lost once, as no reconnect carries it', async () => {
	const third = Promise.withResolvers<void>();
	const subscribes: number[] = [];
	const peer = startPeer('empty', (conn, request) => {
		if (request.method === 'subscribe-events') {
			subscribes.push(conn.ordinal);
			conn.send({ id: request.id, result: { subscribed: [] } });
		} else if (conn.ordinal === 2) conn.drop(welcome(conn, request));
		else {
			conn.send(welcome(conn, request));
			if (conn.ordinal === 3) third.resolve();
		}
	});
	const client = await connect({ socketPath: peer.path, ...AUTO });
	const losses: string[] = [];
	try {
		await client.subscribeEvents({ topics: [] }, () => {}, {
			onDisconnect: (error) => {
				losses.push(error.code);
			},
		});
		peer.conn(1).drop();
		await third.promise;
		expect(losses).toEqual(['lost']);
		expect(subscribes).toEqual([1]);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test.each([null, {}, { subscribed: ['bitrate'] }])(
	'auto-reconnect: %j does not re-subscribe a status observer',
	async (result) => {
		const peer = startPeer('unacknowledged', (conn, request) => {
			if (conn.ordinal === 2 && request.method === 'subscribe-events') {
				conn.drop({ id: request.id, result }, status(2, true));
			} else serve(conn, request);
		});
		const { client, log } = await observe(peer.path, AUTO);
		try {
			peer.conn(1).drop();
			await log.until(3);
			expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 3']);
		} finally {
			await client.close();
			peer.stop();
		}
	},
	5000,
);

test('auto-reconnect: an acknowledgement re-arms only the subscriptions it covers', async () => {
	const peer = startPeer('covered', (conn, request) => {
		if (request.method !== 'subscribe-events') return serve(conn, request);
		const { topics = [] } = subscribeEventsParamsSchema.parse(request.params);
		const acknowledge = (acknowledged: string[]) => ({
			id: request.id,
			result: { subscribed: acknowledged },
		});
		if (conn.ordinal === 2) conn.drop(acknowledge(['bitrate']), status(2, true));
		else if (topics.includes('status')) {
			conn.send(acknowledge(topics), status(conn.ordinal, true));
		} else conn.send(acknowledge(topics));
	});
	const { client, log } = await observe(peer.path, AUTO);
	let bitrateLosses = 0;
	let emptyLosses = 0;
	try {
		await client.subscribeEvents({ topics: [] }, () => {}, {
			onDisconnect: () => {
				emptyLosses += 1;
			},
		});
		await client.subscribeEvents({ topics: ['bitrate'] }, () => {}, {
			onDisconnect: () => {
				bitrateLosses += 1;
			},
		});
		peer.conn(1).drop();
		await log.until(3);
		expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 3']);
		expect(bitrateLosses).toBe(2);
		expect(emptyLosses).toBe(1);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test('auto-reconnect continues when an event handler throws on the replacement snapshot', async () => {
	const peer = startPeer('handler', serve);
	const client = await connect({ socketPath: peer.path, ...AUTO });
	const log = recorder();
	try {
		await client.subscribeEvents(
			OBSERVE,
			(event) => {
				if (event.type !== 'status') return;
				log.add(`snapshot ${event.seq}`);
				if (event.seq === 2) throw new Error('handler bug');
			},
			{ onDisconnect: () => log.add('lost') },
		);
		await log.until(1);
		peer.conn(1).drop();
		await log.until(5);
		expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 2', 'lost', 'snapshot 3']);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

test('manual reconnect: the final loss releases every registration and close stays idempotent', async () => {
	const peer = startPeer('terminal', serve);
	const { client, subscription, log } = await observe(peer.path);
	try {
		const registrations: Set<unknown> = Reflect.get(client, 'subscriptions');
		expect(registrations.size).toBe(1);
		peer.conn(1).drop();
		await log.until(2);
		// The rejection arrives after every loss callback has run.
		expect(await rejection(client.getCapabilities())).toMatchObject({
			code: 'closed',
		});
		expect(registrations.size).toBe(0);
		subscription.close();
		subscription.close();
		await client.close();
		await client.close();
		expect(log.entries).toEqual(['snapshot 1', 'lost']);
	} finally {
		await client.close();
		peer.stop();
	}
}, 5000);

const failure = new Error('observer bug');
test.each([
	[
		'throwing',
		() => {
			throw failure;
		},
	],
	['rejecting', () => Promise.reject(failure)],
] as const)(
	'a %s callback neither hides the loss from another subscription nor stops reconnection',
	async (name, onDisconnect) => {
		const peer = startPeer(name, serve);
		const client = await connect({ socketPath: peer.path, ...AUTO });
		const reported = spyOn(console, 'error').mockImplementation(() => {});
		const log = recorder();
		try {
			await client.subscribeEvents(OBSERVE, () => {}, { onDisconnect });
			await client.subscribeEvents(
				OBSERVE,
				(event) => {
					if (event.type === 'status') log.add(`snapshot ${event.seq}`);
				},
				{
					onDisconnect: () => log.add('lost'),
				},
			);
			await log.until(1);
			peer.conn(1).drop();
			await log.until(3);
			expect(log.entries).toEqual(['snapshot 1', 'lost', 'snapshot 2']);
			expect(reported.mock.calls.map((args) => args.at(-1))).toEqual([failure]);
		} finally {
			reported.mockRestore();
			await client.close();
			peer.stop();
		}
	},
	5000,
);
