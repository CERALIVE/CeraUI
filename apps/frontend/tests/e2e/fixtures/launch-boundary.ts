// Loaded only by the disposable Bun worker, after main has finished booting.
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { getConfig } from '../../../../backend/src/modules/config.js';
import { readEvents } from '../../../../backend/src/modules/events/store.js';
import { getIdentity } from '../../../../backend/src/modules/identity/index.js';
import { setup } from '../../../../backend/src/modules/setup.js';
import { setMutationBlocks } from '../../../../backend/src/modules/streaming/lifecycle-admission.js';
import { automaticStartPending } from '../../../../backend/src/modules/streaming/operator-stop-intent.js';
import { otaStreamingMarkerPath } from '../../../../backend/src/modules/streaming/ota-streaming-marker.js';
import {
	beginRecoveryBarrier,
	completeRecoveryBarrier,
	isRecoveryPending,
	setRecoveryRetryOwner,
} from '../../../../backend/src/modules/streaming/recovery-barrier.js';
import { genSrtlaIpList } from '../../../../backend/src/modules/streaming/srtla.js';
import { bindLaunchProof } from '../../../../backend/src/modules/streaming/stream-launch-guard.js';
import { LaunchProof } from '../../../../backend/src/modules/streaming/stream-launch-proof.js';
import {
	getStreamSessionSnapshot,
	streamLiveness,
} from '../../../../backend/src/modules/streaming/stream-session-orchestrator.js';
import { autoStartStream } from '../../../../backend/src/modules/streaming/streamloop/autostart.js';
import { srtlaSendExec } from '../../../../backend/src/modules/streaming/streamloop/exec-paths.js';
import type { StreamingProcess } from '../../../../backend/src/modules/streaming/streamloop/process-runner.js';
import { setStartStreamDepsForTest } from '../../../../backend/src/modules/streaming/streamloop/start-stream.js';
import { launchPeer } from './launch-peer.js';

export type BoundaryCommand = 'read' | 'block' | 'wait' | 'lose-prepare' | 'clear';
export type BoundaryState = ReturnType<typeof snapshot>;

const effects: string[] = [];
let livePolls = 0;
let settled = false;
let failed = false;
let proof: LaunchProof | undefined;

function snapshot() {
	if (failed) throw new Error('automatic start rejected');
	return {
		...getStreamSessionSnapshot(),
		liveness: streamLiveness(),
		automatic: automaticStartPending(),
		recovery: isRecoveryPending(),
		settled,
		effects,
		livePolls,
		marker: existsSync(otaStreamingMarkerPath()),
		held: proof?.held,
		stage: proof?.evidence?.engine?.stage,
		disposition: proof?.evidence?.state,
		events: readEvents()
			.map((event) => event.code)
			.filter((code) => code.startsWith('stream_')),
	};
}

function arm(losePrepare: boolean) {
	if (proof || isRecoveryPending() || !getConfig().autostart || !genSrtlaIpList().length)
		throw new Error('automatic start requires an eligible, connected worker');
	const boot = crypto.randomUUID();
	proof = new LaunchProof({
		boot: () => boot,
		namespace: () => 'pid:[1]/time:[1]',
		process: (pid) => ({ pid, parent: process.pid, birth: '1' }),
	});
	proof.restore(() => true);
	if (proof.held) throw new Error('unexpected prior launch');
	bindLaunchProof(proof);
	// Hold the real barrier until the parent explicitly releases it. Do not
	// let the background modem journal verification race the operator.
	setRecoveryRetryOwner({ schedule: () => undefined, cancel: () => undefined });
	beginRecoveryBarrier();
	const peer = launchPeer(effects, losePrepare, () => {
		livePolls++;
	});
	process.once('exit', () => peer.stop(true));
	const exit = Promise.withResolvers<number>();
	setStartStreamDepsForTest({
		spawnStreamingLoop: () => {
			effects.push('sender');
			// No child is registered with the process runner. The proof only
			// observes pid and exited; a real signal must never be possible.
			const proc = { pid: 42, exited: exit.promise } as StreamingProcess['proc'];
			return { proc, spawnfile: srtlaSendExec, exitListeners: [] };
		},
		stopProcessAndWait: async () => {
			effects.push('retire');
			exit.resolve(0);
			await exit.promise;
		},
		startLinkTelemetry: () => undefined,
		stopLinkTelemetry: () => undefined,
	});
	// Pending status clears synchronously on Stop. Observe completion separately:
	// a lost wakeup would otherwise look exactly like a cancelled automatic start.
	void autoStartStream().then(
		() => {
			settled = true;
		},
		() => {
			failed = true;
		},
	);
}

function control(command: unknown) {
	switch (command) {
		case 'read':
			break;
		case 'block':
			setMutationBlocks([
				{ stableKey: 'usb:e2e', blocksStreaming: true, refusal: 'mutation_blocked' },
			]);
			break;
		case 'wait':
		case 'lose-prepare':
			arm(command === 'lose-prepare');
			break;
		case 'clear':
			if (!proof || !isRecoveryPending() || !completeRecoveryBarrier())
				throw new Error('no single held recovery to clear');
			break;
		default:
			throw new Error('invalid launch control');
	}
	return snapshot();
}

export function installLaunchBoundary() {
	if (
		process.env.NODE_ENV !== 'development' ||
		process.env.MOCK_SCENARIO !== 'multi-modem-wifi' ||
		process.env.CERALIVE_DEVICE_TYPE !== 'emulated' ||
		process.env.CERALIVE_RUN_DIR !== process.cwd() ||
		getConfig().remote_key !== undefined ||
		getIdentity().paired ||
		otaStreamingMarkerPath() !== resolve('streaming') ||
		setup.cerastream_socket !== '/proc/self/cwd/engine.sock' ||
		srtlaSendExec !== resolve('inert-sender') ||
		(statSync(srtlaSendExec).mode & 0o111) !== 0
	)
		throw new Error('launch boundary requires an isolated mock worker');
	process.on('message', (message: unknown) => {
		if (
			!message ||
			typeof message !== 'object' ||
			!('type' in message) ||
			message.type !== 'launch-boundary' ||
			!('id' in message) ||
			typeof message.id !== 'number' ||
			!Number.isSafeInteger(message.id) ||
			!('command' in message)
		)
			return;
		const { type, id } = message;
		try {
			process.send?.({ type, id, ...control(message.command) });
		} catch (error) {
			process.send?.({ type, id, error: String(error) });
		}
	});
}
