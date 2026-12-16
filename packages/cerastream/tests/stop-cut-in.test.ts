import { expect, test } from 'bun:test';
import { changeConfigParamsSchema, stopParamsSchema } from '../src/messages.ts';

const stream = 'f40cf49d-8284-4fab-b1b5-91e11b77432b';

test('cut-in metadata survives validation without becoming a settings delta', () => {
	const target = { stream_id: stream, attempt_id: 'apply_1-a' };
	expect(changeConfigParamsSchema.safeParse(target).success).toBe(false);
	expect(changeConfigParamsSchema.safeParse({ ...target, resolution: undefined }).success).toBe(
		false,
	);
	const change = { ...target, composition: null };
	expect(changeConfigParamsSchema.parse(change)).toEqual(change);

	const stop = {
		attempt_id: stream,
		cause: 'operator',
		discard_change: target.attempt_id,
	};
	expect(stopParamsSchema.parse(stop)).toEqual(stop);
	expect(stopParamsSchema.safeParse({ discard_change: target.attempt_id }).success).toBe(false);
	for (const id of ['', 'a b', 'é', 'a'.repeat(65)]) {
		expect(changeConfigParamsSchema.safeParse({ ...change, attempt_id: id }).success).toBe(false);
		expect(stopParamsSchema.safeParse({ ...stop, discard_change: id }).success).toBe(false);
	}
});
