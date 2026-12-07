import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
} from "../modules/streaming/armed-stream-marker.ts";
import { armStreamRestoration } from "../modules/streaming/stream-restoration.ts";
import * as owner from "../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import * as streaming from "../modules/streaming/streaming.ts";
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
		expect(ack).toMatchObject({
			status: "applied",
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
	expect(await restart.stopped).toEqual({ result: "stopped" });
	expect(restart.current()).toBe(true);

	// A newer stream completed a full cycle without advancing the operator epoch.
	expect(await start()).toMatchObject({ result: "started" });
	expect(await session.stop("engine_loss")).toEqual({ result: "stopped" });
	expect(
		await session.start({
			origin: "set-profile",
			admissionCurrent: restart.current,
			launch: async () => {},
		}),
	).toMatchObject({ result: "cancelled" });
	expect(session.snapshot().state).toBe("idle");
});
