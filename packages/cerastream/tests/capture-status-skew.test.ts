/// <reference types="bun" />

import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import {
	isKnownCaptureCause,
	isKnownCaptureState,
	isKnownFailoverRatePolicy,
	isKnownSuspensionKind,
	isKnownTransitionKind,
} from '../src/capture-status.js';
import { statusEventSchema } from '../src/events.js';
import {
	changeConfigParamsSchema,
	reloadConfigParamsSchema,
	startParamsSchema,
} from '../src/messages.js';
import { listSwitchTargetsResultSchema } from '../src/session-switch.js';
import {
	activeEncodeSchema as previousActiveEncodeSchema,
	sessionSwitchTargetSchema as previousSessionSwitchTargetSchema,
} from './fixtures/prev-schema.js';

const load = (file: string): unknown =>
	JSON.parse(readFileSync(new URL(`../fixtures/ipc/${file}`, import.meta.url), 'utf8'));
const standbyFixture = z
	.object({
		jsonrpc: z.literal('2.0'),
		method: z.literal('event'),
		params: z.unknown(),
	})
	.parse(load('event.status-capture-standby.json'));
const suspendedFixture = z
	.object({ params: z.unknown() })
	.parse(load('event.status-capture-suspended.json'));
const previousStatusSchema = statusEventSchema.extend({
	active_encode: previousActiveEncodeSchema.optional(),
});
const previousSwitchTargetsSchema = listSwitchTargetsResultSchema.extend({
	switch_targets: z.array(previousSessionSwitchTargetSchema),
});
test('previous status consumer keeps the envelope but strips the new capture block', () => {
	const previousEnvelope = z.object({
		jsonrpc: z.literal('2.0'),
		method: z.literal('event'),
		params: previousStatusSchema,
	});
	const old = previousEnvelope.parse(standbyFixture);
	expect(old.method).toBe('event');
	expect(old.params.type).toBe('status');
	expect(old.params.active_encode?.codec).toBe('h264');
	expect(old.params.active_encode).not.toHaveProperty('capture');
	expect(statusEventSchema.parse(standbyFixture.params).active_encode?.capture?.state).toBe(
		'standby',
	);
});

test('previous switch-target consumer strips source mode without rejecting the list', () => {
	const wire = load('list-switch-targets.result.json');
	const old = previousSwitchTargetsSchema.parse(wire);
	expect(old.switch_targets[0]).not.toHaveProperty('source_width');
	expect(listSwitchTargetsResultSchema.parse(wire).switch_targets[0]?.source_width).toBe(1920);
});

test('unknown capture state keeps the entire status event', () => {
	const base = statusEventSchema.parse(standbyFixture.params);
	const wire = {
		...base,
		active_encode: {
			...base.active_encode,
			capture: { ...base.active_encode?.capture, state: 'standby-ish' },
		},
	};
	const parsed = statusEventSchema.parse(wire);
	expect(parsed.active_encode?.codec).toBe('h264');
	expect(parsed.active_encode?.capture?.state).toBe('standby-ish');
	expect(isKnownCaptureState('standby-ish')).toBe(false);
});

test('a malformed capture block alone is discarded, leaving the encode and envelope', () => {
	const base = statusEventSchema.parse(standbyFixture.params);
	const wire = {
		...base,
		active_encode: {
			...base.active_encode,
			capture: { ...base.active_encode?.capture, live_inputs: 5 },
		},
	};
	const parsed = statusEventSchema.parse(wire);
	expect(parsed.type).toBe('status');
	expect(parsed.active_encode?.codec).toBe('h264');
	expect(parsed.active_encode?.capture).toBeUndefined();
});

test('all nested status tokens are open and known values remain recognizable', () => {
	const base = statusEventSchema.parse(suspendedFixture.params);
	expect(isKnownSuspensionKind(base.active_encode?.capture?.suspension?.kind ?? '')).toBe(true);
	expect(isKnownTransitionKind(base.active_encode?.capture?.transition?.kind ?? '')).toBe(true);
	expect(isKnownFailoverRatePolicy(base.active_encode?.capture?.failover_rate_policy ?? '')).toBe(
		true,
	);
	expect(isKnownCaptureCause('no_signal')).toBe(true);
	const capture = base.active_encode?.capture;
	const wire = {
		...base,
		active_encode: {
			...base.active_encode,
			capture: {
				...capture,
				degraded_inputs: [{ input_id: 'video0', cause: 'future_cause' }],
				suspension: { ...capture?.suspension, kind: 'future_suspension' },
				transition: { ...capture?.transition, kind: 'future_transition' },
				failover_rate_policy: 'future_policy',
			},
		},
	};
	const parsed = statusEventSchema.parse(wire);
	expect(parsed.active_encode?.capture?.degraded_inputs[0]?.cause).toBe('future_cause');
	expect(parsed.active_encode?.capture?.suspension?.kind).toBe('future_suspension');
	expect(parsed.active_encode?.capture?.transition?.kind).toBe('future_transition');
	expect(parsed.active_encode?.capture?.failover_rate_policy).toBe('future_policy');
	expect(isKnownSuspensionKind('future_suspension')).toBe(false);
	expect(isKnownTransitionKind('future_transition')).toBe(false);
	expect(isKnownCaptureCause('future_cause')).toBe(false);
	expect(isKnownFailoverRatePolicy('future_policy')).toBe(false);
});

test('failover policy inputs accept only the two sender-owned values', () => {
	const start = startParamsSchema.parse(load('start.params.json'));
	expect(start.failover_rate_policy).toBe('retime');
	expect(
		reloadConfigParamsSchema.parse(load('reload-config.params.json')).failover_rate_policy,
	).toBe('adapt');
	expect(
		changeConfigParamsSchema.parse(load('change-config.params.json')).failover_rate_policy,
	).toBe('adapt');
	for (const schema of [startParamsSchema, reloadConfigParamsSchema, changeConfigParamsSchema]) {
		const input = schema === startParamsSchema ? start : {};
		expect(schema.safeParse({ ...input, failover_rate_policy: 'standby-ish' }).success).toBe(false);
	}
});
