import { expect, test } from 'bun:test';
import capabilities from '../fixtures/ipc/get-capabilities.result.json';
import {
	CAPTURE_SELECTION_CLEAR_FEATURE,
	type ChangeConfigParams,
	changeConfigParamsSchema,
	ENGINE_FEATURES,
	getCapabilitiesResultSchema,
	startParamsSchema,
} from '../src/index.js';

test('selector clears survive the exported delta schema and JSON round trip', () => {
	for (const wire of [
		'{"input_mode":null}',
		'{"input_id":null}',
		'{"pipeline":"test","input_id":null,"input_mode":null}',
		'{"input_mode":"mjpeg"}',
		'{"input_id":"camera-b"}',
		'{"resolution":"1920x1080"}',
	]) {
		const decoded: ChangeConfigParams = changeConfigParamsSchema.parse(JSON.parse(wire));
		expect(JSON.stringify(decoded)).toBe(wire);
		expect(changeConfigParamsSchema.parse(JSON.parse(JSON.stringify(decoded)))).toEqual(decoded);
	}
});

test('legacy START omits capture selectors and retains concrete mode bytes', () => {
	const legacy =
		'{"pipeline":"auto","srt":{"host":"ingest.example","port":5000,"latency_ms":2000},"bitrate":{"min_bitrate":500,"max_bitrate":6000,"balancer":"adaptive"}}';
	expect(JSON.stringify(startParamsSchema.parse(JSON.parse(legacy)))).toBe(legacy);
	const explicit = {
		...startParamsSchema.parse(JSON.parse(legacy)),
		input_id: 'camera-a',
		input_mode: 'mjpeg',
	};
	expect(startParamsSchema.parse(explicit)).toEqual(explicit);
	expect(startParamsSchema.safeParse({ ...explicit, input_mode: null }).success).toBe(false);
});

test('the exported clear token distinguishes capable and legacy engine reports', () => {
	expect(CAPTURE_SELECTION_CLEAR_FEATURE).toBe('capture-selection-clear');
	expect([...ENGINE_FEATURES]).toContain(CAPTURE_SELECTION_CLEAR_FEATURE);
	expect(getCapabilitiesResultSchema.parse(capabilities).features).toContain(
		CAPTURE_SELECTION_CLEAR_FEATURE,
	);
	for (const features of [undefined, ['input-mode']]) {
		const legacy = getCapabilitiesResultSchema.parse({
			...capabilities,
			features,
		});
		expect(legacy.features?.includes(CAPTURE_SELECTION_CLEAR_FEATURE) ?? false).toBe(false);
	}
});
