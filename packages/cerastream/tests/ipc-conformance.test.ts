import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

// Cross-language conformance guard (ADR-0002 / schema.md).
//
// The Rust IPC server (crates/cerastream-ipc/tests/conformance.rs) serializes a
// canonical sample of every v1 message, the seven events, and the three envelope
// shapes into ../fixtures/ipc/ + a manifest.json index. THIS test parses every one
// of those Rust-emitted fixtures against the matching Zod schema — proving the wire
// JSON the engine writes is exactly what these bindings accept.
//
// Both directions over the SAME bytes:
//   * Rust → TS : `schema.parse(fixtureJson)` succeeds here (decode the engine's bytes).
//   * TS  → TS : re-encoding the parsed value and re-parsing is stable (the bindings
//                produce the same shape) — and the Rust side reads these identical
//                files back in its own round-trip, closing the TS → Rust direction.

import { rpcErrorSchema, rpcRequestSchema, rpcResponseSchema } from '../src/envelope.js';
import { RPC_ERROR_NUMERIC, stopRetiringDataSchema } from '../src/errors.js';
import { cerastreamEventSchema, EVENT_TOPICS } from '../src/events.js';
import {
	ackChangeReceiptResultSchema,
	changeConfigParamsSchema,
	changeConfigResultSchema,
	changeReceiptKeySchema,
	changeReceiptSchema,
	getAudioMixParamsSchema,
	getAudioMixResultSchema,
	getCapabilitiesResultSchema,
	requestKeyframeParamsSchema,
	requestKeyframeResultSchema,
	requestSchemas,
	setAudioMixParamsSchema,
	setAudioMixResultSchema,
	setEdidProfileParamsSchema,
	setEdidProfileResultSchema,
	setMeterTargetsParamsSchema,
	setMeterTargetsResultSchema,
	switchAudioParamsSchema,
	switchAudioResultSchema,
	V1_METHODS,
} from '../src/messages.js';
import { checkMicRoutesParamsSchema, checkMicRoutesResultSchema } from '../src/mic-routes.js';
import {
	listSwitchTargetsParamsSchema,
	listSwitchTargetsResultSchema,
} from '../src/session-switch.js';
import {
	cancelStartSchema,
	fencePrepareParamsSchema,
	fencePrepareResultSchema,
	prepareStartParamsSchema,
	prepareStartResultSchema,
} from '../src/start-attempt.js';

// Additive methods (post-V1, deliberately outside the frozen requestSchemas
// count — mirrors get-capabilities). Their conformance fixtures resolve here.
const additiveMethodSchemas: Record<string, { params: z.ZodTypeAny; result: z.ZodTypeAny }> = {
	'prepare-start': { params: prepareStartParamsSchema, result: prepareStartResultSchema },
	'fence-prepare': { params: fencePrepareParamsSchema, result: fencePrepareResultSchema },
	'cancel-start': { params: cancelStartSchema, result: cancelStartSchema },
	'set-audio-mix': {
		params: setAudioMixParamsSchema,
		result: setAudioMixResultSchema,
	},
	'list-switch-targets': {
		params: listSwitchTargetsParamsSchema,
		result: listSwitchTargetsResultSchema,
	},
	'switch-audio': {
		params: switchAudioParamsSchema,
		result: switchAudioResultSchema,
	},
	'get-capabilities': {
		params: z.object({}).optional(),
		result: getCapabilitiesResultSchema,
	},
	'change-config': {
		params: changeConfigParamsSchema,
		result: changeConfigResultSchema,
	},
	'request-keyframe': {
		params: requestKeyframeParamsSchema,
		result: requestKeyframeResultSchema,
	},
	'hdmirx.setEdidProfile': {
		params: setEdidProfileParamsSchema,
		result: setEdidProfileResultSchema,
	},
	'set-meter-targets': {
		params: setMeterTargetsParamsSchema,
		result: setMeterTargetsResultSchema,
	},
	'get-audio-mix': {
		params: getAudioMixParamsSchema,
		result: getAudioMixResultSchema,
	},
	'check-mic-routes': {
		params: checkMicRoutesParamsSchema,
		result: checkMicRoutesResultSchema,
	},
	'get-change-receipt': {
		params: changeReceiptKeySchema,
		result: changeReceiptSchema,
	},
	'ack-change-receipt': {
		params: changeReceiptKeySchema,
		result: ackChangeReceiptResultSchema,
	},
};

interface FixtureEntry {
	name: string;
	file: string;
	group: 'method-params' | 'method-result' | 'event' | 'envelope';
	method?: string;
	topic?: string;
	schema?: 'request' | 'response' | 'error';
}

interface Manifest {
	protocol: string;
	schema_version: string;
	fixtures: FixtureEntry[];
}

const FIXTURES_DIR = join(import.meta.dir, '..', 'fixtures', 'ipc');

function loadJson(file: string): unknown {
	return JSON.parse(readFileSync(join(FIXTURES_DIR, file), 'utf8'));
}

const manifest = loadJson('manifest.json') as Manifest;

function schemaForMethod(method: string, kind: 'params' | 'result'): z.ZodTypeAny {
	const pair =
		requestSchemas[method as keyof typeof requestSchemas] ?? additiveMethodSchemas[method];
	if (!pair) throw new Error(`no schema entry for method "${method}"`);
	return pair[kind];
}

function schemaFor(entry: FixtureEntry): z.ZodTypeAny {
	switch (entry.group) {
		case 'method-params':
			return schemaForMethod(entry.method ?? '', 'params');
		case 'method-result':
			return schemaForMethod(entry.method ?? '', 'result');
		case 'event':
			return cerastreamEventSchema;
		case 'envelope':
			switch (entry.schema) {
				case 'request':
					return rpcRequestSchema;
				case 'response':
					return rpcResponseSchema;
				case 'error':
					return rpcErrorSchema;
				default:
					throw new Error(`unknown envelope schema "${entry.schema}"`);
			}
		default:
			throw new Error(`unknown fixture group "${entry.group}"`);
	}
}

describe('Rust IPC fixtures conform to the TS Zod contract', () => {
	test('microphone verify rejects missing or malformed proof rather than admitting', () => {
		const request = checkMicRoutesParamsSchema.parse(loadJson('check-mic-routes.params.json'));
		expect(request.operation.kind).toBe('verify');
		if (request.operation.kind !== 'verify') throw new Error('fixture must verify a saved proof');
		const [proof] = request.operation.expected;
		expect(
			checkMicRoutesParamsSchema.safeParse({
				...request,
				operation: { kind: 'verify' },
			}).success,
		).toBe(false);
		expect(
			checkMicRoutesParamsSchema.safeParse({
				...request,
				operation: { kind: 'verify', expected: [`${proof}\n`] },
			}).success,
		).toBe(false);
	});

	test('manifest is well-formed and protocol-pinned', () => {
		expect(manifest.protocol).toBe('cerastream-ipc/1');
		expect(Array.isArray(manifest.fixtures)).toBe(true);
		expect(manifest.fixtures.length).toBe(111);
	});

	test('pending Stop error decodes a required scoped attempt ID without becoming a success', () => {
		const raw = loadJson('envelope.error-stop-retiring.json');
		const { error } = rpcErrorSchema.parse(raw);
		const data = stopRetiringDataSchema.parse(error.data);
		expect(error.code).toBe(RPC_ERROR_NUMERIC[data.code]);
		expect(error.data).toEqual(data);
		expect(stopRetiringDataSchema.safeParse({ code: data.code }).success).toBe(false);
		expect(rpcResponseSchema.safeParse(raw).success).toBe(false);
	});

	test('every fixture parses against its schema and re-encodes stably', () => {
		const verified: string[] = [];
		for (const entry of manifest.fixtures) {
			const raw = loadJson(entry.file);
			const schema = schemaFor(entry);

			// Rust → TS: the engine's bytes decode.
			const parsed = schema.parse(raw);

			// TS → TS: re-encode + re-parse is stable (no drift between passes).
			const reparsed = schema.parse(JSON.parse(JSON.stringify(parsed)));
			expect(reparsed).toEqual(parsed);

			verified.push(entry.name);
		}
		expect(verified.length).toBe(manifest.fixtures.length);
	});

	test("TS → wire: re-encoding a decoded fixture reproduces the engine's bytes", () => {
		// The other direction over the SAME bytes: a value decoded by the Zod
		// contract and re-serialized must be structurally identical to the JSON the
		// Rust engine emitted — proving these bindings produce wire-compatible bytes
		// the engine reads back, not just that they can read the engine's.
		for (const entry of manifest.fixtures) {
			const raw = loadJson(entry.file);
			const schema = schemaFor(entry);
			const encoded = JSON.parse(JSON.stringify(schema.parse(raw)));
			expect(encoded).toEqual(raw);
		}
	});

	test('Prepare retains omitted and explicit null params for older scoped clients', () => {
		expect(prepareStartParamsSchema.parse(undefined)).toBeUndefined();
		expect(prepareStartParamsSchema.parse(null)).toBeNull();
	});

	test('every v1 method and the keyed reservation pair have params and result fixtures', () => {
		const byMethod = new Map<string, Set<string>>();
		for (const f of manifest.fixtures) {
			if (f.group === 'method-params' || f.group === 'method-result') {
				const kind = f.group === 'method-params' ? 'params' : 'result';
				if (!f.method) continue;
				const set = byMethod.get(f.method) ?? new Set<string>();
				set.add(kind);
				byMethod.set(f.method, set);
			}
		}
		for (const method of ['hello', ...V1_METHODS, 'prepare-start', 'fence-prepare']) {
			const kinds = byMethod.get(method);
			expect(kinds, `missing fixtures for ${method}`).toBeDefined();
			expect(kinds?.has('params')).toBe(true);
			expect(kinds?.has('result')).toBe(true);
		}
	});

	test('every event topic has an event fixture', () => {
		const topics = new Set(
			manifest.fixtures.filter((f) => f.group === 'event').map((f) => f.topic),
		);
		for (const topic of EVENT_TOPICS) {
			expect(topics.has(topic), `missing event fixture for ${topic}`).toBe(true);
		}
	});
});
