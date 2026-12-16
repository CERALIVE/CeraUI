import { describe, expect, test } from 'bun:test';
import { z } from 'zod';

// Count-assertion guard: every ADR-0002 message and event MUST be represented by
// a Zod schema + inferred type. If schema.md grows a method/event and this
// package forgets to type it, these counts break loudly — the contract can never
// silently fall behind the ADR.

import {
	captureUnrecoverableReasonSchema,
	processErrorCodeSchema,
	RPC_ERROR_NUMERIC,
	rpcErrorCodeSchema,
} from '../src/errors.js';
import { EVENT_TOPICS, eventParamsSchema, eventSchemas } from '../src/events.js';
import { eventTopicSchema, requestSchemas, V1_METHODS } from '../src/messages.js';

// The seven Tier-2 codes CeraUI's PROCESS_ERROR_CODES exposes today. Hardcoded
// here (NOT imported from CeraUI) because this package is built/tested standalone
// in CI — Rule D: a repo never reads above its own checkout root.
const CERAUI_PROCESS_ERROR_CODES = [
	'srtla_initial_connect_failed',
	'srtla_no_connections',
	'capture_audio_error',
	'capture_video_error',
	'pipeline_stall',
	'srt_connect_failed',
	'srt_connection_lost',
] as const;

// Tier-2 codes the engine emits that CeraUI does not consume YET. The engine
// schema is allowed to lead CeraUI, but ONLY by codes named here: the assertion
// below stays an exact set equality, so an unlisted divergence is still drift and
// still fails. Emptying this list is the signal that CeraUI has caught up.
const PENDING_CERAUI_ADOPTION = ['capture_unrecoverable'] as const;

describe('ADR-0002 message inventory count', () => {
	test('exactly the eight v1 control methods are declared', () => {
		expect(V1_METHODS.length).toBe(8);
		expect([...V1_METHODS]).toEqual([
			'start',
			'stop',
			'reload-config',
			'set-bitrate',
			'switch-input',
			'list-devices',
			'subscribe-events',
			'preview-session',
		]);
	});

	test('every v1 method has a params + result Zod schema', () => {
		for (const method of V1_METHODS) {
			const pair = requestSchemas[method];
			expect(pair).toBeDefined();
			expect(pair.params).toBeInstanceOf(z.ZodType);
			expect(pair.result).toBeInstanceOf(z.ZodType);
		}
	});

	test('requestSchemas covers hello + the eight methods (nine pairs)', () => {
		const keys = Object.keys(requestSchemas);
		expect(keys.length).toBe(9);
		expect(keys).toContain('hello');
		for (const method of V1_METHODS) expect(keys).toContain(method);
	});
});

describe('ADR-0002 event inventory count', () => {
	test('the prior topics keep their order and every addition is appended', () => {
		// Pinning the whole PRIOR prefix (not a bare count) is strictly stronger and
		// survives the next additive topic: a reorder or removal still fails loudly.
		expect([...EVENT_TOPICS].slice(0, 8)).toEqual([
			'status',
			'switch',
			'device',
			'bitrate',
			'srt-stats',
			'error',
			'preview',
			'audio-level',
		]);
		expect(EVENT_TOPICS.length).toBe(9);
		expect(eventTopicSchema.options.length).toBe(EVENT_TOPICS.length);
		expect([...eventTopicSchema.options]).toEqual([...EVENT_TOPICS]);
	});

	test('every event topic has a payload Zod schema', () => {
		for (const topic of EVENT_TOPICS) {
			const schema = eventSchemas[topic];
			expect(schema).toBeInstanceOf(z.ZodType);
		}
	});

	test('the event discriminated union has one member per topic', () => {
		expect(eventParamsSchema.options.length).toBe(EVENT_TOPICS.length);
	});
});

describe('error-code inventory', () => {
	test('fourteen Tier-1 RPC error codes, each with a numeric mapping', () => {
		expect(rpcErrorCodeSchema.options.length).toBe(14);
		for (const code of rpcErrorCodeSchema.options) {
			expect(typeof RPC_ERROR_NUMERIC[code]).toBe('number');
		}
	});

	test('Tier-2 codes map 1:1 onto CeraUI PROCESS_ERROR_CODES, plus named pending additions', () => {
		expect(processErrorCodeSchema.options.length).toBe(
			CERAUI_PROCESS_ERROR_CODES.length + PENDING_CERAUI_ADOPTION.length,
		);
		expect([...processErrorCodeSchema.options].sort()).toEqual(
			[...CERAUI_PROCESS_ERROR_CODES, ...PENDING_CERAUI_ADOPTION].sort(),
		);
	});

	test('every pending-adoption code is a real Tier-2 code, not a stale entry', () => {
		for (const code of PENDING_CERAUI_ADOPTION) {
			expect(processErrorCodeSchema.options).toContain(code);
			expect(CERAUI_PROCESS_ERROR_CODES).not.toContain(code);
		}
	});

	test('capture_unrecoverable reasons are a closed set', () => {
		expect(captureUnrecoverableReasonSchema.options.length).toBe(5);
		expect(captureUnrecoverableReasonSchema.safeParse('nope').success).toBe(false);
	});
});
