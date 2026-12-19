import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ROUTE_REASONS } from '../src/constants.js';
import { activeEncodeSchema } from '../src/events.js';
import { encoderCapsSchema } from '../src/messages.js';
import { activeEncodeSchema as previousActiveEncodeSchema } from './fixtures/prev-schema.js';

const encoder = {
	codecs: ['h265', 'h264'],
	bitrate_range: { min: 300, max: 6000, unit: 'kbps' },
};
const active = { codec: 'h264', resolution: '1920x1080', framerate: 30 };

test('route reason catalog preserves every engine wire token', () => {
	expect(ROUTE_REASONS).toEqual([
		'passthrough',
		'passthrough-off',
		'adaptive-active',
		'gop-too-long',
		'gop-unknown',
		'not-compressed',
		'cross-codec',
		'overlay-enabled',
		'caps-change',
		'composition',
		'passthrough-suspended',
		'camera-close-slow',
	]);
});

test('default codec preserves open strings and leaves legacy capabilities unchanged', () => {
	expect(encoderCapsSchema.parse(encoder)).toEqual(encoder);
	for (const codec of ['h264', 'h265', 'future-codec']) {
		const current = { ...encoder, default_codec: codec };
		expect(encoderCapsSchema.parse(current)).toEqual(current);
	}
	expect(encoderCapsSchema.safeParse({ ...encoder, default_codec: 5 }).success).toBe(false);
});

test('route reason preserves future strings and leaves legacy status unchanged', () => {
	expect(activeEncodeSchema.parse(active)).toEqual(active);
	for (const reason of [...ROUTE_REASONS, 'future-route']) {
		const current = { ...active, route_reason: reason };
		expect(activeEncodeSchema.parse(current)).toEqual(current);
	}
	expect(activeEncodeSchema.safeParse({ ...active, route_reason: 5 }).success).toBe(false);
});

test('the frozen previous schema parses the new Rust status fixture', () => {
	const fixture = JSON.parse(
		readFileSync(new URL('../fixtures/ipc/event.status.json', import.meta.url), 'utf8'),
	);
	const current = activeEncodeSchema.parse(fixture.params.active_encode);
	expect(current).toHaveProperty('route_reason', 'cross-codec');
	const previous = previousActiveEncodeSchema.parse(fixture.params.active_encode);
	expect(previous).not.toHaveProperty('route_reason');
	expect(previous).toMatchObject({
		codec: fixture.params.active_encode.codec,
		resolution: fixture.params.active_encode.resolution,
		framerate: fixture.params.active_encode.framerate,
	});
});
