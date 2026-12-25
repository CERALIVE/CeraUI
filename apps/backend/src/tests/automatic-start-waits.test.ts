import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { call } from "@orpc/server";
import { AUTOSTART_CAMERA_TIMEOUT } from "../helpers/timing-constants.ts";
import { getConfig, setConfigFilePath } from "../modules/config.ts";
import { defaultArmedStreamMarkerDeps } from "../modules/streaming/armed-stream-marker.ts";
import * as capabilities from "../modules/streaming/capabilities.ts";
import * as intent from "../modules/streaming/operator-stop-intent.ts";
import {
	awaitRecoveryBarrier,
	awaitStartRecovery,
	beginRecoveryBarrier,
	completeRecoveryBarrier,
	isRecoveryPending,
	resetRecoveryBarrier,
} from "../modules/streaming/recovery-barrier.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import * as failures from "../modules/streaming/start-failure-taxonomy.ts";
import { StreamStartFailure } from "../modules/streaming/start-failure-taxonomy.ts";
import {
	assertStreamDispatch,
	noteStartSubmitted,
} from "../modules/streaming/stream-launch-ownership.ts";
import { runStreamRestoration } from "../modules/streaming/stream-restoration.ts";
import * as owner from "../modules/streaming/stream-session-orchestrator.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import {
	AUTOSTART_CHECK_FILE,
	autoStartStream,
	checkAutoStartStream,
	prepareBootAutostart,
} from "../modules/streaming/streamloop/autostart.ts";
import { retireGenerationResources } from "../modules/streaming/streamloop/session.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import * as engine from "../modules/streaming/streamloop/start-stream.ts";
import * as update from "../modules/system/update-reboot-note.ts";
import { createContext } from "../rpc/context.ts";
import { streamingStopProcedure } from "../rpc/procedures/streaming.procedure.ts";
import { bootFixture, change, turn } from "./helpers/boot-autostart.ts";
import { statusClient } from "./helpers/status-client.ts";

afterEach(() => {
	resetRecoveryBarrier();
	intent.noteOperatorStopIntent();
});

function marker() {
	const bootId = "11111111-1111-4111-8111-111111111111";
	const raw = JSON.stringify({
		bootId,
		armedAt: 1,
		config: {
			pipeline: "hdmi",
			composition: { layout: "pip-top-right", secondary_input_id: "b" },
		},
	});
	const writes: string[] = [];
	return {
		writes,
		markerPath: "memory",
		readMarker: () => raw,
		readBootId: () => bootId,
		writeMarker: (_: string, text: string) => writes.push(text),
		removeMarker: () => writes.push("removed"),
	};
}

function session(awaitRecovery = awaitRecoveryBarrier) {
	return owner.createStreamSessionOrchestrator({
		createAttemptId: () => "restore",
		awaitRecovery,
		recoveryPending: isRecoveryPending,
		setStreamingStatus: () => {},
		stopRuntime: async () => {},
		queryRuntime: async () => "idle",
	});
}

test.each(["update skip", "operator Stop", "ordinary"])(
	"service interruption before the trigger preserves %s",
	async (kind) => {
		using f = bootFixture();
		if (kind === "update skip")
			fs.writeFileSync(update.UPDATE_REBOOT_FILE, "prior");
		const first = prepareBootAutostart(intent.captureOperatorStopIntent());
		expect(first.afterUpdate).toBe(kind === "update skip");
		expect(intent.automaticStartPending()).toBe(kind !== "update skip");
		if (kind === "operator Stop") {
			const isolated = session();
			using _stop = spyOn(
				owner,
				"stopStreamSessionForCaller",
			).mockImplementation((cause) => isolated.stop(cause));
			expect(
				await call(streamingStopProcedure, undefined, {
					context: createContext(statusClient(() => {})),
				}),
			).toEqual({ success: true, result: "stopped" });
		}
		first.release();
		// No first trigger. Invocation two gets only the settings and surviving files.
		await f.trigger();
		expect(f.start).toHaveBeenCalledTimes(kind === "ordinary" ? 1 : 0);
		expect(fs.existsSync(f.marker)).toBe(true);
		expect(intent.automaticStartPending()).toBe(false);
	},
);

test.each(["ordinary", "opt-in", "suppressed", "same boot"])(
	"first trigger and service restart: %s",
	async (kind) => {
		using f = bootFixture();
		if (kind === "same boot") update.noteUpdateReboot();
		else if (kind !== "ordinary")
			fs.writeFileSync(update.UPDATE_REBOOT_FILE, "prior");
		if (kind === "opt-in") await change(true, true);
		await f.trigger();
		expect(fs.existsSync(f.marker)).toBe(true);
		expect(fs.existsSync(update.UPDATE_REBOOT_FILE)).toBe(kind === "same boot");
		await f.trigger();
		expect(f.start).toHaveBeenCalledTimes(kind === "suppressed" ? 0 : 1);
		expect(f.notice).toHaveBeenCalledTimes(kind === "suppressed" ? 1 : 0);
		expect(intent.automaticStartPending()).toBe(false);
	},
);

test.each(["ordinary", "updated"])(
	"failed restart guard preserves evidence and refuses %s dispatch",
	async (kind) => {
		using f = bootFixture();
		if (kind === "updated")
			fs.writeFileSync(update.UPDATE_REBOOT_FILE, "prior");
		f.state.fail = true;
		await f.trigger();
		expect(f.start).not.toHaveBeenCalled();
		expect(intent.automaticStartPending()).toBe(false);
		expect(fs.existsSync(update.UPDATE_REBOOT_FILE)).toBe(kind === "updated");
		f.state.fail = false;
		await f.trigger();
		expect(f.start).toHaveBeenCalledTimes(kind === "ordinary" ? 1 : 0);
	},
);

test.each(["ordinary", "updated"])(
	"first enable before the %s trigger exposes one cancellable wait",
	async (kind) => {
		using f = bootFixture();
		const after = kind === "updated";
		if (after) fs.writeFileSync(update.UPDATE_REBOOT_FILE, "prior");
		else getConfig().autostart = false;
		const current = intent.captureOperatorStopIntent();
		const early = prepareBootAutostart(current);
		expect(intent.automaticStartPending()).toBe(false);
		await change(true, after);
		expect(intent.automaticStartPending()).toBe(true);
		await checkAutoStartStream(current, early);
		await turn();
		expect(f.start).toHaveBeenCalledTimes(1);
		expect(intent.automaticStartPending()).toBe(false);
	},
);

test.each([
	"before trigger",
	"updated before trigger",
	"replay",
	"after update",
	"retry",
	"session replay",
])(
	"saved disarm at %s retires autostart even if enabled again",
	async (phase) => {
		using f = bootFixture();
		const after =
			phase === "after update" || phase === "updated before trigger";
		const earlyPhase = phase.endsWith("before trigger");
		if (after) {
			fs.writeFileSync(update.UPDATE_REBOOT_FILE, "prior");
			await change(true, true);
		}
		const current = intent.captureOperatorStopIntent();
		const early = prepareBootAutostart(current);
		const retry = phase === "retry";
		let admissions = 0;
		if (retry) f.links.mockReturnValue([]);
		else if (phase === "session replay") {
			const admission = owner.createStreamSessionOrchestrator({
				createAttemptId: () => "boot",
				awaitRecovery: awaitStartRecovery,
				recoveryPending: isRecoveryPending,
				setStreamingStatus: () => {},
				stopRuntime: async () => {},
				queryRuntime: async () => "idle",
				admitUpdate: async () => {
					admissions++;
					return {
						allowed: false,
						reason: "update_in_progress",
						phase: "committing",
						percent: 50,
						etaSeconds: 10,
					};
				},
			});
			f.start.mockImplementation((request) => {
				beginRecoveryBarrier();
				return admission.start(request);
			});
		} else beginRecoveryBarrier();
		using timers = spyOn(globalThis, "setTimeout");
		using cleared = spyOn(globalThis, "clearTimeout");
		if (!earlyPhase) await checkAutoStartStream(current, early);
		await turn();
		const timer = timers.mock.results.at(-1)?.value;
		if (retry) expect(timer).toBeDefined();
		expect(intent.automaticStartPending()).toBe(true);
		await change(false, after);
		await turn();
		const pending = intent.automaticStartPending();
		expect(current()).toBe(true);
		expect(isRecoveryPending()).toBe(!retry);
		await change(true, after);
		if (earlyPhase) await checkAutoStartStream(current, early);
		if (retry) {
			expect(cleared).toHaveBeenCalledWith(timer);
		} else {
			completeRecoveryBarrier();
			await turn();
		}
		expect({ pending, admissions, calls: f.start.mock.calls.length }).toEqual({
			pending: false,
			admissions: 0,
			calls: phase === "session replay" ? 1 : 0,
		});
	},
);

test.each(["before", "after"])(
	"preference change %s dispatch fences only an unwritten Start",
	async (phase) => {
		using f = bootFixture();
		fs.writeFileSync(update.UPDATE_REBOOT_FILE, "prior");
		await change(true, true);
		const admission = session();
		const writes: string[] = [];
		const results: string[] = [];
		const settled = Promise.withResolvers<void>();
		const toggle = async () => {
			await change(false, true);
			await change(true, true);
		};
		f.start.mockImplementation(async (request) => {
			try {
				const result = await admission.start({
					...request,
					prepare: async () => undefined,
					launch: async (context) => {
						if (phase === "before") await toggle();
						assertStreamDispatch();
						writes.push(context.origin);
						if (phase === "after") await toggle();
					},
				});
				results.push(result.result);
				return result;
			} finally {
				settled.resolve();
			}
		});
		await f.trigger();
		await settled.promise;
		expect(writes).toEqual(phase === "before" ? [] : ["autostart"]);
		expect(results).toEqual([phase === "before" ? "cancelled" : "started"]);
		expect(admission.snapshot().state).toBe(
			phase === "before" ? "idle" : "streaming",
		);
	},
);

test("abort wakes only its own recovery wait and disposes the listener", async () => {
	beginRecoveryBarrier();
	const controller = new AbortController();
	const { signal } = controller;
	using remove = spyOn(signal, "removeEventListener");
	const wait: (signal?: AbortSignal) => Promise<void> = awaitStartRecovery;
	const done: string[] = [];
	const first = wait(signal).then(() => done.push("cancelled"));
	const other = wait().then(() => done.push("other"));
	controller.abort();
	const late = wait(signal).then(() => done.push("late"));
	await turn();
	expect(done).toEqual(["cancelled", "late"]);
	expect(remove).toHaveBeenCalledTimes(1);
	expect(isRecoveryPending()).toBe(true);
	completeRecoveryBarrier();
	await Promise.all([first, other, late]);
	expect(done).toEqual(["cancelled", "late", "other"]);
});

test("disarm and release of an independent owner withdraw the last wait", async () => {
	using f = bootFixture();
	beginRecoveryBarrier();
	const release = intent.beginAutomaticStartWait();
	await f.trigger();
	await change(false);
	expect(intent.automaticStartPending()).toBe(true);
	release();
	expect(intent.automaticStartPending()).toBe(false);
	expect(isRecoveryPending()).toBe(true);
});

test("a rejected save leaves the pending boot eligible", async () => {
	using f = bootFixture();
	beginRecoveryBarrier();
	await f.trigger();
	setConfigFilePath(`${process.cwd()}/missing/settings.json`);
	await expect(change(false)).rejects.toThrow("ENOENT");
	expect(getConfig().autostart).toBe(true);
	expect(intent.automaticStartPending()).toBe(true);
	completeRecoveryBarrier();
	await turn();
	expect(f.start).toHaveBeenCalledTimes(1);
});

test("an authenticated disable retracts the last wait without lowering recovery", async () => {
	using f = bootFixture();
	const edges: boolean[] = [];
	const remove = intent.onAutomaticStartPendingChange((p) => edges.push(p));
	try {
		beginRecoveryBarrier();
		await f.trigger();
		expect(edges).toEqual([true]);
		await change(false);
		await turn();
		expect(isRecoveryPending()).toBe(true);
		expect(f.start).not.toHaveBeenCalled();
		expect(edges).toEqual([true, false]);
		expect(intent.automaticStartPending()).toBe(false);
	} finally {
		remove();
	}
});

test.each(["ordinary", "updated"])(
	"after-update disarm alone during %s recovery",
	async (kind) => {
		using f = bootFixture();
		if (kind === "updated")
			fs.writeFileSync(update.UPDATE_REBOOT_FILE, "prior");
		await change(true, true);
		beginRecoveryBarrier();
		await f.trigger();
		await change(false, true);
		await turn();
		const pending = intent.automaticStartPending();
		expect(isRecoveryPending()).toBe(true);
		completeRecoveryBarrier();
		await turn();
		expect({ pending, calls: f.start.mock.calls.length }).toEqual(
			kind === "updated"
				? { pending: false, calls: 0 }
				: { pending: true, calls: 1 },
		);
	},
);

test.each(["stop", "marker appeared", "marker removed"])(
	"an ineligible boot cannot start at the late trigger: %s",
	async (why) => {
		using f = bootFixture();
		if (why === "marker removed") fs.writeFileSync(f.marker, "");
		const current = intent.captureOperatorStopIntent();
		const early = prepareBootAutostart(current);
		if (why === "stop") await session().stop("operator");
		if (why === "marker appeared") fs.writeFileSync(f.marker, "");
		if (why === "marker removed") fs.rmSync(f.marker);
		await checkAutoStartStream(current, early);
		await turn();
		expect(intent.automaticStartPending()).toBe(false);
		expect(f.start).not.toHaveBeenCalled();
	},
);

test("a stale link callback cannot resurrect disarmed autostart", async () => {
	using f = bootFixture();
	f.links.mockReturnValue([]);
	using timers = spyOn(globalThis, "setTimeout");
	await f.trigger();
	const retry = timers.mock.calls.at(-1)?.[0];
	if (typeof retry !== "function") throw new Error("missing retry");
	clearTimeout(Number(timers.mock.results.at(-1)?.value));
	await change(false);
	await change(true);
	f.links.mockReturnValue(["192.0.2.1"]);
	await retry();
	expect(f.start).not.toHaveBeenCalled();
});

test("disabling autostart leaves ordinary restoration eligible during replay", async () => {
	using f = bootFixture();
	beginRecoveryBarrier();
	const armed = marker();
	using _read = spyOn(
		defaultArmedStreamMarkerDeps,
		"readMarker",
	).mockImplementation(armed.readMarker);
	using _boot = spyOn(
		defaultArmedStreamMarkerDeps,
		"readBootId",
	).mockImplementation(armed.readBootId);
	using _write = spyOn(
		defaultArmedStreamMarkerDeps,
		"writeMarker",
	).mockImplementation(armed.writeMarker);
	using _remove = spyOn(
		defaultArmedStreamMarkerDeps,
		"removeMarker",
	).mockImplementation(armed.removeMarker);
	const work = runStreamRestoration({
		runtimeState: async () => "idle",
		lifecycleState: () => "idle",
		launch: async () => ({ ok: true }),
		publish: () => {},
	});
	expect(intent.automaticStartPending()).toBe(true);
	await f.trigger();
	await change(false);
	expect(intent.automaticStartPending()).toBe(true);
	expect(isRecoveryPending()).toBe(true);
	expect(armed.writes).toEqual([]);
	completeRecoveryBarrier();
	expect((await work).result).toBe("recovered");
	expect(armed.writes).toHaveLength(1);
	expect(f.start).not.toHaveBeenCalled();
});

test("a released decision and a duplicate trigger cannot start another attempt", async () => {
	using f = bootFixture();
	const current = intent.captureOperatorStopIntent();
	const stale = prepareBootAutostart(current);
	stale.release();
	await checkAutoStartStream(current, stale);
	await turn();
	expect(f.start).not.toHaveBeenCalled();
	const active = prepareBootAutostart(current);
	beginRecoveryBarrier();
	await checkAutoStartStream(current, active);
	await checkAutoStartStream(current, active);
	await change(false);
	expect(intent.automaticStartPending()).toBe(false);
	completeRecoveryBarrier();
	await turn();
	expect(f.start).not.toHaveBeenCalled();
});

test("an update note beside an existing restart guard cannot announce a new skip", async () => {
	using f = bootFixture();
	fs.writeFileSync(f.marker, "");
	fs.writeFileSync(update.UPDATE_REBOOT_FILE, "prior");
	await f.trigger();
	expect(f.start).not.toHaveBeenCalled();
	expect(f.notice).not.toHaveBeenCalled();
	expect(fs.existsSync(update.UPDATE_REBOOT_FILE)).toBe(false);
});

test.each(["autostart", "restoration"])(
	"Stop wakes the %s trigger itself with recovery still raised",
	async (origin) => {
		beginRecoveryBarrier();
		const armed = marker();
		const entered = Promise.withResolvers<void>();
		const reports: unknown[] = [];
		const restoring = origin === "restoration";
		const work = restoring
			? runStreamRestoration({
					marker: armed,
					awaitRecovery: () => {
						entered.resolve();
						return awaitRecoveryBarrier();
					},
					runtimeState: async () => "idle",
					lifecycleState: () => "idle",
					launch: async () => ({ ok: true }),
					publish: (event) => reports.push(event),
				})
			: autoStartStream();
		if (restoring) await entered.promise;
		await session().stop("operator");
		const settled = await Promise.race([
			work.then(() => true),
			new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
		]);
		const raised = isRecoveryPending();
		completeRecoveryBarrier();
		await work;
		expect(settled).toBe(true);
		expect(raised).toBe(true);
		expect(armed.writes).toEqual([]);
		expect(reports).toEqual([]);
	},
);

test.each(["clear", "stop"])(
	"recovery at primary fallback: %s never spends a second layout attempt",
	async (action) => {
		const armed = marker();
		using _identity = spyOn(failures, "newAttemptId").mockReturnValue(
			"restore",
		);
		const held = Promise.withResolvers<void>();
		const admission = session(() => {
			if (isRecoveryPending()) held.resolve();
			return awaitRecoveryBarrier();
		});
		const sent: string[] = [];
		const reports: string[] = [];
		using _start = spyOn(owner, "startStreamSession").mockImplementation(
			admission.start,
		);
		using _validate = spyOn(streaming, "validateConfig").mockResolvedValue({
			pipeline: {
				source: "hdmi",
				name: "Host",
				hardware: "generic",
				description: "Host",
				supportsAudio: false,
				supportsResolutionOverride: false,
				supportsFramerateOverride: false,
				audio_kind: "none",
			},
			srtlaAddr: "192.0.2.2",
			srtlaPort: 5000,
			streamid: "host",
			relaySelectionCurrent: undefined,
		});
		using _resolve = spyOn(srtla, "resolveSrtla").mockResolvedValue(
			"192.0.2.2",
		);
		using _prepare = spyOn(
			preparation,
			"prepareSrtlaIpAddresses",
		).mockResolvedValue({
			ok: true,
			generation: 1,
			changed: true,
			sidecarPath: "memory",
		});
		using _launch = spyOn(engine, "startStream").mockImplementation(
			async (_pipeline, _addr, _port, _id, _audio, attemptId, config) => {
				sent.push(`${attemptId}:${config?.composition ? "layout" : "primary"}`);
				if (sent.length === 1) {
					// The secondary refusal is an engine reply to an already written Start.
					noteStartSubmitted();
					beginRecoveryBarrier();
					throw new StreamStartFailure({
						attemptId: "restore",
						class: "capture_source_unavailable",
						captureCause: "secondary-unavailable",
						phase: "start-rpc",
						retriable: false,
					});
				}
				return { success: true };
			},
		);
		const restoring = runStreamRestoration({
			marker: armed,
			runtimeState: async () => "idle",
			lifecycleState: () => "idle",
			publish: (event) => reports.push(event.result),
		});
		try {
			await Promise.race([restoring, held.promise]);
			expect(sent).toEqual(["restore:layout"]);
			expect(armed.writes).toEqual([]);
			expect(reports).toEqual([]);
			if (action === "stop") {
				await admission.stop("operator");
				expect(await restoring).toEqual({
					result: "blocked",
					reason: "start_cancelled",
				});
				expect(sent).toEqual(["restore:layout"]);
				expect(armed.writes).toEqual([]);
				expect(reports).toEqual([]);
			} else {
				completeRecoveryBarrier();
				expect((await restoring).result).toBe("recovered");
				expect(sent).toEqual(["restore:layout", "restore:primary"]);
				expect(armed.writes).toHaveLength(1);
				expect(reports).toEqual(["recovered"]);
			}
		} finally {
			resetRecoveryBarrier();
			await restoring;
			await retireGenerationResources(admission.snapshot().generation);
		}
	},
);

test.each([
	"valid",
	"spent",
	"shutdown",
	"different boot",
	"malformed",
	"missing",
])(
	"only an eligible restoration advertises Stop during replay: %s",
	async (kind) => {
		const fixture = marker();
		const raw = JSON.parse(fixture.readMarker());
		if (kind === "spent")
			raw.attempt = {
				outcome: "failed",
				at: 2,
				elapsedMs: 1,
				withinBound: true,
			};
		if (kind === "shutdown") raw.plannedShutdown = { reason: "reboot", at: 2 };
		if (kind === "different boot")
			raw.bootId = "22222222-1111-4111-8111-111111111111";
		const text =
			kind === "malformed"
				? "{"
				: kind === "missing"
					? undefined
					: JSON.stringify(raw);
		using _read = spyOn(
			defaultArmedStreamMarkerDeps,
			"readMarker",
		).mockReturnValue(text);
		using _boot = spyOn(
			defaultArmedStreamMarkerDeps,
			"readBootId",
		).mockImplementation(fixture.readBootId);
		using remove = spyOn(
			defaultArmedStreamMarkerDeps,
			"removeMarker",
		).mockImplementation(() => {});
		using write = spyOn(
			defaultArmedStreamMarkerDeps,
			"writeMarker",
		).mockImplementation(() => {});
		const entered = Promise.withResolvers<void>();
		beginRecoveryBarrier();
		const work = runStreamRestoration({
			runtimeState: async () => "idle",
			lifecycleState: () => "idle",
			awaitRecovery: () => {
				entered.resolve();
				return awaitRecoveryBarrier();
			},
			launch: async () => ({ ok: true }),
			publish: () => {},
		});
		try {
			await entered.promise;
			expect(intent.automaticStartPending()).toBe(kind === "valid");
			expect(remove).not.toHaveBeenCalled();
			expect(write).not.toHaveBeenCalled();
		} finally {
			intent.noteOperatorStopIntent();
			completeRecoveryBarrier();
			await work;
		}
		expect(intent.automaticStartPending()).toBe(false);
	},
);

test("disabling autostart ends the wait for the main camera", async () => {
	using f = bootFixture();
	using _list = spyOn(
		capabilities,
		"defaultFetchEngineDevices",
	).mockRejectedValue(new Error("no answer"));
	using timers = spyOn(globalThis, "setTimeout");
	using cleared = spyOn(globalThis, "clearTimeout");
	const config = getConfig();
	config.source_stable_id = "usb:away";
	try {
		await f.trigger();
		const wait = timers.mock.calls.findIndex(
			([, ms]) => ms === AUTOSTART_CAMERA_TIMEOUT,
		);
		const timer = timers.mock.results[wait]?.value;
		expect(timer).toBeDefined();
		expect(intent.automaticStartPending()).toBe(true);
		await change(false);
		await turn();
		await change(true);

		expect(cleared).toHaveBeenCalledWith(timer);
		expect(intent.automaticStartPending()).toBe(false);
		expect(f.start).not.toHaveBeenCalled();
	} finally {
		delete config.source_stable_id;
	}
});

test("a link retry keeps Stop available and Stop retracts its timer", async () => {
	using _links = spyOn(srtla, "genSrtlaIpList").mockReturnValue([]);
	using timers = spyOn(globalThis, "setTimeout");
	using cleared = spyOn(globalThis, "clearTimeout");
	await autoStartStream();
	const timer = timers.mock.results.at(-1)?.value;
	expect(timer).toBeDefined();
	expect(intent.automaticStartPending()).toBe(true);
	intent.noteOperatorStopIntent();
	expect(cleared).toHaveBeenCalledWith(timer);
	expect(intent.automaticStartPending()).toBe(false);
});

test.each(["enabled", "disabled", "update", "restart"])(
	"boot eligibility %s is visible and cancellable before the trigger",
	async (kind) => {
		const config = getConfig();
		const { autostart, autostart_after_update } = config;
		const exists = fs.existsSync;
		using _exists = spyOn(fs, "existsSync").mockImplementation((path) =>
			path === AUTOSTART_CHECK_FILE ? kind === "restart" : exists(path),
		);
		using _write = spyOn(fs, "writeFileSync").mockImplementation(() => {});
		using note = spyOn(update, "takeUpdateReboot").mockReturnValue(
			kind === "update",
		);
		using links = spyOn(srtla, "genSrtlaIpList").mockReturnValue([]);
		try {
			config.autostart = kind !== "disabled";
			config.autostart_after_update = false;
			const current = intent.captureOperatorStopIntent();
			const boot = prepareBootAutostart(current);
			expect(intent.automaticStartPending()).toBe(kind === "enabled");
			await session().stop("operator");
			await checkAutoStartStream(current, boot);
			expect(note).toHaveBeenCalledTimes(1);
			expect(links).not.toHaveBeenCalled();
			expect(intent.automaticStartPending()).toBe(false);
		} finally {
			Object.assign(config, { autostart, autostart_after_update });
		}
	},
);
