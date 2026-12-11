import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CerastreamRpcError } from "@ceralive/cerastream";
import type { LifecycleState } from "@ceraui/rpc/schemas";
import { z } from "zod";

import { getConfig } from "../modules/config.ts";
import * as events from "../modules/events/emit.ts";
import { wireActiveProfileReporter } from "../modules/remote-control/active-profile-wiring.ts";
import { initControlChannel } from "../modules/remote-control/channel.ts";
import { defaultArmedStreamMarkerDeps } from "../modules/streaming/armed-stream-marker.ts";
import {
	initEngineConnection,
	settleEngineReconnect,
	stopEngineReconnect,
} from "../modules/streaming/engine-reconnect.ts";
import {
	getStreamLifecycleState,
	seedStreamLifecycleState,
	updateStreamLifecycleState,
} from "../modules/streaming/stream-lifecycle-status.ts";
// The orchestrator singleton must load before its production deps module.
import "../modules/streaming/stream-session-orchestrator.ts";

import {
	type ActiveProfileReport,
	configureActiveProfileReporter,
	reportActiveProfile,
	resetActiveProfileReporter,
} from "../modules/remote-control/active-profile-reporter.ts";
import {
	ACTIVE_PROFILE_STATUS,
	STATUS_TYPES,
	StatusSchema,
} from "../modules/remote-control/protocol.ts";
import {
	type ControlChannel,
	isRelayable,
	RELAYABLE_TYPES,
	resetStatusRelay,
	setControlChannel,
} from "../modules/remote-control/status-relay.ts";
import { runStreamRestoration } from "../modules/streaming/stream-restoration.ts";
import { streamSessionProductionDeps } from "../modules/streaming/stream-session-production.ts";
import {
	isStreamReconciliationCompleted,
	noteStreamReconciliationCompleted,
	setStreamReconciliationCompletedForTest,
} from "../modules/system/stream-reconciliation-latch.ts";
import { idleProductionHarness } from "./helpers/stream-idle-production.ts";

const BALANCED = {
	presetId: "balanced",
	latencyMs: 2000,
	fecEnabled: false,
	recoveryMode: "standard",
} as const satisfies ActiveProfileReport;

/**
 * The platform's authoritative `device.activeProfile` payload shape mirrored
 * locally (Rule D: no cross-repo import). Kept field-for-field in sync with
 * ceralive-platform `ActiveProfilePayloadSchema` / `StreamConfigSchema` — the
 * config NESTS under a `config` key with exactly presetId/latencyMs/fecEnabled/
 * recoveryMode. A bare-config payload or `profileId` field must NOT satisfy it.
 */
const platformActiveProfilePayloadSchema = z.object({
	config: z.object({
		presetId: z.string().min(1),
		latencyMs: z.number().int().nonnegative(),
		fecEnabled: z.boolean(),
		recoveryMode: z.enum(["standard", "bandwidth-saver"]),
	}),
});

/** A fake control channel that records every frame it is asked to send. */
function makeChannel(connected = true): ControlChannel & { frames: unknown[] } {
	const frames: unknown[] = [];
	return {
		frames,
		isConnected: () => connected,
		sendFrame: (frame: unknown) => {
			frames.push(frame);
			return true;
		},
	};
}

beforeEach(() => {
	resetActiveProfileReporter();
	resetStatusRelay();
});

afterEach(() => {
	resetActiveProfileReporter();
	resetStatusRelay();
});

describe("device.activeProfile — registry membership", () => {
	test("is an advertised status + relayable type", () => {
		expect([...STATUS_TYPES]).toContain("device.activeProfile");
		expect([...RELAYABLE_TYPES]).toContain("device.activeProfile");
		expect(isRelayable(ACTIVE_PROFILE_STATUS)).toBe(true);
		expect(ACTIVE_PROFILE_STATUS).toBe("device.activeProfile");
	});
});

describe("reportActiveProfile — emitted payload shape", () => {
	test("emits the config NESTED under payload.config with the four StreamConfig fields", () => {
		const captured: { type: string; data: unknown }[] = [];
		configureActiveProfileReporter({
			readActiveProfile: () => BALANCED,
			broadcast: (type, data) => {
				captured.push({ type, data });
				return true;
			},
		});

		const emitted = reportActiveProfile();

		expect(emitted).toBe(true);
		expect(captured).toHaveLength(1);
		expect(captured[0]?.type).toBe("device.activeProfile");
		expect(captured[0]?.data).toEqual({
			config: {
				presetId: "balanced",
				latencyMs: 2000,
				fecEnabled: false,
				recoveryMode: "standard",
			},
		});
	});

	test("the emitted full relay frame parses as a spec §8 status frame nested under config", () => {
		wireActiveProfileReporter();
		configureActiveProfileReporter({
			readActiveProfile: () => BALANCED,
		});
		const channel = makeChannel();
		setControlChannel(channel);

		reportActiveProfile();

		expect(channel.frames).toHaveLength(1);
		const frame = StatusSchema.parse(channel.frames[0]);
		expect(frame.v).toBe(1);
		expect(frame.kind).toBe("status");
		expect(frame.type).toBe("device.activeProfile");
		expect(typeof frame.cid).toBe("string");
		expect(Number.isInteger(frame.seq)).toBe(true);
		expect(frame.seq).toBeGreaterThanOrEqual(0);
		expect(frame.payload).toEqual({
			config: {
				presetId: "balanced",
				latencyMs: 2000,
				fecEnabled: false,
				recoveryMode: "standard",
			},
		});
		// The exact platform shape accepts the emitter's payload.
		expect(
			platformActiveProfilePayloadSchema.safeParse(frame.payload).success,
		).toBe(true);
	});
});

describe("reportActiveProfile — no-change de-dup (no spam)", () => {
	test("a second report with an unchanged config emits nothing", () => {
		const captured: unknown[] = [];
		configureActiveProfileReporter({
			readActiveProfile: () => BALANCED,
			broadcast: (_type, data) => {
				captured.push(data);
				return true;
			},
		});

		expect(reportActiveProfile()).toBe(true);
		expect(reportActiveProfile()).toBe(false);
		expect(captured).toHaveLength(1);
	});

	test("a changed config emits again", () => {
		const captured: unknown[] = [];
		let current: ActiveProfileReport = BALANCED;
		configureActiveProfileReporter({
			readActiveProfile: () => current,
			broadcast: (_type, data) => {
				captured.push(data);
				return true;
			},
		});

		expect(reportActiveProfile()).toBe(true);
		current = { ...BALANCED, presetId: "low-latency", latencyMs: 500 };
		expect(reportActiveProfile()).toBe(true);
		expect(captured).toHaveLength(2);
	});
});

describe("reportActiveProfile — reconnect force re-emit", () => {
	test("force re-emits an unchanged config (hub lost the snapshot on disconnect)", () => {
		const captured: unknown[] = [];
		configureActiveProfileReporter({
			readActiveProfile: () => BALANCED,
			broadcast: (_type, data) => {
				captured.push(data);
				return true;
			},
		});

		expect(reportActiveProfile()).toBe(true);
		// Same config, but a (re)connect must re-seed the hub.
		expect(reportActiveProfile({ force: true })).toBe(true);
		expect(captured).toHaveLength(2);
	});
});

describe("reportActiveProfile — a profile the device cannot vouch for", () => {
	test("is never claimed, even on reconnect, and the next settled report re-seeds the hub", () => {
		const captured: unknown[] = [];
		let current: ActiveProfileReport | undefined = BALANCED;
		configureActiveProfileReporter({
			readActiveProfile: () => current,
			broadcast: (_type, data) => {
				captured.push(data);
				return true;
			},
		});

		expect(reportActiveProfile()).toBe(true);
		// The link drops and comes back while a Start or Stop is in flight.
		current = undefined;
		expect(reportActiveProfile({ force: true })).toBe(false);
		// It settles on the same profile: the hub, which lost it, hears it again.
		current = BALANCED;
		expect(reportActiveProfile()).toBe(true);
		expect(captured).toEqual([{ config: BALANCED }, { config: BALANCED }]);
	});
});

describe("device.activeProfile — reported from the stream lifecycle", () => {
	const SAVED = {
		stream_profile: "balanced",
		srt_latency: 2000,
		fec_enabled: false,
		recovery_mode: "standard",
	} as const;
	let prior: ReturnType<typeof getConfig>;
	let priorLifecycle: LifecycleState;
	let emit: ReturnType<typeof spyOn<typeof events, "emitEvent">>;
	let channel: ReturnType<typeof makeChannel>;

	beforeEach(() => {
		prior = { ...getConfig() };
		priorLifecycle = getStreamLifecycleState();
		Object.assign(getConfig(), SAVED);
		emit = spyOn(events, "emitEvent").mockImplementation(() => undefined);
		wireActiveProfileReporter();
		channel = makeChannel();
		setControlChannel(channel);
	});

	afterEach(() => {
		emit.mockRestore();
		seedStreamLifecycleState(priorLifecycle);
		for (const key of Object.keys(getConfig()))
			if (!(key in prior)) Reflect.deleteProperty(getConfig(), key);
		Object.assign(getConfig(), prior);
	});

	const reported = () =>
		channel.frames
			.map((frame) => StatusSchema.parse(frame))
			.filter((frame) => frame.type === ACTIVE_PROFILE_STATUS)
			.map((frame) => frame.payload);

	test.each([
		["starting", "streaming"],
		["stopping", "idle"],
		["reconciling", "streaming"],
		["stop_failed", "idle"],
	] as const)(
		"a reconnect while %s claims nothing; the hub hears the profile again once it settles into %s",
		(inFlight, settled) => {
			updateStreamLifecycleState("streaming", false, BALANCED);
			// Connected while live, as the control channel's open does.
			reportActiveProfile({ force: true });
			seedStreamLifecycleState(inFlight);
			// The hub starts a fresh snapshot on reconnect: it shows its waiting state.
			reportActiveProfile({ force: true });
			expect(reported()).toEqual([{ config: BALANCED }]);
			streamSessionProductionDeps.setLifecycleState?.(
				settled,
				settled === "streaming" ? BALANCED : undefined,
			);
			expect(reported()).toEqual([{ config: BALANCED }, { config: BALANCED }]);
		},
	);

	test.each(["idle", "streaming", "reconfiguring"] as const)(
		"a reconnect while %s reports the profile at once",
		(state) => {
			if (state === "idle") seedStreamLifecycleState(state);
			else {
				updateStreamLifecycleState("streaming", false, BALANCED);
				updateStreamLifecycleState(state);
			}
			reportActiveProfile({ force: true });
			expect(reported()).toEqual([{ config: BALANCED }]);
		},
	);

	test("a save while the engine is accepting a Start does not become its live profile", async () => {
		const directory = await mkdtemp(join(tmpdir(), "active-profile-launch-"));
		const sentinel = process.env.CERALIVE_STREAMING_MARKER;
		process.env.CERALIVE_STREAMING_MARKER = join(directory, "streaming");
		const h = idleProductionHarness(directory, {
			setLifecycleState: streamSessionProductionDeps.setLifecycleState,
		});
		const accept = Promise.withResolvers<void>();
		h.engine.holdStart(accept.promise);
		try {
			const starting = h.start();
			await h.engine.startDispatched;
			getConfig().srt_latency = 3500;
			reportActiveProfile();
			expect(reported()).toEqual([]);
			accept.resolve();
			expect(await starting).toMatchObject({ result: "started" });
			expect(reported()).toEqual([{ config: BALANCED }]);
			reportActiveProfile({ force: true });
			expect(reported()).toEqual([{ config: BALANCED }, { config: BALANCED }]);
		} finally {
			accept.resolve();
			await h.session.stop("operator");
			await h.dispose();
			if (sentinel === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
			else process.env.CERALIVE_STREAMING_MARKER = sentinel;
			await rm(directory, { recursive: true, force: true });
		}
	});

	test("a live observation without accepted launch settings does not claim the saved profile", () => {
		seedStreamLifecycleState("reconciling");
		streamSessionProductionDeps.setLifecycleState?.("streaming");
		reportActiveProfile({ force: true });
		expect(reported()).toEqual([]);
	});

	test("a reconnect before boot reconciliation cannot advertise projected idle", () => {
		const prior = isStreamReconciliationCompleted();
		setStreamReconciliationCompletedForTest(false);
		try {
			seedStreamLifecycleState("idle");
			reportActiveProfile({ force: true });
			expect(reported()).toEqual([]);
		} finally {
			setStreamReconciliationCompletedForTest(prior);
		}
	});

	test("a boot observation may seed idle only after the engine positively answers", async () => {
		const prior = isStreamReconciliationCompleted();
		const directory = await mkdtemp(join(tmpdir(), "profile-boot-proof-"));
		const sentinel = process.env.CERALIVE_STREAMING_MARKER;
		process.env.CERALIVE_STREAMING_MARKER = join(directory, "streaming");
		setStreamReconciliationCompletedForTest(false);
		let observation: "unknown" | "idle" = "unknown";
		let runtimeProbes = 0;
		const monitor = new Map<ReturnType<typeof setTimeout>, () => void>();
		const h = idleProductionHarness(directory, {
			queryRuntime: async () => {
				runtimeProbes++;
				return observation;
			},
			setLifecycleState: streamSessionProductionDeps.setLifecycleState,
		});
		const tick = async () => {
			expect(monitor.size).toBe(1);
			const next = monitor.entries().next();
			if (next.done) throw new Error("missing healthy-engine monitor");
			const [timer, callback] = next.value;
			monitor.delete(timer);
			callback();
			await settleEngineReconnect();
		};
		try {
			await initEngineConnection({
				refreshCapabilities: async () => undefined,
				isEngineReachable: () => true,
				monitorControl: async () => true,
				reconcileLoss: h.session.reconcileLostSession,
				setTimer: (callback) => {
					const timer = setTimeout(callback, 0);
					clearTimeout(timer);
					monitor.set(timer, callback);
					return timer;
				},
				clearTimer: (timer) => monitor.delete(timer),
			});
			await h.session.reconcile();
			noteStreamReconciliationCompleted();
			expect(
				await runStreamRestoration({
					marker: {
						...defaultArmedStreamMarkerDeps,
						markerPath: join(directory, "armed-stream"),
					},
					awaitRecovery: async () => undefined,
					runtimeState: async () => {
						const state = await h.session.reconcile();
						return state === "idle" || state === "streaming"
							? state
							: "unknown";
					},
					lifecycleState: () => h.session.snapshot().state,
				}),
			).toEqual({ result: "blocked", reason: "no_marker" });
			expect(runtimeProbes).toBe(2);
			expect(h.session.snapshot().state).toBe("idle");
			reportActiveProfile({ force: true });
			expect(reported()).toEqual([]);
			observation = "idle";
			await tick();
			expect(reported()).toEqual([{ config: BALANCED }]);
			await tick();
			expect(runtimeProbes).toBe(3);
			expect(reported()).toEqual([{ config: BALANCED }]);
		} finally {
			stopEngineReconnect();
			setStreamReconciliationCompletedForTest(prior);
			await h.dispose();
			if (sentinel === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
			else process.env.CERALIVE_STREAMING_MARKER = sentinel;
			await rm(directory, { recursive: true, force: true });
		}
	});

	test("a legacy replacement Start keeps its first written profile after idle rollback and retry", async () => {
		const directory = await mkdtemp(join(tmpdir(), "profile-legacy-retry-"));
		const sentinel = process.env.CERALIVE_STREAMING_MARKER;
		process.env.CERALIVE_STREAMING_MARKER = join(directory, "streaming");
		const firstReply = Promise.withResolvers<void>();
		const h = idleProductionHarness(directory, {
			setLifecycleState: streamSessionProductionDeps.setLifecycleState,
			retryPolicy: {
				maxAttempts: 2,
				totalBudgetMs: 5000,
				baseDelayMs: 1,
				maxDelayMs: 1,
			},
			reportRetry: () => h.engine.loseStartReply(undefined),
		});
		h.engine.holdStart(firstReply.promise);
		h.engine.loseStartReply(
			new CerastreamRpcError(
				-32602,
				"capture temporarily busy",
				"cerastream.params.invalid",
				1,
				{
					capture_causes: [{ device: "/dev/video0", cause: "device_busy" }],
				},
			),
		);
		try {
			const restart = h.start("set-profile");
			await h.engine.startDispatched;
			Object.assign(getConfig(), {
				stream_profile: "custom",
				srt_latency: 3500,
				fec_enabled: true,
				recovery_mode: "bandwidth-saver",
			});
			firstReply.resolve();
			expect(await restart).toMatchObject({ result: "started" });
			expect(h.engine.clients[0]?.calls).toContain("stop");
			expect(h.engine.startRequests.map(({ srt }) => srt.latency_ms)).toEqual([
				2000, 2000,
			]);
			expect(reported()).toEqual([{ config: BALANCED }]);
			expect(getConfig().srt_latency).toBe(3500);
		} finally {
			firstReply.resolve();
			await h.session.stop("operator");
			await h.dispose();
			if (sentinel === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
			else process.env.CERALIVE_STREAMING_MARKER = sentinel;
			await rm(directory, { recursive: true, force: true });
		}
	});

	test.each([1, 2])(
		"a settled report retries a refused send once (%i failed writes)",
		async (failures) => {
			let attempts = 0;
			setControlChannel({
				isConnected: () => true,
				sendFrame: (frame: unknown) => {
					if (
						StatusSchema.safeParse(frame).data?.type ===
							ACTIVE_PROFILE_STATUS &&
						++attempts <= failures
					)
						return false;
					channel.frames.push(frame);
					return true;
				},
			});
			seedStreamLifecycleState("stopping");
			reportActiveProfile({ force: true });
			streamSessionProductionDeps.setLifecycleState?.("idle");
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(attempts).toBe(2);
			expect(reported()).toEqual(failures === 1 ? [{ config: BALANCED }] : []);
			expect(reportActiveProfile()).toBe(failures === 2);
			expect(reported()).toEqual([{ config: BALANCED }]);
		},
	);

	test("a scheduled retry projects the current profile, not the refused frame", async () => {
		let refuse = true;
		setControlChannel({
			isConnected: () => true,
			sendFrame: (frame: unknown) => {
				if (
					StatusSchema.safeParse(frame).data?.type === ACTIVE_PROFILE_STATUS &&
					refuse
				) {
					refuse = false;
					return false;
				}
				channel.frames.push(frame);
				return true;
			},
		});
		seedStreamLifecycleState("idle");
		reportActiveProfile();
		getConfig().srt_latency = 3500;
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(reported()).toEqual([{ config: { ...BALANCED, latencyMs: 3500 } }]);
	});

	test("a settled profile retries when the real channel's first socket write throws", async () => {
		const frames: unknown[] = [];
		const opened = Promise.withResolvers<() => void>();
		let refuse = true;
		resetStatusRelay();
		seedStreamLifecycleState("starting");
		try {
			await initControlChannel({
				canDial: () => true,
				resolveEndpoint: () => ({
					url: "wss://test.invalid",
					host: "test.invalid",
					pinned: true,
				}),
				getControlToken: () => undefined,
				createSocket: () => ({
					send: (data, complete) => {
						const frame: unknown = JSON.parse(data);
						if (
							StatusSchema.safeParse(frame).data?.type !== ACTIVE_PROFILE_STATUS
						) {
							complete();
							return;
						}
						if (refuse) {
							refuse = false;
							throw new Error("socket refused the write");
						}
						frames.push(frame);
						complete();
					},
					ping: () => undefined,
					close: () => undefined,
					onOpen: opened.resolve,
					onClose: () => undefined,
					onMessage: () => undefined,
					onError: () => undefined,
				}),
			});
			(await opened.promise)();
			streamSessionProductionDeps.setLifecycleState?.("idle");
			await Promise.resolve();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(frames.map((frame) => StatusSchema.parse(frame).payload)).toEqual([
				{ config: BALANCED },
			]);
		} finally {
			await initControlChannel({ canDial: () => false });
			resetStatusRelay();
		}
	});

	test("callback errors are not delivery and a replacement payload gets its own bounded retry", async () => {
		const written: unknown[] = [];
		const pending: Array<(failure?: Error) => void> = [];
		const opened = Promise.withResolvers<() => void>();
		const nextTurn = async () => {
			await Promise.resolve();
			await new Promise<void>((resolve) => setImmediate(resolve));
		};
		resetStatusRelay();
		seedStreamLifecycleState("starting");
		try {
			await initControlChannel({
				canDial: () => true,
				resolveEndpoint: () => ({
					url: "wss://test.invalid",
					host: "test.invalid",
					pinned: true,
				}),
				getControlToken: () => undefined,
				createSocket: () => ({
					send: (data, complete?: (error?: Error) => void) => {
						const parsed = StatusSchema.safeParse(JSON.parse(data));
						if (parsed.data?.type !== ACTIVE_PROFILE_STATUS) {
							complete?.();
							return;
						}
						pending.push((failure) => {
							if (failure === undefined) written.push(parsed.data?.payload);
							complete?.(failure);
						});
					},
					ping: () => undefined,
					close: () => undefined,
					onOpen: opened.resolve,
					onClose: () => undefined,
					onMessage: () => undefined,
					onError: () => undefined,
				}),
			});
			(await opened.promise)();
			streamSessionProductionDeps.setLifecycleState?.("idle");
			// A reports once, fails, and its scheduled retry becomes B's first write.
			pending.shift()?.(new Error("write A failed"));
			getConfig().srt_latency = 3500;
			reportActiveProfile();
			await nextTurn();
			expect(pending).toHaveLength(1);
			pending.shift()?.(new Error("write B failed"));
			await nextTurn();
			expect(pending).toHaveLength(1);
			pending.shift()?.();
			await nextTurn();
			reportActiveProfile();
			expect(pending).toHaveLength(0);
			expect(written).toEqual([{ config: { ...BALANCED, latencyMs: 3500 } }]);
		} finally {
			await initControlChannel({ canDial: () => false });
			resetStatusRelay();
		}
	});
});

describe("device.activeProfile — negative shape guards", () => {
	test("a bare-config payload (no `config` nesting) FAILS the platform shape", () => {
		// The exact fields, but NOT nested under `config` — the platform silently
		// ignores this (drift never fires), so the emitter must never produce it.
		const bare = {
			presetId: "balanced",
			latencyMs: 2000,
			fecEnabled: false,
			recoveryMode: "standard",
		};
		expect(platformActiveProfilePayloadSchema.safeParse(bare).success).toBe(
			false,
		);
	});

	test("`profileId` instead of `presetId` FAILS the platform shape", () => {
		const wrongField = {
			config: {
				profileId: "balanced",
				latencyMs: 2000,
				fecEnabled: false,
				recoveryMode: "standard",
			},
		};
		expect(
			platformActiveProfilePayloadSchema.safeParse(wrongField).success,
		).toBe(false);
	});

	test("a status frame missing `seq` FAILS StatusSchema.parse", () => {
		const noSeq = {
			v: 1,
			kind: "status",
			type: "device.activeProfile",
			cid: "11111111-1111-4111-8111-111111111111",
			payload: { config: BALANCED },
		};
		expect(StatusSchema.safeParse(noSeq).success).toBe(false);
	});
});
