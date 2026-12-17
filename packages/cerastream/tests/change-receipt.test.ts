import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { connect } from '../src/client.js';
import { CHANGE_RECEIPT_FEATURE, ENGINE_FEATURES } from '../src/constants.js';
import { rpcRequestSchema } from '../src/envelope.js';
import { CerastreamRpcError } from '../src/errors.js';
import {
	ackChangeReceiptResultSchema,
	CHANGE_RECEIPT_CAPACITY,
	type ChangeReceiptKey,
	changeConfigParamsSchema,
	changeReceiptKeySchema,
	changeReceiptSchema,
} from '../src/messages.js';

const key = {
	instance_id: '3f2a6c1e-8d4b-4e9a-9c1f-0b7d5e6a2c48',
	stream_id: '6a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b4c5d',
	attempt_id: 'apply-1',
} satisfies ChangeReceiptKey;

test('receipts are negotiated by their own feature token', () => {
	expect(CHANGE_RECEIPT_FEATURE).toBe('change-receipt');
	expect([...ENGINE_FEATURES]).toContain(CHANGE_RECEIPT_FEATURE);
});

test('a receipt key is exact: the three fields and nothing else', () => {
	expect(changeReceiptKeySchema.parse(key)).toEqual(key);
	for (const field of ['instance_id', 'stream_id', 'attempt_id'] as const) {
		const partial: Partial<ChangeReceiptKey> = { ...key };
		delete partial[field];
		expect(changeReceiptKeySchema.safeParse(partial).success).toBe(false);
	}
	expect(changeReceiptKeySchema.safeParse({ ...key, phase: 'applied' }).success).toBe(false);
	expect(changeReceiptKeySchema.safeParse({ ...key, instance_id: 'engine' }).success).toBe(false);
	expect(changeReceiptKeySchema.safeParse({ ...key, attempt_id: 'apply 1' }).success).toBe(false);
});

test('only a settled receipt is a verdict, and only with a terminal phase', () => {
	for (const settled of [
		{ status: 'settled', phase: 'applied' },
		{ status: 'settled', phase: 'reverted', reason: 'gate_timeout' },
		{ status: 'settled', phase: 'rollback_failed', reason: 'stopped' },
	]) {
		expect(changeReceiptSchema.parse(settled)).toEqual(settled);
	}
	expect(changeReceiptSchema.safeParse({ status: 'settled', phase: 'applying' }).success).toBe(
		false,
	);
	expect(changeReceiptSchema.safeParse({ status: 'settled' }).success).toBe(false);
	for (const status of ['pending', 'not_found', 'instance_mismatch'] as const) {
		expect(changeReceiptSchema.parse({ status })).toEqual({ status });
	}
	expect(changeReceiptSchema.safeParse({ status: 'not_applied' }).success).toBe(false);
	expect(ackChangeReceiptResultSchema.parse({ retired: false })).toEqual({
		retired: false,
	});
});

test('receipt is an opt-in on change-config, never a delta of its own', () => {
	const { stream_id, attempt_id } = key;
	const keyed = {
		stream_id,
		attempt_id,
		receipt: true,
		resolution: '1280x720',
	};
	expect(changeConfigParamsSchema.parse(keyed)).toEqual(keyed);
	expect(changeConfigParamsSchema.safeParse({ stream_id, attempt_id, receipt: true }).success).toBe(
		false,
	);
	expect(changeConfigParamsSchema.parse({ resolution: '1280x720' })).toEqual({
		resolution: '1280x720',
	});
});

test('the client reads and acknowledges a receipt by its exact key', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'csreceipt-'));
	const path = join(dir, 'control.sock');
	const lookups: unknown[] = [
		{ status: 'settled', phase: 'applied' },
		{ status: 'not_found' },
		{ status: 'settled', phase: 'applying' },
	];
	const received: { method: string; params: unknown }[] = [];
	const capacity = {
		code: -32011,
		message: 'no change receipt reservations available',
		data: {
			code: 'cerastream.state.change_receipt_capacity',
			reason: CHANGE_RECEIPT_CAPACITY,
		},
	};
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
								schema_version: '0.32.0',
								engine_version: 'test',
								instance_id: key.instance_id,
							},
						};
					} else {
						received.push({ method: msg.method, params: msg.params });
						if (msg.method === 'get-change-receipt') {
							payload = { result: lookups.shift() };
						} else if (msg.method === 'ack-change-receipt') {
							payload = { result: { retired: true } };
						} else {
							payload = { error: capacity };
						}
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
		try {
			if (!client.getChangeReceipt || !client.ackChangeReceipt) {
				throw new Error('concrete client must expose the receipt methods');
			}
			expect(await client.getChangeReceipt(key)).toEqual({
				status: 'settled',
				phase: 'applied',
			});
			expect(await client.getChangeReceipt(key)).toEqual({
				status: 'not_found',
			});
			await expect(client.getChangeReceipt(key)).rejects.toBeInstanceOf(z.ZodError);
			await expect(
				client.getChangeReceipt({ ...key, attempt_id: 'apply 1' }),
			).rejects.toBeInstanceOf(z.ZodError);
			expect(await client.ackChangeReceipt(key)).toEqual({ retired: true });
			const keyed = {
				stream_id: key.stream_id,
				attempt_id: key.attempt_id,
				receipt: true,
				resolution: '1280x720',
			};
			const refused = await client.changeConfig(keyed).catch((error: unknown) => error);
			expect(refused).toBeInstanceOf(CerastreamRpcError);
			if (!(refused instanceof CerastreamRpcError)) throw refused;
			expect(refused.dataCode).toBe('cerastream.state.change_receipt_capacity');
			expect(refused.data).toEqual(capacity.data);
			expect(received).toEqual([
				{ method: 'get-change-receipt', params: key },
				{ method: 'get-change-receipt', params: key },
				{ method: 'get-change-receipt', params: key },
				{ method: 'ack-change-receipt', params: key },
				{ method: 'change-config', params: keyed },
			]);
		} finally {
			await client.close();
		}
	} finally {
		server.stop(true);
		rmSync(dir, { recursive: true, force: true });
	}
});
