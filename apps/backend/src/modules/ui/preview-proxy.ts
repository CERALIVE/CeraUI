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

/**
 * Backend preview-proxy WebSocket handler (Task 20).
 *
 * The browser NEVER dials the cerastream engine's loopback preview socket
 * directly — it dials the CeraUI backend origin at `PREVIEW_WS_PATH`, and this
 * handler proxies frames to/from the engine's loopback socket. Single-origin:
 * the preview travels the same authenticated path as the RPC socket, so a remote
 * operator behind a reverse proxy needs no second port exposed.
 *
 * Auth is resolved AFTER the upgrade (a browser cannot observe a pre-upgrade HTTP
 * refusal): the socket carries a single-use token, and `open` consumes it, closing
 * with `PREVIEW_CLOSE_UNAUTHORIZED` when it is invalid/expired/already used.
 *
 * Frames are a transparent passthrough (text control frames + binary access units)
 * in BOTH directions. The downstream (browser) leg is backpressure-aware: when the
 * client's buffered amount exceeds a bounded high-water mark forwarding pauses and
 * upstream frames are held in a BOUNDED drop-oldest queue (`preview-frame-queue.ts`)
 * — the newest MSE init segment is pinned and the latest fragments are kept, the
 * oldest media is evicted once the queue exceeds its frame/byte cap. A permanently
 * slow consumer therefore plateaus the proxy's memory instead of tearing the
 * preview down, and the browser resumes at the freshest media (a live-edge
 * skip-on-lag, paired with the frontend's live-edge seek policy).
 *
 * WebRTC signaling / preview-error text frames (Todo 16, ADR-0006:
 * `webrtc-offer`/`webrtc-ice`/`webrtc-connected`/`webrtc-failed`/`preview-error`)
 * ride the SAME socket. They are relayed transparently like every other frame, but
 * classified into the queue's never-dropped CONTROL lane so a backpressure
 * eviction can never drop a handshake frame and break the WebRTC session — they
 * are forwarded ahead of any queued media, in arrival order.
 *
 * The ONE frame that is not a byte-for-byte passthrough is the client→engine
 * `{action:"start"}` frame: its `input_id` is resolved through the SAME
 * stable-identity machinery `streaming.start` uses (see
 * `resolvePreviewStartFrame`), and for the selected camera a saved orientation
 * is added with the format and requested axes a Start would send (see
 * `previewStartCapture`).
 */

import { governingInputMode, orientationsOffered } from "@ceraui/rpc";
import {
	type InputMode,
	PREVIEW_CLOSE_UNAUTHORIZED,
	PREVIEW_CLOSE_UPSTREAM_DOWN,
	PREVIEW_CLOSE_UPSTREAM_UNAVAILABLE,
	SOURCE_ORIENTATION_FEATURE,
	type SourceOrientation,
	type StreamSource,
	toEngineResolution,
} from "@ceraui/rpc/schemas";
import type { ServerWebSocket } from "bun";
import type { RuntimeConfig } from "../../helpers/config-schemas.ts";

import { logger } from "../../helpers/logger.ts";
import { shouldUseMocks } from "../../mocks/mock-service.ts";
import { getMockPreviewPort } from "../../mocks/providers/preview.ts";
import {
	getMockEngineCapabilities,
	getMockEngineDevices,
} from "../../mocks/providers/streaming.ts";
import type { PreviewSocketData, ServerSocketData } from "../../rpc/types.ts";
import { getConfig } from "../config.ts";
import {
	defaultFetchEngineDevices,
	getCapabilities,
	getLastCapabilities,
} from "../streaming/capabilities.ts";
import {
	readCameraFormats,
	settleSourceOrientationNotice,
} from "../streaming/source-orientation.ts";
import {
	configuredSelectionAnchor,
	getSourcesMessage,
	isPickElsewhere,
	resolveSourceIdentity,
	resolveSourceIdentityDetailed,
} from "../streaming/sources.ts";
import { confirmPreviewCamera } from "../streaming/streamloop/launch-config.ts";
import { notePreviewEnded } from "../system/idle-state.ts";
import {
	notificationBroadcast,
	notificationExists,
	notificationRemove,
} from "./notifications.ts";
import { BoundedDropOldestQueue } from "./preview-frame-queue.ts";
import { consumePreviewToken } from "./preview-token.ts";

type PreviewSocket = ServerWebSocket<PreviewSocketData>;
type Frame = string | ArrayBuffer;

/**
 * The minimal downstream-socket surface the pause/resume pipe needs. Bun's
 * `ServerWebSocket` satisfies it structurally; a fake satisfies it in tests so the
 * drop-oldest + teardown behaviour is drivable without a live socket.
 */
export interface PreviewDownSocket {
	send(data: Frame): number | undefined;
	getBufferedAmount(): number;
	close(code?: number, reason?: string): void;
}

/** Copy a Bun `message` Buffer into a standalone ArrayBuffer for passthrough. */
function toFrame(data: string | Buffer): Frame {
	if (typeof data === "string") {
		return data;
	}
	return data.buffer.slice(
		data.byteOffset,
		data.byteOffset + data.byteLength,
	) as ArrayBuffer;
}

/**
 * Downstream (browser) buffered-bytes ceiling. Forwarding pauses when the client
 * socket's `getBufferedAmount()` climbs above this, and resumes on `drain`. 1 MiB
 * absorbs several preview access units on a briefly-slow link without unbounded
 * growth.
 */
export const PREVIEW_BACKPRESSURE_HWM_BYTES = 1_048_576;

/**
 * Frame-count cap on the held (paused) queue. Above it the OLDEST media frame is
 * evicted (drop-oldest) — the queue plateaus, the socket stays open. 256 slots
 * absorb a burst of preview access units on a briefly-slow link.
 */
export const PREVIEW_MAX_PENDING_FRAMES = 256;

/** Byte cap on the held (paused) queue — the oldest media is evicted above it. */
export const PREVIEW_MAX_PENDING_BYTES = 1_048_576;

interface PreviewProxyState {
	upstream: WebSocket;
	upstreamOpen: boolean;
	paused: boolean;
	downClosed: boolean;
	queue: BoundedDropOldestQueue<Frame>;
	outbox: Frame[];
	/** A start frame waiting on the engine's live answer; later frames queue behind it. */
	pending?: Promise<void> | undefined;
}

const states = new Map<PreviewSocket, PreviewProxyState>();

function frameByteLength(frame: Frame): number {
	return typeof frame === "string"
		? Buffer.byteLength(frame)
		: frame.byteLength;
}

// The MSE init segment the fragments depend on rides a text codec-config frame;
// pin it so an eviction never drops it (the latest fragments stay decodable).
function isInitFrame(frame: Frame): boolean {
	if (typeof frame !== "string") {
		return false;
	}
	try {
		const msg = JSON.parse(frame) as { type?: unknown };
		return msg?.type === "codec-config" || msg?.type === "config";
	} catch {
		return false;
	}
}

// Server→client WebRTC signaling / preview-error control frames (Todo 16,
// ADR-0006). They ride the same preview WS as the media, but a handshake frame
// dropped under backpressure breaks the WebRTC session — so they go in the
// queue's never-dropped control lane, forwarded ahead of any media.
const PREVIEW_CONTROL_FRAME_TYPES = new Set([
	"webrtc-offer",
	"webrtc-ice",
	"webrtc-connected",
	"webrtc-failed",
	"preview-error",
]);

export function isPreviewControlFrame(frame: Frame): boolean {
	if (typeof frame !== "string") {
		return false;
	}
	try {
		const msg = JSON.parse(frame) as { type?: unknown };
		return (
			typeof msg?.type === "string" && PREVIEW_CONTROL_FRAME_TYPES.has(msg.type)
		);
	} catch {
		return false;
	}
}

export function createPreviewQueue(): BoundedDropOldestQueue<Frame> {
	return new BoundedDropOldestQueue<Frame>({
		maxItems: PREVIEW_MAX_PENDING_FRAMES,
		maxBytes: PREVIEW_MAX_PENDING_BYTES,
		sizeOf: frameByteLength,
		isPinned: isInitFrame,
		isControl: isPreviewControlFrame,
	});
}

/**
 * Resolve a client→engine preview `start` frame's `input_id` onto the CURRENT
 * node path. `streaming.start` already runs this rule (`resolveSourceRouting` →
 * `resolveSourceIdentity`); preview did not, so a renumbered device streamed but
 * would not preview. This proxy is the choke point every preview start frame
 * crosses, so the two paths are unified here rather than in each client.
 *
 * It RESOLVES, never rejects: an id with no live stable-identity match (a true
 * unplug) passes through unchanged so the engine still answers its own typed
 * `source-unavailable` and the `lost` row is untouched. Do NOT upgrade this to
 * `resolveSourceRouting` — that refuses lost sources, replacing the engine's
 * typed reason with a silent drop. An unchanged id returns the ORIGINAL frame,
 * so every non-renumber case stays a byte-identical passthrough.
 *
 * The ONE refusal (`null`) is the case the engine cannot answer honestly on our
 * behalf: the persisted node path is live, but a DIFFERENT camera holds it and
 * the operator's own is gone (W4A4-F5). Forwarding then previews the inheritor —
 * measured on a board as 45 frames of healthy-looking video from a device nobody
 * chose. The caller answers the client with the typed `source-unavailable`
 * instead, which is what that state actually is. The same answer goes out when the
 * kernel says that the camera's number is no longer its own and the engine does not say
 * where the camera is.
 */
// The typed band CeraUI already renders for "the selected source is gone" — the
// honest answer for a node path a different camera has taken over.
export const PREVIEW_SOURCE_TAKEN_OVER_FRAME = JSON.stringify({
	type: "preview-error",
	reason: "source-unavailable",
});

/** What to forward, and the start it asks for when it names a camera. */
type PreviewClientFrame = {
	readonly frame: Frame;
	readonly start?: Record<string, unknown> & { readonly input_id: string };
};

export function resolvePreviewStartFrame(
	frame: Frame,
	resolveInputId: (inputId: string) => string | null,
): PreviewClientFrame | null;
export function resolvePreviewStartFrame(
	frame: Frame,
	resolveInputId: PreviewProxyDeps["resolvePreviewInputId"],
): PreviewClientFrame | null | Promise<PreviewClientFrame | null>;
export function resolvePreviewStartFrame(
	frame: Frame,
	resolveInputId: PreviewProxyDeps["resolvePreviewInputId"],
): PreviewClientFrame | null | Promise<PreviewClientFrame | null> {
	if (typeof frame !== "string") {
		return { frame };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(frame);
	} catch {
		return { frame };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { frame };
	}
	const msg = parsed as Record<string, unknown>;
	if (msg.action !== "start") {
		return { frame };
	}
	const inputId = msg.input_id;
	if (typeof inputId !== "string" || inputId === "") {
		return { frame };
	}
	const resolved = resolveInputId(inputId);
	return resolved instanceof Promise
		? resolved.then((id) => withInputId(frame, msg, inputId, id))
		: withInputId(frame, msg, inputId, resolved);
}

function withInputId(
	frame: Frame,
	msg: Record<string, unknown>,
	inputId: string,
	resolved: string | null,
): PreviewClientFrame | null {
	if (resolved === null) {
		logger.warn(
			"preview proxy: refusing a start whose node path was taken over by another device",
			{ input_id: inputId },
		);
		return null;
	}
	const start = { ...msg, input_id: resolved };
	if (resolved === inputId) {
		return { frame, start };
	}
	logger.info(
		"preview proxy: start input_id re-enumerated — resolved by stable identity",
		{ from: inputId, to: resolved },
	);
	return { frame: JSON.stringify(start), start };
}

// When the kernel speaks against the engine's last list, the engine is asked first, and
// without its answer nothing opens: the number can be another camera's by now.
function defaultResolvePreviewInputId(
	inputId: string,
): string | null | Promise<string | null> {
	// The saved source can get its new number while the engine is asked.
	const anchor = configuredSelectionAnchor(inputId);
	if (!anchor && getConfig().source === inputId && isPickElsewhere(inputId))
		return null;
	const asked = anchor && confirmPreviewCamera(inputId, anchor);
	return asked
		? asked.then((known) => (known ? locatePreview(inputId, anchor) : null))
		: locatePreview(inputId, anchor);
}

// FAIL-OPEN: a throw here (cold engine cache, capabilities unfetched) must
// degrade to the pre-existing passthrough, never break the preview.
function locatePreview(
	inputId: string,
	anchor: string | undefined,
): string | null {
	try {
		const resolution = resolveSourceIdentityDetailed(
			inputId,
			getSourcesMessage().sources,
			getConfig().last_seen_devices,
			anchor,
		);
		return resolution.takenOver ? null : resolution.id;
	} catch (error) {
		logger.debug(
			`preview proxy: input-id identity resolution failed: ${error}`,
		);
		return inputId;
	}
}

/** The camera fields a capable engine reads from the idle preview's start frame (cerastream 0.36.0). */
export interface PreviewCapture {
	readonly source_orientation: SourceOrientation;
	readonly input_mode?: InputMode;
	readonly resolution?: string;
	readonly framerate?: number;
}

/** What {@link previewStartCapture} reads; injected so tests answer for the engine. */
export interface PreviewCaptureDeps {
	readonly config: () => RuntimeConfig;
	readonly sources: () => readonly StreamSource[];
	/** The engine's own features, read live; `undefined` when it did not answer. */
	readonly liveFeatures: () => Promise<readonly string[] | undefined>;
	/** The engine's cameras, read live for one the source list knows no formats for. */
	readonly listDevices: Parameters<typeof readCameraFormats>[1];
	/** Raise the "stays saved" notice, or withdraw it. */
	readonly settleNotice: (unsupported: boolean) => void;
}

export function defaultPreviewCaptureDeps(): PreviewCaptureDeps {
	return {
		config: getConfig,
		sources: () => getSourcesMessage().sources,
		liveFeatures: async () => {
			const capabilities = await getCapabilities(
				shouldUseMocks()
					? {
							fetchEngineCapabilities: async () => getMockEngineCapabilities(),
							fetchEngineDevices: async () => getMockEngineDevices(),
						}
					: {},
			);
			return capabilities.engineUnavailable ? undefined : capabilities.features;
		},
		listDevices: () => defaultFetchEngineDevices(),
		settleNotice: (unsupported) =>
			settleSourceOrientationNotice(unsupported, {
				notify: notificationBroadcast,
				notificationExists: (name) => Boolean(notificationExists(name)),
				removeNotification: notificationRemove,
			}),
	};
}

/**
 * The camera fields an idle preview of `inputId` adds to its start frame, by the
 * same rule a Start follows: only for the selected camera, only when its format
 * offers both orientations, and only to an engine whose own answer, read now
 * rather than from the cache, lists `source-orientation`. A camera the source
 * list knows no formats for is read from that engine too. Where the choice may
 * apply but is not sent, the preview opens as before and one notice says the
 * choice stays saved, until an engine takes it or nothing is left to send.
 * `undefined` without asking the engine when nothing would be added, so the
 * frame stays byte-identical.
 */
export function previewStartCapture(
	inputId: string,
	deps: PreviewCaptureDeps = defaultPreviewCaptureDeps(),
): Promise<PreviewCapture | undefined> | undefined {
	const config = deps.config();
	const saved = config.source_orientation;
	if (saved === undefined) {
		deps.settleNotice(false);
		return undefined;
	}
	if (config.source === undefined) return undefined;
	const sources = deps.sources();
	const selected = resolveSourceIdentity(
		config.source,
		sources,
		config.last_seen_devices,
		configuredSelectionAnchor(config.source),
	);
	if (selected !== inputId) return undefined;
	const source = sources.find((entry) => entry.id === inputId);
	const known = orientationsOffered(source, config.input_mode);
	if (known === false) {
		deps.settleNotice(false);
		return undefined;
	}
	return deps.liveFeatures().then(async (features) => {
		if (features?.includes(SOURCE_ORIENTATION_FEATURE) !== true) {
			if (features !== undefined) deps.settleNotice(true);
			return undefined;
		}
		const camera = known
			? source
			: await readCameraFormats(inputId, deps.listDevices);
		const offered = orientationsOffered(camera, config.input_mode);
		deps.settleNotice(offered === undefined);
		if (!offered) return undefined;
		const inputMode = governingInputMode(camera, config.input_mode);
		return {
			source_orientation: saved,
			...(inputMode === undefined ? {} : { input_mode: inputMode }),
			...(config.resolution === undefined
				? {}
				: { resolution: toEngineResolution(config.resolution) }),
			...(config.framerate === undefined
				? {}
				: { framerate: config.framerate }),
		};
	});
}

function sendUpstream(state: PreviewProxyState, frame: Frame): void {
	if (state.downClosed) return;
	if (!state.upstreamOpen) {
		state.outbox.push(frame);
		return;
	}
	try {
		state.upstream.send(frame);
	} catch {
		// upstream dropped; its close handler tears the pair down
	}
}

/** Injected collaborators so tests drive the pipe against a fake upstream. */
export interface PreviewProxyDeps {
	/** Validate + consume the presented token (single-use). */
	consumeToken: (token: string) => boolean;
	/** Resolve the engine/mock loopback preview URL, or `null` when unavailable. */
	resolveUpstreamUrl: () => string | null;
	/**
	 * Map a preview `start` frame's `input_id` onto the CURRENT node path, or
	 * `null` to refuse the start because that path is now a different device.
	 * A promise when the engine has to be asked first.
	 */
	resolvePreviewInputId: (
		inputId: string,
	) => string | null | Promise<string | null>;
	/**
	 * The camera fields a start frame for `inputId` adds, or `undefined` for
	 * none. Absent → frames pass as they are.
	 */
	resolvePreviewCapture?: (
		inputId: string,
	) => Promise<PreviewCapture | undefined> | undefined;
}

function defaultResolveUpstreamUrl(): string | null {
	if (shouldUseMocks()) {
		return `ws://127.0.0.1:${getMockPreviewPort()}`;
	}
	const preview = getLastCapabilities()?.preview;
	if (
		!preview ||
		preview.enabled === false ||
		preview.bound === false ||
		preview.port === undefined
	) {
		return null;
	}
	return `ws://127.0.0.1:${preview.port}`;
}

export function defaultPreviewProxyDeps(): PreviewProxyDeps {
	return {
		consumeToken: consumePreviewToken,
		resolveUpstreamUrl: defaultResolveUpstreamUrl,
		resolvePreviewInputId: defaultResolvePreviewInputId,
		resolvePreviewCapture: (inputId) => previewStartCapture(inputId),
	};
}

/** Initial data for a freshly upgraded `/preview` socket (token unvalidated). */
export function initPreviewSocketData(token: string): PreviewSocketData {
	return { kind: "preview", token };
}

/** Narrow a shared server socket to a preview socket by its `kind` discriminant. */
export function isPreviewSocket(
	ws: ServerWebSocket<ServerSocketData>,
): ws is PreviewSocket {
	return (ws.data as Partial<PreviewSocketData>).kind === "preview";
}

export function closeDown(
	ws: PreviewDownSocket,
	state: PreviewProxyState,
	code: number,
	reason: string,
): void {
	if (state.downClosed) {
		return;
	}
	state.downClosed = true;
	state.queue.clear();
	try {
		state.upstream.close();
	} catch {
		// upstream already closing
	}
	try {
		ws.close(code, reason);
	} catch {
		// downstream already closing
	}
}

export function forward(
	ws: PreviewDownSocket,
	state: PreviewProxyState,
	data: Frame,
): void {
	if (state.downClosed) {
		return;
	}
	if (state.paused) {
		// Held while the browser drains: bounded drop-oldest — never close on
		// overflow. The queue plateaus; the socket stays open.
		state.queue.enqueue(data);
		return;
	}
	ws.send(data);
	if (ws.getBufferedAmount() > PREVIEW_BACKPRESSURE_HWM_BYTES) {
		state.paused = true;
	}
}

export function resume(ws: PreviewDownSocket, state: PreviewProxyState): void {
	while (
		state.queue.length > 0 &&
		ws.getBufferedAmount() <= PREVIEW_BACKPRESSURE_HWM_BYTES
	) {
		const next = state.queue.dequeue();
		if (next !== undefined) {
			ws.send(next);
		}
	}
	if (
		state.queue.length === 0 &&
		ws.getBufferedAmount() <= PREVIEW_BACKPRESSURE_HWM_BYTES
	) {
		state.paused = false;
	}
}

function wireUpstream(ws: PreviewSocket, state: PreviewProxyState): void {
	const up = state.upstream;
	up.binaryType = "arraybuffer";

	up.onopen = () => {
		state.upstreamOpen = true;
		for (const frame of state.outbox) {
			try {
				up.send(frame);
			} catch {
				// upstream dropped mid-flush; the close handler surfaces it
			}
		}
		state.outbox.length = 0;
	};

	up.onmessage = (event: MessageEvent) => {
		forward(ws, state, event.data as Frame);
	};

	up.onclose = () => {
		if (state.upstreamOpen) {
			closeDown(ws, state, 1000, "upstream_closed");
		} else {
			closeDown(ws, state, PREVIEW_CLOSE_UPSTREAM_DOWN, "upstream_down");
		}
	};

	up.onerror = () => {
		if (!state.upstreamOpen) {
			closeDown(ws, state, PREVIEW_CLOSE_UPSTREAM_DOWN, "upstream_down");
		}
	};
}

/**
 * Build the Bun WebSocket handler for `/preview` sockets. All effectful
 * collaborators are injected so the pipe is testable against a fake upstream.
 */
export function createPreviewWebSocketHandler(
	deps: PreviewProxyDeps = defaultPreviewProxyDeps(),
) {
	return {
		open(ws: PreviewSocket): void {
			if (!deps.consumeToken(ws.data.token)) {
				try {
					ws.close(PREVIEW_CLOSE_UNAUTHORIZED, "unauthorized");
				} catch {
					// socket already closing
				}
				return;
			}

			const url = deps.resolveUpstreamUrl();
			if (url === null) {
				try {
					ws.close(PREVIEW_CLOSE_UPSTREAM_UNAVAILABLE, "preview_unavailable");
				} catch {
					// socket already closing
				}
				return;
			}

			let upstream: WebSocket;
			try {
				upstream = new WebSocket(url);
			} catch (error) {
				logger.debug(`preview proxy: upstream dial failed: ${error}`);
				try {
					ws.close(PREVIEW_CLOSE_UPSTREAM_DOWN, "upstream_down");
				} catch {
					// socket already closing
				}
				return;
			}

			const state: PreviewProxyState = {
				upstream,
				upstreamOpen: false,
				paused: false,
				downClosed: false,
				queue: createPreviewQueue(),
				outbox: [],
			};
			states.set(ws, state);
			wireUpstream(ws, state);
		},

		message(ws: PreviewSocket, data: string | Buffer): void {
			const state = states.get(ws);
			if (!state) {
				return;
			}
			const received = resolvePreviewStartFrame(
				toFrame(data),
				deps.resolvePreviewInputId,
			);
			const relay = (
				resolved: PreviewClientFrame | null,
			): Promise<void> | undefined => {
				if (resolved === null) {
					try {
						ws.send(PREVIEW_SOURCE_TAKEN_OVER_FRAME);
					} catch {
						// downstream dropped; its close handler tears the pair down
					}
					return undefined;
				}
				const { frame, start } = resolved;
				const lookup =
					start === undefined
						? undefined
						: deps.resolvePreviewCapture?.(start.input_id);
				if (lookup === undefined) {
					sendUpstream(state, frame);
					return undefined;
				}
				return lookup
					.catch((error: unknown) => {
						logger.warn(
							"preview proxy: the camera orientation could not be added; the preview opens without it",
							{
								input_id: start?.input_id,
								error: error instanceof Error ? error.message : String(error),
							},
						);
						return undefined;
					})
					.then((capture) =>
						sendUpstream(
							state,
							capture === undefined
								? frame
								: JSON.stringify({ ...start, ...capture }),
						),
					);
			};
			// The frame waits for the engine's answers, and every later frame waits
			// behind it, so the engine still reads them in the order they were sent.
			const next =
				state.pending === undefined && !(received instanceof Promise)
					? relay(received)
					: Promise.all([received, state.pending])
							.then(([resolved]) => relay(resolved))
							.catch((error: unknown) => {
								logger.warn("preview proxy: a frame could not be forwarded", {
									error: error instanceof Error ? error.message : String(error),
								});
							});
			if (next === undefined) return;
			state.pending = next;
			void next.finally(() => {
				if (state.pending === next) state.pending = undefined;
			});
		},

		drain(ws: PreviewSocket): void {
			const state = states.get(ws);
			if (state) {
				resume(ws, state);
			}
		},

		close(ws: PreviewSocket): void {
			const state = states.get(ws);
			if (!state) {
				return;
			}
			states.delete(ws);
			if (states.size === 0) notePreviewEnded();
			freePreviewProxyState(state);
		},
	};
}

/**
 * Release a torn-down pair: mark it closed, free every buffered frame/byte, and
 * close the upstream. The socket-close handler and every `closeDown` path route
 * through here so no buffer survives teardown.
 */
export function freePreviewProxyState(state: PreviewProxyState): void {
	state.downClosed = true;
	state.queue.clear();
	try {
		state.upstream.close();
	} catch {
		// upstream already closing
	}
}

/**
 * Build a proxy state around a downstream queue + `upstream`. The socket-open
 * path and tests both use it, so the pause/resume/drop-oldest/teardown behaviour
 * is drivable without a live upstream socket.
 */
export function createPreviewProxyState(
	upstream: WebSocket,
): PreviewProxyState {
	return {
		upstream,
		upstreamOpen: false,
		paused: false,
		downClosed: false,
		queue: createPreviewQueue(),
		outbox: [],
	};
}

/** Test seam: number of live proxied preview pairs (0 == fully torn down). */
export function getActivePreviewProxyCount(): number {
	return states.size;
}

export type { PreviewProxyState };
