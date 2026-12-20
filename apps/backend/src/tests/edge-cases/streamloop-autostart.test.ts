import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Edge-case hardening for the boot-time autostart path (streamloop/autostart.ts).
//
// These tests target REAL streaming-device failure modes:
//   - a stale "already streaming" flag must not trigger a second start;
//   - "no network links yet" must back off WITHOUT busy-looping the event loop;
//   - an UN-startable (invalid) config must NOT be retried forever — it must give
//     up and release the streaming-status lock.
//
// They drive the real autoStartStream against its real dependencies, controlling
// only the observable seams (interface map, streaming flag, config) and capturing
// setTimeout so no retry timer ever escapes the test. They are deliberately
// independent of streamloop-modules.test.ts (which only checks the no-links retry
// re-arms itself) and assert different invariants (single-shot scheduling, the
// invalid-config no-retry contract, and the status-lock release).

import { logger } from "../../helpers/logger.ts";
import { AUTOSTART_RETRY_DELAY } from "../../helpers/timing-constants.ts";
import { getConfig } from "../../modules/config.ts";
import {
	getNetworkInterfaces,
	triggerNetworkInterfacesChange,
} from "../../modules/network/network-interfaces.ts";
import { setup } from "../../modules/setup.ts";
import * as leases from "../../modules/streaming/adapter-leases.ts";
import { initPipelines } from "../../modules/streaming/pipelines.ts";
import * as srtla from "../../modules/streaming/srtla.ts";
import * as orchestrator from "../../modules/streaming/stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../../modules/streaming/stream-session-production.ts";
import * as streaming from "../../modules/streaming/streaming.ts";
import {
	AUTOSTART_CHECK_FILE,
	AUTOSTART_MAX_LINK_ATTEMPTS,
	autoStartStream,
	checkAutoStartStream,
} from "../../modules/streaming/streamloop/autostart.ts";
import * as streamSession from "../../modules/streaming/streamloop/session.ts";
import * as preparation from "../../modules/streaming/streamloop/srtla-ip-preparation.ts";
import * as launcher from "../../modules/streaming/streamloop/start-stream.ts";
import {
	resetOrchestratorRuntimeForTest,
	setOrchestratorStateForTest,
} from "../../modules/system/update-orchestrator/runtime.ts";
import { initialOrchestratorState } from "../../modules/system/update-orchestrator/types.ts";
import {
	dropUpdateReboot,
	UPDATE_REBOOT_FILE,
} from "../../modules/system/update-reboot-note.ts";
import { notificationExists } from "../../modules/ui/notifications.ts";
import { useScratchWorkingDirectory } from "../helpers/scratch-working-directory.ts";
import { idleProductionHarness } from "../helpers/stream-idle-production.ts";

type Scheduled = { fn: () => unknown; delay: number | undefined };

const VALIDATED = {
	pipeline: {
		source: "hdmi",
		name: "HDMI",
		description: "HDMI",
		hardware: "generic",
		supportsAudio: false,
		supportsResolutionOverride: false,
		supportsFramerateOverride: false,
		audio_kind: "none",
	},
	srtlaAddr: "192.0.2.2",
	srtlaPort: 5000,
	streamid: "test",
} as const;
const { genSrtlaIpList } = srtla;
const { getIsStreaming, updateStatus } = streaming;

// Replace setTimeout with a recorder so retries are observed, never armed.
function captureTimers(): {
	scheduled: Scheduled[];
	restore: () => void;
} {
	const scheduled: Scheduled[] = [];
	const original = globalThis.setTimeout;
	globalThis.setTimeout = ((fn: () => void, delay?: number) => {
		scheduled.push({ fn, delay });
		return 0 as unknown as ReturnType<typeof setTimeout>;
	}) as typeof globalThis.setTimeout;
	return {
		scheduled,
		restore: () => {
			globalThis.setTimeout = original;
		},
	};
}

// Empty the live interface map so genSrtlaIpList() yields no links, restoring it
// afterwards so no other suite in the shared process is affected.
function withNoLinks(): () => void {
	const netif = getNetworkInterfaces() as Record<string, unknown>;
	const saved = { ...netif };
	for (const key of Object.keys(netif)) delete netif[key];
	return () => Object.assign(netif, saved);
}

// Inject exactly one usable link so genSrtlaIpList() returns >= 1 entry,
// letting autoStartStream advance past the no-links backoff into validateConfig.
function withOneLink(): () => void {
	const netif = getNetworkInterfaces() as Record<string, unknown>;
	const saved = { ...netif };
	for (const key of Object.keys(netif)) delete netif[key];
	netif.__edgecase_test = { enabled: true, ip: "10.255.255.254" };
	return () => {
		for (const key of Object.keys(netif)) delete netif[key];
		Object.assign(netif, saved);
	};
}

afterEach(() => {
	// Defensive: make sure no test leaves the streaming lock held.
	if (getIsStreaming()) updateStatus(false);
});

describe("autostart: abort when a stream is already running", () => {
	test("does not schedule any retry or start a second stream", async () => {
		const timers = captureTimers();
		// Hold the streaming lock so the guard at the top of autoStartStream fires.
		updateStatus(true);
		try {
			await autoStartStream();
		} finally {
			timers.restore();
			updateStatus(false);
		}

		// The already-streaming guard returns immediately: no backoff timer, no
		// spawn. If the guard regressed, the no-links/validate path below would
		// schedule a retry here.
		expect(timers.scheduled.length).toBe(0);
	});
});

describe("autostart: no links available yet (transient boot state)", () => {
	test("bounds self-rescheduling retries without a synchronous loop", async () => {
		const restoreLinks = withNoLinks();
		const timers = captureTimers();
		const observed: Scheduled[] = [];
		try {
			expect(getIsStreaming()).toBe(false);
			expect(genSrtlaIpList().length).toBe(0);
			await autoStartStream();
			while (timers.scheduled.length > 0) {
				const scheduled = timers.scheduled.shift();
				if (scheduled === undefined) break;
				observed.push(scheduled);
				await scheduled.fn();
			}
		} finally {
			timers.restore();
			restoreLinks();
		}

		expect(observed).toHaveLength(AUTOSTART_MAX_LINK_ATTEMPTS - 1);
		expect(observed.every(({ delay }) => delay === AUTOSTART_RETRY_DELAY)).toBe(
			true,
		);
		expect(timers.scheduled).toEqual([]);
	});
});

describe("autostart: invalid config is un-startable", () => {
	test("does NOT retry and releases the streaming-status lock", async () => {
		const restoreLinks = withOneLink();
		const timers = captureTimers();

		// Force validateConfig to throw by removing a required field (delay). An
		// invalid config can never become startable, so autostart must give up
		// rather than spin a retry forever.
		const config = getConfig() as Record<string, unknown>;
		const hadDelay = "delay" in config;
		const savedDelay = config.delay;
		delete config.delay;

		try {
			// Pre-condition: a link IS available, so the no-links backoff is bypassed
			// and execution reaches validateConfig.
			expect(genSrtlaIpList().length).toBeGreaterThanOrEqual(1);
			await autoStartStream();
		} finally {
			timers.restore();
			if (hadDelay) config.delay = savedDelay;
			restoreLinks();
			if (getIsStreaming()) updateStatus(false);
		}

		// Invariant 1: invalid config is NOT retried (no backoff timer armed).
		expect(timers.scheduled.length).toBe(0);
		// Invariant 2: the streaming-status lock taken before validation is
		// released on the failure path (status must not stay stuck "streaming").
		expect(getIsStreaming()).toBe(false);
	});
});

test.each(["link retry", "config validation"] as const)(
	"operator Stop during %s keeps boot autostart idle",
	async (waitingAt) => {
		const timers = captureTimers();
		const session = orchestrator.createStreamSessionOrchestrator({
			createAttemptId: () => "boot-autostart",
			setStreamingStatus: () => {},
			queryRuntime: async () => "idle",
			stopRuntime: async () => {},
		});
		const validating = Promise.withResolvers<void>();
		const validated = Promise.withResolvers<void>();
		const links = spyOn(srtla, "genSrtlaIpList").mockReturnValue(
			waitingAt === "link retry" ? [] : ["192.0.2.1"],
		);
		const validate = spyOn(streaming, "validateConfig").mockImplementation(
			async () => {
				validating.resolve();
				await validated.promise;
				return VALIDATED;
			},
		);
		const start = spyOn(orchestrator, "startStreamSession").mockImplementation(
			session.start,
		);
		const resolve = spyOn(srtla, "resolveSrtla").mockResolvedValue("192.0.2.2");
		const launch = spyOn(launcher, "startStream").mockResolvedValue({
			success: true,
		});
		try {
			const boot = autoStartStream();
			await (waitingAt === "link retry" ? boot : validating.promise);
			expect(await session.stop("operator")).toEqual({ result: "stopped" });
			validated.resolve();
			if (waitingAt === "link retry") {
				const retry = timers.scheduled.find(
					(timer) => timer.delay === AUTOSTART_RETRY_DELAY,
				);
				if (retry === undefined)
					throw new Error("Autostart did not queue a retry");
				links.mockReturnValue(["192.0.2.1"]);
				retry.fn();
				// The detached retry has only promise continuations in this fixture.
				await new Promise<void>((done) => setImmediate(done));
			}
			await boot;
			expect(session.snapshot().state).toBe("idle");
		} finally {
			validated.resolve();
			launch.mockRestore();
			resolve.mockRestore();
			start.mockRestore();
			validate.mockRestore();
			links.mockRestore();
			timers.restore();
		}
	},
);

describe("autostart: the link list on a box that has just booted (#912)", () => {
	test("writes the list before the sender reads it", async () => {
		const directory = mkdtempSync(join(tmpdir(), "ceraui-autostart-"));
		const harness = idleProductionHarness(directory);
		const list = setup.ips_file ?? "";
		rmSync(list);
		const restoreLinks = withOneLink();
		const spies = [
			spyOn(streaming, "validateConfig").mockResolvedValue(VALIDATED),
			spyOn(srtla, "resolveSrtla").mockResolvedValue("192.0.2.2"),
			spyOn(orchestrator, "startStreamSession").mockImplementation(
				harness.session.start,
			),
		];
		try {
			expect(existsSync(list)).toBe(false);
			await autoStartStream();
			expect(readFileSync(list, "utf8").trim()).toBe("10.255.255.254");
			expect(harness.view().launches).toBe(1);
		} finally {
			await streamSession.retireGenerationResources(
				harness.session.snapshot().generation,
			);
			srtla.resetPublishedBond();
			for (const spy of spies) spy.mockRestore();
			restoreLinks();
			await harness.dispose();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test.each(["live", "refused"] as const)(
		"a network change after a %s launch",
		async (outcome) => {
			const restoreLinks = withOneLink();
			const prepare = spyOn(
				preparation,
				"prepareSrtlaIpAddresses",
			).mockResolvedValue({ ok: true, changed: false } as never);
			const release = spyOn(leases, "closeAdapterLeases");
			const session = orchestrator.createStreamSessionOrchestrator({
				createAttemptId: () => "boot",
				setStreamingStatus: () => {},
				queryRuntime: async () => "idle",
				stopRuntime: async () => {},
			});
			const spies = [
				prepare,
				release,
				spyOn(streaming, "validateConfig").mockResolvedValue(VALIDATED),
				spyOn(srtla, "resolveSrtla").mockResolvedValue("192.0.2.2"),
				spyOn(launcher, "startStream").mockResolvedValue(
					outcome === "live"
						? { success: true }
						: {
								success: false,
								error: "refused",
								reason: "refused",
								phase: "spawn-sender",
							},
				),
				spyOn(orchestrator, "startStreamSession").mockImplementation(
					session.start,
				),
			];
			try {
				await autoStartStream();
				expect(session.snapshot().state).toBe(
					outcome === "live" ? "streaming" : "idle",
				);
				expect(prepare).toHaveBeenCalledWith("192.0.2.2");
				expect(release).toHaveBeenCalledTimes(outcome === "live" ? 0 : 1);

				prepare.mockClear();
				triggerNetworkInterfacesChange();
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(prepare).toHaveBeenCalledTimes(outcome === "live" ? 1 : 0);
			} finally {
				await streamSession.retireGenerationResources(
					session.snapshot().generation,
				);
				for (const spy of spies) spy.mockRestore();
				restoreLinks();
			}
		},
	);
});

describe("autostart: the first start of a boot (#912)", () => {
	useScratchWorkingDirectory();
	const NOTICE = "stream_autostart_skipped";

	async function boot(alsoAfterUpdates?: boolean): Promise<number> {
		const config = getConfig();
		const { autostart: saved, autostart_after_update: savedAfter } = config;
		config.autostart = true;
		config.autostart_after_update = alsoAfterUpdates;
		const restoreLinks = withOneLink();
		const { existsSync: exists, writeFileSync: write } = fs;
		const start = spyOn(orchestrator, "startStreamSession").mockResolvedValue({
			result: "started",
			attemptId: "boot",
		});
		const spies = [
			start,
			spyOn(fs, "existsSync").mockImplementation((path) =>
				path === AUTOSTART_CHECK_FILE ? false : exists(path),
			),
			spyOn(fs, "writeFileSync").mockImplementation((path, ...rest) => {
				if (path !== AUTOSTART_CHECK_FILE) write(path, ...rest);
			}),
		];
		try {
			await checkAutoStartStream(() => true);
			// The detached start has only promise continuations in this fixture.
			await new Promise<void>((resolve) => setImmediate(resolve));
			return start.mock.calls.length;
		} finally {
			for (const spy of spies) spy.mockRestore();
			restoreLinks();
			config.autostart = saved;
			config.autostart_after_update = savedAfter;
		}
	}

	test("a normal boot starts and says nothing", async () => {
		dropUpdateReboot();
		expect(await boot()).toBe(1);
		expect(notificationExists(NOTICE)).toBeUndefined();
	});

	test("the boot after an update starts too when that is turned on", async () => {
		fs.writeFileSync(UPDATE_REBOOT_FILE, "the-boot-before");
		expect(await boot(true)).toBe(1);
		expect(notificationExists(NOTICE)).toBeUndefined();
		// The note is used up either way, so it cannot reach a later boot.
		expect(await boot(false)).toBe(1);
	});

	test("the boot after an update stays idle and says why until a stream starts", async () => {
		fs.writeFileSync(UPDATE_REBOOT_FILE, "the-boot-before");
		expect(await boot()).toBe(0);
		expect(notificationExists(NOTICE)).toMatchObject({
			key: "notifications.streamAutostartAfterUpdate",
		});

		streamSessionProductionDeps.onStreamCommitted?.(() => true, undefined);
		expect(notificationExists(NOTICE)).toBeUndefined();
		expect(await boot()).toBe(1);
	});
});

describe("autostart: refused by the update orchestrator during a package commit (Todo 37)", () => {
	test("returns update_in_progress and does NOT retry until the orchestrator reaches settled", async () => {
		// This drives the REAL production wiring end to end: autoStartStream()
		// -> startStreamSession({origin:"autostart"}) -> the ONE shared
		// productionOrchestrator singleton, whose `admitUpdate` dep is wired to
		// the real `admitAndPrepareStreamStart` (see
		// stream-session-orchestrator.ts's production singleton). Forcing the
		// update orchestrator's cached phase to "committing" here is therefore
		// a genuine proof that the autostart entry point is wired through D8 —
		// not a re-test of admission.ts's own pure table (already exhaustively
		// covered by update-orchestrator-admission.test.ts and the abort-I/O
		// paths by update-orchestrator-runtime.test.ts).
		const restoreLinks = withOneLink();
		const timers = captureTimers();
		// This test file's `config` singleton starts genuinely empty in
		// isolation (no boot-time loadConfig() ran), so — unlike the
		// neighbouring "invalid config" test above, whose deliberate
		// `delete config.delay` is redundant against an already-empty config —
		// this test must assemble a config that genuinely PASSES
		// validateConfig, or every attempt dies on "Invalid audio delay"
		// before ever reaching the update-orchestrator admission check this
		// test exists to prove. `initPipelines()` with no engine reachable
		// falls back to `MINIMAL_SAFE_CAPABILITIES`, which always advertises
		// the virtual "test" source/pipeline (capabilities.ts).
		await initPipelines();
		const config = getConfig();
		const configSnapshot = { ...config };
		Object.assign(config, {
			delay: 0,
			pipeline: "test",
			max_br: 5000,
			srt_latency: 2000,
			srtla_addr: "127.0.0.1",
			srtla_port: 5000,
			srt_streamid: "test",
		});
		setOrchestratorStateForTest({
			...initialOrchestratorState(Date.now()),
			phase: "committing",
			progress: { percent: 55, etaSeconds: 40 },
		});
		const errors = spyOn(logger, "error");
		try {
			// Pre-condition: a link IS available and the assembled config is
			// valid, so execution reaches startStreamSession — the ONLY thing
			// that can refuse it here is the update-orchestrator admission
			// check we just armed.
			expect(genSrtlaIpList().length).toBeGreaterThanOrEqual(1);
			await autoStartStream();
			expect(getIsStreaming()).toBe(false);
			expect(timers.scheduled.length).toBe(0);
			expect(errors).toHaveBeenCalledWith(
				"autostart failed",
				expect.objectContaining({
					class: "update_in_progress",
					phase: "params",
					retryState: "not_retriable",
				}),
			);
		} finally {
			errors.mockRestore();
			timers.restore();
			restoreLinks();
			resetOrchestratorRuntimeForTest();
			for (const key of Object.keys(config)) {
				delete (config as Record<string, unknown>)[key];
			}
			Object.assign(config, configSnapshot);
			if (getIsStreaming()) updateStatus(false);
		}
	});
});
