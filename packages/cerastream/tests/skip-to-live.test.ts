/// <reference types="bun" />

import { expect, test } from 'bun:test';
import { activeEncodeSchema, statusEventSchema } from '../src/events.js';

const encode = {
	codec: 'h264',
	resolution: '1280x720',
	framerate: 30,
} as const;

test('skip-to-live survives a status round trip when measured, including zero', () => {
	for (const count of [0, 1, 4]) {
		const wire = {
			type: 'status',
			seq: 1,
			state: 'streaming',
			streaming: true,
			active_encode: { ...encode, skip_to_live: count },
		} as const;
		expect(statusEventSchema.parse(wire)).toEqual(wire);
	}
});

test('legacy encode reports remain absent rather than claiming zero skips', () => {
	expect(activeEncodeSchema.parse(encode)).toEqual(encode);
});

test('invalid skip counts are rejected rather than stripped', () => {
	for (const count of [-1, 1.5, '4']) {
		expect(activeEncodeSchema.safeParse({ ...encode, skip_to_live: count }).success).toBe(false);
	}
});

test('an older binding ignores the additive field without rejecting the status', () => {
	const legacy = activeEncodeSchema.omit({ skip_to_live: true });
	expect(legacy.parse({ ...encode, skip_to_live: 4 })).toEqual(encode);
});
