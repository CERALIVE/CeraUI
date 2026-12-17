/// <reference types="bun" />
import { expect, test } from 'bun:test';
import { captureCauseEntrySchema } from '../src/errors.js';
import { eventParamsSchema } from '../src/events.js';

for (const cause of ['unsupported-format', 'interlaced-unsupported', 'source-changed'] as const) {
	test(`HDMI ${cause} survives both capture error surfaces`, () => {
		const entry = { device: '/dev/hdmirx', cause };
		expect(captureCauseEntrySchema.parse(entry)).toEqual(entry);
		const event = {
			type: 'error',
			seq: 1,
			code: 'capture_video_error',
			source: 'engine',
			selected: false,
			capture_cause: cause,
		} as const;
		expect(eventParamsSchema.parse(event)).toEqual(event);
	});
}
