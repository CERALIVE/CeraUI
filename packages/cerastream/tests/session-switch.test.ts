import { expect, test } from 'bun:test';
import { activeEncodeSchema } from '../src/events.js';
import { listSwitchTargetsResultSchema, sessionSwitchTargetSchema } from '../src/index.js';

test('active encode preserves the authoritative session roster instead of stripping it', () => {
	// Given producer bytes carrying a roster distinct from the idle catalog.
	const wire = {
		codec: 'h264',
		resolution: '640x480',
		framerate: 30,
		switch_targets: [{ input_id: 'b', kind: 'synthetic' }],
	};
	// When crossing the published schema boundary.
	const parsed = activeEncodeSchema.parse(wire);
	// Then none of the producer-owned fields disappear.
	expect(parsed).toEqual(wire);
});

test('an explicit empty roster is distinct from an older producer omitting it', () => {
	// Given passthrough bytes with a known empty roster.
	const wire = {
		codec: 'h264',
		resolution: '640x480',
		framerate: 30,
		switch_targets: [],
	};
	// When parsing, the negative assertion must survive too.
	expect(activeEncodeSchema.parse(wire)).toEqual(wire);
});

test('session query preserves every target kind and the session identity', () => {
	const wire = {
		session_id: 'session-1',
		active_input: 'camera',
		switch_targets: [
			{ input_id: 'camera', kind: 'capture' },
			{ input_id: 'b', kind: 'synthetic' },
			{ input_id: 'srt_port_4000', kind: 'network' },
		],
	};
	expect(listSwitchTargetsResultSchema.parse(wire)).toEqual(wire);
	expect(listSwitchTargetsResultSchema.safeParse({}).success).toBe(false);
	expect(sessionSwitchTargetSchema.safeParse({ input_id: 'test', kind: 'catalog' }).success).toBe(
		false,
	);
});
