import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type EventParams,
	INTERNAL_TRANSITION_WORST_CASE_BOUND_MS,
	rpcRequestSchema,
	SCHEMA_VERSION,
} from "@ceralive/cerastream";
import type { Socket } from "bun";
import { MINIMAL_SAFE_CAPABILITIES } from "../modules/streaming/capabilities.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { bindEngineControlLoss } from "../modules/streaming/engine-control-loss.ts";
import { ENGINE_TRANSITION_STOP_DEADLINE_MS } from "../modules/streaming/start-lifecycle-timing.ts";
import { createStreamSessionOrchestrator } from "../modules/streaming/stream-session-orchestrator.ts";

const jsonrpc = "2.0";
const frame = (value: object) => `${JSON.stringify(value)}\n`;
const status = (params: Extract<EventParams, { type: "status" }>) =>
	frame({ jsonrpc, method: "event", params });
const idle = {
	type: "status",
	seq: 1,
	state: "idle",
	streaming: false,
} as const;
const starting = {
	type: "status",
	seq: 2,
	state: "starting",
	streaming: false,
} as const;
const streamingStatus = {
	type: "status",
	seq: 3,
	state: "streaming",
	streaming: true,
} as const;
type ActiveEncode = NonNullable<
	Extract<EventParams, { type: "status" }>["active_encode"]
>;
const encode = (transition: boolean): ActiveEncode => ({
	codec: "h264",
	resolution: "1920x1080",
	framerate: 30,
	capture: {
		state: transition ? "degraded" : "normal",
		live_inputs: ["camera-a"],
		degraded_inputs: [],
		failover_rate_policy: "retime",
		...(transition ? { transition: { kind: "suspend", since_ms: 1 } } : {}),
	},
});

test.each([
	["a later bare heartbeat keeps it", [streamingStatus], true],
	[
		"a later encode without a transition ends it",
		[{ ...streamingStatus, active_encode: encode(false) }],
		false,
	],
	[
		"an Idle before a bare heartbeat ends it",
		[
			{ ...idle, seq: 3 },
			{ ...streamingStatus, seq: 4 },
		],
		false,
	],
] as const)(
	"an adopted stream retains a capture transition coalesced in one read: %s",
	async (_case, later, parked) => {
		const dir = await mkdtemp(join(tmpdir(), "se"));
		const socketPath = join(dir, "s");
		type Peer = Socket<{ pending: string }>;
		const server = Bun.listen({
			unix: socketPath,
			socket: {
				open(peer: Peer) {
					peer.data = { pending: "" };
				},
				data(peer: Peer, chunk: Buffer) {
					const lines = (peer.data.pending + chunk.toString()).split("\n");
					peer.data.pending = lines.pop() ?? "";
					for (const line of lines) {
						const request = rpcRequestSchema.parse(JSON.parse(line));
						const result = (value: object) =>
							frame({ jsonrpc, id: request.id, result: value });
						if (request.method === "hello")
							peer.write(
								result({
									protocol: "cerastream-ipc/1",
									schema_version: SCHEMA_VERSION,
									engine_version: "fixture",
								}),
							);
						else if (request.method === "get-capabilities")
							peer.write(
								result({
									...MINIMAL_SAFE_CAPABILITIES,
									features: ["status-snapshot"],
								}),
							);
						else if (request.method === "subscribe-events")
							// One read: the receipt, a live transition edge, then a later frame.
							peer.write(
								result({ subscribed: ["status"] }) +
									status({ ...streamingStatus, seq: 1, snapshot: true }) +
									status({
										...streamingStatus,
										seq: 2,
										active_encode: encode(true),
									}) +
									later.map(status).join(""),
							);
						else throw new Error(`Unexpected probe request: ${request.method}`);
					}
				},
			},
		});
		let stops = 0;
		const timers: number[] = [];
		let session: ReturnType<typeof createStreamSessionOrchestrator> | undefined;
		const backend = new CerastreamBackend({
			connectOptions: { socketPath },
			onSessionConnectionLost: () => {},
			onEngineStatus: (event) => session?.noteEngineStatus(event),
		});
		session = createStreamSessionOrchestrator({
			initialLiveness: () => "unknown",
			createAttemptId: () => "att_mi9edge_Ab12Cd34",
			setStreamingStatus: () => {},
			stopRuntime: async () => {
				stops++;
			},
			queryRuntime: () => backend.reconcileRuntimeState(),
			scheduleTimeout: (_callback, delayMs) => {
				timers.push(delayMs);
				return timers.length;
			},
			cancelTimeout: () => {},
		});
		bindEngineControlLoss(() => {});
		try {
			expect(await session.reconcile()).toBe("streaming");
			void session.stop("operator");
			// A Stop during the engine's capture transition waits for it to end.
			expect(stops).toBe(parked ? 0 : 1);
			expect(timers.includes(ENGINE_TRANSITION_STOP_DEADLINE_MS)).toBe(parked);
			expect(timers.includes(INTERNAL_TRANSITION_WORST_CASE_BOUND_MS)).toBe(
				parked,
			);
		} finally {
			bindEngineControlLoss();
			server.stop(true);
			await rm(dir, { recursive: true, force: true });
		}
	},
);

test.each([
	["fresh Idle on the periodic recovery probe", "idle", "idle", true],
	["Starting on the periodic recovery probe", "reconciling", "unknown", true],
	["quiet Idle after UI restart", "idle", "idle", true],
	["snapshot in the subscribe reply read", "idle", "idle", true],
	[
		"a transition after the snapshot in the same read",
		"reconciling",
		"unknown",
		true,
	],
	["legacy capability absent", "reconciling", "unknown", undefined],
	["snapshot mode conflict", "reconciling", "unknown", true],
] as const)(
	"#629 recovery: %s",
	async (scenario, lifecycle, liveness, optIn) => {
		const dir = await mkdtemp(join(tmpdir(), "ss"));
		const socketPath = join(dir, "s");
		const requests: Array<readonly [number, string]> = [];
		const modes: unknown[] = [];
		const losses: string[] = [];
		let closed = Promise.withResolvers<void>();
		const periodic = scenario.endsWith("on the periodic recovery probe");
		let beforeReplacement = periodic;
		let connections = 0;
		let conflict = false;
		type Peer = Socket<{ pending: string; id: number }>;
		const listenerOptions = {
			unix: socketPath,
			socket: {
				open(peer: Peer) {
					peer.data = { pending: "", id: ++connections };
				},
				close() {
					closed.resolve();
				},
				data(peer: Peer, chunk: Buffer) {
					const lines = (peer.data.pending + chunk.toString()).split("\n");
					peer.data.pending = lines.pop() ?? "";
					for (const line of lines) {
						const request = rpcRequestSchema.parse(JSON.parse(line));
						requests.push([peer.data.id, request.method]);
						const result = (value: object) =>
							frame({ jsonrpc, id: request.id, result: value });
						switch (request.method) {
							case "hello":
								peer.write(
									result({
										protocol: "cerastream-ipc/1",
										schema_version: SCHEMA_VERSION,
										engine_version: "fixture",
									}),
								);
								break;
							case "get-capabilities":
								peer.write(
									result({
										...MINIMAL_SAFE_CAPABILITIES,
										...(optIn ? { features: ["status-snapshot"] } : {}),
									}),
								);
								break;
							case "subscribe-events": {
								const mode =
									typeof request.params === "object" &&
									request.params !== null &&
									"snapshot" in request.params
										? request.params.snapshot
										: undefined;
								modes.push(mode);
								if (mode === true && scenario === "snapshot mode conflict") {
									conflict = true;
									peer.write(
										frame({
											jsonrpc,
											id: request.id,
											error: {
												code: -32602,
												message: "status mode already selected",
												data: { code: "cerastream.params.invalid" },
											},
										}) + status(idle),
									);
									break;
								}
								const reply = result({ subscribed: ["status"] });
								const snapshot =
									mode === true && optIn
										? status({
												...(beforeReplacement ||
												(liveness === "unknown" && periodic)
													? starting
													: idle),
												snapshot: true,
											})
										: "";
								if (scenario === "quiet Idle after UI restart") {
									peer.write(reply);
									if (snapshot) setImmediate(() => peer.write(snapshot));
								} else {
									peer.write(
										reply +
											snapshot +
											(scenario ===
											"a transition after the snapshot in the same read"
												? status(starting)
												: ""),
									);
								}
								break;
							}
							default:
								throw new Error(`Unexpected probe request: ${request.method}`);
						}
					}
				},
			},
		};
		let server = Bun.listen(listenerOptions);
		let retained = true;
		let streaming = false;
		const backend = new CerastreamBackend({ connectOptions: { socketPath } });
		const session = createStreamSessionOrchestrator({
			initialLiveness: () => (retained ? "unknown" : "idle"),
			createAttemptId: () => "snapshot-fixture",
			stopRuntime: async () => {
				throw new Error("The read-only observer must not Stop");
			},
			getStreamingStatus: () => streaming,
			setStreamingStatus: (value) => {
				streaming = value;
			},
			queryRuntime: () => backend.reconcileRuntimeState(),
			unmarkStreamingForOta: () => {
				retained = false;
			},
		});
		bindEngineControlLoss((site) => losses.push(site));
		try {
			if (periodic) {
				expect(await session.reconcile()).toBe("reconciling");
				await closed.promise;
				expect(session.streamLiveness()).toBe("unknown");
				expect(retained).toBe(true);
				server.stop(true);
				await rm(socketPath, { force: true });
				beforeReplacement = false;
				closed = Promise.withResolvers<void>();
				server = Bun.listen(listenerOptions);
				await session.reconcileLostSession(() => true);
				expect(session.snapshot().state).toBe(lifecycle);
			} else {
				expect(await session.reconcile()).toBe(lifecycle);
			}
			await closed.promise;
			expect(session.streamLiveness()).toBe(liveness);
			expect(retained).toBe(liveness !== "idle");
			if (scenario === "snapshot mode conflict") expect(conflict).toBe(true);
			expect(requests).toEqual([
				[1, "hello"],
				[1, "get-capabilities"],
				[1, "subscribe-events"],
				...(periodic
					? ([
							[2, "hello"],
							[2, "get-capabilities"],
							[2, "subscribe-events"],
						] as const)
					: []),
			]);
			expect(modes).toEqual(periodic ? [optIn, optIn] : [optIn]);
			expect(connections).toBe(periodic ? 2 : 1);
			expect(losses).toEqual([]);
			if (periodic) {
				let launches = 0;
				const start = await session.start({
					origin: "ui",
					launch: async () => {
						launches++;
					},
				});
				expect(start.result).toBe(liveness === "idle" ? "started" : "busy");
				expect(launches).toBe(liveness === "idle" ? 1 : 0);
			}
		} finally {
			bindEngineControlLoss();
			server.stop(true);
			await rm(dir, { recursive: true, force: true });
		}
	},
);
