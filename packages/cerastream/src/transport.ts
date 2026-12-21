import type { Socket } from 'bun';
import { MAX_LINE_BYTES } from './constants.js';

/** Preserve a synchronous refusal separately from a possibly submitted write. */
export class WriteVeto extends Error {}

// Bun-native NDJSON transport over a Unix domain socket (ADR-0002 §1–2).
//
// This is the only place that touches the wire. It owns ONE connection's
// lifecycle: connect → frame inbound bytes into newline-delimited lines →
// write outbound lines → surface close. It enforces the 1 MiB per-line cap
// (a line longer than the cap is a fatal framing error, mirroring the Rust
// server's `LinesCodecError::MaxLineLengthExceeded`). Reconnect/backoff policy
// lives one layer up in the client, which must re-handshake + re-subscribe on a
// fresh socket — concerns the transport deliberately does not own.

/** Lifecycle + data callbacks the client installs on a {@link LineSocket}. */
export interface LineSocketHandlers {
	/** One decoded NDJSON line (newline stripped). */
	onLine(line: string): void;
	/** The socket closed. `err` is set for an error/framing close, absent for EOF. */
	onClose(err?: Error): void;
}

/**
 * A single Unix-socket connection that frames bytes into NDJSON lines. Construct,
 * `open()` (rejects if the socket can't be reached), `send()` lines, `close()`
 * when done. Not reusable across reconnects — the client makes a new one.
 */
export class LineSocket {
	private socket: Socket<undefined> | undefined;
	private buffer = '';
	private bufferedBytes = 0;
	private handlers: LineSocketHandlers | undefined;
	private closed = false;

	constructor(private readonly socketPath: string) {}

	/**
	 * Connect to the socket and start framing.
	 * @param handlers Line + close callbacks the client installs.
	 * @returns A promise that resolves once connected.
	 * @throws when the underlying `Bun.connect` fails (surfaced to the caller).
	 */
	async open(handlers: LineSocketHandlers): Promise<void> {
		this.handlers = handlers;
		this.socket = await Bun.connect({
			unix: this.socketPath,
			socket: {
				data: (_s, chunk) => this.onData(chunk),
				close: () => this.fireClose(),
				end: () => this.fireClose(),
				error: (_s, err) => this.fireClose(err),
			},
		});
	}

	/**
	 * Write one NDJSON line (the trailing newline is added here).
	 * @param line One compact JSON value, without a trailing newline.
	 * @throws {Error} when the socket is already closed or not open.
	 */
	send(line: string, beforeWrite?: () => undefined): void {
		if (this.closed || !this.socket) {
			throw new Error('LineSocket.send: socket is not open');
		}
		if (beforeWrite) {
			try {
				const result: unknown = beforeWrite();
				if (result !== undefined) {
					const error = new TypeError('Write gate must be synchronous and return undefined');
					// Untyped callers can return a rejecting promise. Refuse immediately,
					// retaining a late rejection as the cause rather than leaking it.
					void Promise.resolve(result).catch((cause: unknown) => {
						error.cause = cause;
					});
					throw error;
				}
			} catch (cause) {
				throw new WriteVeto('Write refused', { cause });
			}
		}
		this.socket.write(`${line}\n`);
		this.socket.flush();
	}

	/** Close the connection. Idempotent; does not fire {@link LineSocketHandlers.onClose}. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.handlers = undefined;
		try {
			this.socket?.end();
		} catch {
			// already gone
		}
		this.socket = undefined;
	}

	private onData(chunk: Buffer): void {
		if (this.closed) return;
		this.buffer += chunk.toString('utf8');
		this.bufferedBytes += chunk.byteLength;

		let nl = this.buffer.indexOf('\n');
		if (nl === -1) {
			// No complete line yet — guard the unbounded-line case (fatal framing error).
			if (this.bufferedBytes > MAX_LINE_BYTES) {
				this.fail(
					new Error(`line exceeded the ${MAX_LINE_BYTES}-byte framing cap (fatal protocol error)`),
				);
			}
			return;
		}

		while (nl !== -1) {
			const line = this.buffer.slice(0, nl);
			this.buffer = this.buffer.slice(nl + 1);
			if (line.length > MAX_LINE_BYTES) {
				this.fail(
					new Error(`line exceeded the ${MAX_LINE_BYTES}-byte framing cap (fatal protocol error)`),
				);
				return;
			}
			if (line.length > 0) this.handlers?.onLine(line);
			nl = this.buffer.indexOf('\n');
		}
		this.bufferedBytes = Buffer.byteLength(this.buffer, 'utf8');
	}

	private fail(err: Error): void {
		const onClose = this.handlers?.onClose;
		this.close();
		onClose?.(err);
	}

	private fireClose(err?: Error): void {
		if (this.closed) return;
		const handlers = this.handlers;
		this.handlers = undefined;
		this.closed = true;
		this.socket = undefined;
		handlers?.onClose(err);
	}
}
