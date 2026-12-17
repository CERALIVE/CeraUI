import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'bun';
import { connect } from '../src/client.js';
import { rpcRequestSchema } from '../src/envelope.js';
import { CerastreamRpcError } from '../src/errors.js';
import { startParamsSchema, startResultSchema } from '../src/messages.js';
import { cerastreamConfigSchema } from '../src/types.js';

const attemptId = '987fa037-ff9a-4dfa-b1e3-1c23ef05a6ca';
const config = {
	pipeline: 'generic_test_pattern',
	srt: { host: 'localhost', port: 9000, latency_ms: 200 },
	bitrate: { min_bitrate: 500, max_bitrate: 6000 },
};

test('Start correlation survives wire parsing but does not become saved configuration', () => {
	const params = { ...config, attempt_id: attemptId };
	expect(startParamsSchema.parse(params)).toHaveProperty('attempt_id', attemptId);
	expect(cerastreamConfigSchema.parse(params)).not.toHaveProperty('attempt_id');
	expect(startParamsSchema.safeParse({ ...config, attempt_id: null }).success).toBe(false);
	expect(
		startResultSchema.parse({
			state: 'streaming',
			session_id: 'cs-1',
			attempt_id: attemptId,
		}),
	).toHaveProperty('attempt_id', attemptId);
});

type WireSocket = Socket<{ buffer: string; epoch: number }>;
type Request = ReturnType<typeof rpcRequestSchema.parse>;
type WireReply =
	| { readonly result: unknown }
	| {
			readonly error: {
				readonly code: number;
				readonly message: string;
				readonly data: { readonly code: string };
			};
	  };

async function withServer(
	replyTo: (request: Request, socket: WireSocket) => WireReply,
	run: (path: string) => Promise<void>,
): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), 'cerastream-attempt-'));
	const path = join(dir, 'control.sock');
	let epoch = 0;
	const server = Bun.listen<{ buffer: string; epoch: number }>({
		unix: path,
		socket: {
			open(socket) {
				socket.data = { buffer: '', epoch: ++epoch };
			},
			data(socket, chunk) {
				const lines = (socket.data.buffer + chunk.toString()).split('\n');
				socket.data.buffer = lines.pop() ?? '';
				for (const line of lines) {
					const request = rpcRequestSchema.parse(JSON.parse(line));
					const reply = replyTo(request, socket);
					socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, ...reply })}\n`);
					socket.flush();
				}
			},
		},
	});
	try {
		await run(path);
	} finally {
		server.stop(true);
		rmSync(dir, { recursive: true, force: true });
	}
}

function hello(scoped: boolean) {
	return {
		result: {
			protocol: 'cerastream-ipc/1',
			schema_version: scoped ? '0.25.0' : '0.24.0',
			engine_version: 'test',
		},
	};
}

test('cancelStart keeps an old engine refusal and never falls back to Stop', async () => {
	const methods: string[] = [];
	await withServer(
		(request) => {
			methods.push(request.method);
			return request.method === 'hello'
				? hello(false)
				: {
						error: {
							code: -32601,
							message: 'unknown method',
							data: { code: 'cerastream.protocol.method_not_found' },
						},
					};
		},
		async (path) => {
			const client = await connect({
				socketPath: path,
				requestTimeoutMs: 1000,
			});
			try {
				const result = client.cancelStart({ attempt_id: attemptId });
				await expect(result).rejects.toBeInstanceOf(CerastreamRpcError);
				await expect(result).rejects.toMatchObject({ code: -32601 });
				expect(methods).toEqual(['hello', 'cancel-start']);
			} finally {
				await client.close();
			}
		},
	);
});

test('a targeted stop names its identity and cause without a same-socket Start', async () => {
	await withServer(
		(request) => {
			if (request.method === 'hello') return hello(true);
			expect(request.method).toBe('stop');
			expect(request.params).toEqual({
				attempt_id: attemptId,
				cause: 'operator',
			});
			return {
				result: { state: 'idle', attempt_id: attemptId, outcome: 'released' },
			};
		},
		async (path) => {
			const client = await connect({
				socketPath: path,
				requestTimeoutMs: 1000,
			});
			try {
				expect(client.hello.instance_id).toBeUndefined();
				expect(await client.stop({ attempt_id: attemptId, cause: 'operator' })).toEqual({
					state: 'idle',
					attempt_id: attemptId,
					outcome: 'released',
				});
			} finally {
				await client.close();
			}
		},
	);
});

test('a targeted stop refuses an outcome for another identity', async () => {
	const unrelated = 'f40cf49d-8284-4fab-b1b5-91e11b77432b';
	await withServer(
		(request) =>
			request.method === 'hello'
				? hello(true)
				: {
						result: {
							state: 'idle',
							attempt_id: unrelated,
							outcome: 'released',
						},
					},
		async (path) => {
			const client = await connect({
				socketPath: path,
				requestTimeoutMs: 1000,
			});
			try {
				await expect(client.stop({ attempt_id: attemptId })).rejects.toMatchObject({
					code: 'lost',
				});
			} finally {
				await client.close();
			}
		},
	);
});

test('a legacy scoped engine cannot turn verified microphone recovery into an ordinary Start', async () => {
	const attempts: string[] = [];
	const proof = `mic-report-v1:${'a'.repeat(64)}`;
	await withServer(
		(request) => {
			switch (request.method) {
				case 'hello':
					return hello(true);
				case 'get-capabilities':
					return {
						result: {
							platform: {
								supports_h265: false,
								hardware_accelerated: false,
								max_resolution: '1080p',
							},
							encoder: {
								codecs: ['h264'],
								bitrate_range: { min: 500, max: 6000, unit: 'kbps' },
							},
							sources: [],
							features: ['attempt-scoped-start'],
						},
					};
				case 'prepare-start':
					return { result: { attempt_id: attemptId, expires_in_ms: 30000 } };
				case 'start':
					attempts.push(request.method);
					return {
						result: {
							session_id: 'unexpected',
							state: 'streaming',
							attempt_id: attemptId,
						},
					};
				case 'start-verified':
					attempts.push(request.method);
					return {
						error: {
							code: -32601,
							message: 'unknown method',
							data: { code: 'cerastream.protocol.method_not_found' },
						},
					};
				default:
					throw new Error(`unexpected ${request.method}`);
			}
		},
		async (path) => {
			const client = await connect({ socketPath: path, autoReconnect: false });
			try {
				await client.getCapabilities();
				const { attempt_id } = await client.prepareStart();
				const params = {
					...config,
					audio: { device: 'hw:CARD=Mic4' },
					attempt_id,
					mic_route_proofs: [proof],
				};
				await expect(client.start(params)).rejects.toMatchObject({
					code: -32601,
				});
				expect(attempts).toEqual(['start-verified']);
				expect(cerastreamConfigSchema.parse(params)).not.toHaveProperty('mic_route_proofs');
			} finally {
				await client.close();
			}
		},
	);
});

test('an attempt prepared on an old socket cannot launch on a downgrade socket', async () => {
	const reconnected = Promise.withResolvers<void>();
	let launchSocket: WireSocket | undefined;
	let replacementsStarted = 0;
	await withServer(
		(request, socket) => {
			switch (request.method) {
				case 'hello':
					if (socket.data.epoch > 1) reconnected.resolve();
					return hello(socket.data.epoch === 1);
				case 'get-capabilities':
					return {
						result: {
							platform: {
								supports_h265: false,
								hardware_accelerated: false,
								max_resolution: '1080p',
							},
							encoder: {
								codecs: ['h264'],
								bitrate_range: { min: 500, max: 6000, unit: 'kbps' },
							},
							sources: [],
							features: ['attempt-scoped-start'],
						},
					};
				case 'prepare-start':
					launchSocket = socket;
					return { result: { attempt_id: attemptId, expires_in_ms: 30000 } };
				case 'start':
					replacementsStarted += 1;
					return { result: { session_id: 'cs-1', state: 'streaming' } };
				default:
					throw new Error(`unexpected ${request.method}`);
			}
		},
		async (path) => {
			const client = await connect({
				socketPath: path,
				autoReconnect: true,
				requestTimeoutMs: 1000,
			});
			try {
				await client.getCapabilities();
				const { attempt_id } = await client.prepareStart();
				if (!launchSocket) throw new Error('prepare did not reach the launch socket');
				launchSocket.terminate();
				await reconnected.promise;
				await expect(client.start({ ...config, attempt_id })).rejects.toBeInstanceOf(Error);
				expect(replacementsStarted).toBe(0);
			} finally {
				await client.close();
			}
		},
	);
});
