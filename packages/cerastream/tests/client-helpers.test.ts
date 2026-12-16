import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Behavior guard for the Task 31 helpers (replaces the Task 17 stub-honesty
// guard, whose entire premise — every function throws NotImplementedError — was
// removed when the transport landed). NotImplementedError stays exported (frozen
// surface) but no longer guards any path here.

import { connect } from '../src/client.js';
import {
	migrateCerastreamConfig,
	readCerastreamConfig,
	serializeCerastreamConfig,
	writeCerastreamConfig,
} from '../src/config.js';
import {
	CERASTREAM_BIN,
	CONTROL_SOCKET_NAME,
	DEFAULT_IPC_DIR,
	PREVIEW_SOCKET_NAME,
} from '../src/constants.js';
import { CerastreamConnectionError, NotImplementedError } from '../src/errors.js';
import {
	controlSocketPath,
	getCerastreamExec,
	previewSocketPath,
	resolveIpcDir,
} from '../src/paths.js';

const tmp = mkdtempSync(join(tmpdir(), 'cerastream-helpers-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('path helpers resolve the IPC dir (override → env → default)', () => {
	test('explicit override wins', () => {
		expect(resolveIpcDir('/custom/dir')).toBe('/custom/dir');
		expect(controlSocketPath('/custom/dir')).toBe(`/custom/dir/${CONTROL_SOCKET_NAME}`);
		expect(previewSocketPath('/custom/dir')).toBe(`/custom/dir/${PREVIEW_SOCKET_NAME}`);
	});

	test('env override is honored, default otherwise', () => {
		const prev = process.env.CERASTREAM_IPC_DIR;
		process.env.CERASTREAM_IPC_DIR = '/run/from-env';
		expect(resolveIpcDir()).toBe('/run/from-env');
		delete process.env.CERASTREAM_IPC_DIR;
		expect(resolveIpcDir()).toBe(DEFAULT_IPC_DIR);
		expect(controlSocketPath()).toBe(`${DEFAULT_IPC_DIR}/${CONTROL_SOCKET_NAME}`);
		if (prev !== undefined) process.env.CERASTREAM_IPC_DIR = prev;
	});

	test('getCerastreamExec falls back to the bare binary name', () => {
		expect(getCerastreamExec('/definitely/not/here')).toBe(
			`/definitely/not/here/${CERASTREAM_BIN}`,
		);
		expect(typeof getCerastreamExec()).toBe('string');
	});
});

describe('config write/read/migrate round-trip', () => {
	const valid = {
		pipeline: 'h264_camlink_1080p',
		srt: { host: 'relay.example.com', port: 8890, latency_ms: 2000 },
		bitrate: { min_bitrate: 500, max_bitrate: 6000 },
	};

	test('serialize applies defaults and is valid JSON', () => {
		const json = serializeCerastreamConfig(valid);
		const back = JSON.parse(json);
		expect(back.bitrate.balancer).toBe('adaptive');
		expect(back.srt.port).toBe(8890);
	});

	test('write then read returns the same validated config', () => {
		const path = join(tmp, 'config.json');
		writeCerastreamConfig(valid, path);
		const onDisk = readFileSync(path, 'utf8');
		expect(onDisk.endsWith('\n')).toBe(true);
		const read = readCerastreamConfig(path);
		expect(read.pipeline).toBe('h264_camlink_1080p');
		expect(read.bitrate.balancer).toBe('adaptive');
	});

	test('migrate fills omitted bitrate/srt/balancer defaults', () => {
		const migrated = migrateCerastreamConfig({
			pipeline: 'h264_camlink_1080p',
			srt: { host: 'relay.example.com', port: 8890 },
		});
		expect(migrated.bitrate.min_bitrate).toBe(300);
		expect(migrated.bitrate.max_bitrate).toBe(6000);
		expect(migrated.bitrate.balancer).toBe('adaptive');
		expect(migrated.srt.latency_ms).toBe(2000);
	});

	test('migrate rejects an irrecoverable object', () => {
		expect(() => migrateCerastreamConfig({ pipeline: 'x' })).toThrow();
		expect(() => migrateCerastreamConfig(null)).toThrow(TypeError);
	});
});

describe('connect fails loud when the engine is unreachable', () => {
	test('rejects with CerastreamConnectionError, not NotImplementedError', async () => {
		const missing = join(tmp, 'nonexistent.sock');
		let caught: unknown;
		try {
			await connect({ socketPath: missing });
		} catch (e) {
			caught = e;
		}
		expect(caught).toBeInstanceOf(CerastreamConnectionError);
		expect(caught).not.toBeInstanceOf(NotImplementedError);
	});
});
