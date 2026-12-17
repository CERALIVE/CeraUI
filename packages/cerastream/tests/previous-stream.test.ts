import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from '../src/client.js';
import { helloResultSchema, rpcRequestSchema } from '../src/envelope.js';

const fixture = (name: string): unknown =>
	JSON.parse(readFileSync(new URL(`../fixtures/ipc/${name}.json`, import.meta.url), 'utf8'));

const previous = {
	instance_id: 'b44641cc-1709-4c46-a523-154de9f87148',
	stream_id: '08359e22-118b-47cc-860c-8535c31faeed',
	cause: 'operator',
};

test('B1 hello preserves a prior cause with or without its exact terminal outcome', () => {
	const base = helloResultSchema.parse(fixture('hello.result'));
	for (const history of [
		previous,
		{ ...previous, end: { outcome: 'released', live_ms: 1550 } },
		{ ...previous, end: { outcome: 'quarantined', live_ms: 1550 } },
	]) {
		const parsed = helloResultSchema.parse({
			...base,
			previous_stream: history,
		});
		expect(parsed).toEqual({ ...base, previous_stream: history });
	}
});

test('B1 malformed history never invalidates hello', () => {
	const base = helloResultSchema.parse(fixture('hello.result'));
	for (const history of [
		null,
		{ ...previous, instance_id: 'bad' },
		{ ...previous, stream_id: 'bad' },
		{ ...previous, cause: 'unknown' },
		{ ...previous, end: { outcome: 'unknown', live_ms: 1550 } },
		{ ...previous, end: { outcome: 'released', live_ms: -1 } },
	]) {
		const parsed = helloResultSchema.parse({
			...base,
			previous_stream: history,
		});
		expect(parsed).toMatchObject(base);
		expect('previous_stream' in parsed ? parsed.previous_stream : undefined).toBeUndefined();
	}
});

test('B1 an SDK connection ignores history that names the current instance', async () => {
	const base = helloResultSchema.parse(fixture('hello.result'));
	const dir = mkdtempSync(join(tmpdir(), 'cerastream-history-'));
	const socketPath = join(dir, 'control.sock');
	let buffered = '';
	const server = Bun.listen({
		unix: socketPath,
		socket: {
			data(socket, data) {
				buffered += data.toString();
				const newline = buffered.indexOf('\n');
				if (newline < 0) return;
				const request = rpcRequestSchema.parse(JSON.parse(buffered.slice(0, newline)));
				expect(request.method).toBe('hello');
				socket.write(
					`${JSON.stringify({
						jsonrpc: '2.0',
						id: request.id,
						result: {
							...base,
							previous_stream: { ...previous, instance_id: base.instance_id },
						},
					})}\n`,
				);
			},
		},
	});
	try {
		const client = await connect({ socketPath });
		try {
			expect(client.hello).toEqual(base);
		} finally {
			client.close();
		}
	} finally {
		server.stop(true);
		rmSync(dir, { recursive: true, force: true });
	}
});

test('B2 the old hello is unchanged and the old shape strips the additive history', () => {
	const base = fixture('hello.result');
	expect(helloResultSchema.parse(base)).toEqual(base);
	const oldSchema = helloResultSchema.omit({ previous_stream: true });
	expect(oldSchema.parse(fixture('hello.result-previous-stream'))).toEqual(base);
});
