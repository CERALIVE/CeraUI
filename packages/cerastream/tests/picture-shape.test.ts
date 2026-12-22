import { describe, expect, test } from 'bun:test';

import { statusEventSchema } from '../src/events.js';
import {
	changeConfigParamsSchema,
	changeConfigResultSchema,
	changeReceiptSchema,
	startParamsSchema,
	startResultSchema,
} from '../src/messages.js';
import { prepareHandleSchema } from '../src/start-attempt.js';

const start = {
	pipeline: 'test',
	srt: { host: '127.0.0.1', port: 9000, latency_ms: 200 },
	bitrate: { min_bitrate: 500, max_bitrate: 3000 },
	resolution: '1920x1080',
};

describe('picture shape on the wire (schema 0.35.0)', () => {
	test('a Start names a shape, and a restore its locked size, exactly as sent', () => {
		const parsed = startParamsSchema.parse({
			...start,
			picture_shape: 'vertical',
			locked_size: '1080x1920',
		});
		expect([parsed.picture_shape, parsed.locked_size]).toEqual(['vertical', '1080x1920']);
		expect(startParamsSchema.safeParse({ ...start, picture_shape: 'square' }).success).toBe(false);
	});

	test('a shape-only Apply is a real change, not an empty delta', () => {
		expect(changeConfigParamsSchema.parse({ picture_shape: 'vertical' })).toEqual({
			picture_shape: 'vertical',
		});
		expect(changeConfigParamsSchema.safeParse({}).success).toBe(false);
	});

	test('Start, Apply and receipt replies keep the locked size they report', () => {
		expect(
			startResultSchema.parse({ locked_size: '1080x1920', session_id: 's', state: 'streaming' })
				.locked_size,
		).toBe('1080x1920');
		expect(
			changeConfigResultSchema.parse({
				locked_size: '1080x1920',
				attempt_id: 'a',
				phase: 'applied',
				state: 'streaming',
			}).locked_size,
		).toBe('1080x1920');
		expect(
			changeReceiptSchema.parse({ status: 'settled', locked_size: '1080x1920', phase: 'applied' }),
		).toEqual({ status: 'settled', locked_size: '1080x1920', phase: 'applied' });
	});

	test('status keeps the running shape and tier, and a future shape never breaks the frame', () => {
		const frame = (shape: string) => ({
			type: 'status',
			seq: 1,
			state: 'streaming',
			streaming: true,
			active_encode: {
				picture_shape: shape,
				tier: '1080p',
				codec: 'h264',
				resolution: '1080x1920',
				framerate: 30,
			},
		});
		const vertical = statusEventSchema.parse(frame('vertical'));
		expect(vertical.active_encode).toMatchObject({
			picture_shape: 'vertical',
			tier: '1080p',
			resolution: '1080x1920',
		});
		expect(statusEventSchema.parse(frame('square')).active_encode?.picture_shape).toBe('square');
	});

	test('a prepare handle is a canonical positive u64 in text', () => {
		expect(prepareHandleSchema.safeParse('18446744073709551615').success).toBe(true);
		for (const bad of ['0', '01', '18446744073709551616', '-1', '1.0', ''])
			expect(prepareHandleSchema.safeParse(bad).success).toBe(false);
	});
});
