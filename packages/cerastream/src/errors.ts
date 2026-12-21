import { z } from 'zod';
import { startAttemptIdSchema } from './start-attempt.js';

/**
 * Thrown by every contract-stub function body (Task 17). The schema in this
 * package is real and frozen; the IPC client/transport is implemented in Task 31.
 * Every stub throws this so callers fail loud and honest, never silently no-op.
 */
export class NotImplementedError extends Error {
	constructor(symbol: string) {
		super(`${symbol}: not yet implemented`);
		this.name = 'NotImplementedError';
	}
}

/**
 * Thrown when the engine returns a JSON-RPC error response (Task 31). Carries the
 * numeric JSON-RPC code, the stable string `data.code` (a {@link RpcErrorCode}
 * when it is a member of the frozen Tier-1 enum, or a transport-tier protocol
 * string such as `cerastream.protocol.parse_error`), and the human message.
 */
export class CerastreamRpcError extends Error {
	/** Numeric JSON-RPC `error.code`. */
	readonly code: number;
	/** Stable string `error.data.code`, when the server supplied one. */
	readonly dataCode: string | undefined;
	/** The request id this error answered, when present. */
	readonly requestId: number | string | null;
	/** Full JSON-RPC `error.data` object, retained for additive typed detail. */
	readonly data?: unknown;

	constructor(
		code: number,
		message: string,
		dataCode: string | undefined,
		requestId: number | string | null,
		data?: unknown,
	) {
		super(message);
		this.name = 'CerastreamRpcError';
		this.code = code;
		this.dataCode = dataCode;
		this.requestId = requestId;
		if (data !== undefined) this.data = data;
	}

	/** The typed `error.data.reason` of a refusal (e.g. `source-orientation-unavailable`), if any. */
	reason(): string | undefined {
		const parsed = rpcReasonDataSchema.safeParse(this.data);
		return parsed.success ? parsed.data.reason : undefined;
	}

	/** Typed capture-probe failures carried by a rejected stream start. */
	captureCauses(): readonly CaptureCauseEntry[] {
		const parsed = rpcCaptureDataSchema.safeParse(this.data);
		return parsed.success ? parsed.data.capture_causes : [];
	}
}

/**
 * Machine-readable classification of a {@link CerastreamConnectionError}, stable
 * across releases so CeraUI's start-failure taxonomy can branch on it without
 * parsing messages. Distinguishes the three connect-phase failure shapes the
 * engine's systemd lifecycle produces (an absent socket during boot, a stale
 * socket left by a crashed instance, an otherwise-unreachable socket) from a
 * mid-session drop or an intentional client close:
 *
 * - `absent`      — the control socket path does not exist (ENOENT): the engine
 *                   is not running yet, or systemd has torn the old socket down
 *                   during a restart. Maps to `engine_unavailable`/`engine_restarting`.
 * - `refused`     — the socket path exists but the connection was refused
 *                   (ECONNREFUSED): a stale socket a crashed/`SIGKILL`ed engine
 *                   left behind, or one mid-`bind` on restart. Maps to
 *                   `engine_restarting`/`engine_unavailable`.
 * - `unreachable` — any other connect-time transport failure (e.g. EACCES).
 * - `lost`        — an established connection dropped (socket closed/errored) or
 *                   a write failed while a request was in flight.
 * - `closed`      — the client was closed, or a request was issued on a
 *                   not-open connection.
 */
export const CERASTREAM_CONNECT_ERROR_CODES = [
	'absent',
	'refused',
	'unreachable',
	'lost',
	'closed',
] as const;
export type CerastreamConnectErrorCode = (typeof CERASTREAM_CONNECT_ERROR_CODES)[number];

/**
 * Why the client closed a connection itself:
 *
 * - `timeout`        — a subscribe request that includes `status` got no reply in time.
 * - `unusable-reply` — its reply was neither a result alone nor an error alone.
 * - `failed-restore` — a reconnect attempt failed before its subscriptions were
 *                      restored. Only calls in flight on that attempt see it.
 */
export type SocketDiscardReason = 'timeout' | 'unusable-reply' | 'failed-restore';

/**
 * Thrown when the control connection is lost (socket closed/errored) while a
 * request was in flight, or when {@link connect} cannot reach the engine and
 * auto-reconnect is disabled. The {@link code} field classifies the failure —
 * absent vs refused vs unreachable vs lost vs closed — for machine routing.
 */
export class CerastreamConnectionError extends Error {
	/** Stable machine-readable classification of the connection failure. */
	readonly code: CerastreamConnectErrorCode;
	/** The underlying transport error, when there was one. */
	override readonly cause: unknown;
	/**
	 * Set on a `lost` connection that the client closed itself, on rejections and on
	 * `onDisconnect` alike. Absent when the other side or the transport ended it, and
	 * when the connection is still open (a {@link CerastreamProtocolError} `cause`).
	 */
	readonly discardReason: SocketDiscardReason | undefined;
	constructor(
		message: string,
		cause?: unknown,
		code: CerastreamConnectErrorCode = 'unreachable',
		discardReason?: SocketDiscardReason,
	) {
		super(message);
		this.name = 'CerastreamConnectionError';
		this.code = code;
		this.cause = cause;
		this.discardReason = discardReason;
	}
}

/**
 * The `cause` of a `lost` {@link CerastreamConnectionError} for a reply that cannot
 * be used on a connection that stays open: a subscribe request that does not include
 * `status`. That error has no `discardReason`, because nothing was discarded.
 */
export class CerastreamProtocolError extends Error {
	/** The method whose reply could not be used. */
	readonly method: string;
	constructor(method: string) {
		super(`unusable reply to \`${method}\``);
		this.name = 'CerastreamProtocolError';
		this.method = method;
	}
}

/**
 * Thrown when a request exceeds the configured per-request timeout. A subscribe
 * request that includes `status` carries it as the `cause` of its `lost` error.
 */
export class CerastreamTimeoutError extends Error {
	constructor(method: string, timeoutMs: number) {
		super(`request \`${method}\` timed out after ${timeoutMs}ms`);
		this.name = 'CerastreamTimeoutError';
	}
}

// ---- Tier 1: synchronous RPC errors (error response) ----
// Stable string `error.data.code` namespaced cerastream.<domain>.<reason>.
export const rpcErrorCodeSchema = z.enum([
	'cerastream.protocol.unsupported_version',
	'cerastream.params.invalid',
	'cerastream.state.not_streaming',
	'cerastream.state.already_streaming',
	'cerastream.state.not_owner',
	'cerastream.state.start_cancelled',
	'cerastream.state.attempt_capacity',
	'cerastream.state.stop_retiring',
	'cerastream.state.change_receipt_capacity',
	'cerastream.device.not_found',
	'cerastream.audio.device_not_found',
	'cerastream.bitrate.out_of_range',
	'cerastream.preview.unsupported_tier',
	'cerastream.internal',
]);
export type RpcErrorCode = z.infer<typeof rpcErrorCodeSchema>;

/**
 * Numeric JSON-RPC `error.code` for each Tier 1 string code (schema.md Error
 * codes table). `-32000…-32099` is the JSON-RPC application range; `-32602` /
 * `-32603` are the reserved invalid-params / internal-error codes.
 */
export const RPC_ERROR_NUMERIC: Readonly<Record<RpcErrorCode, number>> = {
	'cerastream.protocol.unsupported_version': -32000,
	'cerastream.params.invalid': -32602,
	'cerastream.state.not_streaming': -32001,
	'cerastream.state.already_streaming': -32002,
	'cerastream.state.not_owner': -32007,
	'cerastream.state.start_cancelled': -32008,
	'cerastream.state.attempt_capacity': -32009,
	'cerastream.state.stop_retiring': -32010,
	'cerastream.state.change_receipt_capacity': -32011,
	'cerastream.device.not_found': -32003,
	'cerastream.audio.device_not_found': -32006,
	'cerastream.bitrate.out_of_range': -32004,
	'cerastream.preview.unsupported_tier': -32005,
	'cerastream.internal': -32603,
};

/** Detail carried by a Stop that is still waiting for its committed owner. */
export const stopRetiringDataSchema = z.object({
	code: z.literal('cerastream.state.stop_retiring'),
	attempt_id: startAttemptIdSchema,
});
export type StopRetiringData = z.infer<typeof stopRetiringDataSchema>;

// ---- Tier 2: asynchronous runtime error-event codes ----
// Maps 1:1 onto CeraUI's PROCESS_ERROR_CODES (the TRANSITIONAL stderr table) so
// Task 32 is a table swap, not a rewrite (ADR-0002 Error-Code Namespace).
export const processErrorCodeSchema = z.enum([
	'srtla_initial_connect_failed',
	'srtla_no_connections',
	'capture_audio_error',
	'capture_video_error',
	'pipeline_stall',
	'srt_connect_failed',
	'srt_connection_lost',
	// TERMINAL, unlike capture_video_error: the device is still on the bus but the
	// engine has exhausted recovery, so a UI that keeps showing "reconnecting"
	// would be lying. Always carries a captureUnrecoverableReasonSchema `reason`.
	'capture_unrecoverable',
]);
export type ProcessErrorCode = z.infer<typeof processErrorCodeSchema>;

export const captureCauseSchema = z.enum([
	'negotiation_failed',
	'no_signal',
	'device_busy',
	'no_silicon_converter',
	'decoder-unavailable',
	'software-pixel-path-rejected',
	'composition-unsupported',
	'secondary-unavailable',
	'unsupported-format',
	'interlaced-unsupported',
	'source-changed',
]);
export type CaptureCause = z.infer<typeof captureCauseSchema>;

export const captureCauseEntrySchema = z.object({
	device: z.string(),
	cause: captureCauseSchema,
});
export type CaptureCauseEntry = z.infer<typeof captureCauseEntrySchema>;

const rpcCaptureDataSchema = z
	.object({
		capture_causes: z.array(captureCauseEntrySchema),
	})
	.passthrough();

const rpcReasonDataSchema = z.object({ reason: z.string() }).passthrough();

/**
 * Why a capture device became `capture_unrecoverable` — the `reason` field of the
 * `error` event. Mirrors the Rust `CaptureUnrecoverableReason`.
 */
export const captureUnrecoverableReasonSchema = z.enum([
	'node_absent_reprobe_disabled',
	'reprobe_no_reenumeration',
	'reprobe_identity_changed',
	'reprobe_node_still_absent',
	'reprobe_unavailable',
]);
export type CaptureUnrecoverableReason = z.infer<typeof captureUnrecoverableReasonSchema>;

/** Origin of a Tier 2 runtime error (the notification channel CeraUI routes on). */
export const processErrorSourceSchema = z.enum(['srtla', 'engine']);
export type ProcessErrorSource = z.infer<typeof processErrorSourceSchema>;
