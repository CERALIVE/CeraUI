import { onTestFinished } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ATTEMPT_SCOPED_START_FEATURE,
	type GetCapabilitiesResult,
	LIFECYCLE_AUTHORITY_FEATURE,
	RPC_ERROR_NUMERIC,
	type RpcErrorCode,
	rpcRequestSchema,
	SCHEMA_VERSION,
	STATUS_SNAPSHOT_FEATURE,
	type StreamEnd,
	type TargetedStopOutcome,
} from "@ceralive/cerastream";

export const INSTANCE_A = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";
export const INSTANCE_B = "6fa459ea-ee8a-4ca4-894e-db77e160355e";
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
};

export type Facts = {
	readonly state: "idle" | "starting" | "streaming" | "stopping";
	readonly stream_id?: string;
	readonly vacant: boolean;
	readonly last_end?: StreamEnd;
	/** A settled graph: authority snapshots then carry `active_encode`. */
	readonly settled?: boolean;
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
export type ChangeHandler = (
	params: Record<string, unknown> | undefined,
	reply: (phase: string, reason?: string) => void,
) => void;

/**
 * A Unix-socket engine speaking the 0.30 `lifecycle-authority` wire: hello with
 * an instance UUID, authority snapshots and lifecycle-only frames, targeted Stop.
 * The test drives every transition; nothing advances on its own.
 */
export async function authorityEnginePeer(
	options: {
		readonly authority?: boolean;
		/** Absent on a pre-authority (0.26) engine's hello. */
		readonly instance?: string | undefined;
	} = {},
) {
	const dir = await mkdtemp(join(tmpdir(), "authority-"));
	const path = join(dir, "engine.sock");
	const requests: Request[] = [];
	const sockets = new Set<Bun.Socket<Peer>>();
	let instance: string | undefined =
		"instance" in options ? options.instance : INSTANCE_A;
	let authority = options.authority !== false;
	let facts: Facts = vacantFacts;
	let peers = 0;
	let holdStart: (() => void) | undefined;
	let startMode: "reply" | "hold" | "unread" = "reply";
	let onStop: StopHandler | undefined;
	let onChange: ChangeHandler | undefined;
	let heldSnapshots: Array<() => void> | undefined;
	const stopSeen: Array<() => void> = [];
	const changeSeen: Array<() => void> = [];
	const startSeen: Array<() => void> = [];
	const authoritySeen: Array<() => void> = [];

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
			...(authority && facts.last_end !== undefined
				? { last_end: facts.last_end }
				: {}),
			...(facts.settled === true && (snapshot || !authorityFrame)
				? { active_encode: settledEncode }
				: {}),
		};
	};
	const event = (socket: Bun.Socket<Peer>, params: object) =>
		socket.write(
			`${JSON.stringify({ jsonrpc: "2.0", method: "event", params })}\n`,
		);

	const server = Bun.listen<Peer>({
		unix: path,
		socket: {
			open(socket) {
				socket.data = { pending: "", index: ++peers, seq: 0 };
				sockets.add(socket);
			},
			close(socket) {
				sockets.delete(socket);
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
					const refuse = (code: RpcErrorCode) =>
						send({
							id: request.id,
							error: {
								code: RPC_ERROR_NUMERIC[code],
								message: code,
								data: { code },
							},
						});
					switch (request.method) {
						case "hello":
							reply({
								protocol: "cerastream-ipc/1",
								schema_version: SCHEMA_VERSION,
								engine_version: "fixture",
								...(instance === undefined ? {} : { instance_id: instance }),
							});
							break;
						case "get-capabilities":
							reply({
								...capabilities,
								features: [
									ATTEMPT_SCOPED_START_FEATURE,
									STATUS_SNAPSHOT_FEATURE,
									...(authority ? [LIFECYCLE_AUTHORITY_FEATURE] : []),
								],
							});
							break;
						case "subscribe-events": {
							const topics = (params?.topics as string[] | undefined) ?? [
								"status",
							];
							reply({ subscribed: topics });
							if (!topics.includes("status")) break;
							socket.data.status =
								params?.authority === true ? "authority" : "ordinary";
							if (params?.snapshot === true) {
								const send = () => event(socket, frame(socket, true));
								if (params.authority !== true && heldSnapshots !== undefined)
									heldSnapshots.push(send);
								else send();
							}
							if (params?.authority === true) authoritySeen.shift()?.();
							break;
						}
						case "prepare-start":
							reply({ attempt_id: STREAM_X, expires_in_ms: 30_000 });
							break;
						case "start": {
							startSeen.shift()?.();
							// `unread` models a Start the engine has not consumed yet.
							if (startMode === "unread") break;
							const answer = () => {
								setFacts({
									state: "streaming",
									stream_id: STREAM_X,
									vacant: false,
									settled: true,
								});
								reply({
									session_id: "cs-1",
									state: "streaming",
									attempt_id: STREAM_X,
								});
							};
							if (startMode === "hold") {
								setFacts({
									state: "starting",
									stream_id: STREAM_X,
									vacant: false,
								});
								holdStart = () => refuse("cerastream.state.start_cancelled");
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
								// A pre-authority engine ends its stream on an untargeted Stop.
								if (!authority) {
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
							onChange?.(params, (phase, reason) =>
								reply({
									attempt_id: "cc-1",
									phase,
									...(reason === undefined ? {} : { reason }),
									state: facts.state,
								}),
							);
							break;
						case "cancel-start":
							refuse("cerastream.state.not_owner");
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
			else if (socket.data.status === "ordinary" && edge)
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
		facts: () => facts,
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
		restart: (nextInstance: string | undefined, nextAuthority = authority) => {
			instance = nextInstance;
			authority = nextAuthority;
			for (const socket of sockets) socket.end();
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
		holdStarts: (mode: "hold" | "unread" = "hold") => {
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
		cancelHeldStart: () => holdStart?.(),
		handleStop: (handler: StopHandler) => {
			onStop = handler;
		},
		handleChange: (handler: ChangeHandler) => {
			onChange = handler;
		},
		nextStop: () =>
			new Promise<void>((resolve) => {
				stopSeen.push(resolve);
			}),
		nextChange: () =>
			new Promise<void>((resolve) => {
				changeSeen.push(resolve);
			}),
		stops: () =>
			requests
				.filter(({ method }) => method === "stop")
				.map(({ params }) => params ?? {}),
		/** Every request on the connection that carried the first `method` request. */
		conversationOf: (method: string) => {
			const peer = requests.find((request) => request.method === method)?.peer;
			return requests
				.filter((request) => request.peer === peer)
				.map((request) => request.method);
		},
		cancels: () => requests.filter(({ method }) => method === "cancel-start"),
		changes: () => requests.filter(({ method }) => method === "change-config"),
	};
}
