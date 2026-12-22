import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CerastreamConnectionError } from "@ceraui/cerastream";
import type WebSocket from "ws";
import {
	getConfig,
	getConfigFilePath,
	setConfigFilePath,
} from "../modules/config.ts";
import * as events from "../modules/events/emit.ts";
import {
	configureActiveProfileReporter,
	resetActiveProfileReporter,
} from "../modules/remote-control/active-profile-reporter.ts";
import { wireActiveProfileReporter } from "../modules/remote-control/active-profile-wiring.ts";
import {
	configureSetProfile,
	handleSetProfile,
	type ResolvedProfileConfig,
	resetSetProfile,
} from "../modules/remote-control/set-profile.ts";
import { wireSetProfile } from "../modules/remote-control/set-profile-wiring.ts";
import {
	defaultArmedStreamMarkerDeps,
	noteStreamStopped,
	type StreamStopCause,
} from "../modules/streaming/armed-stream-marker.ts";
import * as audio from "../modules/streaming/audio.ts";
import * as staging from "../modules/streaming/config-change-staging.ts";
import {
	resetLifecycleInterlock,
	tryAcquireLifecycle,
} from "../modules/streaming/lifecycle-admission.ts";
import * as pipelines from "../modules/streaming/pipelines.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import { acceptStartAudio } from "../modules/streaming/start-audio.ts";
import {
	StreamStartFailure,
	typedStartFailure,
} from "../modules/streaming/start-failure-taxonomy.ts";
import {
	assertStreamLaunchOwnership,
	recordAcceptedStreamProfile,
	withStreamLaunchOwnership,
} from "../modules/streaming/stream-launch-ownership.ts";
import {
	getStreamLifecycleState,
	seedStreamLifecycleState,
	updateStreamLifecycleState,
} from "../modules/streaming/stream-lifecycle-status.ts";
import { streamProfileOf } from "../modules/streaming/stream-profile.ts";
import { armStreamRestoration } from "../modules/streaming/stream-restoration.ts";
import * as owner from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import { reportStartTerminalFailure } from "../modules/streaming/stream-start-retry-reporting.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import { start as startSession } from "../modules/streaming/streamloop/session.ts";
import * as streamloop from "../modules/streaming/streamloop.ts";
import {
	isStreamReconciliationCompleted,
	setStreamReconciliationCompletedForTest,
} from "../modules/system/stream-reconciliation-latch.ts";
import * as notifications from "../modules/ui/notifications.ts";
import { idleProductionHarness } from "./helpers/stream-idle-production.ts";

afterEach(resetSetProfile);

const profile = {
	commandId: "11111111-1111-4111-8111-111111111112",
	config: {
		presetId: "balanced",
		latencyMs: 2000,
		fecEnabled: false,
		recoveryMode: "standard",
	},
};

test.each([
	["a profile arriving during operator Stop", "stop-first"],
	["an in-flight profile retry arriving after operator Stop", "retry"],
	["operator Stop during the profile's own reconfigure wait", "profile-first"],
] as const)("%s leaves the engine idle", async (_name, ordering) => {
	const directory = await mkdtemp(join(tmpdir(), "fix16-b2c-reconfigure-"));
	const previous = process.env.CERALIVE_STREAMING_MARKER;
	const sentinel = join(directory, "streaming");
	process.env.CERALIVE_STREAMING_MARKER = sentinel;
	const marker = {
		...defaultArmedStreamMarkerDeps,
		markerPath: join(directory, "armed.json"),
		readBootId: () => "11111111-1111-4111-8111-111111111111",
	};
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const timers = new Map<number, () => void>();
	let timerId = 0;
	const schedule = (callback: () => void) => {
		timers.set(++timerId, callback);
		return timerId;
	};
	const cancel = (timer: ReturnType<typeof setTimeout> | number) => {
		if (typeof timer === "number") timers.delete(timer);
	};
	const harness = idleProductionHarness(directory, {
		scheduleTimeout: schedule,
		cancelTimeout: cancel,
		scheduleLaunchDeadline: schedule,
		cancelLaunchDeadline: cancel,
		onStreamArmed: (current) => {
			if (current())
				armStreamRestoration({
					marker,
					captureConfig: () => ({ pipeline: "hdmi" }),
				});
		},
		onStreamStopped: (cause) => noteStreamStopped(cause, marker),
		stopRuntime: async (generation, confirmUnknown) => {
			entered.resolve();
			await release.promise;
			await streamSessionProductionDeps.stopRuntime(generation, confirmUnknown);
		},
	});
	let submissions = 0;
	const saved: ResolvedProfileConfig[] = [];
	const live = spyOn(streaming, "getIsStreaming").mockImplementation(
		() => harness.view().live,
	);
	const stop = spyOn(owner, "stopForProfileRestart").mockImplementation(
		harness.session.stopForProfileRestart,
	);
	const start = spyOn(owner, "startStreamSession").mockImplementation(() => {
		submissions++;
		return harness.start();
	});
	try {
		expect(await harness.start()).toMatchObject({ result: "started" });
		wireSetProfile();
		configureSetProfile({
			persist: (config) => saved.push(config),
		});
		const earlyStop =
			ordering === "stop-first" ? harness.session.stop("operator") : undefined;
		const earlyProfile =
			ordering === "stop-first" ? undefined : handleSetProfile(profile);
		await entered.promise;
		expect(harness.view()).toMatchObject({ live: true, state: "stopping" });
		const stopping = earlyStop ?? harness.session.stop("operator");
		const configuring = earlyProfile ?? handleSetProfile(profile);
		// Deliver the platform retry while the same cleanup is still held.
		const retry = ordering === "retry" ? handleSetProfile(profile) : undefined;
		release.resolve();
		const [stopped, ack, retryAck] = await Promise.all([
			stopping,
			configuring,
			retry,
		]);
		expect(stopped).toEqual({ result: "stopped" });
		// Saved, never live: the person's Stop leaves it for the next Start.
		expect(ack).toMatchObject({
			status: "unapplied",
			reason: "profile_saved_for_next_start",
			commandId: profile.commandId,
		});
		expect(submissions).toBe(0);
		expect(harness.view().launches).toBe(1);
		expect(saved).toEqual([
			{
				presetId: "balanced",
				latencyMs: 2000,
				fecEnabled: false,
				recoveryMode: "standard",
			},
		]);
		if (ordering === "retry") expect(retryAck).toEqual(ack);
		expect(harness.calls().filter((call) => call === "stop")).toEqual(["stop"]);
		expect(harness.engine.view().engine).toBe("idle");
		expect(existsSync(marker.markerPath)).toBe(false);
		expect(existsSync(sentinel)).toBe(false);
	} finally {
		release.resolve();
		start.mockRestore();
		stop.mockRestore();
		live.mockRestore();
		await harness.dispose();
		if (previous === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
		else process.env.CERALIVE_STREAMING_MARKER = previous;
		await rm(directory, { recursive: true, force: true });
	}
});

test("a profile cannot launch from a previous generation's settled Stop", async () => {
	const session = owner.createStreamSessionOrchestrator({
		createAttemptId: () => crypto.randomUUID(),
		setStreamingStatus: () => {},
		stopRuntime: async () => {},
		queryRuntime: async () => "idle",
	});
	const start = () => session.start({ origin: "ui", launch: async () => {} });
	expect(await start()).toMatchObject({ result: "started" });
	const restart = session.stopForProfileRestart();
	if (restart === "unconfirmed")
		throw new Error("Live stream has no restart handle");
	expect(await restart?.stopped).toEqual({ result: "stopped" });
	expect(restart?.current()).toBe(true);

	// A newer stream completed a full cycle without advancing the operator epoch.
	expect(await start()).toMatchObject({ result: "started" });
	expect(await session.stop("engine_loss")).toEqual({ result: "stopped" });
	expect(
		await session.start({
			origin: "set-profile",
			admissionCurrent: () => restart?.current() === true,
			launch: async () => {},
		}),
	).toMatchObject({ result: "cancelled" });
	expect(session.snapshot().state).toBe("idle");
});

const switchTo = (commandId: string, latencyMs: number) =>
	handleSetProfile({ commandId, config: { ...profile.config, latencyMs } });

const first = (named: Record<string, Promise<unknown>>) =>
	Promise.race(
		Object.entries(named).map(([name, promise]) => promise.then(() => name)),
	);

/** Every queued continuation has run: the work here awaits promises, never timers. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A real orchestrator and the real profile wiring; only the launch and the engine Stop are fakes. */
async function profileCut(
	options: {
		readonly stop?: "held" | "fails";
		readonly holdAdmission?: true;
		readonly holdRestartAdmission?: true;
		readonly holdRestartAfterDispatch?: true;
		/** What keeps the restart from starting. */
		readonly refuseRestart?: "modem" | "mutation" | "throws" | "launch";
	} = {},
) {
	const directory = await mkdtemp(join(tmpdir(), "profile-cut-"));
	const priorPath = getConfigFilePath();
	const prior = { ...getConfig() };
	const priorLifecycle = getStreamLifecycleState();
	setConfigFilePath(join(directory, "config.json"));
	getConfig().srt_latency = 3000;
	/** The saved latency each launch read when it began. */
	const launched: Array<number | undefined> = [];
	const stops: Array<StreamStopCause | undefined> = [];
	const stopped: StreamStopCause[] = [];
	const reports: unknown[] = [];
	const idleHooks: Array<() => void> = [];
	const launchEntered = Promise.withResolvers<void>();
	const admissionEntered = Promise.withResolvers<void>();
	const admission = Promise.withResolvers<void>();
	const restartAdmissionEntered = Promise.withResolvers<void>();
	const restartAdmission = Promise.withResolvers<void>();
	const restartDispatched = Promise.withResolvers<void>();
	const restartAccepted = Promise.withResolvers<void>();
	const stopEntered = Promise.withResolvers<void>();
	const stopReleased = Promise.withResolvers<void>();
	const cut = Promise.withResolvers<void>();
	let holdLaunch = options.holdAdmission !== true;
	let holdAdmission = options.holdAdmission === true;
	let live = false;
	let admissions = 0;
	let updateAdmissions = 0;
	let restarting = false;
	const session = owner.createStreamSessionOrchestrator({
		createAttemptId: () => crypto.randomUUID(),
		setStreamingStatus: (value) => {
			live = value;
		},
		getStreamingStatus: () => live,
		// The real lifecycle status: the active-profile report reads it.
		seedLifecycleState: seedStreamLifecycleState,
		setLifecycleState: (state, accepted) => {
			updateStreamLifecycleState(state, false, accepted);
			if (state === "idle") for (const hook of idleHooks) hook();
		},
		admitLifecycle: () => {
			// A modem re-enumeration takes the lease between the cut and its restart.
			if (options.refuseRestart === "modem" && ++admissions === 2)
				tryAcquireLifecycle("modem-transition");
			return tryAcquireLifecycle("streaming");
		},
		blockingMutation: () => {
			if (!restarting) return undefined;
			if (options.refuseRestart === "throws")
				throw new Error("modem probe crashed");
			return options.refuseRestart === "mutation"
				? { stableKey: "modem-a" }
				: undefined;
		},
		admitUpdate: async () => {
			if (++updateAdmissions === 2 && options.holdRestartAdmission) {
				restartAdmissionEntered.resolve();
				await restartAdmission.promise;
			}
			if (holdAdmission) {
				holdAdmission = false;
				admissionEntered.resolve();
				await admission.promise;
			}
			return { allowed: true };
		},
		onStreamStopped: (cause) => {
			stopped.push(cause);
		},
		stopRuntime: async (_generation, _confirmUnknown, request) => {
			stops.push(request?.facts?.cause);
			cut.resolve();
			stopEntered.resolve();
			if (options.stop === "held") await stopReleased.promise;
			if (options.stop === "fails") throw new Error("stop_timeout");
		},
		queryRuntime: async () => "idle",
		reportTerminalFailure: reportStartTerminalFailure,
	});
	const launch = async ({ attemptId }: { readonly attemptId: string }) => {
		launched.push(getConfig().srt_latency);
		if (holdLaunch) {
			holdLaunch = false;
			launchEntered.resolve();
			await cut.promise;
		}
		// As the real launch at each of its awaits: a cut launch goes no further.
		assertStreamLaunchOwnership();
		if (options.refuseRestart === "launch" && launched.length > 1)
			throw new StreamStartFailure(
				typedStartFailure(attemptId, "params", "start_invalid", "refused"),
			);
	};
	const spies = [
		spyOn(owner, "stopForProfileRestart").mockImplementation(
			session.stopForProfileRestart,
		),
		spyOn(owner, "startStreamSession").mockImplementation((request) => {
			// One Start can probe the modem repeatedly before it launches.
			restarting = request.origin === "set-profile";
			return session.start(request);
		}),
		// The restart's own launch runs; only the stream start beneath it is fake.
		spyOn(streamloop, "start").mockImplementation(
			async (_conn, _params, _generation, attemptId = "restart") => {
				const accepted = streamProfileOf(getConfig());
				await launch({ attemptId });
				if (options.holdRestartAfterDispatch) {
					restartDispatched.resolve();
					await restartAccepted.promise;
					assertStreamLaunchOwnership();
				}
				recordAcceptedStreamProfile(accepted);
				return { success: true };
			},
		),
	];
	wireSetProfile();
	wireActiveProfileReporter();
	configureActiveProfileReporter({
		broadcast: (_type, data) => {
			reports.push(data);
			return true;
		},
	});
	return {
		session,
		launched,
		stops,
		stopped,
		reports,
		launchEntered: launchEntered.promise,
		admissionEntered: admissionEntered.promise,
		restartAdmissionEntered: restartAdmissionEntered.promise,
		restartDispatched: restartDispatched.promise,
		stopEntered: stopEntered.promise,
		start: () => session.start({ origin: "ui", launch }),
		releaseAdmission: () => admission.resolve(),
		releaseRestartAdmission: () => restartAdmission.resolve(),
		acceptRestart: () => restartAccepted.resolve(),
		releaseStop: () => stopReleased.resolve(),
		/** Run synchronously at an Idle commit. */
		onIdle: (hook: () => void) => {
			idleHooks.push(hook);
		},
		dispose: async () => {
			cut.resolve();
			admission.resolve();
			restartAdmission.resolve();
			restartAccepted.resolve();
			stopReleased.resolve();
			for (const spy of spies) spy.mockRestore();
			resetActiveProfileReporter();
			resetLifecycleInterlock();
			seedStreamLifecycleState(priorLifecycle);
			setConfigFilePath(priorPath);
			for (const key of Object.keys(getConfig()))
				if (!(key in prior)) Reflect.deleteProperty(getConfig(), key);
			Object.assign(getConfig(), prior);
			await rm(directory, { recursive: true, force: true });
		},
	};
}

const savedReport = (latencyMs: number) => ({
	config: {
		presetId: "balanced",
		latencyMs,
		fecEnabled: false,
		recoveryMode: "standard",
	},
});

test.each([false, true])(
	"a newer switch shares an already admitted restart (operator Stop: %s)",
	async (operatorStop) => {
		const h = await profileCut({ holdRestartAdmission: true });
		try {
			const original = h.start();
			await h.launchEntered;
			const older = switchTo("profile-a", 2500);
			await h.restartAdmissionEntered;
			const newest = switchTo("profile-b", 2200);
			const pressed = operatorStop ? h.session.stop("operator") : undefined;
			h.releaseRestartAdmission();
			await original;
			expect(await older).toMatchObject({ reason: "profile_superseded" });
			if (operatorStop) {
				expect(await pressed).toEqual({ result: "stopped" });
				expect(await newest).toMatchObject({
					reason: "profile_saved_for_next_start",
				});
				expect(h.launched).toEqual([3000]);
			} else {
				expect(await newest).toMatchObject({
					status: "applied",
					effectiveLatencyMs: 2200,
				});
				expect(h.launched).toEqual([3000, 2200]);
			}
			expect(h.stopped.filter((cause) => cause === "reconfigure")).toEqual([
				"reconfigure",
			]);
		} finally {
			await h.dispose();
		}
	},
);

test("a dashboard switch before boot reconciliation saves without claiming idle", async () => {
	const h = await profileCut();
	const previouslyReconciled = isStreamReconciliationCompleted();
	setStreamReconciliationCompletedForTest(false);
	try {
		expect(
			await switchTo("profile-before-boot-observation", 2500),
		).toMatchObject({
			status: "unapplied",
			reason: "profile_restart_unconfirmed",
		});
		expect(h.stopped).toEqual([]);
		expect(h.launched).toEqual([]);
		expect(h.reports).toEqual([]);
		expect(getConfig().srt_latency).toBe(2500);
	} finally {
		setStreamReconciliationCompletedForTest(previouslyReconciled);
		await h.dispose();
	}
});

test("a switch after replacement dispatch saves the newest settings without cutting it again", async () => {
	const h = await profileCut({ holdRestartAfterDispatch: true });
	try {
		const original = h.start();
		await h.launchEntered;
		const older = switchTo("profile-a", 2500);
		await h.restartDispatched;
		const newest = switchTo("profile-b", 2200);
		h.acceptRestart();
		await original;
		expect(await older).toMatchObject({ reason: "profile_superseded" });
		expect(await newest).toMatchObject({
			reason: "profile_saved_for_next_start",
		});
		expect(h.stopped).toEqual(["reconfigure"]);
		expect(h.launched).toEqual([3000, 2500]);
		expect(h.reports).toEqual([savedReport(2500)]);
		expect(getConfig().srt_latency).toBe(2200);
	} finally {
		await h.dispose();
	}
});

test("the admitted profile restart sends the newest latency at the engine dispatch boundary", async () => {
	const directory = await mkdtemp(join(tmpdir(), "profile-dispatch-"));
	const sentinel = process.env.CERALIVE_STREAMING_MARKER;
	const saved = getConfig().srt_latency;
	process.env.CERALIVE_STREAMING_MARKER = join(directory, "streaming");
	const h = idleProductionHarness(directory);
	const subscription = Promise.withResolvers<void>();
	h.engine.holdSubscribe(subscription.promise);
	getConfig().srt_latency = 2500;
	try {
		const restarting = h.start("set-profile");
		await h.engine.firstSubscription;
		getConfig().srt_latency = 2200;
		subscription.resolve();
		expect(await restarting).toMatchObject({
			result: "started",
			acceptedProfile: { latencyMs: 2200 },
		});
		expect(h.engine.startRequests.map(({ srt }) => srt.latency_ms)).toEqual([
			2200,
		]);
		expect(h.calls()).not.toContain("stop");
	} finally {
		subscription.resolve();
		await h.session.stop("operator");
		await h.dispose();
		getConfig().srt_latency = saved;
		if (sentinel === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
		else process.env.CERALIVE_STREAMING_MARKER = sentinel;
		await rm(directory, { recursive: true, force: true });
	}
});

test("a late profile update cannot bypass validation of the engine Start request", async () => {
	const directory = await mkdtemp(join(tmpdir(), "profile-dispatch-invalid-"));
	const saved = getConfig().srt_latency;
	const h = idleProductionHarness(directory);
	const subscription = Promise.withResolvers<void>();
	h.engine.holdSubscribe(subscription.promise);
	getConfig().srt_latency = 2500;
	try {
		const restarting = h.start("set-profile");
		await h.engine.firstSubscription;
		getConfig().srt_latency = 10001;
		subscription.resolve();
		expect(await restarting).toMatchObject({ result: "failed" });
		expect(h.engine.startRequests).toEqual([]);
	} finally {
		subscription.resolve();
		await h.dispose();
		getConfig().srt_latency = saved;
		await rm(directory, { recursive: true, force: true });
	}
});

test.each([
	[
		"closed before request",
		new CerastreamConnectionError(
			"control connection is not open",
			undefined,
			"closed",
		),
	],
	[
		"closed before transport write",
		new CerastreamConnectionError(
			"failed to write request",
			new Error("LineSocket.send: socket is not open"),
			"lost",
		),
	],
] as const)(
	"a profile Start %s retries the newer profile without a phantom Stop",
	async (_ordering, rejection) => {
		const directory = await mkdtemp(join(tmpdir(), "profile-write-refused-"));
		const saved = getConfig().srt_latency;
		const h = idleProductionHarness(directory);
		getConfig().srt_latency = 2500;
		h.engine.rejectNextStartWrite(() => {
			getConfig().srt_latency = 2200;
			return rejection;
		});
		try {
			expect(await h.start("set-profile")).toMatchObject({
				result: "started",
				acceptedProfile: { latencyMs: 2200 },
			});
			expect(h.engine.startRequests.map(({ srt }) => srt.latency_ms)).toEqual([
				2200,
			]);
			expect(getConfig().srt_latency).toBe(2200);
			expect(h.calls()).not.toContain("stop");
		} finally {
			await h.session.stop("operator");
			await h.dispose();
			getConfig().srt_latency = saved;
			await rm(directory, { recursive: true, force: true });
		}
	},
	10_000,
);

test("retry preflight uses the first written latency without overwriting a later save", async () => {
	const h = await profileCut();
	Object.assign(getConfig(), {
		pipeline: "hdmi",
		delay: 0,
		max_br: 8000,
		srtla_addr: "192.0.2.2",
		srtla_port: 5000,
		srt_streamid: "host",
		srt_latency: 10001,
	});
	delete getConfig().relay_server;
	delete getConfig().relay_account;
	const spies = [
		spyOn(pipelines, "searchPipelines").mockReturnValue({
			source: "hdmi",
			name: "Host",
			hardware: "generic",
			description: "Host",
			supportsAudio: false,
			supportsResolutionOverride: false,
			supportsFramerateOverride: false,
			audio_kind: "none",
		}),
		spyOn(srtla, "resolveSrtla").mockImplementation(async (address) => address),
	];
	try {
		await withStreamLaunchOwnership(
			{
				attemptId: "retry",
				generation: 1,
				origin: "set-profile",
				cancelled: () => false,
				profileRestart: {
					firstWritten: { ...streamProfileOf(getConfig()), latencyMs: 2500 },
				},
			},
			async () => {
				const { snapshot } = await streaming.updateConfig({});
				expect(snapshot.srt_latency).toBe(2500);
			},
		);
		expect(getConfig().srt_latency).toBe(10001);
	} finally {
		for (const spy of spies) spy.mockRestore();
		await h.dispose();
	}
});

test("a lost profile Start reply cannot claim either profile or try another Start", async () => {
	const directory = await mkdtemp(join(tmpdir(), "profile-ambiguous-write-"));
	const saved = getConfig().srt_latency;
	const h = idleProductionHarness(directory);
	getConfig().srt_latency = 2500;
	h.engine.loseStartReply(
		new CerastreamConnectionError("control connection lost", undefined, "lost"),
	);
	try {
		const starting = h.start("set-profile");
		await h.engine.startDispatched;
		getConfig().srt_latency = 2200;
		const answer = await starting;
		expect(answer.result).toBe("failed");
		expect(answer).not.toHaveProperty("acceptedProfile");
		expect(h.engine.startRequests.map(({ srt }) => srt.latency_ms)).toEqual([
			2500,
		]);
		expect(h.calls()).toContain("stop");
		expect(getConfig().srt_latency).toBe(2200);
	} finally {
		await h.dispose();
		getConfig().srt_latency = saved;
		await rm(directory, { recursive: true, force: true });
	}
});

test("a profile switch during a slow Start cuts it: one reconfigure Stop, then one restart on the new profile", async () => {
	const h = await profileCut();
	try {
		const started = h.start();
		await h.launchEntered;
		const ack = await switchTo("profile-a", 2500);
		expect(h.stops).toEqual(["reconfigure"]);
		expect(await started).toMatchObject({
			result: "cancelled",
			stopCause: "reconfigure",
		});
		expect(ack).toMatchObject({ status: "applied", effectiveLatencyMs: 2500 });
		expect(h.launched).toEqual([3000, 2500]);
		expect(h.session.snapshot().state).toBe("streaming");
		// Reported once, by the restart that runs it.
		expect(h.reports).toEqual([savedReport(2500)]);
		// A replay joins its result: nothing saved, stopped or started again.
		expect(await switchTo("profile-a", 2500)).toEqual(ack);
		expect(h.launched).toEqual([3000, 2500]);
		expect(h.stops).toEqual(["reconfigure"]);
	} finally {
		await h.dispose();
	}
});

test("a switch while the Start waits for update admission retires that admission and its lease, then restarts once", async () => {
	const h = await profileCut({
		holdAdmission: true,
		holdRestartAdmission: true,
	});
	try {
		const started = h.start();
		expect(await first({ entry: h.admissionEntered, started })).toBe("entry");
		const ack = switchTo("profile-a", 2500);
		// The replacement acquires the lease before the old update check answers.
		expect(await first({ restart: h.restartAdmissionEntered, ack })).toBe(
			"restart",
		);
		expect(await started).toMatchObject({
			result: "cancelled",
			stopCause: "reconfigure",
		});
		expect(h.launched).toEqual([]);
		h.releaseRestartAdmission();
		expect(await ack).toMatchObject({
			status: "applied",
			effectiveLatencyMs: 2500,
		});
		expect(h.launched).toEqual([2500]);
		// The stale allow must neither resurrect the cut Start nor stop its replacement.
		h.releaseAdmission();
		await settle();
		expect(h.launched).toEqual([2500]);
		expect(h.stops).toEqual([]);
		expect(h.session.snapshot().state).toBe("streaming");
	} finally {
		await h.dispose();
	}
});

test("a person's Stop during the cut wins: the new profile waits for the next Start", async () => {
	const h = await profileCut({ stop: "held" });
	try {
		const started = h.start();
		await h.launchEntered;
		const ack = switchTo("profile-a", 2500);
		expect(await first({ stop: h.stopEntered, ack })).toBe("stop");
		const press = h.session.stop("operator");
		h.releaseStop();
		expect(await press).toEqual({ result: "stopped" });
		expect(await started).toMatchObject({
			result: "cancelled",
			stopCause: "operator",
		});
		expect(await ack).toMatchObject({
			status: "unapplied",
			reason: "profile_saved_for_next_start",
		});
		expect(h.launched).toEqual([3000]);
		expect(getConfig().srt_latency).toBe(2500);
		expect(h.session.snapshot().state).toBe("idle");
		// Never reported as the running profile: nothing runs it.
		expect(h.reports).toEqual([]);
	} finally {
		await h.dispose();
	}
});

test("a switch while a person's Stop cuts a slow Start joins that Stop and waits for the next Start", async () => {
	const h = await profileCut({ stop: "held" });
	try {
		const started = h.start();
		await h.launchEntered;
		const press = h.session.stop("operator");
		await h.stopEntered;
		const ack = switchTo("profile-a", 2500);
		h.releaseStop();
		expect(await press).toEqual({ result: "stopped" });
		expect(await ack).toMatchObject({
			status: "unapplied",
			reason: "profile_saved_for_next_start",
		});
		expect(await started).toMatchObject({
			result: "cancelled",
			stopCause: "operator",
		});
		expect(h.stops).toEqual(["operator"]);
		expect(h.launched).toEqual([3000]);
		expect(getConfig().srt_latency).toBe(2500);
	} finally {
		await h.dispose();
	}
});

test("a person's Stop between the cut's Idle and its restart still wins", async () => {
	const h = await profileCut();
	try {
		const started = h.start();
		await h.launchEntered;
		h.onIdle(() =>
			queueMicrotask(() => {
				void h.session.stop("operator");
			}),
		);
		const ack = await switchTo("profile-a", 2500);
		expect(await started).toMatchObject({
			result: "cancelled",
			stopCause: "reconfigure",
		});
		expect(ack).toMatchObject({
			status: "unapplied",
			reason: "profile_saved_for_next_start",
		});
		expect(h.launched).toEqual([3000]);
		expect(h.session.snapshot().state).toBe("idle");
	} finally {
		await h.dispose();
	}
});

test("a second switch before the release takes over the one restart", async () => {
	const h = await profileCut({ stop: "held" });
	try {
		const started = h.start();
		await h.launchEntered;
		const a = switchTo("profile-a", 2500);
		expect(await first({ stop: h.stopEntered, ack: a })).toBe("stop");
		const b = switchTo("profile-b", 2200);
		h.releaseStop();
		expect(await a).toMatchObject({
			commandId: "profile-a",
			status: "unapplied",
			reason: "profile_superseded",
		});
		expect(await b).toMatchObject({
			commandId: "profile-b",
			status: "applied",
			effectiveLatencyMs: 2200,
		});
		expect(await started).toMatchObject({
			result: "cancelled",
			stopCause: "reconfigure",
		});
		expect(h.stops).toEqual(["reconfigure"]);
		expect(h.launched).toEqual([3000, 2200]);
		expect(h.reports).toEqual([savedReport(2200)]);
	} finally {
		await h.dispose();
	}
});

test("a newer switch takes over a restart still waiting for admission, after the switch before it was superseded", async () => {
	const h = await profileCut({ stop: "held" });
	const change = Promise.withResolvers<void>();
	let changeOwed = false;
	const settling = spyOn(staging, "stagedChangeSettled").mockImplementation(
		() => (changeOwed ? change.promise : undefined),
	);
	try {
		const started = h.start();
		await h.launchEntered;
		const a = switchTo("profile-a", 2500);
		expect(await first({ stop: h.stopEntered, ack: a })).toBe("stop");
		const b = switchTo("profile-b", 2200);
		// A settings change's verdict is owed: B's restart waits at admission.
		changeOwed = true;
		h.releaseStop();
		expect(await a).toMatchObject({
			status: "unapplied",
			reason: "profile_superseded",
		});
		const c = switchTo("profile-c", 2100);
		await settle();
		change.resolve();
		expect(await b).toMatchObject({
			status: "unapplied",
			reason: "profile_superseded",
		});
		expect(await c).toMatchObject({
			status: "applied",
			effectiveLatencyMs: 2100,
		});
		expect(await started).toMatchObject({
			result: "cancelled",
			stopCause: "reconfigure",
		});
		expect(h.stops).toEqual(["reconfigure"]);
		expect(h.launched).toEqual([3000, 2100]);
	} finally {
		settling.mockRestore();
		await h.dispose();
	}
});

test("a release that cannot be confirmed saves the profile and restarts nothing", async () => {
	const h = await profileCut({ stop: "fails" });
	try {
		const started = h.start();
		await h.launchEntered;
		expect(await switchTo("profile-a", 2500)).toMatchObject({
			status: "unapplied",
			reason: "profile_restart_unconfirmed",
		});
		expect(await started).toMatchObject({
			result: "cancelled",
			stopCause: "reconfigure",
		});
		expect(h.launched).toEqual([3000]);
		expect(h.session.snapshot().state).not.toBe("streaming");
		expect(h.reports).toEqual([]);
	} finally {
		await h.dispose();
	}
});

test("a switch after an unconfirmed cut cannot acknowledge false streaming status as idle", async () => {
	const h = await profileCut({ stop: "fails" });
	try {
		const original = h.start();
		await h.launchEntered;
		await switchTo("profile-a", 2500);
		await original;
		expect(await switchTo("profile-b", 2200)).toMatchObject({
			status: "unapplied",
			reason: "profile_restart_unconfirmed",
		});
		expect(h.launched).toEqual([3000]);
		expect(h.reports).toEqual([]);
		expect(getConfig().srt_latency).toBe(2200);
	} finally {
		await h.dispose();
	}
});

test("a restart does not acknowledge the requested profile if it launched with different settings", async () => {
	const h = await profileCut();
	try {
		const original = h.start();
		await h.launchEntered;
		h.onIdle(() => {
			getConfig().srt_latency = 3500;
		});
		expect(await switchTo("profile-a", 2500)).toMatchObject({
			status: "unapplied",
			reason: "profile_saved_for_next_start",
		});
		await original;
		expect(h.launched).toEqual([3000, 3500]);
		expect(h.reports).toEqual([savedReport(3500)]);
	} finally {
		await h.dispose();
	}
});

test.each(["modem", "mutation", "throws"] as const)(
	"a raw %s failure spends the restart before Bluetooth cleanup completes",
	async (refuseRestart) => {
		const h = await profileCut({ refuseRestart });
		const cleaning = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const refresh = spyOn(
			audio,
			"refreshBluetoothAudioDevices",
		).mockImplementation(() => {
			cleaning.resolve();
			return finish.promise;
		});
		const notices = spyOn(
			notifications,
			"notificationBroadcast",
		).mockImplementation(() => undefined);
		const emit = spyOn(events, "emitEvent").mockImplementation(() => undefined);
		try {
			h.onIdle(() => {
				getConfig().audio_backend =
					getConfig().audio_backend === "pipewire" ? undefined : "pipewire";
			});
			const original = h.start();
			expect(await first({ launch: h.launchEntered, original })).toBe("launch");
			const configuring = switchTo("profile-a", 2500);
			expect(await first({ cleanup: cleaning.promise, configuring })).toBe(
				"cleanup",
			);
			resetLifecycleInterlock();
			const later = await switchTo("profile-b", 2200);
			const beforeCleanup = notices.mock.calls.filter(
				([name]) => name === "stream_start_failed",
			);
			finish.resolve();
			await original;
			expect(await configuring).toMatchObject({
				status: "unapplied",
				reason: "profile_restart_failed",
			});
			expect(later).toMatchObject({
				status: "applied",
				effectiveLatencyMs: 2200,
			});
			expect(h.launched).toEqual([3000]);
			expect(beforeCleanup).toHaveLength(1);
			expect(
				notices.mock.calls.filter(([name]) => name === "stream_start_failed"),
			).toHaveLength(1);
		} finally {
			finish.resolve();
			refresh.mockRestore();
			notices.mockRestore();
			emit.mockRestore();
			await h.dispose();
		}
	},
);

test("a superseded restart whose admission wait throws cannot toast", async () => {
	const h = await profileCut();
	const waiting = Promise.withResolvers<void>();
	const admission = Promise.withResolvers<void>();
	let owed = false;
	const settling = spyOn(staging, "stagedChangeSettled").mockImplementation(
		() => {
			if (!owed) return undefined;
			owed = false;
			waiting.resolve();
			return admission.promise;
		},
	);
	const notices = spyOn(
		notifications,
		"notificationBroadcast",
	).mockImplementation(() => undefined);
	const emit = spyOn(events, "emitEvent").mockImplementation(() => undefined);
	try {
		const original = h.start();
		await h.launchEntered;
		owed = true;
		const older = switchTo("profile-a", 2500);
		await waiting.promise;
		const newer = switchTo("profile-b", 2200);
		admission.reject(new Error("settling gate failed"));
		await original;
		expect(await newer).toMatchObject({
			status: "applied",
			effectiveLatencyMs: 2200,
		});
		expect(await older).toMatchObject({
			status: "unapplied",
			reason: "profile_superseded",
		});
		expect(
			notices.mock.calls.filter(([name]) => name === "stream_start_failed"),
		).toEqual([]);
	} finally {
		admission.resolve();
		settling.mockRestore();
		notices.mockRestore();
		emit.mockRestore();
		await h.dispose();
	}
});

test.each([
	[
		"a modem re-enumeration holds the lifecycle lease",
		"modem",
		"modem_transition_active",
		[3000],
	],
	[
		"a modem change could not be confirmed",
		"mutation",
		"mutation_blocked",
		[3000],
	],
	[
		"checking for a blocking modem change throws",
		"throws",
		"start_invalid",
		[3000],
	],
	["its launch fails", "launch", "start_invalid", [3000, 2500]],
] as const)(
	"a restart that cannot start because %s is reported once and spent: a later switch on the idle device only saves",
	async (_name, refuseRestart, failureClass, launches) => {
		const broadcast = spyOn(
			notifications,
			"notificationBroadcast",
		).mockImplementation(() => undefined);
		const emit = spyOn(events, "emitEvent").mockImplementation(() => undefined);
		const h = await profileCut({ refuseRestart });
		try {
			const started = h.start();
			expect(await first({ launch: h.launchEntered, started })).toBe("launch");
			expect(await switchTo("profile-a", 2500)).toMatchObject({
				status: "unapplied",
				reason: "profile_restart_failed",
			});
			expect(await started).toMatchObject({
				result: "cancelled",
				stopCause: "reconfigure",
			});
			// The person whose Start was cut is told why nothing restarted.
			expect(
				broadcast.mock.calls
					.filter(([name]) => name === "stream_start_failed")
					.map((call) => call[8]),
			).toEqual([expect.objectContaining({ class: failureClass })]);
			// The release is spent: nothing starts that nobody pressed.
			expect(await switchTo("profile-b", 2200)).toMatchObject({
				status: "applied",
				effectiveLatencyMs: 2200,
			});
			expect(h.launched).toEqual([...launches]);
			expect(h.stops).toEqual(["reconfigure"]);
			expect(h.session.snapshot().state).toBe("idle");
		} finally {
			broadcast.mockRestore();
			emit.mockRestore();
			await h.dispose();
		}
	},
);

test("a switch on an idle device only saves: no Stop, no stop event, no Start", async () => {
	const h = await profileCut();
	try {
		expect(await switchTo("profile-a", 2500)).toMatchObject({
			status: "applied",
			effectiveLatencyMs: 2500,
		});
		expect(h.stopped).toEqual([]);
		expect(h.launched).toEqual([]);
		expect(h.reports).toEqual([savedReport(2500)]);
	} finally {
		await h.dispose();
	}
});

test("a Start cut during its relay lookup writes nothing over the profile saved meanwhile", async () => {
	const h = await profileCut();
	let cutShort = false;
	Object.assign(getConfig(), {
		pipeline: "hdmi",
		delay: 0,
		max_br: 8000,
		srtla_addr: "192.0.2.2",
		srtla_port: 5000,
		srt_streamid: "host",
	});
	Reflect.deleteProperty(getConfig(), "relay_server");
	Reflect.deleteProperty(getConfig(), "relay_account");
	const spies = [
		spyOn(pipelines, "searchPipelines").mockReturnValue({
			source: "hdmi",
			name: "Host",
			hardware: "generic",
			description: "Host",
			supportsAudio: false,
			supportsResolutionOverride: false,
			supportsFramerateOverride: false,
			audio_kind: "none",
		}),
		// The switch lands while the lookup is out: it saves, then cuts the launch.
		spyOn(srtla, "resolveSrtla").mockImplementation(async (address) => {
			getConfig().srt_latency = 2500;
			cutShort = true;
			return address;
		}),
	];
	try {
		const launch = withStreamLaunchOwnership(
			{
				attemptId: "cut",
				generation: 1,
				origin: "ui",
				cancelled: () => cutShort,
			},
			async () => {
				await streaming.updateConfig({}, acceptStartAudio());
			},
		);
		await expect(launch).rejects.toMatchObject({
			failure: { code: "cancelled_launch" },
		});
		expect(getConfig().srt_latency).toBe(2500);
	} finally {
		for (const spy of spies) spy.mockRestore();
		await h.dispose();
	}
});

test("a Start cut during its relay lookup reports the cut, never a failed config save", async () => {
	let cutShort = false;
	const lookup = spyOn(streaming, "updateConfig").mockImplementation(
		async () => {
			cutShort = true;
			throw new Error("relay lookup failed");
		},
	);
	const sent: unknown[] = [];
	const conn = {
		send: (message: unknown) => sent.push(message),
		data: { isAuthenticated: true, lastActive: Date.now() },
	} as unknown as WebSocket;
	try {
		const launch = withStreamLaunchOwnership(
			{
				attemptId: "cut",
				generation: 1,
				origin: "set-profile",
				cancelled: () => cutShort,
			},
			async () => {
				await startSession(conn, {}, 1, "cut");
			},
		);
		await expect(launch).rejects.toMatchObject({
			failure: { code: "cancelled_launch" },
		});
		expect(sent).toEqual([]);
	} finally {
		lookup.mockRestore();
	}
});
