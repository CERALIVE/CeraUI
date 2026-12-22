import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { type CerastreamClient, connect } from '../src/client.js';
import { rpcRequestSchema } from '../src/envelope.js';
import { CerastreamRpcError, CerastreamTimeoutError } from '../src/errors.js';
import type { CheckMicRoutesParams, CheckMicRoutesResult } from '../src/mic-routes.js';

test('mic route client preserves verified batch order and non-proof outcomes', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'csmic-'));
	const path = join(dir, 'control.sock');
	const first = `mic-report-v1:${'a'.repeat(64)}`;
	const second = `mic-report-v1:${'b'.repeat(64)}`;
	const replies: CheckMicRoutesResult[] = [
		{ status: 'checked', proofs: [second, first] },
		{ status: 'ambiguous' },
		{ status: 'mismatch' },
		{ status: 'unavailable' },
		{ status: 'checked', proofs: [] },
		{ status: 'checked', proofs: [first, second] },
	];
	const received: unknown[] = [];
	const server = Bun.listen<{ buffer: string }>({
		unix: path,
		socket: {
			open(socket) {
				socket.data = { buffer: '' };
			},
			data(socket, chunk) {
				socket.data.buffer += chunk.toString('utf8');
				const lines = socket.data.buffer.split('\n');
				socket.data.buffer = lines.pop() ?? '';
				for (const line of lines) {
					const msg = rpcRequestSchema.parse(JSON.parse(line));
					let payload: object;
					if (msg.method === 'hello') {
						payload = {
							result: {
								protocol: 'cerastream-ipc/1',
								schema_version: '0.27.0',
								engine_version: 'test',
							},
						};
					} else if (msg.method === 'check-mic-routes') {
						received.push(msg.params);
						payload = { result: replies.shift() };
					} else {
						payload = { error: { code: -32601, message: 'unexpected method' } };
					}
					socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...payload })}\n`);
				}
			},
		},
	});
	try {
		const client = await connect({
			socketPath: path,
			autoReconnect: false,
			requestTimeoutMs: 1000,
		});
		const legacy: CerastreamClient = client;
		try {
			if (!client.checkMicRoutes) throw new Error('concrete client must expose checkMicRoutes');
			const request = {
				audio: {
					backend: 'alsa',
					inputs: [
						{ input_id: 'hw:5,1', tracks: [1] },
						{ input_id: 'plughw:4,0', tracks: [2] },
					],
				},
				network: false,
				operation: { kind: 'verify', expected: [second, first] },
			} satisfies CheckMicRoutesParams;
			for (const result of replies.slice(0, 4)) {
				expect(await client.checkMicRoutes(request)).toEqual(result);
			}
			await expect(client.checkMicRoutes(request)).rejects.toBeInstanceOf(z.ZodError);
			await expect(client.checkMicRoutes(request)).rejects.toBeInstanceOf(z.ZodError);
			await expect(
				client.checkMicRoutes({
					...request,
					operation: { kind: 'verify', expected: ['raw'] },
				}),
			).rejects.toBeInstanceOf(z.ZodError);
			expect(received).toEqual(Array.from({ length: 6 }, () => request));
		} finally {
			await legacy.close();
		}
	} finally {
		server.stop(true);
		rmSync(dir, { recursive: true, force: true });
	}
});

test('proof replies require a valid envelope and the exact live request ID', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'csmic-rpc-'));
	const path = join(dir, 'control.sock');
	const proof = `mic-report-v1:${'a'.repeat(64)}`;
	const checked = { status: 'checked', proofs: [proof] } satisfies CheckMicRoutesResult;
	const request = {
		audio: { device: 'hw:4,0' },
		network: false,
		operation: { kind: 'verify', expected: [proof] },
	} satisfies CheckMicRoutesParams;
	let call = 0;
	let expired: unknown;
	const server = Bun.listen<{ buffer: string }>({
		unix: path,
		socket: {
			open(socket) {
				socket.data = { buffer: '' };
			},
			data(socket, chunk) {
				socket.data.buffer += chunk.toString('utf8');
				const lines = socket.data.buffer.split('\n');
				socket.data.buffer = lines.pop() ?? '';
				for (const line of lines) {
					const msg = rpcRequestSchema.parse(JSON.parse(line));
					const send = (value: object) => socket.write(`${JSON.stringify(value)}\n`);
					if (msg.method === 'hello') {
						send({
							jsonrpc: '2.0',
							id: msg.id,
							result: {
								protocol: 'cerastream-ipc/1',
								schema_version: '0.27.0',
								engine_version: 'test',
							},
						});
					} else if (msg.method === 'get-capabilities') {
						send({
							jsonrpc: '2.0',
							id: msg.id,
							result: {
								platform: {
									supports_h265: false,
									hardware_accelerated: false,
									max_resolution: '720x480',
								},
								encoder: {
									codecs: [],
									bitrate_range: { min: 1, max: 2, unit: 'kbps' },
								},
								encoders: [],
								sources: [],
								features: ['legacy'],
							},
						});
					} else if (msg.method === 'check-mic-routes') {
						switch (++call) {
							case 1:
								send({ id: msg.id, result: checked });
								break;
							case 2:
								send({ jsonrpc: '1.0', id: msg.id, result: checked });
								break;
							case 3:
								send({
									jsonrpc: '2.0',
									id: msg.id,
									result: checked,
									error: null,
								});
								break;
							case 4:
								expired = msg.id;
								send({ jsonrpc: '2.0', id: `${msg.id}`, result: checked });
								break;
							case 5:
								send({ jsonrpc: '2.0', id: expired, result: checked });
								send({
									jsonrpc: '2.0',
									id: msg.id,
									result: { status: 'unavailable' },
								});
								break;
							case 6:
								send({ jsonrpc: '2.0', id: msg.id, result: checked });
								break;
							case 7:
								send({
									jsonrpc: '2.0',
									id: msg.id,
									error: {
										code: -32602,
										message: 'mic-route-proof-invalid',
										data: { code: 'cerastream.params.invalid' },
									},
								});
								break;
						}
					}
				}
			},
		},
	});
	try {
		const client = await connect({
			socketPath: path,
			autoReconnect: false,
			requestTimeoutMs: 300,
		});
		try {
			if (!client.checkMicRoutes) throw new Error('concrete client must expose checkMicRoutes');
			for (let index = 0; index < 3; index++) {
				await expect(client.checkMicRoutes(request)).rejects.toThrow(
					'invalid microphone proof response envelope',
				);
			}
			await expect(client.checkMicRoutes(request)).rejects.toBeInstanceOf(CerastreamTimeoutError);
			expect(await client.checkMicRoutes(request)).toEqual({
				status: 'unavailable',
			});
			expect(await client.checkMicRoutes(request)).toEqual(checked);
			await expect(client.checkMicRoutes(request)).rejects.toBeInstanceOf(CerastreamRpcError);
			expect((await client.getCapabilities()).features).toEqual(['legacy']);
		} finally {
			await client.close();
		}
	} finally {
		server.stop(true);
		rmSync(dir, { recursive: true, force: true });
	}
});
