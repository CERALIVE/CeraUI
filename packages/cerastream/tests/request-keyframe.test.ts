/// <reference types="bun" />
import { describe, expect, test } from 'bun:test';
import { requestKeyframeResultSchema } from '../src/messages.js';

describe('request-keyframe event acceptance', () => {
	test.each([true, false])('preserves applied:%s from the engine', (applied) => {
		// Given an encoder acceptance or refusal result.
		const response = { applied };
		// When the client validates the response.
		const result = requestKeyframeResultSchema.parse(response);
		// Then neither outcome is rejected or rewritten.
		expect(result).toEqual(response);
	});

	test.each([{}, { applied: 'false' }, { applied: 0 }])(
		'rejects a missing or non-boolean acceptance result: %j',
		(response) => {
			expect(requestKeyframeResultSchema.safeParse(response).success).toBe(false);
		},
	);
});
