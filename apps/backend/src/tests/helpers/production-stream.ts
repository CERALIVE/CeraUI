import { jest, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connect,
	type GetCapabilitiesResult,
	SCHEMA_VERSION,
} from "@ceraui/cerastream";
import type { RuntimeConfig } from "../../helpers/config-schemas.ts";
import {
	getConfig,
	getConfigFilePath,
	saveConfig,
	setConfigFilePath,
} from "../../modules/config.ts";
import { setup } from "../../modules/setup.ts";
import {
	defaultArmedStreamMarkerDeps,
	pinLaunchedAudio,
} from "../../modules/streaming/armed-stream-marker.ts";
import { clearCapabilitiesCache } from "../../modules/streaming/capabilities.ts";
import { CerastreamBackend } from "../../modules/streaming/cerastream-backend.ts";
import * as runtime from "../../modules/streaming/engine-runtime-state.ts";
import { initPipelines } from "../../modules/streaming/pipelines.ts";
import * as srtla from "../../modules/streaming/srtla.ts";
import { bindLaunchProof } from "../../modules/streaming/stream-launch-guard.ts";
import { LaunchProof } from "../../modules/streaming/stream-launch-proof.ts";
import { armStreamRestoration } from "../../modules/streaming/stream-restoration.ts";
import {
	noteStreamSessionConfigChangePhase,
	noteStreamSessionEngineStatus,
	reconcileStreamSession,
} from "../../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../../modules/streaming/stream-session-production.ts";
import { updateStatus } from "../../modules/streaming/streaming.ts";
import * as registry from "../../modules/streaming/streaming-engine.ts";
import * as senders from "../../modules/streaming/streamloop/process-runner.ts";
import * as preparation from "../../modules/streaming/streamloop/srtla-ip-preparation.ts";
import { setStartStreamDepsForTest } from "../../modules/streaming/streamloop/start-stream.ts";
import * as notifications from "../../modules/ui/notifications.ts";
import { authorityEnginePeer, vacantFacts } from "./authority-engine-peer.ts";

/** A collaborator whose effect no test here looks at. */
const ignored = () => undefined;

const BASE_CONFIG = {
	pipeline: "test",
	asrc: "No audio",
	delay: 0,
	max_br: 8000,
	srt_latency: 2000,
	bitrate_overlay: false,
	relay_protocol: "srtla",
	srtla_addr: "127.0.0.1",
	srtla_port: 5000,
	srt_streamid: "production-stream",
	resolution: "1080p",
} as const satisfies Partial<RuntimeConfig>;

/**
 * The launch record a device keeps, which locks Start until a failed one is proven to be
 * gone, and senders that run until they are stopped.
 */
function recordLaunches() {
	const boot = crypto.randomUUID();
	const running: senders.StreamingProcess[] = [];
	let pid = 100;
	const proof = new LaunchProof({
		boot: () => boot,
		namespace: () => "pid:[1]/time:[2]",
		process: (asked) =>
			running.some(({ proc }) => proc.pid === asked)
				? { pid: asked, parent: process.pid, birth: String(asked) }
				: undefined,
	});
	proof.restore(() => true);
	spyOn(senders, "getStreamingProcesses").mockReturnValue(running);
	const stop = async (sender: senders.StreamingProcess) => {
		const at = running.indexOf(sender);
		if (at >= 0) running.splice(at, 1);
		(sender.proc.exited as unknown as { end: () => void }).end();
	};
	spyOn(senders, "stopProcessAndWait").mockImplementation(stop);
	return {
		unbind: bindLaunchProof(proof),
		stop,
		spawn: () => {
			const { promise, resolve } = Promise.withResolvers<number>();
			const sender = {
				proc: {
					pid: ++pid,
					exited: Object.assign(promise, { end: () => resolve(0) }),
				},
				spawnfile: "srtla_send",
				exitListeners: [],
			} as unknown as senders.StreamingProcess;
			running.push(sender);
			return sender;
		},
	};
}

/**
 * The production Start, autostart, restoration, profile switch and live Apply
 * against an engine on a real socket, so what each of them sends is read from the
 * wire. Only what a test host has no part of is replaced: the sender process, the
 * uplinks and the update gate. The saved config, the stream marker and the
 * in-flight change are real files in a directory of the test's own.
 */
export async function productionStream(options: {
	readonly name: string;
	/** What the capability cache was last told. */
	readonly caps: GetCapabilitiesResult;
	/** What the engine itself answers; `devices` and `schema` as for the peer. */
	readonly peer: Parameters<typeof authorityEnginePeer>[0];
	readonly config?: Partial<RuntimeConfig>;
	readonly onChangePhase?: (phase: string) => void;
	readonly useDefaultBridge?: boolean;
	/** Keep the launch record of a device, see `recordLaunches`. */
	readonly recorded?: boolean;
}) {
	const env = { ...process.env };
	delete process.env.MOCK_MODE;
	process.env.NODE_ENV = "test";
	const directory = await mkdtemp(join(tmpdir(), `${options.name}-`));
	const previousDirectory = process.cwd();
	process.chdir(directory);
	process.env.CERALIVE_STREAMING_MARKER = join(directory, "streaming");
	const previousPath = getConfigFilePath();
	const previousConfig = structuredClone(getConfig());
	const previousIps = setup.ips_file;
	const previousSocket = setup.cerastream_socket;
	setup.ips_file = join(directory, "ips");
	await Bun.write(setup.ips_file, "192.0.2.2\n");
	setConfigFilePath(join(directory, "config.json"));
	for (const key of Object.keys(getConfig()))
		Reflect.deleteProperty(getConfig(), key);
	Object.assign(getConfig(), BASE_CONFIG, options.config);
	saveConfig();
	updateStatus(false);
	clearCapabilitiesCache();
	await initPipelines({
		fetchEngineCapabilities: async () => ({
			caps: options.caps,
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
	});

	const peer = await authorityEnginePeer(options.peer);
	setup.cerastream_socket = peer.path;

	/** Every notice, in order, and the translation key each name was last raised with. */
	const notices: [name: string, key: string | undefined][] = [];
	const raised = new Map<string, string | undefined>();
	const raise = (name: string, key: string | undefined) => {
		notices.push([name, key]);
		raised.set(name, key);
	};
	const backend = new CerastreamBackend({
		connect: (connection) => connect({ ...connection, socketPath: peer.path }),
		connectOptions: { autoReconnect: false },
		getConfig,
		saveConfig,
		configPath: join(directory, "engine.json"),
		getActiveInput: () => undefined,
		isEmbeddedAudioActive: () => false,
		onEngineStatus: noteStreamSessionEngineStatus,
		onConfigChangePhase: (event) => {
			noteStreamSessionConfigChangePhase(event);
			options.onChangePhase?.(event.phase);
		},
		...(!options.useDefaultBridge && {
			bridge: {
				notify: (...args: unknown[]) =>
					raise(String(args[0]), args[7] as string | undefined),
				notificationExists: (name: string) => raised.has(name),
				removeNotification: (name: string) => raised.delete(name),
				broadcastStatus: ignored,
				broadcastBuffering: ignored,
			},
		}),
		logger: { debug: ignored, info: ignored, warn: ignored, error: ignored },
	});
	spyOn(registry, "getStreamingBackend").mockImplementation(() => backend);
	spyOn(runtime, "queryEngineRuntimeStreaming").mockImplementation(() =>
		backend.reconcileRuntimeState(),
	);
	const record = options.recorded ? recordLaunches() : undefined;
	setStartStreamDepsForTest({
		getStreamingBackend: () => backend,
		spawnStreamingLoop:
			record?.spawn ??
			(() =>
				({
					proc: { exited: Promise.resolve(0) },
					spawnfile: "srtla_send",
					exitListeners: [],
				}) as unknown as senders.StreamingProcess),
		startLinkTelemetry: ignored,
		stopLinkTelemetry: ignored,
		stopProcessAndWait: record?.stop ?? (async () => undefined),
	});
	spyOn(streamSessionProductionDeps, "admitUpdate").mockImplementation(
		async () => ({ allowed: true }),
	);
	spyOn(streamSessionProductionDeps, "queryRuntime").mockImplementation(() =>
		backend.reconcileRuntimeState(),
	);
	spyOn(streamSessionProductionDeps, "onStreamCommitted").mockImplementation(
		ignored,
	);
	spyOn(streamSessionProductionDeps, "onStreamArmed").mockImplementation(() => {
		armStreamRestoration();
	});
	spyOn(srtla, "resolveSrtla").mockImplementation(async (addr) => addr);
	spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.2"]);
	spyOn(preparation, "prepareSrtlaIpAddresses").mockImplementation(
		async () => ({
			ok: true as const,
			generation: 1,
			changed: true,
			sidecarPath: join(directory, "ips.bindmap.json"),
		}),
	);
	spyOn(notifications, "notificationBroadcast").mockImplementation(
		(...args: Parameters<typeof notifications.notificationBroadcast>) =>
			raise(args[0], args[7]),
	);
	// The marker itself is the real file, in this test's own directory.
	spyOn(defaultArmedStreamMarkerDeps, "readBootId").mockReturnValue("boot");

	return {
		peer,
		backend,
		raised,
		notices,
		/** Once the test has stopped its stream. Fails if the session is not idle then. */
		async close(): Promise<void> {
			peer.setFacts(vacantFacts);
			const state = await reconcileStreamSession();
			await backend.settle();
			record?.unbind();
			jest.restoreAllMocks();
			setStartStreamDepsForTest(null);
			pinLaunchedAudio(undefined);
			clearCapabilitiesCache();
			for (const key of Object.keys(getConfig()))
				Reflect.deleteProperty(getConfig(), key);
			Object.assign(getConfig(), previousConfig);
			setConfigFilePath(previousPath);
			setup.ips_file = previousIps;
			setup.cerastream_socket = previousSocket;
			process.chdir(previousDirectory);
			for (const key of [
				"NODE_ENV",
				"MOCK_MODE",
				"CERALIVE_STREAMING_MARKER",
			]) {
				if (env[key] === undefined) delete process.env[key];
				else process.env[key] = env[key];
			}
			await rm(directory, { recursive: true, force: true });
			if (state !== "idle") throw new Error(`the test left a stream ${state}`);
		},
	};
}
