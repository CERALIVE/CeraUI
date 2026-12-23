import fs from "node:fs";
import { call } from "@orpc/server";
import { getConfig, loadConfig } from "../../modules/config.ts";
import { STREAMING_DISPATCH } from "../../modules/remote-control/streaming-command-dispatch.ts";
import { getActiveEncodeStatus } from "../../modules/streaming/active-encode-status.ts";
import {
	ARMED_STREAM_MARKER_FILE,
	noteStreamStopped,
	pinLaunchedAudio,
	pinnedLaunchedAudio,
	RESTORATION_UNKNOWN_DEADLINE_MS,
	readArmedStreamMarker,
} from "../../modules/streaming/armed-stream-marker.ts";
import { cerastreamBackend as engine } from "../../modules/streaming/cerastream-backend.ts";
import {
	changeEngineRuntimeConfig,
	createApplyNowGate,
	setApplyNowGateForTest,
} from "../../modules/streaming/config-change-bridge.ts";
import { recoverConfigChangeReceipt } from "../../modules/streaming/config-change-receipt.ts";
import {
	buildEngineEncodeSnapshot,
	runInflightConfigChangeReconciliation,
} from "../../modules/streaming/config-change-reconcile-wiring.ts";
import {
	INFLIGHT_MARKER_FILE,
	readInflightMarker,
} from "../../modules/streaming/config-change-staging.ts";
import {
	clearOtaStreamingMarker,
	setOtaStreamingMarker,
} from "../../modules/streaming/ota-streaming-marker.ts";
import { buildSources } from "../../modules/streaming/sources.ts";
import { acceptStartAudio } from "../../modules/streaming/start-audio.ts";
import { beginSenderLaunch } from "../../modules/streaming/stream-launch-ownership.ts";
import { LaunchProof } from "../../modules/streaming/stream-launch-proof.ts";
import {
	setStreamStopRestartRequired,
	streamStopRestartStatus,
	updateStreamLifecycleState,
} from "../../modules/streaming/stream-lifecycle-status.ts";
import {
	armStreamRestoration,
	runStreamRestoration,
} from "../../modules/streaming/stream-restoration.ts";
import { createStreamSessionOrchestrator } from "../../modules/streaming/stream-session-orchestrator.ts";
import {
	getIsStreaming,
	updateStatus,
} from "../../modules/streaming/streaming.ts";
import { getPersistentNotifications } from "../../modules/ui/notifications.ts";
import {
	setConfigProcedure,
	setStreamingProcedureDepsForTest,
	switchInputProcedure,
} from "../../rpc/procedures/streaming.procedure.ts";
import type { AppWebSocket, RPCContext } from "../../rpc/types.ts";
import { osmo } from "../helpers/dual-mode-camera.ts";

await loadConfig();
const noop = () => undefined;
const mode = process.argv[2];
const failedProbe = mode === "picture" && process.argv[3] === "failed-probe";
let proof: LaunchProof | undefined;
let passiveReleases = 0;
let releaseFlight: Promise<void> | undefined;
let sweeps = 0;
let publishedIdle = false;
const observations: string[] = [];
let authorityReachable = true;
const session = createStreamSessionOrchestrator({
	createAttemptId: () => crypto.randomUUID(),
	initialLiveness: () => "idle",
	setStreamingStatus: (streaming) => {
		if (mode !== "lost-outcome") return;
		if (!streaming) publishedIdle = true;
		updateStatus(streaming);
	},
	setLifecycleState: (state) => {
		if (state === "idle" && getIsStreaming()) publishedIdle = true;
		updateStreamLifecycleState(state, true);
	},
	markStreamingForOta: setOtaStreamingMarker,
	unmarkStreamingForOta: clearOtaStreamingMarker,
	streamAuthority: () => authorityReachable && engine.authorityPeer(),
	stopTarget: () => engine.stopTarget(),
	senderSession: () => engine.senderSession(),
	launchProof: () => proof,
	setStopRestartRequired: setStreamStopRestartRequired,
	stopRuntime: (_generation, _confirm, request = {}) => {
		if (request.observeOnly) passiveReleases++;
		const flight =
			engine.settleStop(request, async () => {
				sweeps++;
			}) ?? Promise.resolve();
		if (mode === "lost-outcome") releaseFlight = flight;
		return flight;
	},
	queryRuntime: async () => {
		const state = await engine.reconcileRuntimeState();
		if (failedProbe) observations.push(state);
		if (mode === "engine-outage") authorityReachable = state !== "unknown";
		return state;
	},
	changeRuntimeConfig: changeEngineRuntimeConfig,
	onStreamStopped: noteStreamStopped,
});
setApplyNowGateForTest(
	createApplyNowGate(session, () => engine.refreshCapabilities()),
);

const ws = {
	send: noop,
	data: { isAuthenticated: true, lastActive: Date.now() },
} as unknown as AppWebSocket;
const context: RPCContext = {
	ws,
	isAuthenticated: () => true,
	authenticate: noop,
	deauthenticate: noop,
	markActive: noop,
	getLastActive: () => 0,
	setSenderId: noop,
	getSenderId: () => undefined,
	clearSenderId: noop,
};
const save = (apply_now: boolean, resolution: "720p" | "1080p" | "2160p") =>
	call(setConfigProcedure, { resolution, apply_now }, { context });
const start = (origin: "ui" | "restoration", config = getConfig()) =>
	session.start({
		origin,
		launch: () => {
			// A manual Start after handback has a launch proof and needs a sender.
			beginSenderLaunch()?.observe({
				pid: 123,
				exited: Promise.withResolvers<number>().promise,
			});
			return engine.start(config, {
				pipeline: config.pipeline ?? "test",
				host: "127.0.0.1",
				port: 9000,
				streamid: "test",
			});
		},
	});
const peer = process.send?.bind(process);
if (peer === undefined) throw new Error("child needs an IPC parent");

/** Two routable cameras: an Apply picks video1, a live switch then picks video2. */
function seedTwoCameras(): void {
	const second = osmo("video2");
	const devices = [
		osmo("video1"),
		{
			...second,
			stable_id: "usb:second-camera",
			...(process.argv[2] === "composition-only"
				? {
						modes: second.modes?.filter(
							(mode) => mode.pipeline_kind === "uvc_h264",
						),
					}
				: {}),
		},
	];
	setStreamingProcedureDepsForTest({
		getSourcesMessage: () => ({
			hardware: "n100",
			sources: buildSources({
				sources: [
					{
						id: "libuvch264",
						supports_audio: false,
						supports_resolution_override: true,
						supports_framerate_override: true,
						default_resolution: "1080p",
						default_framerate: 30,
					},
					{
						id: "usb_mjpeg",
						supports_audio: false,
						supports_resolution_override: true,
						supports_framerate_override: true,
						default_resolution: "1080p",
						default_framerate: 30,
					},
				],
				devices,
				networkIngest: { rtmp: null, srt: null },
				lastSeenDevices: [],
				selectedSource: getConfig().source,
				selectedSourceStableId: getConfig().source_stable_id,
			}),
		}),
	});
}

if (mode === "reopen-live") {
	await session.reconcile();
	const verdict = await runInflightConfigChangeReconciliation({
		snapshot: () =>
			buildEngineEncodeSnapshot({
				lifecycle: () => session.snapshot().state,
				activeEncode: getActiveEncodeStatus,
				liveness: () => ({ framesEmitted: 120, pipelinePlaying: true }),
			}),
	});
	peer({
		verdict,
		state: session.snapshot().state,
		notifications: getPersistentNotifications(true).show,
	});
} else if (mode === "camera-reopen") {
	seedTwoCameras();
	await session.reconcile();
	updateStatus(true);
	// As the reconnect wiring does: read the marker, then look its receipt up.
	const marker = readInflightMarker();
	if (marker?.receipt === undefined)
		throw new Error("fixture expected a receipt");
	const fenced = await call(
		switchInputProcedure,
		{ input_id: "video2" },
		{ context },
	);
	const verdict = await recoverConfigChangeReceipt(marker, marker.receipt.key);
	const switched = await call(
		switchInputProcedure,
		{ input_id: "video2" },
		{ context },
	);
	peer({
		fenced,
		switched,
		verdict,
	});
} else if (mode === "composition-only") {
	seedTwoCameras();
	peer(await call(setConfigProcedure, { composition: null }, { context }));
} else if (mode === "switch-first") {
	seedTwoCameras();
	if ((await start("ui")).result !== "started")
		throw new Error("fixture failed to start");
	armStreamRestoration();
	updateStatus(true);
	const proceed = new Promise((resolve) => process.once("message", resolve));
	const switched = call(
		switchInputProcedure,
		{ input_id: "video2" },
		{ context },
	);
	await proceed;
	const dispatch = STREAMING_DISPATCH["streaming.setConfig"];
	if (dispatch === undefined)
		throw new Error("fixture expected remote setConfig");
	const remote = await dispatch(
		{
			v: 1,
			kind: "command",
			cid: "held-switch-remote-apply",
			type: "streaming.setConfig",
			payload: { source: "video1", resolution: "720p", apply_now: true },
		},
		context,
	);
	const layout = await call(
		setConfigProcedure,
		{ composition: null },
		{ context },
	);
	peer({ remote, layout });
	await Bun.write("switch.json", JSON.stringify(await switched));
	process.exit(0);
} else if (mode === "camera") {
	seedTwoCameras();
	if ((await start("ui")).result !== "started")
		throw new Error("fixture failed to start");
	armStreamRestoration();
	updateStatus(true);
	const apply = call(
		setConfigProcedure,
		{
			source: "video1",
			resolution: process.argv[3] === "distinct" ? "1080p" : "720p",
			...(process.argv[3] === "distinct" ? { input_mode: "mjpeg" } : {}),
			apply_now: true,
		},
		{ context },
	);
	await new Promise((resolve) => process.once("message", resolve));
	if (process.argv[3] === "hold") {
		peer({ held: true });
		await new Promise(() => undefined);
	}
	if (process.argv[3] === "ordered") await apply;
	const switched = await call(
		switchInputProcedure,
		{ input_id: "video2" },
		{ context },
	);
	if (process.argv[3] === "distinct") {
		peer({ switched });
		await apply;
		const later = await call(
			switchInputProcedure,
			{ input_id: "video2" },
			{ context },
		);
		await Bun.write("switch.json", JSON.stringify(later));
		process.exit(0);
	}
	if (process.argv[3] === "live" || process.argv[3] === "ordered") {
		peer({ switched });
		await Bun.write("apply.json", JSON.stringify(await apply));
		process.exit(0);
	}
	const restart = session.stopForProfileRestart();
	if (restart === undefined || restart === "unconfirmed")
		throw new Error("fixture expected a Stop for the live profile");
	peer({ switched, result: await restart.stopped });
} else if (mode === "engine-outage") {
	if ((await start("ui")).result !== "started")
		throw new Error("fixture failed to start");
	armStreamRestoration();
	const apply = await save(true, "720p");
	await session.retireLostSession();
	const wake = Promise.withResolvers<void>();
	const firstWait = Promise.withResolvers<void>();
	const restore = runStreamRestoration({
		runtimeState: async () => {
			const state = await session.reconcile();
			return state === "idle" || state === "streaming" ? state : "unknown";
		},
		lifecycleState: () => session.snapshot().state,
		wait: () => {
			firstWait.resolve();
			return wake.promise;
		},
		launch: async (_initial, current, eligible) => {
			const latest = eligible();
			if (!current() || latest === undefined)
				return { ok: false, reason: "start_cancelled" };
			const result = await start("restoration", {
				...getConfig(),
				...latest,
				audio_inputs: latest.audio_inputs ?? undefined,
			});
			return result.result === "started"
				? { ok: true }
				: { ok: false, reason: "start_cancelled" };
		},
	});
	await Promise.race([firstWait.promise, restore]);
	const restart = new Promise<string>((resolve) =>
		process.once("message", resolve),
	);
	peer({
		apply,
		down: await engine.reconcileRuntimeState(),
		unresolved: readInflightMarker()?.receipt !== undefined,
	});
	if ((await restart) === "stop") {
		// Record the Stop intent while the producer still cannot be dialed.
		const stopping = session.stopForCaller("operator").flight;
		await new Promise((resolve) => {
			process.once("message", resolve);
			peer({ stopped: true });
		});
		void stopping;
	}
	await session.reconcileLostSession(() => true);
	await session.reconcile();
	// Exercise the heal path clearing the fence independently of the waiting restore.
	const verdict = await runInflightConfigChangeReconciliation();
	wake.resolve();
	await Bun.write(
		"outage.json",
		JSON.stringify({
			restore: await restore,
			verdict,
			state: session.snapshot().state,
		}),
	);
	process.exit(0);
} else if (mode === "manual-first") {
	peer({
		manual: await start("ui"),
		notifications: getPersistentNotifications(true).show,
	});
} else if (mode === "reopen") {
	const unlinkOnReopen = process.argv[3] === "unlink-unrecoverable";
	if (unlinkOnReopen) {
		const unlink = fs.unlinkSync;
		fs.unlinkSync = (path) => {
			if (path === INFLIGHT_MARKER_FILE)
				throw Object.assign(new Error("fixture: marker unlink failed"), {
					code: "EIO",
				});
			return unlink(path);
		};
	}
	await session.reconcile();
	const recovery = runInflightConfigChangeReconciliation({
		snapshot: () =>
			session.snapshot().state === "idle" ? { streaming: false } : undefined,
	});
	let restorationWaited = false;
	let restorationNow = Date.now();
	const restore = await runStreamRestoration({
		...(process.argv[3] === "try-save"
			? {
					unknownDeadlineMs: 0,
					now: () => restorationNow,
					wait: async () => {
						restorationWaited = true;
						// Let an unexpected wait reach the deadline without a real timer.
						restorationNow += RESTORATION_UNKNOWN_DEADLINE_MS;
					},
				}
			: {}),
		runtimeState: () => engine.reconcileRuntimeState(),
		lifecycleState: () => session.snapshot().state,
		launch: async (_initial, _current, eligible) => {
			const latest = eligible();
			if (latest === undefined) return { ok: false, reason: "start_cancelled" };
			const result = await start("restoration", {
				...getConfig(),
				...latest,
				source: latest.source,
				source_stable_id: latest.source_stable_id,
				selected_video_input: latest.selected_video_input,
				input_mode: latest.input_mode,
				audio_inputs: latest.audio_inputs ?? undefined,
			});
			return result.result === "started"
				? { ok: true }
				: { ok: false, reason: "start_cancelled" };
		},
	});
	const verdict = await recovery;
	const state = session.snapshot().state;
	const retryAdviceBefore = getPersistentNotifications(true).show;
	const saveResult =
		process.argv[3] === "try-save"
			? await save(false, "1080p")
			: process.argv[3] === "unrelated-save"
				? await call(setConfigProcedure, { srt_latency: 3000 }, { context })
				: undefined;
	const layoutResult =
		process.argv[3] === "try-save"
			? await call(setConfigProcedure, { composition: null }, { context })
			: undefined;
	const manual =
		process.argv[3] === "manual" ||
		unlinkOnReopen ||
		process.argv[3] === "try-save" ||
		process.argv[3] === "apply-again"
			? await start("ui")
			: undefined;
	const appliedAgain =
		process.argv[3] === "apply-again" ? await save(true, "720p") : undefined;
	peer({
		restore,
		restorationWaited,
		verdict,
		state,
		manual,
		saveResult,
		layoutResult,
		retryAdviceBefore,
		appliedAgain,
		notifications: getPersistentNotifications(true).show,
	});
} else {
	if (mode === "lost-outcome") {
		const { resolution, framerate } = getConfig();
		pinLaunchedAudio({ ...acceptStartAudio().config, resolution, framerate });
	}
	if ((await start("ui")).result !== "started")
		throw new Error("fixture failed to start");
	armStreamRestoration();
	if (mode === "socket-open") {
		const resume = new Promise<void>((resolve) => {
			process.once("message", () => resolve());
		});
		peer({ nextStart: await save(false, "2160p") });
		await resume;
	}
	if (mode === "pre-send" || mode === "handoff") {
		const rename = fs.renameSync;
		fs.renameSync = (from, to) => {
			// Stop at the handoff rename, not when the first prepared marker appears.
			if (
				mode === "pre-send" &&
				to === INFLIGHT_MARKER_FILE &&
				readInflightMarker()?.receipt?.prepared === true
			)
				process.kill(process.pid, "SIGKILL");
			rename(from, to);
			if (mode === "handoff" && to === INFLIGHT_MARKER_FILE) {
				const receipt = readInflightMarker()?.receipt;
				if (receipt !== undefined && receipt.prepared !== true)
					process.kill(process.pid, "SIGKILL");
			}
		};
	}
	if (mode === "unlink-legacy" || mode === "unlink-receipt") {
		const unlink = fs.unlinkSync;
		fs.unlinkSync = (path) => {
			if (path === INFLIGHT_MARKER_FILE) {
				fs.unlinkSync = unlink;
				throw Object.assign(new Error("fixture: marker unlink failed"), {
					code: "EIO",
				});
			}
			return unlink(path);
		};
	}
	if (mode === "missing-key") engine.changeReceiptKey = () => undefined;
	if (failedProbe || mode === "lost-outcome") {
		// A protected launch requires fresh evidence, not Start's cached status.
		const boot = crypto.randomUUID();
		proof = new LaunchProof({
			boot: () => boot,
			namespace: () => "pid:[1]/time:[2]",
			process: () => ({ pid: 123, parent: process.pid, birth: "4" }),
		});
		proof.restore(() => true);
		proof.requireVacancy();
	}
	if (mode === "picture") {
		const armed = JSON.parse(fs.readFileSync(ARMED_STREAM_MARKER_FILE, "utf8"));
		armed.config.locked_size = "1280x720";
		fs.writeFileSync(ARMED_STREAM_MARKER_FILE, JSON.stringify(armed));
	}
	const apply = save(
		true,
		mode === "socket-open" || mode === "picture" ? "1080p" : "720p",
	);
	if (mode === "lost-outcome") {
		const interrupted =
			process.argv[3] === "interrupt"
				? new Promise((resolve) => {
						process.once("message", () =>
							resolve(session.stopForCaller("operator").flight),
						);
					})
				: undefined;
		const saved = await apply;
		const status = () => ({
			state: session.snapshot().state,
			isStreaming: getIsStreaming(),
			publishedIdle,
			sender: engine.senderSession(),
			launch: pinnedLaunchedAudio()?.engineAttemptId,
			armed: readArmedStreamMarker()?.engineAttemptId,
			protected: proof?.held,
			restartRequired: streamStopRestartStatus().stop_restart_required,
			passiveReleases,
			sweeps,
		});
		// Only a release case can wait for an end. A still-live peer may never idle.
		const settleRelease = async () => {
			if (releaseFlight && process.argv[3] === "release") {
				await Promise.allSettled([releaseFlight]);
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
		};
		await settleRelease();
		process.on("message", async (command) => {
			if (command === "stop") {
				const stop = await session.stopForCaller("operator").flight;
				peer({ ...status(), stop });
				return;
			}
			if (command === "start") {
				const manual = await start("ui");
				peer({ ...status(), manual });
				return;
			}
			if (command === "refresh") await session.reconcile();
			else await session.reconcileLostSession(() => true);
			await settleRelease();
			const recovered = status();
			const next =
				command === "edit"
					? await call(
							setConfigProcedure,
							{ framerate: 25, apply_now: true },
							{ context },
						)
					: undefined;
			peer({ ...recovered, next });
		});
		peer({
			saved,
			...(interrupted && { stop: await interrupted }),
			...status(),
			notifications: getPersistentNotifications(true).show,
		});
	} else if (failedProbe) {
		const saved = await apply;
		const afterReceipt = session.snapshot().state;
		await session.reconcileLostSession(() => true);
		const recovered = session.snapshot().state;
		const next = await call(
			setConfigProcedure,
			{ framerate: 25, apply_now: true },
			{ context },
		);
		peer({
			saved,
			afterReceipt,
			recovered,
			observations,
			passiveReleases,
			next,
		});
	} else if (mode === "refused" || mode === "unlink-legacy") {
		const saved = await apply.catch((error: unknown) => {
			if (!(error instanceof Error)) throw error;
			return { error: error.message };
		});
		await session.stopForCaller("operator").flight;
		peer({ saved, manual: await start("ui") });
	} else if (
		mode === "picture" ||
		mode === "missing-key" ||
		mode === "legacy" ||
		mode === "capacity" ||
		mode === "unlink-receipt"
	) {
		const saved = await apply;
		peer({
			saved,
			...(mode === "capacity" || mode === "picture"
				? { state: session.snapshot().state }
				: {}),
		});
	} else {
		process.once("message", async () => {
			if (mode === "operator" || mode === "operator-result") {
				const result = await session.stopForCaller("operator").flight;
				if (mode === "operator-result") peer({ result, saved: await apply });
				else peer({ result, state: session.snapshot().state });
				return;
			}
			const restart = session.stopForProfileRestart();
			if (restart === undefined || restart === "unconfirmed")
				throw new Error("fixture expected a Stop for the live profile");
			const result = await restart.stopped;
			peer({ result, state: session.snapshot().state });
		});
	}
}
