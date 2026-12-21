import { describe, expect, test } from 'bun:test';
import { z } from 'zod';

// Version-skew guard TEMPLATE for the @ceralive/cerastream binding surface.
//
// UNLIKE @ceralive/srtla (a sibling `link:` dep), @ceralive/cerastream is a
// CI-published npm package (ADR-0002 Decision 13). It is still subject to skew:
// CeraUI's backend (Task 32) and the Rust IPC server (Task 22) both derive from
// THIS contract, and a rename/removal/signature change here breaks every
// consumer silently if nothing pins the surface.
//
// This file is the template Task 32 lifts into CeraUI's backend test suite
// (renaming the relative `../src/index.js` import to `@ceralive/cerastream`). It
// imports the EXACT surface consumers depend on and asserts identity + runtime
// contract, mirroring `CeraUI/.../srtla-bindings-skew.test.ts`.
//
// Guarded surface (must stay in lockstep with downstream imports):
//   - connect (client factory)            - CerastreamClient interface (type)
//   - requestSchemas / V1_METHODS          - the eight v1 methods
//   - eventParamsSchema / EVENT_TOPICS     - the eight event topics
//   - rpcErrorCodeSchema / processErrorCodeSchema - the two error tiers
//   - PROTOCOL_VERSION / CONTROL_SOCKET_PATH / PREVIEW_SOCKET_PATH - wire constants
//   - NotImplementedError                  - stub-honesty marker

import * as bindings from '../src/index.js';
import {
	COMPOSITION_FEATURE,
	CONTROL_SOCKET_PATH,
	captureCauseSchema,
	captureDeviceSchema,
	compositionConfigSchema,
	compositionLayoutSchema,
	connect,
	EVENT_TOPICS,
	eventParamsSchema,
	getCapabilitiesResultSchema,
	NotImplementedError,
	PREVIEW_SOCKET_PATH,
	PROTOCOL_VERSION,
	processErrorCodeSchema,
	requestSchemas,
	rpcErrorCodeSchema,
	SCHEMA_VERSION,
	startParamsSchema,
	V1_METHODS,
} from '../src/index.js';

describe('cerastream bindings version-skew guard', () => {
	test('required client surface exists with matching identity', () => {
		expect(typeof bindings.connect).toBe('function');
		expect(connect).toBe(bindings.connect);
		// connect() is implemented (Task 31); NotImplementedError stays exported as a
		// frozen-surface marker even though it now guards nothing.
		expect(typeof bindings.NotImplementedError).toBe('function');
		expect(NotImplementedError).toBe(bindings.NotImplementedError);
	});

	test('wire constants are frozen at their ADR-0002 values', () => {
		expect(PROTOCOL_VERSION).toBe('cerastream-ipc/1');
		expect(CONTROL_SOCKET_PATH).toBe('/run/cerastream/control.sock');
		expect(PREVIEW_SOCKET_PATH).toBe('/run/cerastream/preview.sock');
	});

	test('schema version is at the additive 0.34.0 contract line', () => {
		expect(SCHEMA_VERSION).toBe('0.34.0');
		expect(bindings.PREPARE_START_FENCE_FEATURE).toBe('prepare-start-fence');
		expect([...bindings.ENGINE_FEATURES]).toContain('prepare-start-fence');
	});

	test('idle input meter and mix source-follow tokens are defined at their wire values', () => {
		expect(bindings.AUDIO_IDLE_INPUT_METERS_FEATURE).toBe('audio-idle-input-meters');
		expect(bindings.AUDIO_MIX_SOURCE_FOLLOW_FEATURE).toBe('audio-mix-source-follow');
		expect([...bindings.ENGINE_FEATURES]).toContain('audio-mix-source-follow');
	});

	test.each(['camlink', 'raw_video', 'unknown'])('preserves classified kind %s', (kind) => {
		const device = {
			input_id: '/dev/video9',
			device_path: '/dev/video9',
			display_name: 'Capture',
			media_class: 'video',
			kind,
		};
		expect(captureDeviceSchema.parse(device).kind).toBe(kind);
	});

	test('composition schemas and conditional feature token are exported', () => {
		expect(compositionLayoutSchema.parse('pip-top-right')).toBe('pip-top-right');
		expect(
			compositionConfigSchema.parse({
				secondary_input_id: 'video1',
				layout: 'pbp-top-bottom',
				alpha: 0.5,
			}),
		).toEqual({
			secondary_input_id: 'video1',
			layout: 'pbp-top-bottom',
			alpha: 0.5,
		});
		expect(COMPOSITION_FEATURE).toBe('composition');
		expect(captureCauseSchema.options).toContain('composition-unsupported');
		expect(captureCauseSchema.options).toContain('secondary-unavailable');
	});

	test('the 0.4.0 additive fields are on the surface consumers depend on', () => {
		// start config: codec/resolution/framerate + audio section.
		const start = startParamsSchema.parse({
			pipeline: 'hdmi',
			srt: { host: 'relay.example.com', port: 8890, latency_ms: 2000 },
			bitrate: { min_bitrate: 500, max_bitrate: 6000 },
			codec: 'h265',
			resolution: '1920x1080',
			framerate: 29.97,
			audio: { device: 'hw:1,0', codec: 'aac', delay_ms: -500 },
		});
		expect(start.codec).toBe('h265');
		expect(start.resolution).toBe('1920x1080');
		expect(start.framerate).toBe(29.97);
		expect(start.audio?.delay_ms).toBe(-500);

		// list-devices: engine-typed device kind.
		const device = captureDeviceSchema.parse({
			input_id: 'video0',
			device_path: '/dev/video0',
			display_name: 'RØDE HDMI to USB-C',
			media_class: 'video',
			kind: 'uvc_h264',
		});
		expect(device.kind).toBe('uvc_h264');

		// status: active_encode; capabilities: preview availability.
		const status = eventParamsSchema.parse({
			type: 'status',
			seq: 1,
			state: 'streaming',
			streaming: true,
			active_encode: {
				codec: 'h265',
				resolution: '1920x1080',
				framerate: 29.97,
			},
		});
		expect(status.type).toBe('status');
		const caps = getCapabilitiesResultSchema.parse({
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
		expect(caps.preview?.bound).toBe(true);
		expect(caps.platform.converter).toBe('librga');
	});

	test('the Todo-20 device naming fields parse and stay backward-compatible', () => {
		// A legacy device (pre-Todo-20 engine) omits all three fields and still
		// validates — the additive-only contract.
		const legacy = captureDeviceSchema.parse({
			input_id: 'audio0',
			device_path: 'hw:1,0',
			display_name: 'USB Audio',
			media_class: 'audio',
			alsa_card_id: 'Device',
		});
		expect(legacy.product_name).toBeUndefined();
		expect(legacy.transport).toBeUndefined();
		expect(legacy.stable_id).toBeUndefined();

		// A Todo-20 engine surfaces the real name, transport tag, and stable id.
		const named = captureDeviceSchema.parse({
			input_id: 'audio0',
			device_path: 'hw:1,0',
			display_name: 'USB Audio',
			media_class: 'audio',
			product_name: 'NT-USB #1',
			transport: 'usb',
			stable_id: 'usb:19f7:0003:SN-A',
		});
		expect(named.product_name).toBe('NT-USB #1');
		expect(named.transport).toBe('usb');
		expect(named.stable_id).toBe('usb:19f7:0003:SN-A');

		// A bogus transport tag is rejected (typed enum, not free-form).
		expect(
			captureDeviceSchema.safeParse({
				input_id: 'audio0',
				device_path: 'hw:1,0',
				display_name: 'USB Audio',
				media_class: 'audio',
				transport: 'thunderbolt',
			}).success,
		).toBe(false);
	});

	test('the eight v1 methods each expose params + result schemas', () => {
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
		for (const method of V1_METHODS) {
			expect(requestSchemas[method]?.params).toBeInstanceOf(z.ZodType);
			expect(requestSchemas[method]?.result).toBeInstanceOf(z.ZodType);
		}
	});

	test('start params validate the unified-config shape consumers send', () => {
		// A reorder/removal of a start field must trip here, not on-device.
		const parsed = startParamsSchema.parse({
			pipeline: 'h264_camlink_1080p',
			srt: { host: 'relay.example.com', port: 8890, latency_ms: 2000 },
			bitrate: { min_bitrate: 500, max_bitrate: 6000 },
		});
		expect(parsed.srt.port).toBe(8890);
		expect(parsed.bitrate.balancer).toBe('adaptive'); // default applied
	});

	test('event topics + discriminated union stay in lockstep', () => {
		expect([...EVENT_TOPICS]).toEqual([
			'status',
			'switch',
			'device',
			'bitrate',
			'srt-stats',
			'error',
			'preview',
			'audio-level',
			'config-change',
		]);
		expect(eventParamsSchema.options.length).toBe(EVENT_TOPICS.length);
	});

	test('error-code enums expose the two-tier contract', () => {
		expect(rpcErrorCodeSchema.options).toContain('cerastream.bitrate.out_of_range');
		// Tier 2 maps onto CeraUI's PROCESS_ERROR_CODES (Task 32 table swap), plus
		// engine-side codes CeraUI has yet to adopt — the exact set is pinned in
		// contract-count.test.ts; this guard only catches a bulk count change.
		expect(processErrorCodeSchema.options).toContain('srt_connection_lost');
		expect(processErrorCodeSchema.options).toContain('capture_unrecoverable');
		expect(processErrorCodeSchema.options.length).toBe(8);
	});

	test('connect-error codes distinguish absent/refused/handshake for the taxonomy', () => {
		// CeraUI's start-failure taxonomy (Todo 25) branches on this exact set to map
		// a connect-phase failure onto engine_unavailable/engine_restarting — a
		// rename/removal here breaks that mapping silently.
		expect([...bindings.CERASTREAM_CONNECT_ERROR_CODES]).toEqual([
			'absent',
			'refused',
			'unreachable',
			'lost',
			'closed',
		]);
		// The classification rides CerastreamConnectionError.code; handshake-reject
		// stays a CerastreamRpcError (numeric + string dataCode) — the two error
		// classes are the machine-readable axes the taxonomy keys on.
		const conn = new bindings.CerastreamConnectionError('x', undefined, 'absent');
		expect(conn.code).toBe('absent');
		const rpc = new bindings.CerastreamRpcError(
			-32000,
			'unsupported',
			'cerastream.protocol.unsupported_version',
			1,
		);
		expect(rpc.code).toBe(-32000);
		expect(rpc.dataCode).toBe('cerastream.protocol.unsupported_version');
	});
});
