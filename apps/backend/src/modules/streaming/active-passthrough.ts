/*
    CeraUI - web UI for the CeraLive project
    Copyright (C) 2024-2025 CeraLive project

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

/*
 * Raw active_encode event bridge (Todo 18/19).
 *
 * cerastream reports several `active_encode` fields on the `status` event that the
 * in-repo `@ceraui/cerastream` client's `activeEncodeSchema` predates, so its
 * typed `subscribeEvents` Zod-STRIPS them before the backend's `handleEvent` ever
 * sees them (the same schema constraint the hardware-kind provider
 * works around for `platform.hardware_kind`). The typed telemetry path therefore
 * can never surface these fields.
 *
 * This module is the RAW read side of the todo-16(F) bridge: ONE persistent
 * control-socket connection that runs `hello` → `subscribe-events` and reads each
 * `status` line as raw NDJSON. It caches:
 *
 *   - `active_encode.passthrough` (Todo 18, schema 0.5.0) → `getActivePassthrough()`,
 *     overlaid onto the status snapshot so the Live UI can show "Passthrough active".
 *   - `active_encode.frames_emitted` + `pipeline_playing` (Todo 19, schema 0.7.0) →
 *     `getActiveEncodeLiveness()`, the truthful frame-advancement signal the health
 *     rollup consumes (a monotonic counter increasing across two consecutive status
 *     heartbeats = advancing; a flat counter for a frame interval = stalled). Idle/legacy → the
 *     cache is cleared/absent so the fields simply stay undefined.
 *
 * WHAT CLEARS THE CACHES — a SESSION boundary, never a CONNECTION blip.
 *
 * Both caches describe the SESSION (what the engine is encoding), not this
 * module's socket (how we happen to be reading it). Those are different
 * lifetimes, and conflating them made the health rollup lie: this bridge holds
 * its OWN persistent connection, so its `close`/`error` fire on any transient
 * reconnect — an engine restart, a socket hiccup, a slow read — none of which
 * says anything about whether video is still flowing. Wiping `cachedLiveness`
 * there erased a REAL, correctly-stalled frame counter, and `collectRealLiveness`
 * read the resulting `undefined` as the genuine cold-start case and fell back to
 * raw process liveness. Confirmed live during a Wave H HDMI mid-stream unplug:
 * health reported the frozen counter as `degraded` for several seconds, then
 * flipped to `state: "healthy"`, `frames: {advancing: true, count: null}` the
 * instant the bridge reconnected — while the receiver had already errored out
 * and the kernel reported no HDMI signal at all.
 *
 * So the ONLY clearing paths are:
 *
 *   - `readStreamingFalse(msg)` in `onLine` — an engine-AUTHORED status event
 *     saying the session ended. That is ground truth and clears immediately.
 *   - a fresh stream start (`streamloop/start-stream.ts`, beside
 *     `clearStreamProcessExit()`) — so a new session never inherits the previous
 *     one's counter.
 *   - `stopActivePassthroughBridge()` — process teardown, nothing left to describe.
 *
 * A dropped socket is NOT one of them. The retained reading ages out on its own:
 * `lastStatusAtMs` stops advancing, and `health.ts`'s `FRAMES_FRESHNESS_MS`
 * window turns it into `advancing: false` (degraded) — the honest verdict, and
 * the mechanism the cache wipe was bypassing.
 */

import { join } from "node:path";

import { logger as defaultLogger } from "../../helpers/logger.ts";
import { setup } from "../setup.ts";
import { reportEngineState } from "./lifecycle-indicators.ts";
import { getStreamingProcesses } from "./streamloop/process-runner.ts";

const CERASTREAM_PROTOCOL = "cerastream-ipc/1";
const DEFAULT_IPC_DIR = "/run/cerastream";
const CONTROL_SOCKET_NAME = "control.sock";
const IPC_DIR_ENV = "CERASTREAM_IPC_DIR";

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

function resolveControlSocketPath(): string {
	if (setup.cerastream_socket) return setup.cerastream_socket;
	const dir = process.env[IPC_DIR_ENV];
	return join(
		dir && dir.length > 0 ? dir : DEFAULT_IPC_DIR,
		CONTROL_SOCKET_NAME,
	);
}

/**
 * Read the authoritative `active_encode.passthrough` boolean off a raw `status`
 * event notification. Returns `undefined` for a non-status frame, a heartbeat
 * without `active_encode`, or a frame whose `passthrough` is absent — so a
 * bare/legacy heartbeat never clobbers a known value with a false negative.
 */
export function readPassthroughFromEvent(msg: unknown): boolean | undefined {
	if (typeof msg !== "object" || msg === null) return undefined;
	const params = (msg as { params?: unknown }).params;
	if (typeof params !== "object" || params === null) return undefined;
	if ((params as { type?: unknown }).type !== "status") return undefined;
	const ae = (params as { active_encode?: unknown }).active_encode;
	if (typeof ae !== "object" || ae === null) return undefined;
	const pt = (ae as { passthrough?: unknown }).passthrough;
	return typeof pt === "boolean" ? pt : undefined;
}

/**
 * Whether a raw `status` event reports the stream as no longer streaming, so the
 * bridge can clear its cached passthrough value on stop.
 */
export function readStreamingFalse(msg: unknown): boolean {
	if (typeof msg !== "object" || msg === null) return false;
	const params = (msg as { params?: unknown }).params;
	if (typeof params !== "object" || params === null) return false;
	if ((params as { type?: unknown }).type !== "status") return false;
	return (params as { streaming?: unknown }).streaming === false;
}

let cachedPassthrough: boolean | undefined;

/** The live session's authoritative passthrough state, or `undefined` when unknown. */
export function getActivePassthrough(): boolean | undefined {
	return cachedPassthrough;
}

/** Session-boundary/teardown seam: drop the cached value. */
export function resetActivePassthrough(): void {
	cachedPassthrough = undefined;
}

/** The engine's frame-liveness telemetry, folded from consecutive `status` events. */
export interface ActiveEncodeLiveness {
	/** The last-reported cumulative egress-buffer counter. */
	framesEmitted: number | undefined;
	/**
	 * Whether the counter increased. An early repeat during frame flow keeps
	 * the previous verdict, including `undefined` on the first reading.
	 */
	framesAdvancing: boolean | undefined;
	/** Whether the pipeline was in GStreamer PLAYING on the last `status` event. */
	pipelinePlaying: boolean | undefined;
	/** Wall-clock ms of the last `status` event received (the freshness clock). */
	lastStatusAtMs: number;
	/** Wall-clock ms of this session's first `status` event. */
	firstStatusAtMs: number;
	/** Whether this session has shown frame flow beyond the first buffer. */
	produced: boolean;
}

/**
 * Read the liveness pair (`frames_emitted` / `pipeline_playing`) off a raw
 * `status` event's `active_encode`. Returns `undefined` for a non-status frame or
 * one with no `active_encode`, so a bare/legacy heartbeat never clobbers a known
 * value. Each field is independently optional (a legacy engine omits both).
 */
export function readLivenessFromEvent(msg: unknown) {
	if (typeof msg !== "object" || msg === null) return undefined;
	const params = (msg as { params?: unknown }).params;
	if (typeof params !== "object" || params === null) return undefined;
	if ((params as { type?: unknown }).type !== "status") return undefined;
	const ae = (params as { active_encode?: unknown }).active_encode;
	if (typeof ae !== "object" || ae === null) return undefined;
	const frames = (ae as { frames_emitted?: unknown }).frames_emitted;
	const playing = (ae as { pipeline_playing?: unknown }).pipeline_playing;
	const fps = "framerate" in ae ? ae.framerate : undefined;
	const out: {
		framesEmitted?: number;
		pipelinePlaying?: boolean;
		framerate?: number;
	} = {};
	if (typeof fps === "number" && Number.isFinite(fps) && fps >= 1) {
		out.framerate = fps;
	}
	if (typeof frames === "number" && Number.isFinite(frames) && frames >= 0) {
		out.framesEmitted = frames;
	}
	if (typeof playing === "boolean") out.pipelinePlaying = playing;
	return out;
}

/**
 * Whether the frame counter advanced between two reads. `undefined` (unknown)
 * until both a previous and current count exist — never guess advancement from a
 * single read.
 */
export function framesAdvancedBetween(
	previous: number | undefined,
	current: number | undefined,
): boolean | undefined {
	if (previous === undefined || current === undefined) return undefined;
	return current > previous;
}

let cachedLiveness: ActiveEncodeLiveness | undefined;
let countSinceMs = 0;

/**
 * The live session's frame-liveness telemetry, or `undefined` when no `status`
 * heartbeat carrying it has arrived (idle, legacy engine, or not yet connected).
 * The health rollup reads this + its own freshness clock to derive
 * `frames.advancing` truthfully.
 */
export function getActiveEncodeLiveness(): ActiveEncodeLiveness | undefined {
	return cachedLiveness;
}

/**
 * Session-boundary/teardown seam: drop the cached liveness telemetry. Called by
 * a fresh stream start so a new session cannot inherit the previous session's
 * frame counter. NOT a reconnect hook — see the module header.
 */
export function resetActiveEncodeLiveness(): void {
	cachedLiveness = undefined;
}

/**
 * Fold one raw `status` event into the liveness cache: refresh the timestamp,
 * compute advancement against the prior counter, and carry forward
 * `pipeline_playing`. A non-status frame (or one without `active_encode`) is
 * ignored, so a bare heartbeat never resets the freshness clock or the counter.
 */
function ingestLiveness(msg: unknown, now: number = Date.now()): void {
	const live = readLivenessFromEvent(msg);
	if (live === undefined) return;
	const previousCount = cachedLiveness?.framesEmitted;
	const framesEmitted = live.framesEmitted ?? previousCount;
	// Camera transitions can arrive between frames. Anchor to the first sight
	// of this count, not the last status, so a burst cannot hide a stall.
	if (framesEmitted !== previousCount) countSinceMs = now;
	const earlyRepeat =
		cachedLiveness?.produced &&
		live.framesEmitted === previousCount &&
		live.framerate !== undefined &&
		now >= countSinceMs &&
		now - countSinceMs < 1_000 / live.framerate;
	const framesAdvancing =
		live.framesEmitted === undefined || earlyRepeat
			? cachedLiveness?.framesAdvancing
			: framesAdvancedBetween(previousCount, live.framesEmitted);
	const pipelinePlaying =
		live.pipelinePlaying ?? cachedLiveness?.pipelinePlaying;
	cachedLiveness = {
		framesEmitted,
		framesAdvancing,
		pipelinePlaying,
		lastStatusAtMs: now,
		firstStatusAtMs: cachedLiveness?.firstStatusAtMs ?? now,
		// The Live edge and first telemetry sample can see the same first buffer.
		produced:
			(cachedLiveness?.produced ?? false) ||
			(framesEmitted === undefined
				? pipelinePlaying === true
				: framesEmitted > 1),
	};
}

/** Test seam: fold a raw `status` frame as if the socket delivered it. */
export function ingestLivenessForTest(msg: unknown, now?: number): void {
	ingestLiveness(msg, now);
}

interface BridgeDeps {
	socketPath: string;
	connect: typeof Bun.connect;
	warn: (message: string) => void;
	/**
	 * Report the live engine reachability edge — this bridge holds the one
	 * persistent engine control connection, so its socket close/reconnect IS the
	 * real-time mid-stream engine crash/recovery signal. Reachability is gated on
	 * `isStreaming` inside the reporter (an idle drop never toasts).
	 */
	onEngineReachable: (reachable: boolean) => void;
}

function defaultDeps(): BridgeDeps {
	return {
		socketPath: resolveControlSocketPath(),
		connect: Bun.connect,
		warn: (message) => defaultLogger.warn(message),
		onEngineReachable: (reachable) =>
			reportEngineState({
				isStreaming: getStreamingProcesses().length > 0,
				reachable,
			}),
	};
}

let running = false;
let stopRequested = false;
let activeSocket: Awaited<ReturnType<typeof Bun.connect>> | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Start the persistent raw passthrough event bridge. Idempotent — a second call
 * while running is a no-op. Never throws (boot fail-soft): a connect failure just
 * schedules a bounded-backoff retry, so an engine that is not up yet is picked up
 * once it appears. `partialDeps` is a test seam.
 */
export function startActivePassthroughBridge(
	partialDeps: Partial<BridgeDeps> = {},
): void {
	if (running) return;
	running = true;
	stopRequested = false;
	const deps = { ...defaultDeps(), ...partialDeps };
	let backoff = RECONNECT_MIN_MS;

	const scheduleReconnect = (): void => {
		if (stopRequested) return;
		reconnectTimer = setTimeout(() => void connectOnce(), backoff);
		backoff = Math.min(backoff * 2, RECONNECT_MAX_MS);
	};

	const connectOnce = async (): Promise<void> => {
		if (stopRequested) return;
		let buffer = "";
		let nextId = 1;
		const onLine = (line: string): void => {
			let msg: unknown;
			try {
				msg = JSON.parse(line);
			} catch {
				return;
			}
			// A genuine session boundary, authored by the engine itself: the stream
			// is over, so the cached session state describes nothing and is dropped
			// at once. This is the ONLY mid-run clearing path (see the module header).
			if (readStreamingFalse(msg)) {
				cachedPassthrough = undefined;
				cachedLiveness = undefined;
				return;
			}
			const pt = readPassthroughFromEvent(msg);
			if (pt !== undefined) cachedPassthrough = pt;
			ingestLiveness(msg);
		};
		try {
			activeSocket = await deps.connect({
				unix: deps.socketPath,
				socket: {
					data: (_s, chunk) => {
						buffer += chunk.toString("utf8");
						let nl = buffer.indexOf("\n");
						while (nl !== -1) {
							const line = buffer.slice(0, nl);
							buffer = buffer.slice(nl + 1);
							if (line.length > 0) onLine(line);
							nl = buffer.indexOf("\n");
						}
					},
					// Losing THIS socket says nothing about the session behind it, so
					// neither cache is touched — the retained reading ages out through
					// `health.ts`'s freshness window instead (see the module header).
					close: () => {
						activeSocket = undefined;
						if (!stopRequested) deps.onEngineReachable(false);
						scheduleReconnect();
					},
					error: () => {
						activeSocket = undefined;
						if (!stopRequested) deps.onEngineReachable(false);
					},
				},
			});
		} catch {
			scheduleReconnect();
			return;
		}
		// A fresh connection resets the backoff so a later drop retries fast.
		backoff = RECONNECT_MIN_MS;
		deps.onEngineReachable(true);
		const write = (method: string, params: unknown): void => {
			activeSocket?.write(
				`${JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params })}\n`,
			);
			activeSocket?.flush();
		};
		write("hello", {
			protocol: CERASTREAM_PROTOCOL,
			client: "@ceraui/passthrough",
		});
		write("subscribe-events", { topics: ["status"] });
	};

	void connectOnce();
}

/** Stop the bridge and drop the cached value. Idempotent. */
export function stopActivePassthroughBridge(): void {
	stopRequested = true;
	running = false;
	if (reconnectTimer) clearTimeout(reconnectTimer);
	reconnectTimer = undefined;
	try {
		activeSocket?.end();
	} catch {
		// best-effort close; the process is tearing down.
	}
	activeSocket = undefined;
	cachedPassthrough = undefined;
	cachedLiveness = undefined;
}
