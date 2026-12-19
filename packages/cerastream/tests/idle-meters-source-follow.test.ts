import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { connect } from '../src/client.js';
import { rpcRequestSchema } from '../src/envelope.js';
import { CerastreamRpcError } from '../src/errors.js';
import * as bindings from '../src/index.js';
import * as previous from './fixtures/prev-audio-schema.js';

const load = (file: string): unknown =>
	JSON.parse(readFileSync(new URL(`../fixtures/ipc/${file}`, import.meta.url), 'utf8'));
const eventParams = (file: string): unknown =>
	z.object({ params: z.unknown() }).parse(load(file)).params;

const NEW_AUDIO_LEVEL_FRAMES = ['event.audio-level-input-states.json'];
const NEW_SWITCH_PARAMS = [
	'switch-audio.rebind-silence-params.json',
	'switch-audio.rebind-device-params.json',
];
const NEW_SWITCH_RESULTS = [
	'switch-audio.rebind-silence-result.json',
	'switch-audio.rebind-device-result.json',
];

test('the previous bindings keep parsing every new audio-level and switch-audio frame', () => {
	for (const file of NEW_AUDIO_LEVEL_FRAMES) {
		const old = previous.audioLevelEventSchema.parse(eventParams(file));
		expect(old.inputs?.[0]?.input_id).toBe('source');
		expect(old).not.toHaveProperty('input_states');
		expect(
			bindings.audioLevelEventSchema.parse(eventParams(file)).input_states?.map((s) => s.state),
		).toEqual(['level', 'no_signal']);
	}
	for (const file of NEW_SWITCH_PARAMS) {
		const old = previous.switchAudioParamsSchema.parse(load(file));
		expect(old).not.toHaveProperty('input_id');
		expect(bindings.switchAudioParamsSchema.parse(load(file)).input_id).toBe('source');
	}
	for (const file of NEW_SWITCH_RESULTS) {
		const old = previous.switchAudioResultSchema.parse(load(file));
		expect(old.active_audio_input).toBe('source');
		expect(old).not.toHaveProperty('bound_device');
	}
});

test('the new schemas still accept every pre-change frame unchanged', () => {
	const level = eventParams('event.audio-level.json');
	expect(bindings.audioLevelEventSchema.parse(level)).toEqual(
		previous.audioLevelEventSchema.parse(level),
	);
	for (const file of ['switch-audio.params.json', 'switch-audio.result.json']) {
		const schema = file.endsWith('params.json')
			? bindings.switchAudioParamsSchema
			: bindings.switchAudioResultSchema;
		expect(schema.parse(load(file))).toEqual(load(file));
	}
	expect(bindings.startResultSchema.parse(load('start.result.json'))).toEqual(
		load('start.result.json'),
	);
});

test('an unknown meter state or audio launch keeps the event and reads as unknown', () => {
	const frame = {
		type: 'audio-level' as const,
		seq: 4,
		input_states: [{ input_id: 'source', state: 'humming' }],
	};
	expect(bindings.audioLevelEventSchema.parse(frame).input_states?.[0]?.state).toBe('humming');
	expect(bindings.isKnownMeterInputState('humming')).toBe(false);
	for (const state of bindings.METER_INPUT_STATES) {
		expect(bindings.isKnownMeterInputState(state)).toBe(true);
	}
	const status = bindings.statusEventSchema.parse({
		type: 'status',
		seq: 2,
		state: 'streaming',
		streaming: true,
		audio_launch: 'relay',
	});
	expect(status.audio_launch).toBe('relay');
	expect(bindings.isKnownAudioLaunch('relay')).toBe(false);
	expect([...bindings.AUDIO_LAUNCHES]).toEqual(['none', 'silence', 'single', 'mix']);
	expect([...bindings.METER_INPUT_STATES]).toEqual([
		'level',
		'quiet',
		'muted',
		'no_signal',
		'absent',
		'busy',
		'unsupported',
		'stale',
	]);
});

test('no_signal is a target state only; the legacy reason set is unchanged', () => {
	const legacyReason = {
		type: 'audio-level',
		seq: 1,
		unavailable: true,
		reason: 'no_signal',
	};
	expect(bindings.audioLevelEventSchema.safeParse(legacyReason).success).toBe(false);
	expect(previous.audioLevelEventSchema.safeParse(legacyReason).success).toBe(false);
});

test('set-meter-targets refuses a target without input_id or device and an unknown backend', () => {
	const schema = bindings.setMeterTargetsParamsSchema;
	for (const target of [
		{ device: 'hw:CARD=USB' },
		{ input_id: 'source' },
		{ input_id: 'source', device: 'hw:CARD=USB', backend: 'jack' },
	]) {
		expect(schema.safeParse({ targets: [target] }).success).toBe(false);
	}
	expect(schema.safeParse({}).success).toBe(false);
	const fixture = load('set-meter-targets.params.json');
	expect(schema.parse(fixture)).toEqual(fixture);
	// The target limit is dispatcher policy; the schema keeps only primitive bounds.
	const five = Array.from({ length: 5 }, (_, i) => ({
		input_id: `in${i}`,
		device: `hw:${i}`,
	}));
	expect(schema.parse({ targets: five }).targets).toHaveLength(5);
});

test('reserved input ids are exported at their wire values', () => {
	expect([
		bindings.AUDIO_SILENCE_INPUT_ID,
		bindings.AUDIO_SOURCE_INPUT_ID,
		bindings.AUDIO_SILENT_SOURCE_INPUT_ID,
	]).toEqual(['silence', 'source', 'silent-source']);
	const silent = bindings.audioInputConfigSchema.parse({
		input_id: 'silent-source',
		tracks: [1],
		silent: true,
	});
	expect(silent.silent).toBe(true);
	const source = bindings.audioInputConfigSchema.parse({
		input_id: 'source',
		tracks: [1],
		device: 'hw:CARD=USB',
	});
	expect(source.device).toBe('hw:CARD=USB');
});

test('the client sends meter targets, mix reads and leg re-binds verbatim and parses replies', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'cerastream-follow-'));
	const path = join(dir, 'control.sock');
	const received: { method: string; params: unknown }[] = [];
	let mixReads = 0;
	const server = Bun.listen<{ buffer: string }>({
		unix: path,
		socket: {
			open(socket) {
				socket.data = { buffer: '' };
			},
			data(socket, chunk) {
				socket.data.buffer += chunk.toString('utf8');
				let newline = socket.data.buffer.indexOf('\n');
				while (newline >= 0) {
					const line = socket.data.buffer.slice(0, newline);
					socket.data.buffer = socket.data.buffer.slice(newline + 1);
					const msg = rpcRequestSchema.parse(JSON.parse(line));
					let response: { result: unknown } | { error: unknown };
					if (msg.method === 'hello') {
						response = {
							result: {
								protocol: 'cerastream-ipc/1',
								schema_version: '0.27.0',
								engine_version: 'test',
							},
						};
					} else {
						received.push({ method: msg.method, params: msg.params });
						const params = z.record(z.string(), z.unknown()).parse(msg.params ?? {});
						switch (msg.method) {
							case 'set-meter-targets':
								response = { result: params };
								break;
							case 'switch-audio':
								response = {
									result: {
										active_audio_input: params.input_id,
										mode: 'manual',
										bound_device: params.audio_input_id,
									},
								};
								break;
							case 'get-audio-mix':
								mixReads += 1;
								response =
									mixReads === 1
										? { result: load('get-audio-mix.result.json') }
										: {
												error: {
													code: -32602,
													message: 'audio-mix-inactive: no audio mix is active',
													data: { code: 'cerastream.params.invalid' },
												},
											};
								break;
							default:
								response = {
									error: { code: -32601, message: 'unknown method' },
								};
						}
					}
					socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...response })}\n`);
					socket.flush();
					newline = socket.data.buffer.indexOf('\n');
				}
			},
		},
	});
	try {
		const client = await connect({
			socketPath: path,
			autoReconnect: false,
			requestTimeoutMs: 1000,
		});
		try {
			const targets = {
				targets: [
					{
						input_id: 'source',
						device: 'hw:CARD=HDMI',
						backend: 'alsa' as const,
					},
					{ input_id: 'hw:CARD=USB', device: 'hw:CARD=USB' },
				],
			};
			expect(await client.setMeterTargets(targets)).toEqual(targets);
			const silence = { audio_input_id: 'silence', input_id: 'source' };
			expect(await client.switchAudio(silence)).toEqual({
				active_audio_input: 'source',
				mode: 'manual',
				bound_device: 'silence',
			});
			const device = { audio_input_id: 'hw:CARD=USB', input_id: 'source' };
			expect((await client.switchAudio(device)).bound_device).toBe('hw:CARD=USB');
			expect(await client.getAudioMix()).toEqual(
				bindings.getAudioMixResultSchema.parse(load('get-audio-mix.result.json')),
			);
			const refusal: unknown = await client.getAudioMix().then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(refusal).toBeInstanceOf(CerastreamRpcError);
			expect(refusal).toMatchObject({
				code: -32602,
				dataCode: 'cerastream.params.invalid',
				message: 'audio-mix-inactive: no audio mix is active',
			});
			expect(received).toEqual([
				{ method: 'set-meter-targets', params: targets },
				{ method: 'switch-audio', params: silence },
				{ method: 'switch-audio', params: device },
				{ method: 'get-audio-mix', params: {} },
				{ method: 'get-audio-mix', params: {} },
			]);
		} finally {
			await client.close();
		}
	} finally {
		server.stop(true);
		rmSync(dir, { recursive: true, force: true });
	}
});
