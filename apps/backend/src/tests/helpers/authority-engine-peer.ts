import { onTestFinished } from "bun:test";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ATTEMPT_SCOPED_START_FEATURE,
	CHANGE_RECEIPT_CAPACITY,
	CHANGE_RECEIPT_FEATURE,
	type ChangeReceipt,
	changeReceiptKeySchema,
	EVENT_TOPICS,
	type GetCapabilitiesResult,
	LIFECYCLE_AUTHORITY_FEATURE,
	type PreviousStream,
	RPC_ERROR_NUMERIC,
	type RpcErrorCode,
	rpcRequestSchema,
	SCHEMA_VERSION,
	type SetAudioMixParams,
	type SetAudioMixResult,
	STATUS_SNAPSHOT_FEATURE,
	type StreamEnd,
	setAudioMixParamsSchema,
	type TargetedStopOutcome,
} from "@ceraui/cerastream";

export const INSTANCE_A = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";
export const INSTANCE_B = "6fa459ea-ee8a-4ca4-894e-db77e160355e";
export const INSTANCE_C = "6fa459ea-ee8a-4ca4-894e-db77e160355f";
export const STREAM_X = "40cc1000-7013-42ca-8994-6808596684eb";
export const STREAM_Y = "9f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f";

const capabilities = {
	platform: {
		supports_h265: false,
		hardware_accelerated: true,
		max_resolution: "1920x1080",
	},
	encoder: {
		codecs: ["h264"],
		bitrate_range: { min: 1, max: 8000, unit: "kbps" },
	},
	sources: [],
} satisfies GetCapabilitiesResult;

const settledEncode = {
	codec: "h264",
	resolution: "1920x1080",
	framerate: 30,
	pipeline_playing: true,
};

export type Facts = {
	readonly state: "idle" | "starting" | "streaming" | "stopping";
	readonly stream_id?: string;
	readonly vacant: boolean;
	readonly last_end?: StreamEnd;
	readonly stop_settlement?: {
		readonly attempt_id: string;
		readonly outcome: "released" | "quarantined";
	};
	/** A settled graph: authority snapshots then carry `active_encode`. */
	readonly settled?: boolean;
	readonly playing?: boolean;
	readonly capture_transition_active?: boolean;
};

export const vacantFacts: Facts = { state: "idle", vacant: true };

export const releasedEnd = (stream: string): StreamEnd => ({
	stream_id: stream,
	outcome: "released",
	cause: "operator",
	live_ms: 1000,
});

type Peer = {
	pending: string;
	index: number;
	status?: "ordinary" | "authority";
	seq: number;
};
type Request = {
	readonly method: string;
	readonly peer: number;
	readonly params: Record<string, unknown> | undefined;
};
export type StopHandler = (
	params: Record<string, unknown> | undefined,
	reply: (outcome: TargetedStopOutcome) => void,
	drop: () => void,
) => void;
/** Answers Start itself: `answer` goes live, with what the engine adds to its reply. */
export type StartHandler = (
	params: Record<string, unknown>,
	answer: (added?: { readonly locked_size: string }) => void,
	/** `detail` is what the engine adds to the error, such as its capture causes. */
	refuse: (reason: string, detail?: object) => void,
) => void;
export type ChangeHandler = (
	params: Record<string, unknown> | undefined,
	reply: (
		phase: string,
		reason?: string,
		attemptId?: string,
		lockedSize?: string,
	) => void,
	/** Lose the connection that carried this change. */
	drop: () => void,
	refuse: (
		code: RpcErrorCode,
		before?: readonly Facts["state"][],
		reason?: string,
	) => void,
) => void;

/**
 * A Unix-socket engine speaking the 0.30 `lifecycle-authority` wire: hello with
 * an instance UUID, authority snapshots and lifecycle-only frames, targeted Stop.
 * The test drives every transition; nothing advances on its own.
 */
export async function authorityEnginePeer(
	options: {
		readonly authority?: boolean;
		readonly legacyRetiring?: boolean;
		readonly legacyUntypedRefusal?: boolean;
		readonly receipts?: boolean;
		/** Capture legs a live `switch-input` may select; each switch succeeds. */
		readonly captureTargets?: readonly string[];
		readonly onSwitch?: (reply: () => void) => void;
		readonly switchAudio?: boolean;
		readonly onMix?: (params: SetAudioMixParams) => SetAudioMixResult;
		/** Further advertised features, e.g. the nullable capture-selection clear. */
		readonly features?: readonly string[];
		/** Absent on a pre-authority (0.26) engine's hello. */
		readonly instance?: string | undefined;
		/** The schema an older engine announces. */
		readonly schema?: string;
		/** The cameras `list-devices` answers with; without it the engine refuses. */
		readonly devices?: () => readonly object[];
	} = {},
) {
	const dir = await mkdtemp(join(tmpdir(), "authority-"));
	const path = join(dir, "engine.sock");
	const requests: Request[] = [];
	const sockets = new Set<Bun.Socket<Peer>>();
	const closing = new Map<number, () => void>();
	let instance: string | undefined =
		"instance" in options ? options.instance : INSTANCE_A;
	let authority = options.authority !== false;
	let previousStream: PreviousStream | undefined;
	let facts: Facts = vacantFacts;
	let peers = 0;
	let denied = false;
	let pendingCaps: (() => void) | undefined;
	let capsSeen: (() => void) | undefined;
	let nextStream = STREAM_X;
	let holdStart: ((code?: RpcErrorCode) => void) | undefined;
	let startMode: "reply" | "hold" | "unread" = "reply";
	let enforceStartVacancy = false;
	let acceptCancels = false;
	let onStop: StopHandler | undefined;
	let onStart: StartHandler | undefined;
	let onChange: ChangeHandler | undefined;
	let receiptLookupDrops = false;
	const keptReceipts = new Map<string, ChangeReceipt>();
	let snapshotLead: string | undefined;
	let heldSnapshots: Array<() => void> | undefined;
	/** The next connection's hello, unanswered until the test releases it. */
	let heldHello:
		| {
				readonly seen: () => void;
				readonly closed: () => void;
				socket?: Bun.Socket<Peer>;
				answer?: () => void;
		  }
		| undefined;
	const stopSeen: Array<() => void> = [];
	const changeSeen: Array<() => void> = [];
	const startSeen: Array<() => void> = [];
	const authoritySeen: Array<() => void> = [];
	const ordinarySeen: Array<() => void> = [];
	const changeClosed: Array<() => void> = [];
	const receiptAcked: Array<() => void> = [];

	const frame = (socket: Bun.Socket<Peer>, snapshot = false) => {
		const authorityFrame = socket.data.status === "authority";
		socket.data.seq += 1;
		return {
			type: "status",
			seq: socket.data.seq,
			...(snapshot ? { snapshot: true } : {}),
			state: facts.state,
			streaming: facts.state === "streaming",
			...(facts.stream_id === undefined ? {} : { stream_id: facts.stream_id }),
			...(authority ? { vacant: facts.vacant } : {}),
			...(authorityFrame && facts.last_end !== undefined
				? { last_end: facts.last_end }
				: {}),
			...(facts.stop_settlement === undefined
				? {}
				: { stop_settlement: facts.stop_settlement }),
			...(facts.capture_transition_active === true
				? { capture_transition_active: true }
				: {}),
			...(facts.settled === true && (snapshot || !authorityFrame)
				? {
						active_encode: {
							...(facts.capture_transition_active === true && !authorityFrame
								? {
										capture: {
											state: "normal",
											live_inputs: [],
											degraded_inputs: [],
											failover_rate_policy: "retime",
											transition: { kind: "resume", since_ms: 0 },
										},
									}
								: {}),
							...settledEncode,
							pipeline_playing: facts.playing ?? true,
						},
					}
				: {}),
		};
	};
	const eventLine = (params: object) =>
		`${JSON.stringify({ jsonrpc: "2.0", method: "event", params })}\n`;
	const event = (socket: Bun.Socket<Peer>, params: object) =>
		socket.write(eventLine(params));

	const server = Bun.listen<Peer>({
		unix: path,
		socket: {
			open(socket) {
				socket.data = { pending: "", index: ++peers, seq: 0 };
				sockets.add(socket);
			},
			close(socket) {
				sockets.delete(socket);
				closing.get(socket.data.index)?.();
				closing.delete(socket.data.index);
				if (
					requests.some(
						({ method, peer }) =>
							method === "change-config" && peer === socket.data.index,
					)
				)
					changeClosed.shift()?.();
				if (heldHello !== undefined && heldHello.socket === socket)
					heldHello.closed();
			},
			data(socket, bytes) {
				socket.data.pending += bytes.toString();
				const lines = socket.data.pending.split("\n");
				socket.data.pending = lines.pop() ?? "";
				for (const line of lines) {
					const request = rpcRequestSchema.parse(JSON.parse(line));
					const params = request.params as Record<string, unknown> | undefined;
					requests.push({
						method: request.method,
						peer: socket.data.index,
						params,
					});
					const send = (payload: object) =>
						socket.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
					const reply = (result: unknown) => send({ id: request.id, result });
					const refuse = (
						code: RpcErrorCode,
						before: readonly Facts["state"][] = [],
						reason?: string,
					) => {
						const notices = before.map((state) =>
							JSON.stringify({
								jsonrpc: "2.0",
								method: "event",
								params: {
									type: "status",
									seq: ++socket.data.seq,
									state,
									streaming: state === "streaming",
								},
							}),
						);
						// One write, with subscribed status before the reply on this socket.
						socket.write(
							[
								...notices,
								JSON.stringify({
									jsonrpc: "2.0",
									id: request.id,
									error: {
										code: RPC_ERROR_NUMERIC[code],
										message:
											reason === undefined ? code : `invalid params: ${reason}`,
										data: { code, ...(reason === undefined ? {} : { reason }) },
									},
								}),
								"",
							].join("\n"),
						);
					};
					switch (request.method) {
						case "hello": {
							const answer = () =>
								reply({
									protocol: "cerastream-ipc/1",
									schema_version: options.schema ?? SCHEMA_VERSION,
									engine_version: "fixture",
									...(instance === undefined ? {} : { instance_id: instance }),
									...(previousStream === undefined
										? {}
										: { previous_stream: previousStream }),
								});
							if (heldHello !== undefined && heldHello.socket === undefined) {
								heldHello.socket = socket;
								heldHello.answer = answer;
								heldHello.seen();
							} else answer();
							break;
						}
						case "get-capabilities": {
							if (denied) {
								denied = false;
								refuse("cerastream.internal");
								break;
							}
							const answerCaps = () =>
								reply({
									...capabilities,
									features: [
										ATTEMPT_SCOPED_START_FEATURE,
										STATUS_SNAPSHOT_FEATURE,
										...(authority ? [LIFECYCLE_AUTHORITY_FEATURE] : []),
										...(options.receipts && instance !== undefined
											? [CHANGE_RECEIPT_FEATURE]
											: []),
										...(options.features ?? []),
									],
								});
							if (capsSeen) {
								pendingCaps = answerCaps;
								capsSeen();
								capsSeen = undefined;
							} else answerCaps();
							break;
						}
						case "subscribe-events": {
							// No topics subscribes to every topic, as the engine does.
							const topics = (params?.topics as string[] | undefined) ?? [
								...EVENT_TOPICS,
							];
							reply({ subscribed: topics });
							if (!topics.includes("status")) break;
							socket.data.status =
								params?.authority === true ? "authority" : "ordinary";
							if (params?.snapshot === true) {
								const send = () => {
									if (params.authority === true || snapshotLead === undefined)
										return event(socket, frame(socket, true));
									const first = {
										...frame(socket, true),
										stream_id: snapshotLead,
									};
									snapshotLead = undefined;
									return socket.write(
										`${eventLine(first)}${eventLine(frame(socket))}`,
									);
								};
								if (params.authority !== true && heldSnapshots !== undefined)
									heldSnapshots.push(send);
								else send();
							}
							if (params?.authority === true) authoritySeen.shift()?.();
							else if (params?.snapshot === true) ordinarySeen.shift()?.();
							break;
						}
						case "prepare-start":
							reply({ attempt_id: nextStream, expires_in_ms: 30_000 });
							break;
						case "start": {
							startSeen.shift()?.();
							// `unread` models a Start the engine has not consumed yet.
							if (startMode === "unread") break;
							if (enforceStartVacancy && !facts.vacant) {
								refuse("cerastream.state.already_streaming");
								break;
							}
							const answer = (added: object = {}) => {
								setFacts({
									state: "streaming",
									stream_id: nextStream,
									vacant: false,
									settled: true,
								});
								reply({
									session_id: "cs-1",
									state: "streaming",
									attempt_id: nextStream,
									...added,
								});
							};
							if (onStart !== undefined) {
								onStart(params ?? {}, answer, (reason, detail) =>
									send({
										id: request.id,
										error: {
											code: RPC_ERROR_NUMERIC["cerastream.params.invalid"],
											message: `invalid params: ${reason}`,
											data: {
												code: "cerastream.params.invalid",
												reason,
												...detail,
											},
										},
									}),
								);
								break;
							}
							if (startMode === "hold") {
								setFacts({
									state: "starting",
									stream_id: STREAM_X,
									vacant: false,
								});
								holdStart = (code = "cerastream.state.start_cancelled") =>
									refuse(code);
							} else answer();
							break;
						}
						case "stop": {
							stopSeen.shift()?.();
							const answer = (outcome: TargetedStopOutcome) =>
								reply({
									state: facts.state,
									attempt_id: params?.attempt_id,
									outcome,
								});
							if (params?.attempt_id === undefined) {
								if (options.legacyUntypedRefusal === true) {
									send({
										id: request.id,
										error: { code: -32603, message: "internal error" },
									});
									break;
								}
								// A pre-authority engine ends its stream on an untargeted Stop.
								if (!authority && options.legacyRetiring !== true) {
									setFacts(vacantFacts);
									reply({ state: "idle" });
									break;
								}
								// An untargeted Stop on this engine: retiring until released.
								if (facts.vacant) reply({ state: "idle" });
								else
									send({
										id: request.id,
										error: {
											code: RPC_ERROR_NUMERIC["cerastream.state.stop_retiring"],
											message: "stop_retiring",
											data: {
												code: "cerastream.state.stop_retiring",
												attempt_id: facts.stream_id ?? STREAM_X,
											},
										},
									});
								break;
							}
							if (onStop === undefined) answer("retiring");
							else onStop(params, answer, () => socket.end());
							break;
						}
						case "change-config":
							changeSeen.shift()?.();
							if (params?.receipt === true && keptReceipts.size === 32) {
								send({
									id: request.id,
									error: {
										code: RPC_ERROR_NUMERIC[
											"cerastream.state.attempt_capacity"
										],
										message: "receipt table full",
										data: {
											code: "cerastream.state.attempt_capacity",
											reason: CHANGE_RECEIPT_CAPACITY,
										},
									},
								});
								break;
							}
							// The engine names an attempt the caller did not name `cc-N`.
							onChange?.(
								params,
								(phase, reason, attemptId, lockedSize) =>
									reply({
										attempt_id: attemptId ?? params?.attempt_id ?? "cc-1",
										phase,
										...(lockedSize === undefined
											? {}
											: { locked_size: lockedSize }),
										...(reason === undefined ? {} : { reason }),
										state: facts.state,
									}),
								() => socket.end(),
								refuse,
							);
							break;
						case "get-change-receipt":
						case "ack-change-receipt": {
							if (!options.receipts) {
								refuse("cerastream.internal");
								break;
							}
							const key = changeReceiptKeySchema.parse(params);
							const encoded = JSON.stringify(key);
							const verdict = keptReceipts.get(encoded);
							if (request.method === "ack-change-receipt") {
								const retired =
									key.instance_id === instance && verdict?.status === "settled";
								if (retired) keptReceipts.delete(encoded);
								reply({ retired });
								if (retired) receiptAcked.shift()?.();
							} else {
								if (receiptLookupDrops) {
									socket.end();
									break;
								}
								reply(
									key.instance_id !== instance
										? { status: "instance_mismatch" }
										: (verdict ?? { status: "not_found" }),
								);
							}
							break;
						}
						case "cancel-start":
							if (acceptCancels) reply({ attempt_id: params?.attempt_id });
							else refuse("cerastream.state.not_owner");
							break;
						case "list-switch-targets":
							reply({
								switch_targets: (options.captureTargets ?? []).map(
									(input_id) => ({ input_id, kind: "capture" }),
								),
							});
							break;
						case "switch-input": {
							const switched = () =>
								reply({ active_input: params?.input_id, mode: "manual" });
							if (options.onSwitch === undefined) switched();
							else options.onSwitch(switched);
							break;
						}
						case "set-audio-mix":
							if (options.onMix)
								reply(options.onMix(setAudioMixParamsSchema.parse(params)));
							else refuse("cerastream.internal");
							break;
						case "switch-audio":
							if (options.switchAudio)
								reply({
									active_audio_input: params?.audio_input_id,
									mode: "manual",
								});
							else refuse("cerastream.internal");
							break;
						case "list-devices":
							if (options.devices) reply({ devices: options.devices() });
							else refuse("cerastream.internal");
							break;
						default:
							refuse("cerastream.internal");
					}
				}
			},
		},
	});

	/** Publish new facts: every change to authority readers, state edges to the rest. */
	function setFacts(next: Facts, publish = true): void {
		const edge = next.state !== facts.state;
		facts = next;
		if (!publish) return;
		for (const socket of sockets) {
			if (socket.data.status === "authority") event(socket, frame(socket));
			else if (
				socket.data.status === "ordinary" &&
				(edge || next.stop_settlement !== undefined)
			)
				event(socket, frame(socket));
		}
	}

	onTestFinished(async () => {
		server.stop(true);
		await rm(dir, { recursive: true, force: true });
	});

	return {
		path,
		setFacts,
		enforceStartVacancy: () => {
			enforceStartVacancy = true;
		},
		/** Answer `cancel-start` for the named attempt instead of refusing it. */
		acceptCancels: () => {
			acceptCancels = true;
		},
		/** Model the authority server's fresh snapshot on resync, not a bare edge. */
		authoritySnapshot: () => {
			for (const socket of sockets)
				if (socket.data.status === "authority")
					event(socket, frame(socket, true));
		},
		/** Only new hello exchanges change identity; the original session stays open. */
		setHelloInstance: (id: string | undefined) => {
			instance = id;
		},
		useNextStream: (id: string) => {
			nextStream = id;
		},
		facts: () => facts,
		connections: () => peers,
		changeAuthority: (next: boolean) => {
			authority = next;
		},
		open: () => [...sockets].map((s) => s.data.index),
		closed: (index: number) =>
			new Promise<void>((resolve) => {
				if ([...sockets].some((s) => s.data.index === index))
					closing.set(index, resolve);
				else resolve();
			}),
		rejectCaps: () => {
			denied = true;
		},
		holdCaps: () => {
			const seen = Promise.withResolvers<void>();
			capsSeen = seen.resolve;
			return { seen: seen.promise, release: () => pendingCaps?.() };
		},
		pulse: (recovering = false, index = peers) => {
			for (const socket of sockets)
				if (socket.data.index === index && socket.data.status === "ordinary")
					event(socket, {
						...frame(socket),
						active_encode: {
							...settledEncode,
							...(recovering
								? {
										capture: {
											state: "normal",
											live_inputs: [],
											degraded_inputs: [],
											transition: { kind: "resume", since_ms: 0 },
											failover_rate_policy: "retime",
										},
									}
								: {}),
						},
					});
		},
		/** One `config-change` phase to every subscriber, as the engine's bus sends it. */
		changeEvent: (attemptId: string, phase: string, reason?: string) => {
			for (const socket of sockets)
				if (socket.data.status !== undefined) {
					socket.data.seq += 1;
					event(socket, {
						type: "config-change",
						seq: socket.data.seq,
						attempt_id: attemptId,
						phase,
						...(reason === undefined ? {} : { reason }),
					});
				}
		},
		/** The bare EOS Idle the producer sends only to ordinary subscribers. */
		eosIdle: () => {
			for (const socket of sockets)
				if (socket.data.status === "ordinary") {
					socket.data.seq += 1;
					event(socket, {
						type: "status",
						seq: socket.data.seq,
						state: "idle",
						streaming: false,
					});
				}
		},
		restart: (
			nextInstance: string | undefined,
			nextAuthority = authority,
			history?: PreviousStream,
		) => {
			instance = nextInstance;
			authority = nextAuthority;
			previousStream = history;
			keptReceipts.clear();
			for (const socket of sockets) socket.end();
		},
		/** Kill the existing connections and remove the dial target until restart. */
		disconnect: async () => {
			const offline = join(dir, "offline.sock");
			await rename(path, offline);
			for (const socket of sockets) socket.end();
			return async (replacement: string) => {
				instance = replacement;
				keptReceipts.clear();
				setFacts(vacantFacts, false);
				await rename(offline, path);
			};
		},
		/** Deliver two ordinary status frames in one socket write. */
		pairNextSnapshot: (first: string) => {
			snapshotLead = first;
		},
		/** Hold ordinary status snapshots (a runtime probe's first frame) until released. */
		holdOrdinarySnapshots: () => {
			heldSnapshots = [];
			return () => {
				const held = heldSnapshots ?? [];
				heldSnapshots = undefined;
				for (const send of held) send();
			};
		},
		/** Hold the next hello; `closed` settles when that connection ends. */
		holdNextHello: () => {
			const seen = Promise.withResolvers<void>();
			const closed = Promise.withResolvers<void>();
			heldHello = { seen: seen.resolve, closed: closed.resolve };
			return {
				seen: seen.promise,
				closed: closed.promise,
				drop: () => heldHello?.socket?.end(),
				release: () => heldHello?.answer?.(),
			};
		},
		holdStarts: (mode: "reply" | "hold" | "unread" = "hold") => {
			startMode = mode;
		},
		nextStart: () =>
			new Promise<void>((resolve) => {
				startSeen.push(resolve);
			}),
		nextAuthoritySubscribe: () =>
			new Promise<void>((resolve) => {
				authoritySeen.push(resolve);
			}),
		nextOrdinarySnapshot: () =>
			new Promise<void>((resolve) => {
				ordinarySeen.push(resolve);
			}),
		/** Refuse the held Start, as the engine's own cancel unless `code` says why. */
		cancelHeldStart: (code?: RpcErrorCode) => holdStart?.(code),
		handleStop: (handler: StopHandler) => {
			onStop = handler;
		},
		handleStart: (handler: StartHandler) => {
			onStart = handler;
		},
		handleChange: (handler: ChangeHandler) => {
			onChange = handler;
		},
		keepVerdict: (params: Request["params"], verdict: ChangeReceipt) => {
			if (params?.receipt !== true) return;
			const key = changeReceiptKeySchema.parse({
				instance_id: instance,
				stream_id: params.stream_id,
				attempt_id: params.attempt_id,
			});
			keptReceipts.set(JSON.stringify(key), verdict);
		},
		receiptCount: () => keptReceipts.size,
		dropReceiptLookups: (drop = true) => {
			receiptLookupDrops = drop;
		},
		nextReceiptAck: () =>
			new Promise<void>((resolve) => {
				receiptAcked.push(resolve);
			}),
		nextStop: () =>
			new Promise<void>((resolve) => {
				stopSeen.push(resolve);
			}),
		nextChange: () =>
			new Promise<void>((resolve) => {
				changeSeen.push(resolve);
			}),
		nextChangeClose: () =>
			new Promise<void>((resolve) => {
				changeClosed.push(resolve);
			}),
		stops: () =>
			requests
				.filter(({ method }) => method === "stop")
				.map(({ params }) => params ?? {}),
		starts: () => requests.filter(({ method }) => method === "start"),
		/** Every request on the connection that carried the first `method` request. */
		conversationOf: (method: string) => {
			const peer = requests.find((request) => request.method === method)?.peer;
			return requests
				.filter((request) => request.peer === peer)
				.map((request) => request.method);
		},
		cancels: () => requests.filter(({ method }) => method === "cancel-start"),
		changes: () => requests.filter(({ method }) => method === "change-config"),
		receiptRequests: () =>
			requests.filter(({ method }) => method.endsWith("-change-receipt")),
	};
}
