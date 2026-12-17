/// <reference types="bun" />
import { expect, test } from 'bun:test';
import { changeConfigParamsSchema } from '../src/messages.ts';

test('composition clear survives schema parsing while omission stays omission', () => {
	expect(changeConfigParamsSchema.parse({ composition: null })).toEqual({
		composition: null,
	});
	expect(changeConfigParamsSchema.parse({ resolution: '1920x1080' })).toEqual({
		resolution: '1920x1080',
	});
	const composition = {
		secondary_input_id: 'camera-b',
		layout: 'pip-top-right',
	} as const;
	expect(changeConfigParamsSchema.parse({ composition })).toEqual({
		composition,
	});
});
