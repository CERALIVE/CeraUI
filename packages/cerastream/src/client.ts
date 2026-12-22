import { existsSync } from 'node:fs';
import { CONTROL_SOCKET_PATH, PROTOCOL_VERSION } from './constants.js';
import {
	type HelloResult,
	helloResultSchema,
	type RequestId,
	type RpcError,
	rpcErrorSchema,
	rpcResponseSchema,
} from './envelope.js';
import {
	type CerastreamConnectErrorCode,
	CerastreamConnectionError,
	CerastreamProtocolError,
	CerastreamRpcError,
	CerastreamTimeoutError,
	RPC_ERROR_NUMERIC,
	type SocketDiscardReason,
} from './errors.js';
import { type EventParams, eventParamsSchema, type StatusEvent } from './events.js';
import {
	type AckChangeReceiptResult,
	ackChangeReceiptResultSchema,
	type ChangeConfigParams,
	type ChangeConfigResult,
	type ChangeReceipt,
	type ChangeReceiptKey,
	changeConfigParamsSchema,
	changeConfigResultSchema,
	changeReceiptKeySchema,
	changeReceiptSchema,
	type EventTopic,
	eventTopicSchema,
	type GetAudioMixResult,
	type GetCapabilitiesResult,
	getAudioMixResultSchema,
	getCapabilitiesResultSchema,
	type ListDevicesParams,
	type ListDevicesResult,
	type PreviewSessionParams,
	type PreviewSessionResult,
	type ReloadConfigParams,
	type ReloadConfigResult,
	type RequestKeyframeResult,
	requestKeyframeResultSchema,
	requestSchemas,
	type SetAudioMixParams,
	type SetAudioMixResult,
	type SetBitrateParams,
	type SetBitrateResult,
	type SetEdidProfileParams,
	type SetEdidProfileResult,
	type SetMeterTargetsParams,
	type SetMeterTargetsResult,
	type StartParams,
	type StartResult,
	type StopParams,
	type StopResult,
	type SubscribeEventsParams,
	type SubscribeEventsResult,
	type SwitchAudioParams,
	type SwitchAudioResult,
	type SwitchInputParams,
	type SwitchInputResult,
	setAudioMixResultSchema,
	setEdidProfileResultSchema,
	setMeterTargetsParamsSchema,
	setMeterTargetsResultSchema,
	startParamsSchema,
	startResultSchema,
	subscribeEventsParamsSchema,
	subscribeEventsResultSchema,
	switchAudioParamsSchema,
	switchAudioResultSchema,
} from './messages.js';
import {
	type CheckMicRoutesParams,
	type CheckMicRoutesResult,
	checkMicRoutesParamsSchema,
	checkMicRoutesResultSchema,
} from './mic-routes.js';
import { controlSocketPath } from './paths.js';
import { PrepareOffer } from './prepare-offer.js';
import { type ListSwitchTargetsResult, listSwitchTargetsResultSchema } from './session-switch.js';
import {
	type CancelStart,
	cancelStartSchema,
	type FencePrepareParams,
	type FencePrepareResult,
	fencePrepareParamsSchema,
	fencePrepareResultSchema,
	type PrepareStartResult,
	prepareStartResultSchema,
} from './start-attempt.js';
import { LineSocket, WriteVeto } from './transport.js';

/** Run synchronously immediately before socket.write. Throw to veto. Never return a Promise. */
export type StartWriteGate = () => undefined;
export type PrepareWriteGate = (key: Readonly<FencePrepareParams> | undefined) => undefined;

/** Options for {@link connect}. All optional — `connect({})` is valid. */
export interface ConnectOptions {
	/** Control socket path override. Defaults to the resolved /run/cerastream/control.sock. */
	socketPath?: string;
	/** Client name/version reported in the mandatory `hello` handshake. */
	client?: string;
	/** Per-request timeout (ms). Defaults to 10000. */
	requestTimeoutMs?: number;
	/** Auto-reconnect with capped backoff + re-subscribe on a dropped socket (ADR-0002 §6). */
	autoReconnect?: boolean;
	/** Initial reconnect backoff (ms). Defaults to 200. */
	reconnectInitialDelayMs?: number;
	/** Maximum reconnect backoff (ms). Defaults to 5000. */
	reconnectMaxDelayMs?: number;
}

/** Handler invoked for each server-pushed `event` after `subscribeEvents`. */
export type EventHandler = (event: EventParams) => void;

/**
 * Invoked when the connection carrying a subscription closes.
 * @param error Code `lost`; `cause` is the transport error, when there was one, and
 * `discardReason` says why if the client closed the connection itself.
 */
export type DisconnectHandler = (error: CerastreamConnectionError) => void | Promise<void>;

/** Per-subscription options for {@link CerastreamClient.subscribeEvents}. */
export interface SubscribeOptions {
	/**
	 * Called once per closure of the connection this subscription is on, even when
	 * nothing else is in flight: after every event already received from it, before
	 * any pending request's rejection is observed and before any reconnect attempt.
	 * What the subscription last reported is stale from here on.
	 *
	 * With `autoReconnect`, failed attempts do not call it again. The subscription
	 * gets no event and no further call until a reconnect acknowledges all of its
	 * topics (one with no topics is never re-subscribed). Its next `status` is then
	 * the fresh snapshot if it asked for `snapshot`, with `client.hello` already that
	 * connection's; if the connection closes first, this is called again instead. An
	 * engine without snapshot support sends none, and without `snapshot` no event
	 * marks the recovery: stay stale until a snapshot arrives. Without
	 * `autoReconnect` the subscription is over: connect and subscribe again.
	 *
	 * Never called for `client.close()`, nor after this subscription's `close()`.
	 * Not awaited. A throw or rejection is logged and affects neither other
	 * subscriptions nor reconnection.
	 */
	onDisconnect?: DisconnectHandler;
}

/** Subscription handle returned by {@link CerastreamClient.subscribeEvents}. */
export interface Subscription {
	/** The topics actually subscribed to. */
	readonly result: SubscribeEventsResult;
	/** Stop receiving events for this subscription. Idempotent. */
	close(): void;
}

/**
 * Bidirectional JSON-RPC 2.0 control client for cerastream. One method per v1
 * request plus the handshake. Server-push events arrive via `subscribeEvents`.
 *
 * Every request method rejects with a {@link CerastreamRpcError} when the engine
 * returns a typed error, a {@link CerastreamTimeoutError} when no reply arrives
 * within the per-request timeout, or a {@link CerastreamConnectionError} when the
 * control socket is not open or is lost. A subscribe request that includes `status`
 * rejects with the latter on a timeout too.
 */
export interface CerastreamClient {
	/** Negotiated handshake result (protocol + schema/engine versions). */
	readonly hello: HelloResult;

	/**
	 * Start the streaming pipeline (encode → bond → SRT).
	 * @param params Unified engine config (pipeline, SRT, bitrate, input).
	 * @param timeoutMs This Start's own limit; absent keeps `requestTimeoutMs`. A
	 * match-feed Start without a `locked_size` waits for a picture to measure.
	 * @returns The new session id and initial stream state.
	 * @throws {CerastreamRpcError} when params are invalid or already streaming.
	 */
	start(
		params: StartParams,
		beforeWrite?: StartWriteGate,
		timeoutMs?: number,
	): Promise<StartResult>;

	/** Prepare one launch on the same socket that advertised attempt-scoped Start. */
	prepareStart(beforeWrite?: PrepareWriteGate): Promise<PrepareStartResult>;
	/** On a fresh socket. A receipt retires a reservation, never a stream. */
	fencePrepare(key: FencePrepareParams): Promise<FencePrepareResult>;

	/** Cancel only this attempt. Success does not imply that the device is Idle. */
	cancelStart(params: CancelStart): Promise<CancelStart>;

	/**
	 * Stop the streaming pipeline. Idempotent. Stops the pipeline, NOT the OS process.
	 * @param params Optional stop reason recorded by the engine.
	 * @returns The stream state after the stop (`idle`).
	 */
	stop(params?: StopParams): Promise<StopResult>;

	/**
	 * Hot-reload engine config (replaces SIGHUP).
	 * @param params Partial bitrate/SRT/audio fields to update.
	 * @returns The post-clamp values actually applied.
	 * @throws {CerastreamRpcError} when a field is out of range (e.g. audio delay).
	 */
	reloadConfig(params: ReloadConfigParams): Promise<ReloadConfigResult>;

	/**
	 * Hot-adjust max bitrate while streaming.
	 * @param params The new bitrate ceiling, in kbps.
	 * @returns The post-clamp applied bitrate.
	 * @throws {CerastreamRpcError} when the value is out of the configured range.
	 */
	setBitrate(params: SetBitrateParams): Promise<SetBitrateResult>;
	requestKeyframe(): Promise<RequestKeyframeResult>;

	/** Apply partial per-input gain (dB), mute and delay (ms) updates. */
	setAudioMix(params: SetAudioMixParams): Promise<SetAudioMixResult>;

	/**
	 * Read the running mix session. Gate on `audio-mix-source-follow` in the running
	 * engine's features (and the `hello` schema version), not on the error code: an
	 * engine older than schema 0.27.0 has no such method and answers
	 * `cerastream.protocol.method_not_found`; one at schema 0.27.0 or later without the
	 * token answers `cerastream.internal` (not supported), never `audio-mix-inactive`;
	 * one that advertises it answers `audio-mix-inactive` (`cerastream.params.invalid`)
	 * when no mix runs.
	 */
	getAudioMix(): Promise<GetAudioMixResult>;
	/** Read-only observation. Require the running engine's `mic-route-check` token. */
	checkMicRoutes?(params: CheckMicRoutesParams): Promise<CheckMicRoutesResult>;

	/**
	 * Replace the idle per-input meter targets. Gate on `audio-idle-input-meters` in the
	 * running engine's features (and the `hello` schema version), not on the error code:
	 * an engine older than schema 0.27.0 has no such method and answers
	 * `cerastream.protocol.method_not_found`; one at schema 0.27.0 or later without the
	 * token answers `cerastream.internal` (not supported).
	 *
	 * On this connection a level received before the reply was published before the
	 * change, and when the list changed none published before it follows the reply. The
	 * order is of publication, not of sampling: a capture that stays open may publish a
	 * slightly older sample after the change, under an id that names its device. On
	 * another connection a level or hydration snapshot already picked for delivery when
	 * the change applied may still arrive.
	 */
	setMeterTargets(params: SetMeterTargetsParams): Promise<SetMeterTargetsResult>;

	/**
	 * Switch the live audio source, or with `input_id` re-bind that running mix leg
	 * to `audio_input_id` (`silence` included); require `audio-mix-source-follow` for `input_id`.
	 * @throws {CerastreamRpcError} `cerastream.audio.device_not_found` for an unknown device.
	 */
	switchAudio(params: SwitchAudioParams): Promise<SwitchAudioResult>;

	/**
	 * Switch the HDMI-RX EDID profile transactionally: write, byte-verify,
	 * persist, then re-read the device projection once the link has settled.
	 * @param params The profile to advertise.
	 * @returns The committed profile, the one it replaced, and the post-settle devices.
	 * @throws {CerastreamRpcError} `cerastream.params.invalid` prefixed
	 * `capture-active` while any capture leg is live — including when the driver
	 * itself refuses the write — and `hdmirx-unavailable` on a board with no receiver.
	 */
	setEdidProfile(params: SetEdidProfileParams): Promise<SetEdidProfileResult>;

	/**
	 * Switch the active capture source (manual) or hand selection to failover (auto).
	 * @param params The target input id and switch mode.
	 * @returns The input now active and the mode in effect.
	 * @throws {CerastreamRpcError} when the input id is unknown.
	 */
	switchInput(params: SwitchInputParams): Promise<SwitchInputResult>;
	listSwitchTargets(): Promise<ListSwitchTargetsResult>;

	/**
	 * Enumerate capture devices (GstDeviceMonitor, de-duped by device path).
	 * @param params Optional media-class filter.
	 * @returns The discovered capture devices.
	 */
	listDevices(params?: ListDevicesParams): Promise<ListDevicesResult>;

	/**
	 * Read the engine's additive capability contract, including local preview
	 * availability. This request intentionally sits outside the frozen v1 map.
	 */
	getCapabilities(): Promise<GetCapabilitiesResult>;

	/**
	 * Reconfigure the LIVE session as one transaction (resolution, framerate,
	 * codec, pipeline, source). Also sits outside the frozen v1 map.
	 *
	 * Resolves for every phase the transaction reached — including
	 * `rollback_failed`, an honest terminal outcome. Callers must branch on
	 * `result.phase`, not on whether the promise settled. The engine's declared
	 * worst-case transaction bound is 65 000 ms, so size any caller-side deadline
	 * from that, not from the default per-request timeout.
	 * @param params A delta of the live config; absent field ⇒ keep live value.
	 * @throws {CerastreamRpcError} ONLY when the transaction never started (not
	 * streaming, a concurrent change, or an empty/invalid delta).
	 */
	changeConfig(params: ChangeConfigParams): Promise<ChangeConfigResult>;

	/**
	 * Read one kept Apply terminal by its exact key, while Idle or on a later
	 * stream. Require the running engine's `change-receipt` token. Only `settled`
	 * is a verdict; every other status leaves the outcome unknown.
	 */
	getChangeReceipt?(key: ChangeReceiptKey): Promise<ChangeReceipt>;

	/**
	 * Retire a settled receipt once its outcome is persisted. Cleanup only:
	 * idempotent, `retired: false` when there was none to retire.
	 */
	ackChangeReceipt?(key: ChangeReceiptKey): Promise<AckChangeReceiptResult>;

	/**
	 * Subscribe to the live event stream; `handler` fires for each pushed event.
	 * The engine keeps one topic set per connection, so a later subscription asks
	 * for its topics and those already subscribed; each handler still gets only its
	 * own. The first status subscription fixes a connection's status mode: one whose
	 * `snapshot` or `authority` differs is refused, as the engine would, without a
	 * request.
	 * While a reconnected socket is being restored this joins that restore, or
	 * follows it once it was sent, and rejects with `lost` if it is abandoned.
	 * @param params The topics to subscribe to (absent ⇒ all topics).
	 * @param handler Invoked for every matching server-pushed event.
	 * @param options Optional notification that the subscribed connection closed.
	 * @returns A {@link Subscription} whose `close()` stops delivery.
	 * @throws {CerastreamRpcError} `cerastream.params.invalid` for such a mode.
	 * @throws {CerastreamConnectionError} `lost` when a request that includes `status`
	 * gets no usable reply: the connection is then discarded, with all that is in flight.
	 */
	subscribeEvents(
		params: SubscribeEventsParams,
		handler: EventHandler,
		options?: SubscribeOptions,
	): Promise<Subscription>;

	/**
	 * Control a local preview session (WebCodecs binary tier / WebRTC signaling).
	 * @param params The session action (start/stop/signal) and its fields.
	 * @returns The session id, tier, and how to reach the preview media.
	 * @throws {CerastreamRpcError} when the requested tier is unavailable.
	 */
	previewSession(params: PreviewSessionParams): Promise<PreviewSessionResult>;

	/**
	 * Close the control connection. Never respawns the engine (ADR-0005).
	 * @returns A promise that resolves once the socket is closed.
	 */
	close(): Promise<void>;
}

interface Pending {
	method: string;
	proof?: { socket: LineSocket; timeoutMs: number; deadline: number };
	socket: LineSocket;
	subscribe: SubscribeRequest | undefined;
	resolve(value: unknown): void;
	reject(err: Error): void;
	timer: ReturnType<typeof setTimeout>;
}

/** Topics, and the status mode they are wanted in when they include `status`. */
interface Interest {
	readonly topics: EventTopic[];
	readonly snapshot: boolean;
	readonly authority: boolean;
}

/** What a subscribe request's caller wants, and the union it asks the engine for. */
interface SubscribeRequest {
	readonly wanted: Interest;
	readonly asked: Interest;
}

interface ActiveSubscription extends Subscription, Interest {
	readonly handler: EventHandler;
	readonly onDisconnect: DisconnectHandler | undefined;
	/** The connection that acknowledged it: the source of its events and its loss. */
	socket: LineSocket | undefined;
	lastStatus: StatusEvent | undefined;
	/** The engine owes a snapshot that only another subscription's topics caused. */
	resent: boolean;
}

const DEFAULTS = {
	requestTimeoutMs: 10_000,
	reconnectInitialDelayMs: 200,
	reconnectMaxDelayMs: 5_000,
} as const;

const proofSuccessEnvelopeSchema = rpcResponseSchema.strict();
const proofErrorEnvelopeSchema = rpcErrorSchema.strict();
const verifiedStartResultSchema = startResultSchema.required({ attempt_id: true }).strict();

class ClientImpl implements CerastreamClient {
	hello!: HelloResult;

	private socket: LineSocket | undefined;
	private scopedSocket: LineSocket | undefined;
	private offer: PrepareOffer | undefined;
	private capabilityRead = 0;
	private readonly prepared = new Map<string, number>();
	private nextId = 1;
	private readonly pending = new Map<RequestId, Pending>();
	private readonly subscriptions = new Set<ActiveSubscription>();
	/** Made during a restore that asks for what they need, not yet acknowledged. */
	private readonly joining = new Set<ActiveSubscription>();
	private intentionalClose = false;
	private reconnecting = false;
	/** The reconnect attempt in progress. */
	private restoring: Promise<void> | undefined;
	/** The status mode the engine fixed for this socket. */
	private statusMode: Interest | undefined;
	/** What ended each lost socket, for a waiter that resumes after it is gone. */
	private readonly losses = new WeakMap<LineSocket, CerastreamConnectionError>();

	private readonly socketPath: string;
	private readonly clientName: string;
	private readonly requestTimeoutMs: number;
	private readonly autoReconnect: boolean;
	private readonly reconnectInitialDelayMs: number;
	private readonly reconnectMaxDelayMs: number;

	constructor(options: ConnectOptions) {
		this.socketPath = options.socketPath ?? safeControlSocketPath();
		this.clientName = options.client ?? '@ceralive/cerastream';
		this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs;
		this.autoReconnect = options.autoReconnect ?? false;
		this.reconnectInitialDelayMs =
			options.reconnectInitialDelayMs ?? DEFAULTS.reconnectInitialDelayMs;
		this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? DEFAULTS.reconnectMaxDelayMs;
	}

	async init(): Promise<void> {
		await this.openSocket();
		try {
			this.hello = await this.handshake();
		} catch (error) {
			await this.close();
			throw error;
		}
	}

	private async openSocket(): Promise<void> {
		const socket = new LineSocket(this.socketPath);
		try {
			await socket.open({
				onLine: (line) => this.onLine(socket, line),
				onClose: (err) => this.lose(socket, lostError(err)),
			});
		} catch (err) {
			throw new CerastreamConnectionError(
				`failed to connect to cerastream control socket at ${this.socketPath}`,
				err,
				classifyConnectError(err, this.socketPath),
			);
		}
		if (this.intentionalClose) {
			socket.close();
			throw closedError();
		}
		this.socket = socket;
	}

	private async handshake(): Promise<HelloResult> {
		const socket = this.socket;
		const raw = await this.rawRequest('hello', {
			protocol: PROTOCOL_VERSION,
			client: this.clientName,
		});
		const result = helloResultSchema.parse(raw);
		if (!socket || socket !== this.socket) throw closedError();
		this.offer = new PrepareOffer(result.instance_id);
		if (
			result.previous_stream &&
			result.previous_stream.instance_id.toLowerCase() === result.instance_id?.toLowerCase()
		) {
			delete result.previous_stream;
		}
		return result;
	}

	async start(
		params: StartParams,
		beforeWrite?: StartWriteGate,
		timeoutMs?: number,
	): Promise<StartResult> {
		const parsed = startParamsSchema.parse(params);
		if (parsed.attempt_id === undefined) {
			if (parsed.mic_route_proofs !== undefined) {
				throw new CerastreamConnectionError(
					'Verified Start requires a prepared attempt',
					undefined,
					'lost',
				);
			}
			return startResultSchema.parse(
				await this.rawRequest('start', parsed, beforeWrite, timeoutMs),
			);
		}
		const socket = this.socket;
		if (!socket || socket !== this.scopedSocket || !this.prepared.has(parsed.attempt_id)) {
			throw new CerastreamConnectionError(
				'Start attempt was not prepared on this socket',
				undefined,
				'lost',
			);
		}
		const method = parsed.mic_route_proofs === undefined ? 'start' : 'start-verified';
		const raw = await this.rawRequest(method, parsed, beforeWrite, timeoutMs);
		const result =
			method === 'start-verified'
				? verifiedStartResultSchema.parse(raw)
				: startResultSchema.parse(raw);
		if (result.attempt_id !== parsed.attempt_id) {
			throw new CerastreamConnectionError(
				'Start reply did not echo the attempt ID',
				undefined,
				'lost',
			);
		}
		return result;
	}
	async prepareStart(beforeWrite?: PrepareWriteGate): Promise<PrepareStartResult> {
		const socket = this.socket;
		if (!socket || socket !== this.scopedSocket || !this.offer) {
			throw new CerastreamConnectionError(
				'attempt-scoped Start was not negotiated on this socket',
				undefined,
				'lost',
			);
		}
		const key = this.offer.claim();
		const prepared = prepareStartResultSchema.parse(
			await this.rawRequest('prepare-start', key && { prepare_handle: key.prepare_handle }, () =>
				beforeWrite?.(key),
			),
		);
		if (socket !== this.socket) {
			throw new CerastreamConnectionError(
				'Start preparation socket was replaced',
				undefined,
				'lost',
			);
		}
		const now = performance.now();
		for (const [id, expires] of this.prepared) {
			if (expires <= now) this.prepared.delete(id);
		}
		this.prepared.set(prepared.attempt_id, now + prepared.expires_in_ms);
		return prepared;
	}
	async fencePrepare(key: FencePrepareParams): Promise<FencePrepareResult> {
		const parsed = fencePrepareParamsSchema.parse(key);
		if (!this.offer?.canFence(parsed.instance_id))
			throw new CerastreamConnectionError('Fence requires a fresh socket to the issuing instance');
		const result = fencePrepareResultSchema.parse(await this.rawRequest('fence-prepare', parsed));
		if (
			result.instance_id !== parsed.instance_id ||
			result.prepare_handle !== parsed.prepare_handle
		)
			throw new CerastreamConnectionError('Fence did not echo the Prepare key');
		return result;
	}

	async cancelStart(params: CancelStart): Promise<CancelStart> {
		const parsed = cancelStartSchema.parse(params);
		const result = cancelStartSchema.parse(await this.rawRequest('cancel-start', parsed));
		if (result.attempt_id !== parsed.attempt_id) {
			throw new CerastreamConnectionError(
				'Cancel reply did not echo the attempt ID',
				undefined,
				'lost',
			);
		}
		return result;
	}
	async stop(params?: StopParams): Promise<StopResult> {
		const result = await this.call('stop', params);
		// A targeted Stop's reply must be about the identity it named.
		if (params?.attempt_id !== undefined && result.attempt_id !== params.attempt_id) {
			throw new CerastreamConnectionError(
				'Stop reply did not echo the attempt ID',
				undefined,
				'lost',
			);
		}
		return result;
	}
	reloadConfig(params: ReloadConfigParams): Promise<ReloadConfigResult> {
		return this.call('reload-config', params);
	}
	setBitrate(params: SetBitrateParams): Promise<SetBitrateResult> {
		return this.call('set-bitrate', params);
	}
	async requestKeyframe(): Promise<RequestKeyframeResult> {
		return requestKeyframeResultSchema.parse(await this.rawRequest('request-keyframe', {}));
	}
	async setAudioMix(params: SetAudioMixParams): Promise<SetAudioMixResult> {
		return setAudioMixResultSchema.parse(await this.rawRequest('set-audio-mix', params));
	}
	async getAudioMix(): Promise<GetAudioMixResult> {
		return getAudioMixResultSchema.parse(await this.rawRequest('get-audio-mix', {}));
	}
	async checkMicRoutes(params: CheckMicRoutesParams): Promise<CheckMicRoutesResult> {
		const request = checkMicRoutesParamsSchema.parse(params);
		const operation = request.operation;
		return checkMicRoutesResultSchema
			.refine(
				(reply) =>
					operation.kind !== 'verify' ||
					reply.status !== 'checked' ||
					(reply.proofs.length === operation.expected.length &&
						reply.proofs.every((proof, index) => proof === operation.expected[index])),
				'microphone verification reply did not match the requested proof batch',
			)
			.parse(await this.rawRequest('check-mic-routes', request));
	}
	async setMeterTargets(params: SetMeterTargetsParams): Promise<SetMeterTargetsResult> {
		return setMeterTargetsResultSchema.parse(
			await this.rawRequest('set-meter-targets', setMeterTargetsParamsSchema.parse(params)),
		);
	}
	async switchAudio(params: SwitchAudioParams): Promise<SwitchAudioResult> {
		return switchAudioResultSchema.parse(
			await this.rawRequest('switch-audio', switchAudioParamsSchema.parse(params)),
		);
	}
	async setEdidProfile(params: SetEdidProfileParams): Promise<SetEdidProfileResult> {
		return setEdidProfileResultSchema.parse(await this.rawRequest('hdmirx.setEdidProfile', params));
	}
	switchInput(params: SwitchInputParams): Promise<SwitchInputResult> {
		return this.call('switch-input', params);
	}
	listDevices(params?: ListDevicesParams): Promise<ListDevicesResult> {
		return this.call('list-devices', params);
	}
	async listSwitchTargets(): Promise<ListSwitchTargetsResult> {
		return listSwitchTargetsResultSchema.parse(await this.rawRequest('list-switch-targets', {}));
	}
	async getCapabilities(): Promise<GetCapabilitiesResult> {
		const socket = this.socket;
		const read = ++this.capabilityRead;
		this.scopedSocket = undefined;
		const caps = getCapabilitiesResultSchema.parse(
			await this.rawRequest('get-capabilities', undefined),
		);
		if (!socket || socket !== this.socket || !this.offer) throw closedError();
		// A stale read still answers its own caller, but cannot undo a newer
		// refresh's revocation, even when that refresh failed during parsing.
		if (read === this.capabilityRead && this.offer.negotiate(caps)) this.scopedSocket = socket;
		return caps;
	}
	async changeConfig(params: ChangeConfigParams): Promise<ChangeConfigResult> {
		return changeConfigResultSchema.parse(
			await this.rawRequest('change-config', changeConfigParamsSchema.parse(params)),
		);
	}
	async getChangeReceipt(key: ChangeReceiptKey): Promise<ChangeReceipt> {
		return changeReceiptSchema.parse(
			await this.rawRequest('get-change-receipt', changeReceiptKeySchema.parse(key)),
		);
	}
	async ackChangeReceipt(key: ChangeReceiptKey): Promise<AckChangeReceiptResult> {
		return ackChangeReceiptResultSchema.parse(
			await this.rawRequest('ack-change-receipt', changeReceiptKeySchema.parse(key)),
		);
	}
	previewSession(params: PreviewSessionParams): Promise<PreviewSessionResult> {
		return this.call('preview-session', params);
	}

	async subscribeEvents(
		params: SubscribeEventsParams,
		handler: EventHandler,
		options: SubscribeOptions = {},
	): Promise<Subscription> {
		const parsed = subscribeEventsParamsSchema.parse(params);
		const topics = parsed.topics ?? [...eventTopicSchema.options];
		const wanted = interest(topics, parsed);
		const socket = this.socket;
		if (!socket) throw notOpenError();
		const { restoring } = this;
		if (restoring) {
			const restored = merge([...this.subscriptions, ...this.joining]);
			refuseConflict(this.claimedMode() ?? restored, wanted, parsed);
			const sub = this.subscription({ subscribed: topics }, parsed, handler, options);
			this.joining.add(sub);
			try {
				await restoring;
			} catch (err) {
				this.joining.delete(sub);
				throw err;
			}
			// Still joining means the acknowledgement left it out: ask for it now.
			const joined = !this.joining.delete(sub);
			this.requireSocket(socket, sub);
			if (joined) return sub;
		}
		const attached = (): ActiveSubscription[] =>
			[...this.subscriptions].filter((sub) => sub.socket === socket);
		const inFlight = [...this.pending.values()].flatMap(({ subscribe }) => subscribe?.wanted ?? []);
		const others = merge([...attached(), ...inFlight]);
		refuseConflict(this.claimedMode(), wanted, parsed);
		const alone = others.topics.length === 0;
		const asked = merge([others, wanted]);
		const sub = await this.request(
			'subscribe-events',
			alone ? parsed : subscribeParams(asked),
			(value) => {
				// The next NDJSON line may already be in this same socket read.
				const { subscribed } = value as SubscribeEventsResult;
				const result = {
					subscribed: alone ? subscribed : subscribed.filter((topic) => topics.includes(topic)),
				};
				const acknowledged = this.subscription(result, parsed, handler, options);
				acknowledged.socket = socket;
				if (restoring || !acknowledged.snapshot) {
					for (const other of attached()) other.resent = true;
				}
				this.subscriptions.add(acknowledged);
				return acknowledged;
			},
			{ wanted, asked },
		);
		if (restoring) this.requireSocket(socket, sub);
		return sub;
	}

	/** The mode the engine fixed, else the one a request in flight may fix. */
	private claimedMode(): Interest | undefined {
		if (this.statusMode) return this.statusMode;
		for (const { subscribe } of this.pending.values()) {
			if (subscribe?.asked.topics.includes('status')) return subscribe.asked;
		}
		return undefined;
	}

	/** Drop `sub` and throw when the socket its caller waited on is gone. */
	private requireSocket(socket: LineSocket, sub: ActiveSubscription): void {
		if (this.socket === socket) return;
		sub.close();
		const loss = this.intentionalClose ? undefined : this.losses.get(socket);
		throw loss ?? closedError();
	}

	private subscription(
		result: SubscribeEventsResult,
		params: SubscribeEventsParams,
		handler: EventHandler,
		options: SubscribeOptions,
	): ActiveSubscription {
		const sub: ActiveSubscription = {
			...interest(result.subscribed, params),
			result,
			handler,
			onDisconnect: options.onDisconnect,
			socket: undefined,
			lastStatus: undefined,
			resent: false,
			close: () => {
				this.subscriptions.delete(sub);
			},
		};
		return sub;
	}

	async close(): Promise<void> {
		this.intentionalClose = true;
		for (const sub of this.subscriptions) sub.close();
		this.rejectAllPending(closedError());
		this.socket?.close();
		this.dropSocket();
	}

	private dropSocket(): void {
		this.socket = undefined;
		this.offer = undefined;
		this.scopedSocket = undefined;
		this.prepared.clear();
		this.statusMode = undefined;
	}

	// Typed request: validate params, send, validate the result against the
	// frozen Zod contract (TS → engine and engine → TS over the same schema).
	private async call<M extends keyof typeof requestSchemas>(
		method: M,
		params: unknown,
	): Promise<ReturnType<(typeof requestSchemas)[M]['result']['parse']>> {
		const pair = requestSchemas[method];
		const parsedParams = pair.params.parse(params);
		const raw = await this.rawRequest(method, parsedParams as Record<string, unknown> | undefined);
		return pair.result.parse(raw) as ReturnType<(typeof requestSchemas)[M]['result']['parse']>;
	}

	private rawRequest(
		method: string,
		params: unknown,
		beforeWrite?: StartWriteGate,
		timeoutMs?: number,
	): Promise<unknown> {
		return this.request(method, params, (value) => value, undefined, beforeWrite, timeoutMs);
	}

	private request<T>(
		method: string,
		params: unknown,
		decode: (value: unknown) => T,
		subscribe?: SubscribeRequest,
		beforeWrite?: StartWriteGate,
		timeoutMs = this.requestTimeoutMs,
	): Promise<T> {
		const socket = this.socket;
		if (!socket) {
			return Promise.reject(notOpenError());
		}
		const id = this.nextId++;
		const envelope: Record<string, unknown> = {
			jsonrpc: '2.0',
			id,
			method,
		};
		if (params !== undefined) envelope.params = params;

		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				const timeout = new CerastreamTimeoutError(method, timeoutMs);
				if (subscribe?.asked.topics.includes('status')) {
					this.discard(socket, 'timeout', timeout);
					return;
				}
				this.pending.delete(id);
				reject(timeout);
			}, timeoutMs);
			this.pending.set(id, {
				method,
				socket,
				subscribe,
				...([
					'check-mic-routes',
					'start-verified',
					'start',
					'hello',
					'get-capabilities',
					'prepare-start',
					'cancel-start',
					'fence-prepare',
					'stop',
				].includes(method)
					? {
							proof: {
								socket,
								timeoutMs,
								deadline: performance.now() + timeoutMs,
							},
						}
					: {}),
				resolve(value) {
					try {
						resolve(decode(value));
					} catch (error) {
						reject(
							error instanceof Error ? error : new CerastreamConnectionError('invalid response'),
						);
					}
				},
				reject,
				timer,
			});
			try {
				socket.send(JSON.stringify(envelope), beforeWrite);
			} catch (err) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(
					err instanceof WriteVeto
						? err.cause
						: new CerastreamConnectionError('failed to write request', err, 'lost'),
				);
			}
		});
	}

	private onLine(socket: LineSocket, line: string): void {
		let msg: unknown;
		try {
			msg = JSON.parse(line);
		} catch {
			return; // a non-JSON line is not addressable to any request; drop it.
		}
		if (!isObject(msg)) return;

		const id = msg.id;
		const pending =
			typeof id === 'number' || typeof id === 'string' ? this.pending.get(id) : undefined;
		if (pending?.proof && (typeof id === 'number' || typeof id === 'string')) {
			if (pending.proof.socket !== socket || this.socket !== socket) return;
			this.pending.delete(id);
			clearTimeout(pending.timer);
			if (performance.now() >= pending.proof.deadline) {
				pending.reject(new CerastreamTimeoutError(pending.method, pending.proof.timeoutMs));
				return;
			}
			const success = proofSuccessEnvelopeSchema.safeParse(msg);
			if (success.success && 'result' in msg) {
				pending.resolve(success.data.result);
				return;
			}
			const failure = proofErrorEnvelopeSchema.safeParse(msg);
			if (failure.success) {
				const { error } = failure.data;
				pending.reject(
					new CerastreamRpcError(error.code, error.message, error.data?.code, id, error.data),
				);
				return;
			}
			pending.reject(
				new CerastreamConnectionError(
					pending.method === 'check-mic-routes' || pending.method === 'start-verified'
						? 'invalid microphone proof response envelope'
						: `invalid ${pending.method} response envelope`,
				),
			);
			return;
		}

		if (msg.method === 'event' && !('id' in msg)) {
			this.dispatchEvent(socket, msg.params);
			return;
		}

		if (pending?.subscribe) {
			if (pending.socket === socket) this.settleSubscribe(pending, pending.subscribe, msg);
			return;
		}

		if (!('id' in msg)) return;
		const legacyId = msg.id as RequestId | null;

		if ('error' in msg) {
			this.settleError(msg);
			return;
		}
		if ('result' in msg && legacyId != null) {
			const pending = this.pending.get(legacyId);
			if (!pending) return;
			this.pending.delete(legacyId);
			clearTimeout(pending.timer);
			const parsed = rpcResponseSchema.safeParse(msg);
			if (parsed.success) pending.resolve(parsed.data.result);
			else pending.resolve((msg as { result: unknown }).result);
		}
	}

	// A reply to a subscribe request has one of three outcomes, decided before the next
	// frame: a result alone acknowledges it and an error alone refuses it. After anything
	// else, as after no reply, nobody can tell which status mode and topics the engine
	// gave this socket, so a status request's socket is discarded.
	private settleSubscribe(
		pending: Pending,
		{ asked }: SubscribeRequest,
		msg: Record<string, unknown>,
	): void {
		const reply = 'method' in msg ? {} : msg;
		const response = rpcResponseSchema.safeParse('error' in reply ? undefined : reply);
		const result = subscribeEventsResultSchema.safeParse(response.data?.result);
		const refusal = rpcErrorSchema.safeParse('result' in reply ? undefined : reply);
		const status = asked.topics.includes('status');
		if (!result.success && !refusal.success && status) {
			this.discard(pending.socket, 'unusable-reply');
			return;
		}
		this.pending.delete(msg.id as RequestId);
		clearTimeout(pending.timer);
		if (result.success) {
			if (status) this.statusMode ??= asked;
			pending.resolve(result.data);
		} else if (refusal.success) {
			pending.reject(rpcError(refusal.data));
		} else {
			pending.reject(
				new CerastreamConnectionError(
					'invalid subscribe response',
					new CerastreamProtocolError('subscribe-events'),
					'lost',
				),
			);
		}
	}

	private settleError(msg: object): void {
		const parsed = rpcErrorSchema.safeParse(msg);
		if (!parsed.success) return;
		const { id } = parsed.data;
		if (id == null) return; // parse error with null id — no request to settle.
		const pending = this.pending.get(id);
		if (!pending) return;
		this.pending.delete(id);
		clearTimeout(pending.timer);
		pending.reject(rpcError(parsed.data));
	}

	private dispatchEvent(socket: LineSocket, params: unknown): void {
		const parsed = eventParamsSchema.safeParse(params);
		if (!parsed.success) return;
		const event = parsed.data;
		for (const sub of this.subscriptions) {
			if (sub.socket !== socket || !sub.topics.includes(event.type)) continue;
			if (event.type === 'status' && !takesStatus(sub, event)) continue;
			sub.handler(event);
		}
	}

	/** Close a socket that cannot be used any more, with the same effects as losing it. */
	private discard(
		socket: LineSocket,
		reason: SocketDiscardReason,
		cause?: unknown,
	): CerastreamConnectionError {
		const error = new CerastreamConnectionError(
			`control connection discarded (${reason})`,
			cause,
			'lost',
			reason,
		);
		socket.close();
		this.lose(socket, error);
		return error;
	}

	private lose(socket: LineSocket, error: CerastreamConnectionError): void {
		this.dropSocket();
		if (this.intentionalClose) return;
		this.losses.set(socket, error);
		this.rejectAllPending(error);
		if (this.autoReconnect) void this.reconnectLoop();
		this.notifyDisconnected(socket, error);
		if (!this.autoReconnect) this.subscriptions.clear();
	}

	private notifyDisconnected(socket: LineSocket, error: CerastreamConnectionError): void {
		for (const sub of this.subscriptions) {
			if (sub.socket !== socket) continue;
			sub.socket = undefined;
			// Runs the callback now; a throw and a rejection both reach the catch.
			(async () => sub.onDisconnect?.(error))().catch((err: unknown) => {
				console.error('cerastream: onDisconnect callback failed', err);
			});
		}
	}

	private rejectAllPending(err: Error): void {
		for (const [, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.reject(err);
		}
		this.pending.clear();
	}

	private async reconnectLoop(): Promise<void> {
		if (this.reconnecting) return;
		this.reconnecting = true;
		let delay = this.reconnectInitialDelayMs;
		while (!this.intentionalClose) {
			await sleep(delay);
			if (this.intentionalClose) break;
			this.restoring = this.restore();
			try {
				await this.restoring;
			} catch {
				// restore() has already given its socket up.
			}
			this.restoring = undefined;
			// A restored socket can already be gone, such as when a handler threw.
			if (this.socket) {
				this.reconnecting = false;
				return;
			}
			delay = Math.min(delay * 2, this.reconnectMaxDelayMs);
		}
		this.reconnecting = false;
	}

	private async restore(): Promise<void> {
		await this.openSocket();
		try {
			this.hello = await this.handshake();
			await this.resubscribe();
		} catch (err) {
			throw this.socket ? this.discard(this.socket, 'failed-restore', err) : err;
		}
	}

	private async resubscribe(): Promise<void> {
		// The reconnected socket keeps the subscriptions' own status mode.
		const restored = merge([...this.subscriptions, ...this.joining]);
		if (restored.topics.length === 0) return;
		const socket = this.socket;
		await this.request(
			'subscribe-events',
			subscribeParams(restored),
			(value) => {
				const { subscribed } = value as SubscribeEventsResult;
				for (const sub of [...this.subscriptions, ...this.joining]) {
					if (sub.topics.length === 0) continue;
					if (!sub.topics.every((topic) => subscribed.includes(topic))) continue;
					sub.socket = socket;
					sub.resent = false;
					this.joining.delete(sub);
					this.subscriptions.add(sub);
				}
			},
			{ wanted: restored, asked: restored },
		);
	}
}

function interest(topics: EventTopic[], params: SubscribeEventsParams): Interest {
	const snapshot = params.snapshot === true && topics.includes('status');
	return { topics, snapshot, authority: snapshot && params.authority === true };
}

function merge(interests: Interest[]): Interest {
	return {
		topics: [...new Set(interests.flatMap(({ topics }) => topics))],
		snapshot: interests.some(({ snapshot }) => snapshot),
		authority: interests.some(({ authority }) => authority),
	};
}

function subscribeParams({ topics, snapshot, authority }: Interest): SubscribeEventsParams {
	return {
		topics,
		...(snapshot ? { snapshot } : {}),
		...(authority ? { authority } : {}),
	};
}

function sameMode(current: Interest, wanted: Interest): boolean {
	if (!current.topics.includes('status') || !wanted.topics.includes('status')) return true;
	return current.snapshot === wanted.snapshot && current.authority === wanted.authority;
}

// The engine's own refusals, made here so that no request can put a socket's existing
// subscriptions into another status mode.
function refuseConflict(
	current: Interest | undefined,
	wanted: Interest,
	params: SubscribeEventsParams,
): void {
	if (params.authority === true && !wanted.authority) {
		throw invalidParams('authority requires snapshot on a status subscription');
	}
	if (!current || sameMode(current, wanted)) return;
	throw invalidParams(
		current.authority || wanted.authority
			? 'Changing status snapshot or authority mode requires a new connection'
			: 'Changing status snapshot mode requires a new connection',
	);
}

function invalidParams(message: string): CerastreamRpcError {
	const code = 'cerastream.params.invalid';
	return new CerastreamRpcError(RPC_ERROR_NUMERIC[code], message, code, null);
}

function rpcError({ id, error }: RpcError): CerastreamRpcError {
	return new CerastreamRpcError(error.code, error.message, error.data?.code, id, error.data);
}

function notOpenError(): CerastreamConnectionError {
	return new CerastreamConnectionError('control connection is not open', undefined, 'closed');
}

function lostError(cause: unknown): CerastreamConnectionError {
	return new CerastreamConnectionError('control connection lost', cause, 'lost');
}

function closedError(): CerastreamConnectionError {
	return new CerastreamConnectionError('client closed', undefined, 'closed');
}

// Whether `sub` wants this status frame; a snapshot resent for another subscription's
// topics is skipped when it repeats what this one already has.
function takesStatus(sub: ActiveSubscription, event: StatusEvent): boolean {
	const snapshot = event.snapshot === true;
	if (snapshot && !sub.snapshot) return false;
	const { lastStatus, resent } = sub;
	sub.lastStatus = event;
	sub.resent = false;
	if (!snapshot || !resent) return true;
	return !Bun.deepEquals({ ...lastStatus, seq: 0, snapshot }, { ...event, seq: 0 });
}

function safeControlSocketPath(): string {
	try {
		return controlSocketPath();
	} catch {
		return CONTROL_SOCKET_PATH;
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

// Classify a connect-time transport failure into a stable machine code. Bun's
// `connect` collapses several distinct errors onto ENOENT and does not reliably
// surface ECONNREFUSED for a stale AF_UNIX socket, so an explicit errno is
// honored when present, then the socket file's presence disambiguates: a path
// that is gone is `absent` (engine not up yet), a path that still exists but
// won't accept is `refused` (a crashed/stale listener).
function classifyConnectError(err: unknown, socketPath: string): CerastreamConnectErrorCode {
	const raw = isObject(err) ? err.code : undefined;
	if (raw === 'ECONNREFUSED') return 'refused';
	if (raw === 'EACCES' || raw === 'EPERM') return 'unreachable';
	return existsSync(socketPath) ? 'refused' : 'absent';
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Connect to the cerastream control socket, run the mandatory `hello`
 * handshake, and return a {@link CerastreamClient}.
 * @param options Optional socket path, client name, timeout, and reconnect knobs.
 * @returns A connected, handshaked {@link CerastreamClient}.
 * @throws {CerastreamConnectionError} when the control socket cannot be reached.
 */
export async function connect(options?: ConnectOptions): Promise<CerastreamClient> {
	const client = new ClientImpl(options ?? {});
	await client.init();
	return client;
}
