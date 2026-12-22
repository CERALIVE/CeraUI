import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

// 0.4.0 + 0.5.0 additive-contract guards. These prove the schema version moved in
// lockstep across both languages, that every additive field survives a full Zod
// parse (Zod strips UNKNOWN keys — these known keys must be retained), that
// older ⇆ newer payloads interoperate both directions, and that the TS Zod field
// set matches the Rust serde field set for every addition (the drift guard the
// `transports` raw-read footgun exists for). 0.5.0 adds the same-codec passthrough
// contract (video_passthrough, features, active_encode.passthrough + GOP telemetry,
// and the non-applied set-bitrate/reload-config fields).

import {
	COMPOSITION_FEATURE,
	ENGINE_FEATURES,
	PIPEWIRE_CAPTURE_FEATURE,
	SCHEMA_VERSION,
} from '../src/constants.js';
import { rpcErrorSchema } from '../src/envelope.js';
import { CERASTREAM_CONNECT_ERROR_CODES, captureCauseSchema } from '../src/errors.js';
import {
	activeEncodeSchema,
	audioLevelEventSchema,
	configChangeEventSchema,
	EVENT_TOPICS,
	previewEncoderRealizedSchema,
	runtimeErrorEventSchema,
	statusEventSchema,
} from '../src/events.js';
import {
	changeConfigParamsSchema,
	changeConfigResultSchema,
	edidSettleOutcomeSchema,
	encoderCapabilitySchema,
	getCapabilitiesResultSchema,
	platformCapsSchema,
	platformConverterSchema,
	previewAvailabilitySchema,
	REASON_TEARDOWN_TIMEOUT,
	reloadConfigParamsSchema,
	reloadConfigResultSchema,
	setBitrateResultSchema,
	setEdidProfileParamsSchema,
	setEdidProfileResultSchema,
	V1_METHODS,
} from '../src/messages.js';
import {
	audioConfigSchema,
	captureDeviceSchema,
	captureModeSchema,
	cerastreamConfigSchema,
	compositionConfigSchema,
	compositionLayoutSchema,
	configChangePhaseSchema,
	deviceTransportSchema,
	streamStateSchema,
	videoCodecSchema,
} from '../src/types.js';

const FIXTURES_DIR = join(import.meta.dir, '..', 'fixtures', 'ipc');

describe('schema version is 0.36.0 in lockstep across languages', () => {
	test('the TS constant is 0.36.0', () => {
		expect(SCHEMA_VERSION).toBe('0.36.0');
	});

	test('the Rust-emitted conformance manifest agrees', () => {
		const manifest = JSON.parse(readFileSync(join(FIXTURES_DIR, 'manifest.json'), 'utf8')) as {
			schema_version: string;
		};
		expect(manifest.schema_version).toBe(SCHEMA_VERSION);
	});
});

describe('0.17.0 hdmirx.setEdidProfile contract', () => {
	test('the result carries both profiles, the settle outcome, and a device projection', () => {
		const result = JSON.parse(
			readFileSync(join(FIXTURES_DIR, 'hdmirx.setEdidProfile.result.json'), 'utf8'),
		);
		const parsed = setEdidProfileResultSchema.parse(result);

		expect(parsed.profile).toBe('robust-4k60');
		expect(parsed.previous).toBe('full');
		expect(parsed.applied).toBe(true);
		expect(parsed.settle).toBe('relocked');
		expect(parsed.devices.length).toBeGreaterThan(0);
	});

	test('params accept exactly the two named profiles', () => {
		expect(setEdidProfileParamsSchema.parse({ profile: 'full' }).profile).toBe('full');
		expect(setEdidProfileParamsSchema.parse({ profile: 'robust-4k60' }).profile).toBe(
			'robust-4k60',
		);
		expect(() => setEdidProfileParamsSchema.parse({ profile: 'custom' })).toThrow();
	});

	test('every settle outcome the engine can emit is in the closed enum', () => {
		expect(edidSettleOutcomeSchema.options).toEqual(['relocked', 'no-signal', 'unknown']);
	});

	// The method is additive: it must NOT join the frozen v1 inventory, exactly
	// like get-capabilities / change-config / request-keyframe before it.
	test('the additive method stays outside the frozen v1 inventory', () => {
		expect([...V1_METHODS]).not.toContain('hdmirx.setEdidProfile');
	});
});

describe('0.16.0 encoder capability contract', () => {
	test('the engine-owned ladder retains the complete gate and format shape', () => {
		const encoder = {
			codec: 'h264',
			max_resolution: '3840x2160',
			max_framerate: 60,
			formats: ['NV12'],
			gates: {
				'4k60': 'untested' as const,
				reason: 'board drill todo 36 pending',
			},
		};

		expect(encoderCapabilitySchema.parse(encoder)).toEqual(encoder);
		expect(getCapabilitiesResultSchema.shape.encoders.parse([encoder])).toEqual([encoder]);
	});

	test('AV1 is parseable so the engine can return its named unsupported-codec refusal', () => {
		expect(videoCodecSchema.parse('av1')).toBe('av1');
	});
});

describe('0.14.0 composition contract', () => {
	test('start and change-config retain the complete additive composition object', () => {
		const value = {
			secondary_input_id: '/dev/video1',
			layout: 'pip-bottom-right' as const,
			alpha: 0.4,
		};
		expect(cerastreamConfigSchema.shape.composition.parse(value)).toEqual(value);
		expect(changeConfigParamsSchema.parse({ composition: value }).composition).toEqual(value);
		expect(cerastreamConfigSchema.shape.composition.parse(undefined)).toBeUndefined();
	});

	test('layout is closed over six rgacompositor presets and custom geometry', () => {
		for (const layout of [
			'pip-top-right',
			'pip-top-left',
			'pip-bottom-right',
			'pip-bottom-left',
			'pbp-left-right',
			'pbp-top-bottom',
			'custom',
		] as const) {
			expect(compositionLayoutSchema.parse(layout)).toBe(layout);
		}
		expect(() => compositionLayoutSchema.parse('pip-tr')).toThrow();
	});

	test('secondary alpha is bounded and optional', () => {
		expect(
			compositionConfigSchema.parse({
				secondary_input_id: 'video1',
				layout: 'pbp-left-right',
			}).alpha,
		).toBeUndefined();
		expect(() =>
			compositionConfigSchema.parse({
				secondary_input_id: 'video1',
				layout: 'pbp-left-right',
				alpha: 1.01,
			}),
		).toThrow();
	});

	test('feature and typed refusal tokens are exported exactly', () => {
		expect(COMPOSITION_FEATURE).toBe('composition');
		expect([...ENGINE_FEATURES]).toContain(COMPOSITION_FEATURE);
		for (const cause of ['composition-unsupported', 'secondary-unavailable'] as const) {
			expect(captureCauseSchema.parse(cause)).toBe(cause);
		}
	});
});

// The 0.4.0 additions, per owning schema — this list IS the Rust serde field set
// (StartParams / CaptureDevice / AudioConfig / ReloadAudioConfig / ActiveEncode /
// PreviewAvailability). The parity test asserts the TS Zod shapes match it exactly.
const ADDED_0_4_0_FIELDS = {
	config: ['codec', 'resolution', 'framerate', 'audio'],
	captureDevice: ['kind'],
	audio: ['device', 'codec', 'delay_ms'],
	reloadAudio: ['delay_ms_signed'],
	activeEncode: [
		'codec',
		'resolution',
		'framerate',
		'active_input',
		'decoder',
		'input_codec',
		'passthrough',
		'gop_probe_outcome',
		'gop_probe_ms',
		'frames_emitted',
		'pipeline_playing',
	],
	preview: ['enabled', 'port', 'bound'],
} as const;

function reloadAudioShapeKeys(): string[] {
	const audio = reloadConfigParamsSchema.shape.audio;
	const inner = (audio as z.ZodOptional<z.ZodObject<z.ZodRawShape>>).unwrap();
	return Object.keys(inner.shape);
}

describe('TS Zod field set matches the Rust serde field set (0.4.0 additions)', () => {
	test('StartParams / cerastreamConfig carries codec, resolution, framerate, audio', () => {
		for (const key of ADDED_0_4_0_FIELDS.config) {
			expect(Object.keys(cerastreamConfigSchema.shape)).toContain(key);
		}
	});

	test('CaptureDevice carries kind', () => {
		expect(Object.keys(captureDeviceSchema.shape)).toContain('kind');
	});

	test('AudioConfig carries the historical fields plus mode, backend and inputs', () => {
		expect(Object.keys(audioConfigSchema.shape).sort()).toEqual(
			[...ADDED_0_4_0_FIELDS.audio, 'mode', 'backend', 'inputs'].sort(),
		);
	});

	test('ReloadAudioConfig carries the signed delay sibling (and keeps legacy)', () => {
		const keys = reloadAudioShapeKeys();
		expect(keys).toContain('delay_ms'); // legacy, NOT retyped
		expect(keys).toContain('delay_ms_signed'); // 0.4.0 additive sibling
	});

	test('ActiveEncode carries codec, resolution, framerate, active_input, decoder, input_codec', () => {
		expect(Object.keys(activeEncodeSchema.shape).sort()).toEqual(
			[
				...ADDED_0_4_0_FIELDS.activeEncode,
				'switch_targets',
				'encoder_restarts',
				'kernel_faults',
				'skip_to_live',
				'capture',
				'route_reason',
				'picture_shape',
				'tier',
			].sort(),
		);
		expect(Object.keys(statusEventSchema.shape)).toContain('active_encode');
	});

	test('PreviewAvailability carries enabled, port, bound (plus preview_hw_capability)', () => {
		expect(Object.keys(previewAvailabilitySchema.shape).sort()).toEqual(
			[...ADDED_0_4_0_FIELDS.preview, 'preview_hw_capability'].sort(),
		);
		expect(Object.keys(getCapabilitiesResultSchema.shape)).toContain('preview');
	});
});

describe('0.13.0 audio-backend additive contract', () => {
	test('start audio and reload audio carry the backend vocabulary', () => {
		for (const backend of ['alsa', 'pipewire'] as const) {
			expect(audioConfigSchema.parse({ backend }).backend).toBe(backend);
			expect(reloadConfigParamsSchema.parse({ audio: { backend } }).audio?.backend).toBe(backend);
		}
		expect(audioConfigSchema.parse({}).backend).toBeUndefined();
	});

	test('reload result carries next-session timing', () => {
		const result = reloadConfigResultSchema.parse({
			applied: { audio: { backend: 'alsa' } },
			applies: 'next-session',
		});
		expect(result.applies).toBe('next-session');
	});

	test('capabilities preserve supported and active backends', () => {
		const result = getCapabilitiesResultSchema.parse({
			platform: {
				supports_h265: false,
				hardware_accelerated: false,
				max_resolution: '1920x1080',
			},
			encoder: {
				codecs: ['h264'],
				bitrate_range: { min: 500, max: 6000, unit: 'kbps' },
			},
			sources: [],
			audio_backends: { supported: ['alsa', 'pipewire'], active: 'pipewire' },
		});
		expect(result.audio_backends).toEqual({
			supported: ['alsa', 'pipewire'],
			active: 'pipewire',
		});
	});
});

describe('0.13.0 RK3588 capture-converter additive contract', () => {
	test('platform converter preserves every typed value and remains optional', () => {
		for (const converter of ['librga', 'v4l2-rga2', 'none'] as const) {
			expect(platformConverterSchema.parse(converter)).toBe(converter);
			expect(
				platformCapsSchema.parse({
					supports_h265: true,
					hardware_accelerated: true,
					max_resolution: '3840x2160',
					converter,
				}).converter,
			).toBe(converter);
		}
		expect(
			platformCapsSchema.parse({
				supports_h265: false,
				hardware_accelerated: false,
				max_resolution: '1920x1080',
			}).converter,
		).toBeUndefined();
	});

	test('typed capture causes include silicon-converter absence', () => {
		expect(captureCauseSchema.parse('no_silicon_converter')).toBe('no_silicon_converter');
	});
});

// The 0.5.0 additive passthrough contract, per owning schema — the field set the
// Rust serde types added for same-codec passthrough. These are additive-optional,
// so a 0.4.0 payload still parses (proven below).
describe('TS Zod field set matches the Rust serde field set (0.5.0 passthrough additions)', () => {
	test('StartParams / cerastreamConfig carries video_passthrough', () => {
		expect(Object.keys(cerastreamConfigSchema.shape)).toContain('video_passthrough');
	});

	test('get-capabilities carries the features negotiation array', () => {
		expect(Object.keys(getCapabilitiesResultSchema.shape)).toContain('features');
	});

	test('ActiveEncode carries passthrough + GOP-probe telemetry', () => {
		const keys = Object.keys(activeEncodeSchema.shape);
		expect(keys).toContain('passthrough');
		expect(keys).toContain('gop_probe_outcome');
		expect(keys).toContain('gop_probe_ms');
	});

	test('set-bitrate / reload-config results carry the non-applied fields', () => {
		expect(Object.keys(setBitrateResultSchema.shape)).toContain('bitrate_control');
		expect(Object.keys(setBitrateResultSchema.shape)).toContain('reason');
		expect(Object.keys(reloadConfigResultSchema.shape)).toContain('bitrate_control');
	});
});

describe('0.6.0 audio-mode additive contract', () => {
	test('AudioConfig carries the mode discriminator', () => {
		expect(Object.keys(audioConfigSchema.shape)).toContain('mode');
	});

	test('the three modes parse and round-trip', () => {
		for (const mode of ['none', 'default', 'device'] as const) {
			const parsed = audioConfigSchema.parse({ mode, device: 'usbaudio' });
			expect(parsed.mode).toBe(mode);
		}
	});

	test('a pre-0.6.0 audio section (no mode) still parses', () => {
		const parsed = audioConfigSchema.parse({ device: 'hw:1,0', codec: 'aac' });
		expect(parsed.mode).toBeUndefined();
		expect(parsed.device).toBe('hw:1,0');
	});

	test('an invalid mode is rejected', () => {
		expect(() => audioConfigSchema.parse({ mode: 'bogus' })).toThrow();
	});
});

describe('0.7.0 active_encode liveness additive contract', () => {
	test('ActiveEncode carries the frames_emitted + pipeline_playing liveness fields', () => {
		const keys = Object.keys(activeEncodeSchema.shape);
		expect(keys).toContain('frames_emitted');
		expect(keys).toContain('pipeline_playing');
	});

	test('a liveness heartbeat parses and preserves both fields', () => {
		const status = statusEventSchema.parse({
			type: 'status',
			seq: 7,
			state: 'streaming',
			streaming: true,
			active_encode: {
				codec: 'h264',
				resolution: '1920x1080',
				framerate: 30,
				active_input: 'video0',
				frames_emitted: 1234,
				pipeline_playing: true,
			},
		});
		expect(status.active_encode?.frames_emitted).toBe(1234);
		expect(status.active_encode?.pipeline_playing).toBe(true);
	});

	test('a pre-0.7.0 active_encode (no liveness fields) still parses', () => {
		const status = statusEventSchema.parse({
			type: 'status',
			seq: 1,
			state: 'streaming',
			streaming: true,
			active_encode: {
				codec: 'h265',
				resolution: '1920x1080',
				framerate: 29.97,
				active_input: 'video0',
			},
		});
		expect(status.active_encode?.frames_emitted).toBeUndefined();
		expect(status.active_encode?.pipeline_playing).toBeUndefined();
	});
});

// The 0.8.0 additive batch — the single Todo-22 schema bump carrying three additive
// contracts landed unpublished across the effort: Todo 20 (device naming/identity),
// Todo 21 (the audio-level event topic, ADR-0007), Todo 30 (classified connect-error
// codes). All additive within protocol major `cerastream-ipc/1` — a prior consumer
// stays wire-compatible (every field optional; the topic is opt-in via subscribe).
describe('0.8.0 device-naming additive contract (Todo 20)', () => {
	test('CaptureDevice carries product_name, transport, stable_id', () => {
		for (const key of ['product_name', 'transport', 'stable_id']) {
			expect(Object.keys(captureDeviceSchema.shape)).toContain(key);
		}
	});

	test('deviceTransportSchema parses every transport tag and rejects a bogus one', () => {
		for (const t of ['usb', 'hdmi', 'bluetooth', 'onboard'] as const) {
			expect(deviceTransportSchema.parse(t)).toBe(t);
		}
		expect(() => deviceTransportSchema.parse('thunderbolt')).toThrow();
	});

	test('a device carrying the naming fields round-trips; a legacy one still parses', () => {
		const named = captureDeviceSchema.parse({
			input_id: 'video1',
			device_path: '/dev/video1',
			display_name: 'USB Audio',
			media_class: 'audio',
			product_name: 'RØDE NT-USB',
			transport: 'usb',
			stable_id: 'usb:19f7:0003:ABC123',
		});
		expect(named.product_name).toBe('RØDE NT-USB');
		expect(named.transport).toBe('usb');
		expect(named.stable_id).toBe('usb:19f7:0003:ABC123');

		const legacy = captureDeviceSchema.parse({
			input_id: 'video0',
			device_path: '/dev/video0',
			display_name: 'Camera',
			media_class: 'video',
		});
		expect(legacy.product_name).toBeUndefined();
		expect(legacy.transport).toBeUndefined();
		expect(legacy.stable_id).toBeUndefined();
	});
});

describe('0.8.0 audio-level event topic additive contract (Todo 21, ADR-0007)', () => {
	test('a real per-channel level event parses and preserves its fields', () => {
		const ev = audioLevelEventSchema.parse({
			type: 'audio-level',
			seq: 12,
			source: { identity: 'card:usbaudio', owner: 'sidecar' },
			channels: 2,
			rms_db: [-18.5, -19.1],
			peak_db: [-6.0, -6.2],
			floor_db: -1e6,
		});
		expect(ev.channels).toBe(2);
		expect(ev.source?.owner).toBe('sidecar');
		expect(ev.rms_db).toEqual([-18.5, -19.1]);
	});

	test('an `unavailable` marker parses (never a fabricated silence level)', () => {
		const ev = audioLevelEventSchema.parse({
			type: 'audio-level',
			seq: 13,
			unavailable: true,
			reason: 'mode_none',
		});
		expect(ev.unavailable).toBe(true);
		expect(ev.reason).toBe('mode_none');
		expect(ev.rms_db).toBeUndefined();
	});
});

describe('0.8.0 classified connect-error codes additive contract (Todo 30)', () => {
	test('every classified connect-error code is present', () => {
		for (const code of ['absent', 'refused', 'unreachable', 'lost', 'closed'] as const) {
			expect(CERASTREAM_CONNECT_ERROR_CODES).toContain(code);
		}
	});
});

describe('0.5.0 passthrough fields parse and round-trip', () => {
	test('a passthrough active_encode + non-applied set-bitrate parse', () => {
		const status = statusEventSchema.parse({
			type: 'status',
			seq: 1,
			state: 'streaming',
			streaming: true,
			active_encode: {
				codec: 'h265',
				resolution: '1920x1080',
				framerate: 30,
				active_input: 'video1',
				input_codec: 'h265',
				passthrough: true,
				gop_probe_outcome: 'eligible',
				gop_probe_ms: 1200,
			},
		});
		expect(status.active_encode?.passthrough).toBe(true);
		expect(status.active_encode?.gop_probe_outcome).toBe('eligible');

		const bitrate = setBitrateResultSchema.parse({
			applied: { max_bitrate: 6000 },
			bitrate_control: 'source-fixed',
			reason: 'passthrough',
		});
		expect(bitrate.bitrate_control).toBe('source-fixed');
		expect(bitrate.reason).toBe('passthrough');
	});

	test('a 0.4.0 active_encode (no passthrough fields) still parses', () => {
		const status = statusEventSchema.parse({
			type: 'status',
			seq: 1,
			state: 'streaming',
			streaming: true,
			active_encode: {
				codec: 'h265',
				resolution: '1920x1080',
				framerate: 29.97,
				active_input: 'video0',
				decoder: 'mppvideodec',
			},
		});
		expect(status.active_encode?.passthrough).toBeUndefined();
		expect(status.active_encode?.gop_probe_outcome).toBeUndefined();
	});
});

// A fully-populated 0.4.0 config + status + capabilities payload.
const FULL_0_4_0_CONFIG = {
	pipeline: 'hdmi',
	srt: { host: 'relay.example.com', port: 8890, latency_ms: 2000 },
	bitrate: { min_bitrate: 500, max_bitrate: 6000 },
	input_id: 'video0',
	codec: 'h265',
	resolution: '1920x1080',
	framerate: 29.97,
	audio: { device: 'hw:1,0', codec: 'aac', delay_ms: -500 },
} as const;

const OLD_0_3_0_CONFIG = {
	pipeline: 'hdmi',
	srt: { host: 'relay.example.com', port: 8890, latency_ms: 2000 },
	bitrate: { min_bitrate: 500, max_bitrate: 6000 },
	input_id: 'video0',
} as const;

describe('parse-preservation: every 0.4.0 field survives a full Zod parse', () => {
	test('config keeps codec, resolution, framerate, and the audio section', () => {
		const parsed = cerastreamConfigSchema.parse(FULL_0_4_0_CONFIG);
		expect(parsed.codec).toBe('h265');
		expect(parsed.resolution).toBe('1920x1080');
		expect(parsed.framerate).toBe(29.97);
		expect(parsed.audio).toEqual({
			device: 'hw:1,0',
			codec: 'aac',
			delay_ms: -500,
		});
	});

	test('status keeps active_encode; capabilities keeps preview', () => {
		const status = statusEventSchema.parse({
			type: 'status',
			seq: 1,
			state: 'streaming',
			streaming: true,
			active_encode: {
				codec: 'h265',
				resolution: '1920x1080',
				framerate: 29.97,
				active_input: 'video0',
				decoder: 'mppvideodec',
			},
		});
		expect(status.active_encode?.decoder).toBe('mppvideodec');

		const caps = getCapabilitiesResultSchema.parse({
			platform: {
				supports_h265: true,
				hardware_accelerated: true,
				max_resolution: '1920x1080',
			},
			encoder: {
				codecs: ['h264', 'h265'],
				bitrate_range: { min: 500, max: 6000, unit: 'kbps' },
			},
			sources: [],
			preview: { enabled: true, port: 9997, bound: true },
		});
		expect(caps.preview).toEqual({ enabled: true, port: 9997, bound: true });
	});
});

describe('0.3.0 ⇆ 0.4.0 additive compatibility, both directions', () => {
	test('old-producer → new-consumer: a 0.3.0 config parses under the 0.4.0 schema', () => {
		const parsed = cerastreamConfigSchema.parse(OLD_0_3_0_CONFIG);
		expect(parsed.codec).toBeUndefined();
		expect(parsed.resolution).toBeUndefined();
		expect(parsed.framerate).toBeUndefined();
		expect(parsed.audio).toBeUndefined();
		// Lossless: re-parse is stable.
		expect(cerastreamConfigSchema.parse(parsed)).toEqual(parsed);
	});

	test('new-producer → old-consumer: a 0.3.0-only schema field-ignores the 0.4.0 keys', () => {
		// A consumer that only knows the 0.3.0 config shape. Zod strips unknown
		// keys, so the 0.4.0 additions are safely dropped, never a parse failure.
		const config_0_3_0 = z.object({
			pipeline: z.string(),
			srt: z.object({
				host: z.string(),
				port: z.number().int(),
				latency_ms: z.number().int(),
			}),
			bitrate: z.object({
				min_bitrate: z.number().int(),
				max_bitrate: z.number().int(),
			}),
			input_id: z.string().optional(),
		});
		const parsed = config_0_3_0.parse(FULL_0_4_0_CONFIG) as Record<string, unknown>;
		expect(parsed.pipeline).toBe('hdmi');
		expect(parsed.codec).toBeUndefined();
		expect(parsed.resolution).toBeUndefined();
		expect(parsed.framerate).toBeUndefined();
		expect(parsed.audio).toBeUndefined();
	});
});

// The 0.9.0 additive contract — one field, `reload-config` `audio.meter_device`,
// carrying the operator's audio-source selection down to the ALWAYS-IDLE level
// meter. Additive within `cerastream-ipc/1`: a prior consumer never sends it, and
// an engine that predates it ignores the key (its meter keeps auto-picking).
describe('0.9.0 idle-meter device preference (reload-config audio.meter_device)', () => {
	const audioShape = () => Object.keys(reloadConfigParamsSchema.shape.audio.unwrap().shape);

	test("the field is on reload-config's audio section", () => {
		expect(audioShape()).toContain('meter_device');
	});

	test('absent, null and a named card are three distinguishable wire states', () => {
		const unchanged = reloadConfigParamsSchema.parse({
			audio: { delay_ms: 120 },
		});
		expect('meter_device' in (unchanged.audio ?? {})).toBe(false);

		const auto = reloadConfigParamsSchema.parse({
			audio: { meter_device: null },
		});
		expect(auto.audio?.meter_device).toBeNull();

		const picked = reloadConfigParamsSchema.parse({
			audio: { meter_device: 'hw:CARD=usbaudio' },
		});
		expect(picked.audio?.meter_device).toBe('hw:CARD=usbaudio');
	});

	test('the result echoes the preference, and a legacy reload still parses', () => {
		const echoed = reloadConfigResultSchema.parse({
			applied: { audio: { meter_device: 'hw:CARD=usbaudio' } },
		});
		expect(echoed.applied.audio?.meter_device).toBe('hw:CARD=usbaudio');

		const legacy = reloadConfigParamsSchema.parse({
			bitrate: { max_bitrate: 6000 },
			srt: { latency_ms: 2000 },
		});
		expect(legacy.audio).toBeUndefined();
	});

	test('a non-string, non-null preference is rejected', () => {
		expect(() => reloadConfigParamsSchema.parse({ audio: { meter_device: 7 } })).toThrow();
	});
});

// The 0.10.0 additive batch — the single wave-3 schema bump carrying two contracts
// landed unpublished across the effort: physical device identity (ADR-0008) and the
// transactional live config change (Todo 9). Both additive within protocol major
// `cerastream-ipc/1`: every field is optional, the new topic is opt-in via
// subscribe, and `V1_METHODS` is unchanged — a prior consumer stays wire-compatible.
describe('0.10.0 physical device identity additive contract (ADR-0008)', () => {
	test('CaptureDevice carries physical_group_id + hardware_serial', () => {
		for (const key of ['physical_group_id', 'hardware_serial']) {
			expect(Object.keys(captureDeviceSchema.shape)).toContain(key);
		}
	});

	test('a grouped device round-trips; a legacy one still parses with both absent', () => {
		const grouped = captureDeviceSchema.parse({
			input_id: 'video1',
			device_path: '/dev/video1',
			display_name: 'DJI Osmo Pocket 3',
			media_class: 'video',
			stable_id: 'usb:2ca3:0023:123456789ABCDEF',
			physical_group_id: 'usb:5-1',
			hardware_serial: '123456789ABCDEF',
		});
		expect(grouped.physical_group_id).toBe('usb:5-1');
		expect(grouped.hardware_serial).toBe('123456789ABCDEF');

		const legacy = captureDeviceSchema.parse({
			input_id: 'video0',
			device_path: '/dev/video0',
			display_name: 'HDMI',
			media_class: 'video',
		});
		expect(legacy.physical_group_id).toBeUndefined();
		expect(legacy.hardware_serial).toBeUndefined();
	});

	test('a camera and its own audio interface share one group id', () => {
		const parse = (input_id: string, media_class: 'video' | 'audio') =>
			captureDeviceSchema.parse({
				input_id,
				device_path: `/dev/${input_id}`,
				display_name: input_id,
				media_class,
				physical_group_id: 'usb:5-1',
			});
		expect(parse('video1', 'video').physical_group_id).toBe(
			parse('audio1', 'audio').physical_group_id,
		);
	});
});

describe('0.10.0 transactional config change additive contract (Todo 9)', () => {
	test('V1_METHODS is unchanged — change-config is additive like get-capabilities', () => {
		expect(V1_METHODS.length).toBe(8);
		expect([...V1_METHODS]).not.toContain('change-config');
	});

	test('config-change is the 9th event topic, appended last', () => {
		expect(EVENT_TOPICS[EVENT_TOPICS.length - 1]).toBe('config-change');
		expect(EVENT_TOPICS.length).toBe(9);
	});

	test('the four phases parse and a bogus one is rejected', () => {
		for (const phase of ['applying', 'applied', 'reverted', 'rollback_failed'] as const) {
			expect(configChangePhaseSchema.parse(phase)).toBe(phase);
		}
		expect(() => configChangePhaseSchema.parse('rolling_back')).toThrow();
	});

	test('a delta carrying one field parses; an EMPTY delta is refused', () => {
		const one = changeConfigParamsSchema.parse({ resolution: '3840x2160' });
		expect(one.resolution).toBe('3840x2160');
		expect(one.framerate).toBeUndefined();

		// A no-op change that restarted the pipeline is the worst possible outcome,
		// so the empty delta is a client-side refusal, not a server round-trip.
		expect(() => changeConfigParamsSchema.parse({})).toThrow();
	});

	test('input_id rides the delta, so a source change renegotiates caps', () => {
		const parsed = changeConfigParamsSchema.parse({ input_id: 'video1' });
		expect(parsed.input_id).toBe('video1');
	});

	test('the result echoes the terminal phase, and rollback_failed lands on idle', () => {
		const applied = changeConfigResultSchema.parse({
			attempt_id: 'cc-1',
			phase: 'applied',
			state: 'streaming',
		});
		expect(applied.phase).toBe('applied');
		expect(applied.reason).toBeUndefined();

		const failed = changeConfigResultSchema.parse({
			attempt_id: 'cc-2',
			phase: 'rollback_failed',
			state: 'idle',
			reason: REASON_TEARDOWN_TIMEOUT,
		});
		expect(failed.state).toBe('idle');
		expect(failed.reason).toBe('teardown_timeout');
	});

	test('StreamState is UNCHANGED — a change is a transaction, not a new state', () => {
		expect([...streamStateSchema.options]).toEqual(['idle', 'starting', 'streaming', 'stopping']);
	});

	test('the event carries attempt_id + phase and correlates with the result', () => {
		const event = configChangeEventSchema.parse({
			type: 'config-change',
			seq: 3,
			attempt_id: 'cc-1',
			phase: 'reverted',
			reason: 'capture-source-unavailable',
		});
		const result = changeConfigResultSchema.parse({
			attempt_id: 'cc-1',
			phase: 'reverted',
			state: 'streaming',
			reason: 'capture-source-unavailable',
		});
		expect(event.attempt_id).toBe(result.attempt_id);
		expect(event.phase).toBe(result.phase);
	});
});

// The 0.11.0 per-device mode contract (Todo 18): every startable capture family a
// device exposes, each with its OWN caps ladder, plus the start/change-config
// selector that reaches one. Pinned in BOTH languages — the Rust serde field set
// is `CaptureMode { media_type, pipeline_kind, caps }` and
// `CaptureDevice.modes` / `StartParams.input_mode` / `ChangeConfigParams.input_mode`.
describe('0.11.0 per-device capture mode contract (Todo 18)', () => {
	test('CaptureMode carries exactly the Rust serde field set', () => {
		expect(Object.keys(captureModeSchema.shape).sort()).toEqual([
			'caps',
			'media_type',
			'pipeline_kind',
		]);
	});

	test('modes is additive on CaptureDevice, and a legacy row still parses', () => {
		expect(Object.keys(captureDeviceSchema.shape)).toContain('modes');

		const legacy = captureDeviceSchema.parse({
			input_id: 'video1',
			device_path: '/dev/video1',
			display_name: 'DJI Osmo Pocket 3',
			media_class: 'video',
			kind: 'uvc_h264',
		});
		expect(legacy.modes).toBeUndefined();
	});

	// The Osmo shape as the board reports it, and the reason per-mode ladders
	// exist: H.264 reaches 4K60 while MJPEG tops out at 30. A merged ladder would
	// advertise 4K60 MJPEG, which the device cannot deliver.
	test("a dual-format camera keeps each family's ladder separate", () => {
		const osmo = captureDeviceSchema.parse({
			input_id: 'video1',
			device_path: '/dev/video1',
			display_name: 'DJI Osmo Pocket 3',
			media_class: 'video',
			kind: 'uvc_h264',
			modes: [
				{
					media_type: 'video/x-h264',
					pipeline_kind: 'uvc_h264',
					caps: [
						{
							width: 3840,
							height: 2160,
							framerate: '60/1',
							media_type: 'video/x-h264',
						},
					],
				},
				{
					media_type: 'image/jpeg',
					pipeline_kind: 'mjpeg',
					caps: [
						{
							width: 3840,
							height: 2160,
							framerate: '30/1',
							media_type: 'image/jpeg',
						},
					],
				},
			],
		});

		expect(osmo.modes).toHaveLength(2);
		// The scalar kind stays the highest-precedence family, and is modes[0].
		expect(osmo.kind).toBe('uvc_h264');
		expect(osmo.modes?.[0].pipeline_kind).toBe(osmo.kind);
		// MJPEG must NOT inherit the 60 fps rung.
		expect(osmo.modes?.[1].caps.map((c) => c.framerate)).not.toContain('60/1');
	});

	test('input_mode selects a family on start and on change-config', () => {
		expect(Object.keys(cerastreamConfigSchema.shape)).toContain('input_mode');

		const started = cerastreamConfigSchema.parse({
			pipeline: 'auto',
			srt: { host: 'ingest.example', port: 5000, latency_ms: 2000 },
			bitrate: { min_bitrate: 500, max_bitrate: 6000, balancer: 'adaptive' },
			input_id: '/dev/video1',
			input_mode: 'mjpeg',
		});
		expect(started.input_mode).toBe('mjpeg');

		const delta = changeConfigParamsSchema.parse({ input_mode: 'uvc_h264' });
		expect(delta.input_mode).toBe('uvc_h264');
	});

	test('input_mode is optional — a 0.10.0 caller is unaffected', () => {
		const legacy = changeConfigParamsSchema.parse({ resolution: '1920x1080' });
		expect(legacy.input_mode).toBeUndefined();
	});

	test('the input-mode feature is advertised for fail-closed negotiation', () => {
		expect([...ENGINE_FEATURES]).toContain('input-mode');
	});

	test('the audio-pcm-spec feature is advertised for fail-closed negotiation', () => {
		expect([...ENGINE_FEATURES]).toContain('audio-pcm-spec');
	});

	test('the pipewire-capture feature is in the catalog under its named constant', () => {
		expect(PIPEWIRE_CAPTURE_FEATURE).toBe('pipewire-capture');
		expect([...ENGINE_FEATURES]).toContain(PIPEWIRE_CAPTURE_FEATURE);
	});

	// The catalog says the token EXISTS; only the response says the engine has it.
	// An engine on the ALSA arm omits it, so a consumer that gated on the constant
	// would offer a capture path that engine refuses.
	test('a capabilities response without pipewire-capture still parses', () => {
		const alsaArm = getCapabilitiesResultSchema.parse({
			platform: {
				supports_h265: true,
				hardware_accelerated: false,
				max_resolution: '1920x1080',
			},
			encoder: {
				codecs: ['h264'],
				bitrate_range: { min: 500, max: 15000, unit: 'kbps' },
			},
			sources: [],
			features: ['video-passthrough', 'input-mode', 'audio-pcm-spec'],
		});

		expect(alsaArm.features).not.toContain(PIPEWIRE_CAPTURE_FEATURE);
	});
});

describe('0.11.0 degraded-SELECTION additive contract (Todo 16)', () => {
	// The two degraded notices carry different operator meanings — "one of several
	// inputs is down" versus "the camera you picked is down and the stream will not
	// move itself" — and prose is not a contract a consumer may branch on.
	test('selected is machine-readable on the error event', () => {
		const degradedSelection = runtimeErrorEventSchema.parse({
			type: 'error',
			seq: 4,
			code: 'capture_video_error',
			source: 'engine',
			reason:
				"selected capture input 'hdmi' unavailable (no signal at start); streaming continues degraded and will NOT switch to another input on its own",
			selected: true,
		});
		expect(degradedSelection.selected).toBe(true);
	});

	test('selected is absent-means-false, so a 0.10.0 producer still parses', () => {
		const plainDegraded = runtimeErrorEventSchema.parse({
			type: 'error',
			seq: 5,
			code: 'capture_video_error',
			source: 'engine',
			reason: "capture input 'usb1' unavailable (device vanished mid-stream)",
		});
		expect(plainDegraded.selected).toBeUndefined();
	});
});

// The preview-encoder contract — THREE facts, three channels, three lifetimes.
// All additive-optional within `cerastream-ipc/1`, so a prior consumer parses a
// new payload and a prior producer's payload parses under the new schema.
//
//   capability (process lifetime) -> get-capabilities `preview.preview_hw_capability`
//   requested  (persisted)        -> CeraUI's own config, deliberately NOT here
//   realized   (session lifetime) -> status `preview_encoder_realized`
describe('preview capability/active contract, per owning schema', () => {
	test('the capability rides get-capabilities, not stream status', () => {
		expect(Object.keys(previewAvailabilitySchema.shape)).toContain('preview_hw_capability');
		expect(Object.keys(statusEventSchema.shape)).not.toContain('preview_hw_capability');
	});

	test('the realized encoder rides stream status with both element names', () => {
		expect(Object.keys(statusEventSchema.shape)).toContain('preview_encoder_realized');
		expect(Object.keys(previewEncoderRealizedSchema.shape).sort()).toEqual(
			['selected_element', 'realized_element', 'mode', 'fallback_reason'].sort(),
		);
	});

	test('the requested mode is a reload-config input, never a status fact', () => {
		expect(Object.keys(reloadConfigParamsSchema.shape)).toContain('preview_encode');
		expect(Object.keys(previewEncoderRealizedSchema.shape)).not.toContain('requested');
	});

	test('fallback_reason is a tagged union keyed on code, with its detail', () => {
		const missing = previewEncoderRealizedSchema.parse({
			selected_element: 'mpph264enc',
			realized_element: 'x264enc',
			mode: 'software',
			fallback_reason: { code: 'factory-missing' },
		});
		expect(missing.fallback_reason?.code).toBe('factory-missing');

		const refused = previewEncoderRealizedSchema.parse({
			selected_element: 'mpph264enc',
			realized_element: 'x264enc',
			mode: 'software',
			fallback_reason: { code: 'property-failure', property: 'bps' },
		});
		expect(refused.fallback_reason).toEqual({
			code: 'property-failure',
			property: 'bps',
		});

		// An unknown code and a property-failure missing its property are both
		// rejected — a consumer that renders the property must be able to rely on it.
		expect(() =>
			previewEncoderRealizedSchema.parse({
				realized_element: 'x264enc',
				mode: 'software',
				fallback_reason: { code: 'no-such-code' },
			}),
		).toThrow();
		expect(() =>
			previewEncoderRealizedSchema.parse({
				realized_element: 'x264enc',
				mode: 'software',
				fallback_reason: { code: 'property-failure' },
			}),
		).toThrow();
	});

	// The distinction the whole contract exists to protect. Three states that all
	// LOOK like "not hardware preview" and mean completely different things.
	test('ABSENT is not software, and software is not missing capability', () => {
		// (1) ABSENT — a session with no preview branch, or a legacy engine: UNKNOWN.
		const unknown = statusEventSchema.parse({
			type: 'status',
			seq: 1,
			state: 'streaming',
			streaming: true,
		});
		expect(unknown.preview_encoder_realized).toBeUndefined();

		// (2) SOFTWARE — a preview branch exists and encodes in software. It says
		// NOTHING about capability: this board is capable and named its encoder.
		const software = statusEventSchema.parse({
			type: 'status',
			seq: 2,
			state: 'streaming',
			streaming: true,
			preview_encoder_realized: {
				selected_element: 'mpph264enc',
				realized_element: 'x264enc',
				mode: 'software',
			},
		});
		expect(software.preview_encoder_realized?.mode).toBe('software');
		expect(software.preview_encoder_realized?.selected_element).toBe('mpph264enc');
		expect(software.preview_encoder_realized?.fallback_reason).toBeUndefined();

		// (3) NO CAPABILITY — answered on the idle-safe channel, and NOT derivable
		// from (1) or (2).
		const incapable = previewAvailabilitySchema.parse({
			enabled: true,
			port: 9997,
			bound: true,
			preview_hw_capability: false,
		});
		expect(incapable.preview_hw_capability).toBe(false);

		// (4) UNKNOWN capability — a legacy engine states neither. It must never
		// collapse into `false`, which would hide a toggle a capable board supports.
		const legacyCaps = previewAvailabilitySchema.parse({
			enabled: true,
			bound: true,
		});
		expect(legacyCaps.preview_hw_capability).toBeUndefined();
		expect(legacyCaps.preview_hw_capability).not.toBe(false);

		// An incapable board that still runs a preview branch reports the branch it
		// has, with no element to name and nothing having fallen back.
		const incapableRealized = previewEncoderRealizedSchema.parse({
			realized_element: 'x264enc',
			mode: 'software',
		});
		expect(incapableRealized.selected_element).toBeUndefined();
		expect(incapableRealized.fallback_reason).toBeUndefined();
	});
});

describe('preview contract additive compatibility, both directions', () => {
	const NEW_STATUS = {
		type: 'status' as const,
		seq: 3,
		state: 'streaming' as const,
		streaming: true,
		active_encode: {
			codec: 'h265',
			resolution: '1920x1080',
			framerate: 29.97,
		},
		preview_encoder_realized: {
			selected_element: 'mpph264enc',
			realized_element: 'x264enc',
			mode: 'software' as const,
			fallback_reason: { code: 'property-failure' as const, property: 'bps' },
		},
	};

	test('old-producer → new-consumer: a pre-triple status parses unchanged', () => {
		const parsed = statusEventSchema.parse({
			type: 'status',
			seq: 4,
			state: 'streaming',
			streaming: true,
			active_input: 'video0',
			active_profile: 'balanced',
			active_encode: {
				codec: 'h264',
				resolution: '1280x720',
				framerate: 30,
			},
		});
		expect(parsed.preview_encoder_realized).toBeUndefined();
		expect(parsed.active_encode?.codec).toBe('h264');
		// Lossless: re-parse is stable, so the absence is not filled in on a round trip.
		expect(statusEventSchema.parse(parsed)).toEqual(parsed);
	});

	test('old-producer → new-consumer: pre-triple capabilities and reload parse', () => {
		const caps = getCapabilitiesResultSchema.parse({
			platform: {
				supports_h265: true,
				hardware_accelerated: true,
				max_resolution: '1920x1080',
			},
			encoder: {
				codecs: ['h264'],
				bitrate_range: { min: 500, max: 6000, unit: 'kbps' },
			},
			sources: [],
			preview: { enabled: true, port: 9997, bound: true },
		});
		expect(caps.preview?.preview_hw_capability).toBeUndefined();

		const reload = reloadConfigParamsSchema.parse({
			bitrate: { max_bitrate: 6000 },
		});
		expect(reload.preview_encode).toBeUndefined();
	});

	test('new-producer → old-consumer: a pre-triple status schema strips the new key', () => {
		// A consumer that only knows the pre-triple status shape. Zod strips unknown
		// keys, so the addition is dropped, never a parse failure.
		const status_pre_triple = z.object({
			type: z.literal('status'),
			seq: z.number().int().nonnegative(),
			state: streamStateSchema,
			streaming: z.boolean(),
			active_encode: activeEncodeSchema.optional(),
		});
		const parsed = status_pre_triple.parse(NEW_STATUS) as Record<string, unknown>;
		expect(parsed.state).toBe('streaming');
		expect(parsed.active_encode).toEqual(NEW_STATUS.active_encode);
		expect(parsed.preview_encoder_realized).toBeUndefined();
	});

	test('new-producer → old-consumer: pre-triple caps/reload schemas strip theirs', () => {
		const preview_pre_triple = z.object({
			enabled: z.boolean(),
			port: z.number().int().optional(),
			bound: z.boolean(),
		});
		const preview = preview_pre_triple.parse({
			enabled: true,
			port: 9997,
			bound: true,
			preview_hw_capability: true,
		}) as Record<string, unknown>;
		expect(preview.bound).toBe(true);
		expect(preview.preview_hw_capability).toBeUndefined();

		const reload_pre_triple = z.object({
			bitrate: z.object({ max_bitrate: z.number().int().optional() }).optional(),
		});
		const reload = reload_pre_triple.parse({
			bitrate: { max_bitrate: 6000 },
			preview_encode: 'hardware',
		}) as Record<string, unknown>;
		expect(reload.preview_encode).toBeUndefined();
	});

	test('the committed conformance fixtures carry the triple end to end', () => {
		const status = JSON.parse(readFileSync(join(FIXTURES_DIR, 'event.status.json'), 'utf8')) as {
			params: unknown;
		};
		const parsedStatus = statusEventSchema.parse(status.params);
		expect(parsedStatus.preview_encoder_realized).toEqual({
			selected_element: 'mpph264enc',
			realized_element: 'x264enc',
			mode: 'software',
			fallback_reason: { code: 'property-failure', property: 'rc-mode' },
		});

		const caps = getCapabilitiesResultSchema.parse(
			JSON.parse(readFileSync(join(FIXTURES_DIR, 'get-capabilities.result.json'), 'utf8')),
		);
		expect(caps.preview?.preview_hw_capability).toBe(true);

		const reload = reloadConfigParamsSchema.parse(
			JSON.parse(readFileSync(join(FIXTURES_DIR, 'reload-config.params.json'), 'utf8')),
		);
		expect(reload.preview_encode).toBe('hardware');
	});
});

// The node-advertised device address, additive-optional under the same 0.11.0. It is
// whatever address a node's own provider published, carried verbatim from the engine's
// property bag — the engine attaches no meaning to it, so this suite only pins that the
// key exists, round-trips as an opaque string, and is ABSENT (never null) otherwise.
describe('device_address additive contract', () => {
	const base = {
		input_id: 'bluez_input.AA_BB_CC_DD_EE_FF.headset-head-unit',
		device_path: 'bluez_input.AA_BB_CC_DD_EE_FF.headset-head-unit',
		display_name: 'Studio Headset',
		media_class: 'audio' as const,
	};

	test('CaptureDevice carries device_address', () => {
		expect(Object.keys(captureDeviceSchema.shape)).toContain('device_address');
	});

	test('an addressed device round-trips; a legacy one parses with it absent', () => {
		const addressed = captureDeviceSchema.parse({
			...base,
			device_address: 'AA:BB:CC:DD:EE:FF',
		});
		expect(addressed.device_address).toBe('AA:BB:CC:DD:EE:FF');

		const legacy = captureDeviceSchema.parse({
			input_id: 'video0',
			device_path: '/dev/video0',
			display_name: 'HDMI',
			media_class: 'video',
		});
		expect(legacy.device_address).toBeUndefined();
	});

	// The value is opaque: the bindings must not constrain its shape either, or a
	// provider whose address space is not a MAC becomes unparseable on the consumer side.
	test('the address is an opaque string, not a validated MAC', () => {
		expect(captureDeviceSchema.parse({ ...base, device_address: 'not-a-mac' }).device_address).toBe(
			'not-a-mac',
		);
	});

	test('an old consumer strips the key rather than failing', () => {
		const pre_address = z.object({
			input_id: z.string(),
			device_path: z.string(),
			display_name: z.string(),
			media_class: z.enum(['video', 'audio']),
		});
		const parsed = pre_address.parse({
			...base,
			device_address: 'AA:BB:CC:DD:EE:FF',
		}) as Record<string, unknown>;
		expect(parsed.device_address).toBeUndefined();
	});
});

describe('0.11.0 consumer accepts 0.12.0 typed capture causes', () => {
	const processErrorCode011 = z.enum([
		'srtla_initial_connect_failed',
		'srtla_no_connections',
		'capture_audio_error',
		'capture_video_error',
		'pipeline_stall',
		'srt_connect_failed',
		'srt_connection_lost',
		'capture_unrecoverable',
	]);
	const runtimeErrorEvent011 = z.object({
		type: z.literal('error'),
		seq: z.number().int().nonnegative(),
		code: processErrorCode011,
		source: z.enum(['srtla', 'engine']),
		reason: z.string().optional(),
		selected: z.boolean().optional(),
	});
	const rpcError011 = z.object({
		jsonrpc: z.literal('2.0'),
		id: z.union([z.number().int(), z.string()]).nullable(),
		error: z.object({
			code: z.number().int(),
			message: z.string(),
			data: z.object({ code: z.string() }).optional(),
		}),
	});

	test('new error event is stripped, not dropped, and new RPC data is ignored', () => {
		const eventEnvelope = JSON.parse(
			readFileSync(join(FIXTURES_DIR, 'event.error.json'), 'utf8'),
		) as { params: unknown };
		const newEvent = runtimeErrorEventSchema.parse(eventEnvelope.params);
		expect(newEvent.capture_cause).toBe('negotiation_failed');
		const oldEvent = runtimeErrorEvent011.parse(eventEnvelope.params) as Record<string, unknown>;
		expect(oldEvent.code).toBe('capture_video_error');
		expect(oldEvent.capture_cause).toBeUndefined();

		const rpcEnvelope = JSON.parse(readFileSync(join(FIXTURES_DIR, 'envelope.error.json'), 'utf8'));
		const newRpc = rpcErrorSchema.parse(rpcEnvelope);
		expect(newRpc.error.data?.capture_causes).toEqual([
			{ device: '/dev/video0', cause: 'negotiation_failed' },
		]);
		const oldRpc = rpcError011.parse(rpcEnvelope);
		expect(oldRpc.error.data).toEqual({ code: 'cerastream.params.invalid' });
	});
});

describe('0.20.0 encoder-health counters additive contract', () => {
	test('both counters are on active_encode and are optional', () => {
		for (const key of ['encoder_restarts', 'kernel_faults'] as const) {
			expect(Object.keys(activeEncodeSchema.shape)).toContain(key);
		}
	});

	test('absent, zero and a real count are three distinguishable wire states', () => {
		// The whole point of the feature: a consumer must be able to tell "this
		// engine was never asked" from "this encoder has not restarted". Collapsing
		// them with `?? 0` turns a legacy emitter into a false claim of health.
		const legacy = activeEncodeSchema.parse({
			codec: 'h264',
			resolution: '1280x720',
			framerate: 30,
		});
		expect(legacy.encoder_restarts).toBeUndefined();
		expect(legacy.kernel_faults).toBeUndefined();

		const clean = activeEncodeSchema.parse({
			codec: 'h265',
			resolution: '1920x1080',
			framerate: 30,
			encoder_restarts: 0,
			kernel_faults: 0,
		});
		expect(clean.encoder_restarts).toBe(0);

		const faulted = activeEncodeSchema.parse({
			codec: 'h265',
			resolution: '3840x2160',
			framerate: 59.94,
			encoder_restarts: 1,
			kernel_faults: 4,
		});
		expect(faulted.encoder_restarts).toBe(1);
		expect(faulted.kernel_faults).toBe(4);
	});

	test('the committed status fixture carries what the Rust emitter produced', () => {
		const envelope = JSON.parse(readFileSync(join(FIXTURES_DIR, 'event.status.json'), 'utf8')) as {
			params: unknown;
		};
		const status = statusEventSchema.parse(envelope.params);
		expect(status.active_encode?.encoder_restarts).toBe(1);
		expect(status.active_encode?.kernel_faults).toBe(4);
	});

	test('a negative count is refused rather than silently accepted', () => {
		expect(() =>
			activeEncodeSchema.parse({
				codec: 'h264',
				resolution: '1280x720',
				framerate: 30,
				encoder_restarts: -1,
			}),
		).toThrow();
	});
});
