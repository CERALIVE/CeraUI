import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { connect } from '../src/client.js';
import { rpcRequestSchema } from '../src/envelope.js';
import { CerastreamRpcError } from '../src/errors.js';
import type { StartParams } from '../src/messages.js';

test('setAudioMix uses the additive method, parses replies and preserves typed refusals', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'cerastream-mix-'));
	const path = join(dir, 'control.sock');
	const received: unknown[] = [];
	const server = Bun.listen<{ buffer: string }>({
		unix: path,
		socket: {
			open(socket) {
				socket.data = { buffer: '' };
			},
			data(socket, chunk) {
				socket.data.buffer += chunk.toString('utf8');
				let newline = socket.data.buffer.indexOf('\n');
				while (newline >= 0) {
					const line = socket.data.buffer.slice(0, newline);
					socket.data.buffer = socket.data.buffer.slice(newline + 1);
					const msg = rpcRequestSchema.parse(JSON.parse(line));
					let response: { result: unknown } | { error: unknown };
					switch (msg.method) {
						case 'hello':
							response = {
								result: {
									protocol: 'cerastream-ipc/1',
									schema_version: '0.23.0',
									engine_version: 'test',
								},
							};
							break;
						case 'set-audio-mix': {
							received.push(msg.params);
							const input = z
								.object({
									inputs: z.array(z.object({ input_id: z.string() })),
								})
								.parse(msg.params).inputs[0];
							switch (input?.input_id) {
								case 'embedded':
									response = {
										result: {
											inputs: [
												{
													input_id: 'embedded',
													gain_db: -6.5,
													mute: false,
													delay_ms: 125,
													future_field: true,
												},
											],
										},
									};
									break;
								case 'invalid-result':
									response = {
										result: {
											inputs: [
												{
													input_id: 'invalid-result',
													gain_db: 'loud',
													mute: false,
													delay_ms: 0,
												},
											],
										},
									};
									break;
								default:
									response = {
										error: {
											code: -32602,
											message: 'audio-mix-inactive',
											data: { code: 'cerastream.params.invalid' },
										},
									};
							}
							break;
						}
						case 'start': {
							const start = z.object({ audio: z.unknown().optional() }).parse(msg.params);
							response = {
								error: {
									code: -32602,
									message: start.audio
										? 'audio-mix-unsupported'
										: 'composition-geometry-unsupported',
									data: { code: 'cerastream.params.invalid' },
								},
							};
							break;
						}
						default:
							response = { error: { code: -32601, message: 'unknown method' } };
					}
					socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...response })}\n`);
					socket.flush();
					newline = socket.data.buffer.indexOf('\n');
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
		try {
			expect(
				await client.setAudioMix({
					inputs: [{ input_id: 'embedded', gain_db: -6.5 }],
				}),
			).toEqual({
				inputs: [{ input_id: 'embedded', gain_db: -6.5, mute: false, delay_ms: 125 }],
			});
			await expect(
				client.setAudioMix({ inputs: [{ input_id: 'invalid-result' }] }),
			).rejects.toBeInstanceOf(z.ZodError);
			const error: unknown = await client
				.setAudioMix({ inputs: [{ input_id: 'mic', mute: true }] })
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			expect(error).toBeInstanceOf(CerastreamRpcError);
			if (!(error instanceof CerastreamRpcError)) throw error;
			expect({
				code: error.code,
				dataCode: error.dataCode,
				message: error.message,
			}).toEqual({
				code: -32602,
				dataCode: 'cerastream.params.invalid',
				message: 'audio-mix-inactive',
			});
			expect(received).toEqual([
				{ inputs: [{ input_id: 'embedded', gain_db: -6.5 }] },
				{ inputs: [{ input_id: 'invalid-result' }] },
				{ inputs: [{ input_id: 'mic', mute: true }] },
			]);
			const start = {
				pipeline: 'generic_test_pattern',
				srt: { host: '127.0.0.1', port: 9000, latency_ms: 200 },
				bitrate: {
					min_bitrate: 500,
					max_bitrate: 6000,
					balancer: 'fixed' as const,
				},
			};
			for (const [params, message] of [
				[
					{
						...start,
						audio: { inputs: [{ input_id: 'embedded', tracks: [1] }] },
					},
					'audio-mix-unsupported',
				],
				[
					{
						...start,
						composition: {
							secondary_input_id: 'camera-b',
							layout: 'custom' as const,
							rect: { x: 0.25, y: 0.125, width: 0.5, height: 0.5 },
						},
					},
					'composition-geometry-unsupported',
				],
			] satisfies [StartParams, string][]) {
				await expect(client.start(params)).rejects.toMatchObject({
					code: -32602,
					dataCode: 'cerastream.params.invalid',
					message,
				});
			}
		} finally {
			await client.close();
		}
	} finally {
		server.stop(true);
		rmSync(dir, { recursive: true, force: true });
	}
});
