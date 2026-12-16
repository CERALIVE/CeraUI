import { expect, test } from 'bun:test';
import * as bindings from '../src/index.js';
import * as wire from '../src/types.js';

// Cross-language literals: tracks are one-based IDs, gain is dB, delay is ms,
// levels are per-channel dBFS, and rectangle coordinates are frame fractions.
const input = {
	input_id: 'embedded',
	tracks: [1, 4],
	gain_db: -6.5,
	mute: false,
	delay_ms: 125,
};
const state = {
	input_id: 'embedded',
	gain_db: -6.5,
	mute: false,
	delay_ms: 125,
};
const caps = {
	max_inputs: 4,
	max_tracks: 4,
	gain_db_min: -60,
	gain_db_max: 12,
	delay_ms_max: 2000,
};
const capabilities = {
	platform: {
		supports_h265: false,
		hardware_accelerated: false,
		max_resolution: '1920x1080',
	},
	encoder: {
		codecs: ['h264'],
		bitrate_range: { min: 300, max: 6000, unit: 'kbps' },
	},
	sources: [],
};

test('audio mix constants stay reserved while geometry joins the feature catalog', () => {
	expect([
		bindings.AUDIO_MIX_MAX_INPUTS,
		bindings.AUDIO_MIX_MAX_TRACKS,
		bindings.AUDIO_GAIN_DB_MIN,
		bindings.AUDIO_GAIN_DB_MAX,
		bindings.COMPOSITION_RECT_MIN,
		bindings.AUDIO_MIX_FEATURE,
		bindings.COMPOSITION_GEOMETRY_FEATURE,
	]).toEqual([4, 4, -60, 12, 0.125, 'audio-mix', 'composition-geometry']);
	expect([...bindings.ENGINE_FEATURES]).toContain('audio-mix');
	expect([...bindings.ENGINE_FEATURES]).toContain('composition-geometry');
});

test('audio input config preserves every Rust field through the root and browser-safe module', () => {
	expect(wire.audioInputConfigSchema.parse(input)).toEqual(input);
	expect(bindings.audioConfigSchema.parse({ inputs: [input] })).toEqual({
		inputs: [input],
	});
	expect(bindings.audioInputConfigSchema).toBe(wire.audioInputConfigSchema);
	expect(wire.audioInputConfigSchema.parse({ input_id: 'hw:1,0', tracks: [2, 3] })).toEqual({
		input_id: 'hw:1,0',
		tracks: [2, 3],
	});
});

test('mix params preserve complete and partial updates without filling omitted fields', () => {
	const inputs = [
		state,
		{ input_id: 'mic', gain_db: 12 },
		{ input_id: 'mic', mute: true },
		{ input_id: 'mic', delay_ms: 0 },
		{ input_id: 'mic' },
	];
	expect(bindings.setAudioMixParamsSchema.parse({ inputs })).toEqual({
		inputs,
	});
	for (const update of inputs) {
		expect(bindings.audioMixUpdateSchema.parse(update)).toEqual(update);
	}
	expect(bindings.audioMixStateSchema.parse(state)).toEqual(state);
	expect(bindings.setAudioMixResultSchema.parse({ inputs: [state] })).toEqual({
		inputs: [state],
	});
	expect(
		bindings.setAudioMixResultSchema.safeParse({
			inputs: [{ input_id: 'mic' }],
		}).success,
	).toBe(false);
});

test('audio levels retain input IDs and every channel in dBFS', () => {
	const level = {
		input_id: 'embedded',
		channels: 2,
		rms_db: [-18.5, -19.1],
		peak_db: [-6, -6.2],
	};
	const event = {
		type: 'audio-level' as const,
		seq: 12,
		channels: 2,
		rms_db: [-10.5, -11.1],
		peak_db: [-3, -3.2],
		inputs: [level],
	};
	expect(bindings.audioInputLevelSchema.parse(level)).toEqual(level);
	expect(bindings.audioLevelEventSchema.parse(event)).toEqual(event);
	expect(bindings.audioLevelEventSchema.parse({ type: 'audio-level', seq: 13 })).toEqual({
		type: 'audio-level',
		seq: 13,
	});
});

test('mix capabilities retain their exact units and absence stays unknown', () => {
	expect(bindings.audioMixCapsSchema.parse(caps)).toEqual(caps);
	expect(
		bindings.getCapabilitiesResultSchema.parse({
			...capabilities,
			audio_mix: caps,
		}),
	).toEqual({
		...capabilities,
		audio_mix: caps,
	});
	expect(bindings.getCapabilitiesResultSchema.parse(capabilities)).toEqual(capabilities);
	expect(bindings.audioConfigSchema.parse({ device: 'hw:1,0', delay_ms: -125 })).toEqual({
		device: 'hw:1,0',
		delay_ms: -125,
	});
});

test('all seven composition nicks and the free rectangle preserve frame fractions', () => {
	expect(wire.compositionLayoutSchema.options).toEqual([
		'pip-top-right',
		'pip-top-left',
		'pip-bottom-right',
		'pip-bottom-left',
		'pbp-left-right',
		'pbp-top-bottom',
		'custom',
	]);
	const rect = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };
	const composition = {
		secondary_input_id: 'camera-b',
		layout: 'custom' as const,
		alpha: 0.5,
		rect,
	};
	expect(wire.compositionRectSchema.parse(rect)).toEqual(rect);
	expect(bindings.compositionRectSchema).toBe(wire.compositionRectSchema);
	expect(bindings.compositionConfigSchema.parse(composition)).toEqual(composition);
	expect(bindings.changeConfigParamsSchema.parse({ composition })).toEqual({
		composition,
	});
	const legacy = {
		secondary_input_id: 'camera-b',
		layout: 'pip-top-right' as const,
	};
	expect(bindings.compositionConfigSchema.parse(legacy)).toEqual(legacy);
});

test('schemas enforce Rust primitive bounds without applying future engine policy', () => {
	// Empty IDs/arrays, duplicate/out-of-policy tracks and gains remain wire-valid.
	const primitive = {
		input_id: '',
		tracks: [0, 255, 255],
		gain_db: 13,
		delay_ms: 4294967295,
	};
	expect(wire.audioInputConfigSchema.parse(primitive)).toEqual(primitive);
	expect(bindings.setAudioMixParamsSchema.parse({ inputs: [] })).toEqual({
		inputs: [],
	});
	expect(wire.audioInputConfigSchema.parse({ input_id: '', tracks: [] })).toEqual({
		input_id: '',
		tracks: [],
	});
	expect(wire.compositionRectSchema.parse({ x: -1, y: 2, width: 0, height: 0.01 })).toEqual({
		x: -1,
		y: 2,
		width: 0,
		height: 0.01,
	});
	for (const tracks of [[-1], [256], [1.5]]) {
		expect(wire.audioInputConfigSchema.safeParse({ ...input, tracks }).success).toBe(false);
	}
	for (const delay_ms of [-1, 4294967296, 0.5]) {
		expect(bindings.audioMixUpdateSchema.safeParse({ ...state, delay_ms }).success).toBe(false);
	}
	for (const channels of [-1, 256, 1.5]) {
		expect(
			bindings.audioInputLevelSchema.safeParse({
				input_id: '',
				channels,
				rms_db: [],
				peak_db: [],
			}).success,
		).toBe(false);
	}
	for (const field of ['max_inputs', 'max_tracks'] as const) {
		expect(bindings.audioMixCapsSchema.safeParse({ ...caps, [field]: 256 }).success).toBe(false);
	}
	expect(bindings.audioMixCapsSchema.safeParse({ ...caps, delay_ms_max: -1 }).success).toBe(false);
});

test('non-numeric gain is rejected at every audio mix boundary', () => {
	expect(wire.audioInputConfigSchema.safeParse({ ...input, gain_db: 'loud' }).success).toBe(false);
	expect(
		bindings.setAudioMixParamsSchema.safeParse({
			inputs: [{ input_id: 'mic', gain_db: 'loud' }],
		}).success,
	).toBe(false);
	expect(
		bindings.setAudioMixResultSchema.safeParse({
			inputs: [{ ...state, gain_db: 'loud' }],
		}).success,
	).toBe(false);
});
