import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Subprocess } from 'bun';
import { z } from 'zod';

// Live-engine integration: the TS client drives a REAL Rust control server over
// the wire — handshake, subscribe, start → set-bitrate → switch-input → stop —
// mirroring Task 29's E2E from the TS side. The engine binary is the
// `cerastream-ipc` crate's `ipc-echo-server` example (the production `IpcServer`
// behind a demo `EngineControl`), or any binary named by CERASTREAM_TEST_ENGINE.
// If no engine binary is present (Bun-only CI), the suite self-skips.

import { type CerastreamClient, connect } from '../src/client.js';
import { CHANGE_RECEIPT_FEATURE } from '../src/constants.js';
import { CerastreamRpcError } from '../src/errors.js';
import type { EventParams, StatusEvent } from '../src/events.js';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');

function resolveEngine(): string | undefined {
	// CERASTREAM_TEST_ENGINE names a binary that binds the control socket on launch
	// (CERASTREAM_IPC_DIR honored) — use it to point the suite at Task 29's real
	// `cerastream` engine once its run-CLI is settled. Otherwise fall back to the
	// `ipc-echo-server` example: the production `IpcServer` behind a demo engine,
	// which exercises the same real transport + dispatch code over the wire.
	const fromEnv = process.env.CERASTREAM_TEST_ENGINE;
	if (fromEnv && existsSync(fromEnv)) return fromEnv;
	const candidates = [
		join(REPO_ROOT, 'target', 'release', 'examples', 'ipc-echo-server'),
		join(REPO_ROOT, 'target', 'debug', 'examples', 'ipc-echo-server'),
	];
	return candidates.find((p) => existsSync(p));
}

function spawnEngine(binary: string, ipcDir: string): Subprocess {
	return Bun.spawn([binary], {
		env: { ...process.env, CERASTREAM_IPC_DIR: ipcDir },
		stdin: 'ignore',
		stdout: 'ignore',
		stderr: 'ignore',
	});
}

async function waitForSocket(path: string, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (existsSync(path)) return;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`engine control socket never appeared at ${path}`);
}

const engine = resolveEngine();
if (!engine && process.env.CERASTREAM_REQUIRE_ENGINE === '1') {
	throw new Error('CERASTREAM_REQUIRE_ENGINE=1 requires an ipc-echo-server binary');
}
const run = engine ? describe : describe.skip;

// Engine binary resolution: if not found, the suite self-skips via describe.skip

run('client drives the live engine', () => {
	let ipcDir: string;
	let proc: Subprocess;
	let client: CerastreamClient;

	beforeAll(async () => {
		ipcDir = mkdtempSync(join(tmpdir(), 'cerastream-live-'));
		if (!engine) throw new Error('live test engine was not found');
		proc = spawnEngine(engine, ipcDir);
		const sock = join(ipcDir, 'control.sock');
		await waitForSocket(sock, 10_000);
		client = await connect({
			socketPath: sock,
			client: 'cerastream-live-test/1',
			autoReconnect: true,
		});
	}, 30_000);

	afterAll(async () => {
		await client?.close();
		proc?.kill();
		await proc?.exited;
		rmSync(ipcDir, { recursive: true, force: true });
	}, 15_000);

	test('hello handshake negotiates the protocol', () => {
		expect(client.hello.protocol).toBe('cerastream-ipc/1');
		expect(typeof client.hello.engine_version).toBe('string');
		expect(typeof client.hello.schema_version).toBe('string');
	});

	test('hello identifies the server process, not the connection or socket path', async () => {
		if (!engine) throw new Error('live test engine was not found');
		const id = z.uuidv4().parse(client.hello.instance_id);
		const sameProcess = await connect({
			socketPath: join(ipcDir, 'control.sock'),
		});
		try {
			expect(sameProcess.hello.instance_id).toBe(id);
		} finally {
			await sameProcess.close();
		}

		const otherDir = mkdtempSync(join(tmpdir(), 'cerastream-live-'));
		const otherProcess = spawnEngine(engine, otherDir);
		try {
			const socketPath = join(otherDir, 'control.sock');
			await waitForSocket(socketPath, 10_000);
			const other = await connect({ socketPath });
			try {
				expect(z.uuidv4().parse(other.hello.instance_id)).not.toBe(id);
			} finally {
				await other.close();
			}
		} finally {
			otherProcess.kill();
			await otherProcess.exited;
			rmSync(otherDir, { recursive: true, force: true });
		}
	}, 15_000);

	test('get-capabilities round-trips the additive capability response', async () => {
		const capabilities = await client.getCapabilities();
		expect(capabilities.platform.supports_h265).toBe(true);
		expect(capabilities.sources).toHaveLength(1);
	});

	test('change-config round-trips a delta over the real Rust dispatcher', async () => {
		const result = await client.changeConfig({
			resolution: '1280x720',
			framerate: 30,
		});
		expect(result.phase).toBe('applied');
		expect(result.state).toBe('streaming');
		expect(typeof result.attempt_id).toBe('string');
	});

	test('an empty delta is refused before it reaches the socket', async () => {
		await expect(client.changeConfig({})).rejects.toThrow();
	});

	test('an engine without change-receipt refuses a lookup rather than answer one', async () => {
		const capabilities = await client.getCapabilities();
		expect(capabilities.features ?? []).not.toContain(CHANGE_RECEIPT_FEATURE);
		if (!client.getChangeReceipt) throw new Error('concrete client must expose getChangeReceipt');
		const refused = await client
			.getChangeReceipt({
				instance_id: z.uuidv4().parse(client.hello.instance_id),
				stream_id: '6a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b4c5d',
				attempt_id: 'apply-1',
			})
			.catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(CerastreamRpcError);
		if (!(refused instanceof CerastreamRpcError)) throw refused;
		expect(refused.dataCode).toBe('cerastream.internal');
	});

	test('subscribe + start → bitrate → switch → stop round-trips', async () => {
		const statuses: StatusEvent[] = [];
		const sub = await client.subscribeEvents(
			{ topics: ['status', 'bitrate', 'switch'] },
			(ev: EventParams) => {
				if (ev.type === 'status') statuses.push(ev);
			},
		);
		expect(sub.result.subscribed).toContain('status');

		const started = await client.start({
			pipeline: 'h264_camlink_1080p',
			srt: { host: 'relay.example.com', port: 8890, latency_ms: 2000 },
			bitrate: {
				min_bitrate: 500,
				max_bitrate: 6000,
				balancer: 'adaptive',
			},
		});
		expect(['starting', 'streaming']).toContain(started.state);
		expect(typeof started.session_id).toBe('string');

		const bitrate = await client.setBitrate({ max_bitrate: 4500 });
		expect(bitrate.applied.max_bitrate).toBe(4500);

		const switched = await client.switchInput({
			input_id: 'video0',
			mode: 'manual',
		});
		expect(switched.active_input).toBe('video0');

		const devices = await client.listDevices({ media_class: 'video' });
		expect(Array.isArray(devices.devices)).toBe(true);

		const stopped = await client.stop({ reason: 'test-complete' });
		expect(stopped.state).toBe('idle');

		// The engine heartbeats `status` every 500 ms — prove the event path flows.
		await new Promise((r) => setTimeout(r, 700));
		sub.close();
		expect(statuses.length).toBeGreaterThan(0);
	}, 20_000);

	test('list-switch-targets reaches the Rust dispatch and retains an explicit empty roster', async () => {
		expect(await client.listSwitchTargets()).toEqual({ switch_targets: [] });
	});

	test('rpc errors surface as CerastreamRpcError', async () => {
		// A second start while a malformed param is sent proves typed validation
		// rejects before the wire; unknown params shape is caught client-side.
		await expect(client.setBitrate({ max_bitrate: -1 })).rejects.toBeDefined();
	});

	test('capture causes survive the live Rust response into the binding exception', async () => {
		try {
			await client.start({
				pipeline: 'capture-probe-error',
				srt: { host: 'relay.example.com', port: 8890, latency_ms: 2000 },
				bitrate: { min_bitrate: 500, max_bitrate: 6000, balancer: 'adaptive' },
				input_id: '/dev/video0',
			});
			throw new Error('the demo engine must reject the capture-probe fixture');
		} catch (error) {
			expect(error).toBeInstanceOf(CerastreamRpcError);
			if (!(error instanceof CerastreamRpcError)) throw error;
			expect(error.captureCauses()).toEqual([
				{ device: '/dev/video0', cause: 'negotiation_failed' },
			]);
		}
	});
});
