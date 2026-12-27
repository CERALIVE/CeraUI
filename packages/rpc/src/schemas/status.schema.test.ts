import { describe, expect, test } from 'bun:test';

import {
	activeEncodeSchema,
	type LinkTelemetryMessage,
	networkIngestSchema,
	statusMessageSchema,
	statusResponseSchema,
	statusUpdateSchema,
} from './status.schema';

const idleStatus = {
	is_streaming: false,
	available_updates: null,
	updating: false,
	ssh: { user: 'user', user_pass: false, active: false, enabled: false },
	wifi: {},
	asrcs: [],
	modems: {},
};

for (const [name, schema, base] of [
	['full status', statusMessageSchema, idleStatus],
	['status patch', statusUpdateSchema, {}],
	['reconnect response', statusResponseSchema, { is_streaming: false }],
] as const) {
	const source = {
		id: 'Pocket',
		kind: 'device',
		product_name: 'Camera Mic',
		transport: 'usb',
		stable_id: 'usb:2ca3:0023:CameraMic',
	} as const;
	const leg = { id: 'Pocket', tracks: [1, 2], gain_db: -3, mute: true, delay_ms: 120 };

	test(`${name} preserves exclusion revisions without adding them to legacy rows`, () => {
		for (const reason of ['unplugged', 'other_source'] as const) {
			const row = { id: 'Pocket', label: 'Camera Mic', reason };
			for (const exclusion of [row, { ...row, removal_revision: 'Az_9-' }]) {
				const frame = { ...base, audio_mix_excluded: [exclusion] };
				expect(schema.parse(JSON.parse(JSON.stringify(frame)))).toStrictEqual(frame);
			}
		}
	});

	test(`${name} rejects malformed exclusion revisions`, () => {
		const row = { id: 'Pocket', label: 'Camera Mic', reason: 'unplugged' };
		for (const removal_revision of [undefined, null, 1, '', 'r 1', 'é', 'a'.repeat(129)]) {
			const frame = { ...base, audio_mix_excluded: [{ ...row, removal_revision }] };
			expect(schema.safeParse(frame).success).toBe(false);
		}
	});

	test(`${name} preserves active audio separately from a reused picker key`, () => {
		const current = { ...source, product_name: 'Desk Mic', stable_id: 'usb:desk' };
		const inputs = [
			{ ...leg, source },
			{ ...leg, id: 'Second', tracks: [2], mute: false, source: null },
		];
		const message = {
			...base,
			is_streaming: true,
			audio_sources: [current],
			active_audio: { source, inputs },
		};
		expect(schema.parse(JSON.parse(JSON.stringify(message)))).toStrictEqual(message);
	});

	test(`${name} distinguishes omitted, cleared, device-less and single active audio`, () => {
		expect(schema.parse(base)).not.toHaveProperty('active_audio');
		for (const active_audio of [
			null,
			{ source: null, inputs: null },
			{ source: null, inputs: [] },
			{ source, inputs: null },
		]) {
			const message = { ...base, is_streaming: true, active_audio };
			expect(schema.parse(message)).toStrictEqual(message);
		}
	});

	test(`${name} preserves an embedded primary without inferring it from mix order`, () => {
		for (const id of ['rtmp', 'srt'] as const) {
			const inputs = [
				{ ...leg, id, tracks: [1], source: null },
				{ ...leg, tracks: [2], source },
			];
			const mix = { source: null, inputs };
			for (const active_audio of [mix, { ...mix, embedded_primary_id: id }]) {
				const frame = { ...base, is_streaming: true, audio_mix_active: true, active_audio };
				expect(schema.parse(JSON.parse(JSON.stringify(frame)))).toStrictEqual(frame);
			}
		}
	});

	test(`${name} rejects malformed embedded primary IDs`, () => {
		const inputs = [{ ...leg, id: 'rtmp', source: null }];
		for (const embedded_primary_id of [null, false, 'rist', 'RTMP', 'embedded', 'srt ']) {
			const active_audio = { source: null, inputs, embedded_primary_id };
			expect(schema.safeParse({ ...base, active_audio }).success).toBe(false);
		}
	});

	test(`${name} strips internal fields from active audio and its inputs`, () => {
		const row = { ...source, internal_path: '/private' };
		const active_audio = { source: row, inputs: [{ ...leg, input_id: 'internal', source: row }] };
		expect(schema.parse({ ...base, active_audio })).toStrictEqual({
			...base,
			active_audio: { source, inputs: [{ ...leg, source }] },
		});
	});

	test(`${name} rejects incomplete or malformed active audio`, () => {
		for (const active_audio of [
			{ source },
			{ inputs: null },
			{ source: { ...source, kind: 'invalid' }, inputs: null },
			{ source, inputs: [leg] },
			{ source, inputs: [{ ...leg, source: { id: 'Second' } }] },
			{ source, inputs: [{ ...leg, source, tracks: ['1'] }] },
		]) {
			expect(schema.safeParse({ ...base, active_audio }).success).toBe(false);
		}
	});

	test(`${name} preserves legacy omission and both automatic wait transitions`, () => {
		expect(schema.parse(base)).toStrictEqual(base);
		for (const automatic_start_pending of [true, false]) {
			const message = { ...base, automatic_start_pending };
			expect(schema.parse(message)).toStrictEqual(message);
		}
	});

	test(`${name} rejects non-boolean automatic wait claims`, () => {
		for (const automatic_start_pending of ['false', 1, null, { pending: true }]) {
			expect(schema.safeParse({ ...base, automatic_start_pending }).success).toBe(false);
		}
	});
}

test('status preserves the local Live Wi-Fi proof policy with or without row proof', () => {
	const link = {
		conn_id: '0',
		link_id: 'radio',
		iface: 'wlan0',
		rtt_ms: 20,
		nak_count: 0,
		weight_percent: 100,
		stale: false,
	};
	for (const linkTelemetry of [
		{ links: [link] },
		{ lastReadMs: 31415, wifi_proof_required: true, links: [link] },
		{
			lastReadMs: 31415,
			wifi_proof_required: true,
			links: [{ ...link, wifi_incarnation: 'radio-a' }],
		},
		{ links: [{ ...link, verified_kind: 'ethernet', summary_kind: 'ethernet' }] },
	] satisfies LinkTelemetryMessage[]) {
		expect(statusResponseSchema.parse({ linkTelemetry }).linkTelemetry).toEqual(linkTelemetry);
	}
	expect(
		statusResponseSchema.safeParse({
			linkTelemetry: {
				wifi_proof_required: true,
				links: [{ ...link, wifi_incarnation: 'raw:inode' }],
			},
		}).success,
	).toBe(false);
});

describe('activeEncodeSchema (Todo 19 — realized runtime encode)', () => {
	test('route_reason is optional and survives status response parsing', () => {
		const encode = { codec: 'h265', resolution: '1920x1080', framerate: 30 };
		expect(activeEncodeSchema.parse(encode)).not.toHaveProperty('route_reason');
		expect(
			statusResponseSchema.parse({
				active_encode: { ...encode, route_reason: 'adaptive-active' },
			}).active_encode,
		).toMatchObject({ route_reason: 'adaptive-active' });
		expect(activeEncodeSchema.safeParse({ ...encode, route_reason: 5 }).success).toBe(false);
	});

	test('parses a full active_encode payload', () => {
		const parsed = activeEncodeSchema.parse({
			codec: 'h265',
			resolution: '1920x1080',
			framerate: 30,
			active_input: 'cam-0',
			decoder: 'nvv4l2decoder',
		});
		expect(parsed).toEqual({
			codec: 'h265',
			resolution: '1920x1080',
			framerate: 30,
			active_input: 'cam-0',
			decoder: 'nvv4l2decoder',
		});
	});

	test('active_input and decoder are optional', () => {
		const parsed = activeEncodeSchema.parse({
			codec: 'h264',
			resolution: '852x480',
			framerate: 60,
		});
		expect(parsed.active_input).toBeUndefined();
		expect(parsed.decoder).toBeUndefined();
	});

	test('rejects a payload missing a required field', () => {
		expect(activeEncodeSchema.safeParse({ codec: 'h264', framerate: 30 }).success).toBe(false);
	});

	test('input_codec is additive-optional (T1)', () => {
		expect(
			activeEncodeSchema.parse({ codec: 'h265', resolution: '1920x1080', framerate: 30 })
				.input_codec,
		).toBeUndefined();
		const parsed = activeEncodeSchema.parse({
			codec: 'h265',
			resolution: '1920x1080',
			framerate: 30,
			input_codec: 'h264',
		});
		expect(parsed.input_codec).toBe('h264');
	});

	test('statusResponseSchema parses active_encode with input_codec (T1 acceptance)', () => {
		const parsed = statusResponseSchema.parse({
			active_encode: { codec: 'h265', resolution: '1920x1080', framerate: 30, input_codec: 'h264' },
		});
		expect(parsed.active_encode?.input_codec).toBe('h264');
	});
});

describe('resolved_asrc Auto-resolution fields (T1 — additive)', () => {
	const baseMessage = {
		is_streaming: false,
		available_updates: null,
		updating: false,
		ssh: { user: 'user', user_pass: false, active: false, enabled: false },
		wifi: {},
		asrcs: ['Auto', 'USB audio', 'No audio', 'Pipeline default'],
		modems: {},
	};

	test('statusMessageSchema parses WITHOUT the resolved_asrc fields (legacy)', () => {
		const parsed = statusMessageSchema.parse(baseMessage);
		expect(parsed.resolved_asrc).toBeUndefined();
		expect(parsed.resolved_asrc_reason).toBeUndefined();
		expect(parsed.pending_audio_follow_asrc).toBeUndefined();
	});

	test('statusMessageSchema parses WITH resolved_asrc + reason + pending follow', () => {
		const parsed = statusMessageSchema.parse({
			...baseMessage,
			resolved_asrc: 'HDMI audio',
			resolved_asrc_reason: 'hdmi',
			pending_audio_follow_asrc: 'USB audio',
		});
		expect(parsed.resolved_asrc).toBe('HDMI audio');
		expect(parsed.resolved_asrc_reason).toBe('hdmi');
		expect(parsed.pending_audio_follow_asrc).toBe('USB audio');
	});

	test('resolved_asrc + pending_audio_follow_asrc are nullable (embedded / no-follow)', () => {
		const parsed = statusMessageSchema.parse({
			...baseMessage,
			resolved_asrc: null,
			resolved_asrc_reason: 'embedded',
			pending_audio_follow_asrc: null,
		});
		expect(parsed.resolved_asrc).toBeNull();
		expect(parsed.resolved_asrc_reason).toBe('embedded');
		expect(parsed.pending_audio_follow_asrc).toBeNull();
	});

	test('statusResponseSchema carries the fields additively (absent + present)', () => {
		expect(statusResponseSchema.parse({ is_streaming: true }).resolved_asrc).toBeUndefined();
		const parsed = statusResponseSchema.parse({
			is_streaming: true,
			resolved_asrc: 'USB audio',
			resolved_asrc_reason: 'usb-same-device',
			pending_audio_follow_asrc: null,
		});
		expect(parsed.resolved_asrc).toBe('USB audio');
		expect(parsed.resolved_asrc_reason).toBe('usb-same-device');
	});

	test('accepts every reason enum literal exactly (T4/T5/T6/T7 contract)', () => {
		for (const reason of [
			'embedded',
			'hdmi',
			'camlink',
			'usb-same-device',
			'ambiguous-same-device-audio',
			'no-same-device-audio',
			'no-capture-audio',
			'pipeline-default',
		] as const) {
			expect(
				statusResponseSchema.parse({ is_streaming: true, resolved_asrc_reason: reason })
					.resolved_asrc_reason,
			).toBe(reason);
		}
	});

	test('rejects a resolved_asrc_reason outside the enum', () => {
		expect(
			statusResponseSchema.safeParse({ is_streaming: true, resolved_asrc_reason: 'bogus' }).success,
		).toBe(false);
	});
});

describe('statusResponseSchema — active_encode field (additive)', () => {
	test('parses with active_encode absent (legacy engine)', () => {
		const parsed = statusResponseSchema.parse({ is_streaming: true });
		expect(parsed.active_encode).toBeUndefined();
	});

	test('parses with active_encode present', () => {
		const parsed = statusResponseSchema.parse({
			is_streaming: true,
			active_encode: { codec: 'h265', resolution: '3840x2160', framerate: 30 },
		});
		expect(parsed.active_encode?.codec).toBe('h265');
	});

	test('active_encode is nullable (same pattern as buffering)', () => {
		const parsed = statusResponseSchema.parse({
			is_streaming: true,
			active_encode: null,
		});
		expect(parsed.active_encode).toBeNull();
	});
});

describe('networkIngestSchema (Task 16 — network-ingest gateway status)', () => {
	test('round-trips both protocols active with LAN urls', () => {
		const parsed = networkIngestSchema.parse({
			rtmp: { service_active: true, url: 'rtmp://192.168.1.100:1935/publish/live' },
			srt: { service_active: true, url: 'srt://192.168.1.100:4001' },
		});
		expect(parsed).toEqual({
			rtmp: { service_active: true, url: 'rtmp://192.168.1.100:1935/publish/live' },
			srt: { service_active: true, url: 'srt://192.168.1.100:4001' },
		});
	});

	test('a protocol excluded by board caps is null', () => {
		const parsed = networkIngestSchema.parse({
			rtmp: { service_active: false, url: 'rtmp://192.168.1.100:1935/publish/live' },
			srt: null,
		});
		expect(parsed.srt).toBeNull();
		expect(parsed.rtmp?.service_active).toBe(false);
	});

	test('rejects a protocol entry missing service_active', () => {
		expect(
			networkIngestSchema.safeParse({
				rtmp: { url: 'rtmp://192.168.1.100:1935/publish/live' },
				srt: null,
			}).success,
		).toBe(false);
	});

	test('srt carries the additive gateway topology marker (mediamtx | srt-live-transmit)', () => {
		const parsed = networkIngestSchema.parse({
			rtmp: { service_active: true, url: 'rtmp://192.168.1.100:1935/publish/live' },
			srt: {
				service_active: true,
				url: 'srt://192.168.1.100:4001',
				gateway: 'mediamtx',
			},
		});
		expect(parsed.srt?.gateway).toBe('mediamtx');
		expect(parsed.rtmp?.gateway).toBeUndefined();
	});

	test('rejects an unknown gateway topology value', () => {
		expect(
			networkIngestSchema.safeParse({
				rtmp: null,
				srt: {
					service_active: true,
					url: 'srt://192.168.1.100:4001',
					gateway: 'not-a-topology',
				},
			}).success,
		).toBe(false);
	});
});

describe('audio_sources field (Task 4 — typed audio sources beside legacy asrcs)', () => {
	const baseStatus = {
		is_streaming: false,
		available_updates: null,
		updating: false,
		ssh: { user: 'user', user_pass: false, active: false, enabled: false },
		wifi: {},
		asrcs: ['USB audio', 'No audio', 'Pipeline default'],
		modems: {},
	};

	test('statusMessageSchema parses WITHOUT audio_sources (legacy — asrcs only)', () => {
		const parsed = statusMessageSchema.parse(baseStatus);
		expect(parsed.audio_sources).toBeUndefined();
		expect(parsed.asrcs).toEqual(['USB audio', 'No audio', 'Pipeline default']);
	});

	test('statusMessageSchema parses WITH audio_sources beside asrcs', () => {
		const parsed = statusMessageSchema.parse({
			...baseStatus,
			audio_sources: [
				{ id: 'USB audio', kind: 'device' },
				{ id: 'No audio', kind: 'none', labelKey: 'audio.sources.noAudio' },
				{
					id: 'Pipeline default',
					kind: 'pipeline_default',
					labelKey: 'audio.sources.pipelineDefault',
				},
			],
		});
		expect(parsed.audio_sources).toHaveLength(3);
		expect(parsed.audio_sources?.[0]).toEqual({ id: 'USB audio', kind: 'device' });
		expect(parsed.audio_sources?.[1]?.kind).toBe('none');
	});

	test('statusResponseSchema carries audio_sources additively (absent + present)', () => {
		expect(statusResponseSchema.parse({ is_streaming: true }).audio_sources).toBeUndefined();
		const parsed = statusResponseSchema.parse({
			is_streaming: true,
			audio_sources: [{ id: 'USB audio', kind: 'device' }],
		});
		expect(parsed.audio_sources?.[0]?.id).toBe('USB audio');
	});

	test('rejects an audio source missing kind', () => {
		expect(
			statusResponseSchema.safeParse({
				is_streaming: true,
				audio_sources: [{ id: 'USB audio' }],
			}).success,
		).toBe(false);
	});
});

describe('statusResponseSchema — network_ingest field (additive)', () => {
	test('parses with network_ingest absent (older backend)', () => {
		const parsed = statusResponseSchema.parse({ is_streaming: true });
		expect(parsed.network_ingest).toBeUndefined();
	});

	test('parses with network_ingest present', () => {
		const parsed = statusResponseSchema.parse({
			is_streaming: true,
			network_ingest: {
				rtmp: { service_active: true, url: 'rtmp://192.168.1.100:1935/publish/live' },
				srt: null,
			},
		});
		expect(parsed.network_ingest?.rtmp?.url).toBe('rtmp://192.168.1.100:1935/publish/live');
		expect(parsed.network_ingest?.srt).toBeNull();
	});

	test('network_ingest is nullable (same pattern as buffering/active_encode)', () => {
		const parsed = statusResponseSchema.parse({
			is_streaming: true,
			network_ingest: null,
		});
		expect(parsed.network_ingest).toBeNull();
	});
});
