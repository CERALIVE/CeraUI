import { describe, expect, test } from 'bun:test';
import { CerastreamRpcError } from '../src/errors.js';
import * as bindings from '../src/index.js';
import { changeConfigParamsSchema, startParamsSchema } from '../src/messages.js';

const start = {
	pipeline: 'auto',
	srt: { host: '127.0.0.1', port: 9000, latency_ms: 200 },
	bitrate: { min_bitrate: 500, max_bitrate: 3000 },
	input_id: 'front',
	input_mode: 'mjpeg',
	resolution: '3840x2160',
	framerate: 60,
};

describe('camera orientation on the wire (schema 0.36.0)', () => {
	test('a Start keeps the orientation exactly as sent, and only the two values', () => {
		for (const orientation of ['landscape', 'portrait'] as const)
			expect(
				startParamsSchema.parse({ ...start, source_orientation: orientation }).source_orientation,
			).toBe(orientation);
		expect(startParamsSchema.safeParse({ ...start, source_orientation: 'square' }).success).toBe(
			false,
		);
		expect('source_orientation' in startParamsSchema.parse(start)).toBe(false);
	});

	test('a live change never carries it', () => {
		expect(
			changeConfigParamsSchema.parse({ resolution: '1920x1080', source_orientation: 'portrait' }),
		).toEqual({ resolution: '1920x1080' });
	});

	test('the feature token and the refusal reason have their wire values', () => {
		expect(bindings.SOURCE_ORIENTATION_FEATURE).toBe('source-orientation');
		expect([...bindings.ENGINE_FEATURES]).toContain('source-orientation');
		expect(bindings.SOURCE_ORIENTATION_UNAVAILABLE).toBe('source-orientation-unavailable');
	});

	test('a refused Start names its reason, and an error without one names none', () => {
		const refused = new CerastreamRpcError(
			-32602,
			'invalid params: source-orientation-unavailable',
			undefined,
			1,
			{
				reason: 'source-orientation-unavailable',
			},
		);
		expect(refused.reason()).toBe('source-orientation-unavailable');
		expect(new CerastreamRpcError(-32602, 'invalid params', undefined, 1).reason()).toBeUndefined();
		expect(
			new CerastreamRpcError(-32602, 'x', undefined, 1, { reason: 7 }).reason(),
		).toBeUndefined();
	});
});
