import { describe, expect, test } from 'bun:test';

// Schema round-trip guard: a representative valid sample for every envelope,
// message (params + result), and event MUST parse, and re-parsing the parsed
// value MUST be stable. This proves the Zod contract is actually constructible
// and self-consistent — the wire JSON shape is the contract (ADR-0002 §2).

import type { z } from 'zod';
import { PREVIEW_SOCKET_PATH, PROTOCOL_VERSION } from '../src/constants.js';
import {
	helloParamsSchema,
	helloResultSchema,
	rpcErrorSchema,
	rpcEventSchema,
	rpcRequestSchema,
	rpcResponseSchema,
} from '../src/envelope.js';
import { activeEncodeSchema, cerastreamEventSchema, eventParamsSchema } from '../src/events.js';
import {
	getCapabilitiesResultSchema,
	listDevicesParamsSchema,
	listDevicesResultSchema,
	previewSessionParamsSchema,
	previewSessionResultSchema,
	reloadConfigParamsSchema,
	reloadConfigResultSchema,
	setBitrateParamsSchema,
	setBitrateResultSchema,
	startParamsSchema,
	startResultSchema,
	stopParamsSchema,
	stopResultSchema,
	subscribeEventsParamsSchema,
	subscribeEventsResultSchema,
	switchInputParamsSchema,
	switchInputResultSchema,
} from '../src/messages.js';
import {
	audioConfigSchema,
	captureDeviceKindSchema,
	captureDeviceSchema,
	videoCodecSchema,
} from '../src/types.js';

const log: string[] = [];

function roundTrip<S extends z.ZodTypeAny>(name: string, schema: S, sample: z.input<S>): void {
	const parsed = schema.parse(sample);
	const reparsed = schema.parse(parsed as z.input<S>);
	expect(reparsed).toEqual(parsed);
	log.push(`ok  ${name}`);
}

describe('envelope round-trip', () => {
	test('request / response / error / event / hello parse and re-parse', () => {
		roundTrip('rpcRequest', rpcRequestSchema, {
			jsonrpc: '2.0',
			id: 7,
			method: 'set-bitrate',
			params: { max_bitrate: 6000 },
		});
		roundTrip('rpcResponse', rpcResponseSchema, {
			jsonrpc: '2.0',
			id: 7,
			result: { applied: { max_bitrate: 6000 } },
		});
		roundTrip('rpcError', rpcErrorSchema, {
			jsonrpc: '2.0',
			id: 7,
			error: {
				code: -32004,
				message: 'bitrate out of range',
				data: { code: 'cerastream.bitrate.out_of_range' },
			},
		});
		roundTrip('rpcEvent', rpcEventSchema, {
			jsonrpc: '2.0',
			method: 'event',
			params: { type: 'status', seq: 42, streaming: true },
		});
		roundTrip('helloParams', helloParamsSchema, {
			protocol: PROTOCOL_VERSION,
			client: 'ceraui-backend/2026.6.0',
		});
		roundTrip('helloResult', helloResultSchema, {
			protocol: PROTOCOL_VERSION,
			schema_version: '0.1.0-stub',
			engine_version: '2026.06.0',
		});
	});
});

describe('v1 message round-trip', () => {
	test('start params + result', () => {
		roundTrip('start.params', startParamsSchema, {
			pipeline: 'h264_camlink_1080p',
			srt: { host: 'relay.example.com', port: 8890, latency_ms: 2000 },
			bitrate: { min_bitrate: 500, max_bitrate: 6000 },
		});
		roundTrip('start.result', startResultSchema, {
			session_id: 'sess-1',
			state: 'starting',
		});
	});

	test('stop params + result', () => {
		roundTrip('stop.params', stopParamsSchema, { reason: 'user' });
		roundTrip('stop.params(undefined)', stopParamsSchema, undefined);
		roundTrip('stop.result', stopResultSchema, { state: 'idle' });
	});

	test('reload-config params + result', () => {
		roundTrip('reload-config.params', reloadConfigParamsSchema, {
			bitrate: { max_bitrate: 8000 },
			srt: { latency_ms: 1500 },
		});
		roundTrip('reload-config.result', reloadConfigResultSchema, {
			applied: { bitrate: { max_bitrate: 8000 } },
		});
	});

	test('set-bitrate params + result', () => {
		roundTrip('set-bitrate.params', setBitrateParamsSchema, {
			max_bitrate: 6000,
		});
		roundTrip('set-bitrate.result', setBitrateResultSchema, {
			applied: { max_bitrate: 6000 },
		});
	});

	test('switch-input params + result', () => {
		roundTrip('switch-input.params', switchInputParamsSchema, {
			input_id: 'video0',
		});
		roundTrip('switch-input.result', switchInputResultSchema, {
			active_input: 'video0',
			mode: 'manual',
		});
	});

	test('list-devices params + result', () => {
		roundTrip('list-devices.params', listDevicesParamsSchema, {
			media_class: 'video',
		});
		roundTrip('list-devices.result', listDevicesResultSchema, {
			devices: [
				{
					input_id: 'video0',
					device_path: '/dev/video0',
					display_name: 'Cam Link 4K',
					media_class: 'video',
					caps: [{ width: 1920, height: 1080, framerate: '30/1' }],
				},
			],
		});
	});

	test('subscribe-events params + result', () => {
		roundTrip('subscribe-events.params', subscribeEventsParamsSchema, {
			topics: ['status', 'error'],
		});
		roundTrip('subscribe-events.result', subscribeEventsResultSchema, {
			subscribed: ['status', 'error'],
		});
	});

	test('preview-session params (all actions) + result', () => {
		roundTrip('preview-session.params(start)', previewSessionParamsSchema, {
			action: 'start',
			tier: 'webcodecs',
		});
		roundTrip('preview-session.params(stop)', previewSessionParamsSchema, {
			action: 'stop',
			session_id: 'sess-1',
		});
		roundTrip('preview-session.params(signal)', previewSessionParamsSchema, {
			action: 'signal',
			session_id: 'sess-1',
			sdp: 'v=0...',
		});
		roundTrip('preview-session.result', previewSessionResultSchema, {
			session_id: 'sess-1',
			tier: 'webcodecs',
			transport: { kind: 'uds-binary', socket: PREVIEW_SOCKET_PATH },
		});
	});
});

describe('event payload round-trip', () => {
	test('every topic payload parses via the discriminated union', () => {
		roundTrip('event.status', eventParamsSchema, {
			type: 'status',
			seq: 1,
			state: 'streaming',
			streaming: true,
			active_input: 'video0',
		});
		roundTrip('event.status(buffering)', eventParamsSchema, {
			type: 'status',
			seq: 10,
			state: 'streaming',
			streaming: true,
			buffering: true,
			spooled_bytes: 4096,
			data_headroom_bytes: 1_073_741_824,
			disk_warning: false,
		});
		roundTrip('event.switch', eventParamsSchema, {
			type: 'switch',
			seq: 2,
			active_input: 'video1',
			mode: 'auto',
		});
		roundTrip('event.device', eventParamsSchema, {
			type: 'device',
			seq: 3,
			change: 'added',
			device: {
				input_id: 'video1',
				device_path: '/dev/video1',
				display_name: 'USB Capture',
				media_class: 'video',
			},
		});
		roundTrip('event.bitrate', eventParamsSchema, {
			type: 'bitrate',
			seq: 4,
			current_bitrate: 4200,
			max_bitrate: 6000,
		});
		roundTrip('event.srt-stats', eventParamsSchema, {
			type: 'srt-stats',
			seq: 5,
			rtt_ms: 38.5,
			send_buffer: 1200,
			pkt_loss: 0.01,
		});
		roundTrip('event.error', eventParamsSchema, {
			type: 'error',
			seq: 6,
			code: 'srt_connect_failed',
			source: 'engine',
			reason: 'connection timed out',
		});
		roundTrip('event.preview', eventParamsSchema, {
			type: 'preview',
			seq: 7,
			session_id: 'sess-1',
			phase: 'active',
		});
	});

	test('full event envelope round-trips', () => {
		roundTrip('cerastreamEvent', cerastreamEventSchema, {
			jsonrpc: '2.0',
			method: 'event',
			params: { type: 'status', seq: 9, state: 'idle', streaming: false },
		});
	});

	test('emit round-trip log for evidence capture', () => {
		// All schemas verified via the roundTrip helper calls above.
		expect(log.length).toBeGreaterThanOrEqual(30);
	});
});

describe('0.4.0 additive video-encode fields + device kind', () => {
	test('start config carries codec/resolution/framerate and round-trips', () => {
		const parsed = startParamsSchema.parse({
			pipeline: 'hdmi',
			srt: { host: 'relay.example.com', port: 8890, latency_ms: 2000 },
			bitrate: { min_bitrate: 500, max_bitrate: 6000 },
			codec: 'h265',
			resolution: '1920x1080',
			framerate: 29.97,
		});
		expect(parsed.codec).toBe('h265');
		expect(parsed.resolution).toBe('1920x1080');
		expect(parsed.framerate).toBe(29.97);
		expect(startParamsSchema.parse(parsed)).toEqual(parsed);
	});

	test('start config without the 0.4.0 fields still parses (back-compat)', () => {
		const parsed = startParamsSchema.parse({
			pipeline: 'hdmi',
			srt: { host: 'relay.example.com', port: 8890, latency_ms: 2000 },
			bitrate: { min_bitrate: 500, max_bitrate: 6000 },
		});
		expect(parsed.codec).toBeUndefined();
		expect(parsed.resolution).toBeUndefined();
		expect(parsed.framerate).toBeUndefined();
	});

	test('an unknown codec is rejected', () => {
		expect(videoCodecSchema.safeParse('vp9').success).toBe(false);
		expect(
			startParamsSchema.safeParse({
				pipeline: 'hdmi',
				srt: { host: 'relay.example.com', port: 8890, latency_ms: 2000 },
				bitrate: { min_bitrate: 500, max_bitrate: 6000 },
				codec: 'vp9',
			}).success,
		).toBe(false);
	});

	test('capture device kind parses every engine family and is optional', () => {
		for (const kind of captureDeviceKindSchema.options) {
			const parsed = captureDeviceSchema.parse({
				input_id: 'video0',
				device_path: '/dev/video0',
				display_name: 'RØDE HDMI to USB-C',
				media_class: 'video',
				kind,
			});
			expect(parsed.kind).toBe(kind);
		}
		const legacy = captureDeviceSchema.parse({
			input_id: 'video0',
			device_path: '/dev/video0',
			display_name: 'USB Capture',
			media_class: 'video',
		});
		expect(legacy.kind).toBeUndefined();
	});
});

describe('0.4.0 additive audio config + signed reload delay', () => {
	test('start config carries the audio section and round-trips signed delays', () => {
		for (const delay of [-2000, 0, 2000]) {
			const parsed = startParamsSchema.parse({
				pipeline: 'hdmi',
				srt: { host: 'relay.example.com', port: 8890, latency_ms: 2000 },
				bitrate: { min_bitrate: 500, max_bitrate: 6000 },
				audio: { device: 'hw:1,0', codec: 'aac', delay_ms: delay },
			});
			expect(parsed.audio?.device).toBe('hw:1,0');
			expect(parsed.audio?.codec).toBe('aac');
			expect(parsed.audio?.delay_ms).toBe(delay);
			expect(startParamsSchema.parse(parsed)).toEqual(parsed);
		}
	});

	test('audio section is optional (legacy config parses)', () => {
		const parsed = startParamsSchema.parse({
			pipeline: 'hdmi',
			srt: { host: 'relay.example.com', port: 8890, latency_ms: 2000 },
			bitrate: { min_bitrate: 500, max_bitrate: 6000 },
		});
		expect(parsed.audio).toBeUndefined();
	});

	test('audio backend override stays optional and typed', () => {
		const legacy = audioConfigSchema.parse({ device: 'hw:1,0' });
		expect(legacy.backend).toBeUndefined();
		expect(audioConfigSchema.parse({ backend: 'alsa' }).backend).toBe('alsa');
		expect(audioConfigSchema.parse({ backend: 'pipewire' }).backend).toBe('pipewire');
		expect(audioConfigSchema.safeParse({ backend: 'pulseaudio' }).success).toBe(false);
	});

	test('audio.delay_ms is unbounded (clamped at apply, never rejected)', () => {
		const parsed = audioConfigSchema.parse({ delay_ms: 999999 });
		expect(parsed.delay_ms).toBe(999999);
		expect(audioConfigSchema.parse({ delay_ms: -999999 }).delay_ms).toBe(-999999);
	});

	test('reload-config audio: legacy delay_ms preserved, delay_ms_signed additive', () => {
		for (const prior of [0, 1, 120, 2000]) {
			const parsed = reloadConfigParamsSchema.parse({
				audio: { delay_ms: prior },
			});
			expect(parsed.audio?.delay_ms).toBe(prior);
			expect(parsed.audio?.delay_ms_signed).toBeUndefined();
		}
		const signed = reloadConfigParamsSchema.parse({
			audio: { delay_ms_signed: -1500 },
		});
		expect(signed.audio?.delay_ms_signed).toBe(-1500);
		expect(signed.audio?.delay_ms).toBeUndefined();
	});

	test('reload-config audio: both delay fields parse independently', () => {
		const both = reloadConfigParamsSchema.parse({
			audio: { delay_ms: 500, delay_ms_signed: -500 },
		});
		expect(both.audio?.delay_ms).toBe(500);
		expect(both.audio?.delay_ms_signed).toBe(-500);
		expect(reloadConfigParamsSchema.parse(both)).toEqual(both);
	});

	test('reload-config backend reports next-session application timing', () => {
		const parsed = reloadConfigResultSchema.parse({
			applied: { audio: { backend: 'alsa' } },
			applies: 'next-session',
		});
		expect(parsed.applied.audio?.backend).toBe('alsa');
		expect(parsed.applies).toBe('next-session');
	});

	test('reload-config legacy delay_ms still rejects out-of-range (0.3.0 path intact)', () => {
		expect(reloadConfigParamsSchema.safeParse({ audio: { delay_ms: 2001 } }).success).toBe(false);
		expect(reloadConfigParamsSchema.safeParse({ audio: { delay_ms: -1 } }).success).toBe(false);
	});
});

describe('0.4.0 additive active_encode status + preview availability', () => {
	test('status event carries active_encode and round-trips', () => {
		const parsed = eventParamsSchema.parse({
			type: 'status',
			seq: 3,
			state: 'streaming',
			streaming: true,
			active_input: 'video0',
			active_encode: {
				codec: 'h265',
				resolution: '1920x1080',
				framerate: 29.97,
				active_input: 'video0',
				decoder: 'mppvideodec',
				input_codec: 'h264',
			},
		});
		expect(eventParamsSchema.parse(parsed)).toEqual(parsed);
		expect(
			(parsed as { active_encode?: { input_codec?: string } }).active_encode?.input_codec,
		).toBe('h264');
	});

	test('status event without active_encode still parses (back-compat)', () => {
		const parsed = eventParamsSchema.parse({
			type: 'status',
			seq: 1,
			state: 'streaming',
			streaming: true,
		});
		expect((parsed as { active_encode?: unknown }).active_encode).toBeUndefined();
	});

	test('active_encode optional fields are omissible', () => {
		const parsed = activeEncodeSchema.parse({
			codec: 'h264',
			resolution: '1280x720',
			framerate: 30,
		});
		expect(parsed.active_input).toBeUndefined();
		expect(parsed.decoder).toBeUndefined();
		expect(parsed.input_codec).toBeUndefined();
	});

	test('get-capabilities carries preview availability and round-trips', () => {
		const parsed = getCapabilitiesResultSchema.parse({
			platform: {
				supports_h265: true,
				hardware_accelerated: true,
				max_resolution: '1920x1080',
				converter: 'librga',
			},
			encoder: {
				codecs: ['h264', 'h265'],
				bitrate_range: { min: 500, max: 6000, unit: 'kbps' },
			},
			sources: [],
			preview: { enabled: true, port: 9997, bound: true },
		});
		expect(parsed.preview).toEqual({ enabled: true, port: 9997, bound: true });
		expect(parsed.platform.converter).toBe('librga');
		expect(getCapabilitiesResultSchema.parse(parsed)).toEqual(parsed);
	});

	test('get-capabilities carries supported and active audio backends', () => {
		const parsed = getCapabilitiesResultSchema.parse({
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
		expect(parsed.audio_backends).toEqual({
			supported: ['alsa', 'pipewire'],
			active: 'pipewire',
		});
	});

	test('get-capabilities without preview still parses; unbound omits port', () => {
		const legacy = getCapabilitiesResultSchema.parse({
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
		});
		expect(legacy.preview).toBeUndefined();

		const unbound = getCapabilitiesResultSchema.parse({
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
			preview: { enabled: true, bound: false },
		});
		expect(unbound.preview?.port).toBeUndefined();
		expect(unbound.preview?.bound).toBe(false);
	});
});
