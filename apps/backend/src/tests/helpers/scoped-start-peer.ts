import { onTestFinished } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ATTEMPT_SCOPED_START_FEATURE,
	cancelStartSchema,
	type EventParams,
	type GetCapabilitiesResult,
	RPC_ERROR_NUMERIC,
	type RpcErrorCode,
	rpcRequestSchema,
	SCHEMA_VERSION,
	type StartParams,
	startParamsSchema,
} from "@ceraui/cerastream";

export const attempt = "40cc1000-7013-42ca-8994-6808596684eb";
export const capacity = "cerastream.state.attempt_capacity";
export const cancelled = "cerastream.state.start_cancelled";
const notOwner = "cerastream.state.not_owner";
export const busy = "cerastream.state.already_streaming";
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
export type Scenario =
	| "source-changed"
	| "source-changed-again"
	| "source-changed-foreign"
	| "source-changed-hdmi-first"
	| "source-changed-usb-first"
	| "lost"
	| "deadline"
	| "foreign-deadline"
	| "foreign-ambiguous"
	| "negotiation-deadline"
	| "malformed"
	| "foreign"
	| "cancelled"
	| "not-owner"
	| "capacity"
	| "legacy"
	| "legacy-deadline"
	| "legacy-race"
	| "legacy-success"
	| "legacy-cancelled"
	| "old"
	| "success"
	| "unknown";
type Peer = { pending: string; prepared: boolean; index: number };

export async function scopedStartPeer(
	scenario: Scenario,
	negotiation?: {
		instance: string | undefined;
		statusAttempt?: string | undefined;
		offer: object;
		prepare: "drop" | "reply";
		fence?: object;
		cancel?: "unsupported" | "not_owner";
		invalidStart?: boolean;
		onRequest?: (method: string) => void;
	},
) {
	const dir = await mkdtemp(join(tmpdir(), "scoped-"));
	const path = join(dir, "engine.sock");
	const requests: { method: string; peer: number; attemptId?: string }[] = [];
	const startAudio: StartParams["audio"][] = [];
	const startInputs: StartParams["input_id"][] = [];
	const wire: { peer: number; method: string; params: unknown }[] = [];
	const entered = Promise.withResolvers<void>();
	const negotiating = Promise.withResolvers<void>();
	const sendLaunchStatus =
		Promise.withResolvers<(event: EventParams) => void>();
	const replyStart = Promise.withResolvers<() => void>();
	const launchClosed = Promise.withResolvers<void>();
	const freshHello = Promise.withResolvers<() => void>();
	const firstStop = Promise.withResolvers<(lost: boolean) => void>();
	const rejectStart = Promise.withResolvers<(code: RpcErrorCode) => void>();
	const rejectChange = Promise.withResolvers<() => void>();
	const disconnectLaunch = Promise.withResolvers<() => void>();
	let holdHello = false;
	let holdStop = false;
	let physical: "idle" | "ours" | "foreign" =
		scenario === "foreign" ||
		scenario === "not-owner" ||
		scenario === "foreign-deadline" ||
		scenario === "foreign-ambiguous" ||
		scenario === "negotiation-deadline" ||
		scenario === "unknown" ||
		scenario === "malformed"
			? "foreign"
			: "idle";
	let peers = 0;
	let releaseLegacyStart: (() => void) | undefined;
	let sendStatus: (() => void) | undefined;
	const server = Bun.listen<Peer>({
		unix: path,
		socket: {
			open(socket) {
				socket.data = { pending: "", prepared: false, index: ++peers };
			},
			close(socket) {
				if (socket.data.index === 1) launchClosed.resolve();
			},
			data(socket, bytes) {
				socket.data.pending += bytes.toString();
				const lines = socket.data.pending.split("\n");
				socket.data.pending = lines.pop() ?? "";
				for (const line of lines) {
					const request = rpcRequestSchema.parse(JSON.parse(line));
					const record: (typeof requests)[number] = {
						method: request.method,
						peer: socket.data.index,
					};
					requests.push(record);
					wire.push({ ...record, params: request.params });
					negotiation?.onRequest?.(request.method);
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
						case "hello": {
							const answer = () =>
								reply({
									protocol: "cerastream-ipc/1",
									schema_version:
										scenario === "old" ? "0.24.0" : SCHEMA_VERSION,
									engine_version: "fixture",
									instance_id: negotiation?.instance,
								});
							if (holdHello) {
								holdHello = false;
								freshHello.resolve(answer);
							} else answer();
							break;
						}
						case "get-capabilities":
							negotiating.resolve();
							if (
								scenario === "negotiation-deadline" &&
								socket.data.index === 1
							)
								break;
							if (negotiation) {
								reply({
									...capabilities,
									...negotiation.offer,
									...(socket.data.index > 1 &&
										negotiation.cancel === "unsupported" && { features: [] }),
								});
							} else if (scenario === "malformed" && socket.data.index === 1) {
								reply({ ...capabilities, features: "attempt-scoped-start" });
							} else if (scenario === "unknown" && socket.data.index === 1) {
								send({
									id: request.id,
									error: { code: -32601, message: "method not found" },
								});
							} else {
								reply({
									...capabilities,
									features:
										scenario === "legacy" ||
										scenario === "legacy-deadline" ||
										scenario === "legacy-success" ||
										scenario === "legacy-cancelled"
											? []
											: [ATTEMPT_SCOPED_START_FEATURE],
								});
							}
							break;
						case "subscribe-events":
							reply({ subscribed: ["status"] });
							if (
								socket.data.index > 1 ||
								(scenario === "legacy-race" && physical === "foreign")
							) {
								// The binding installs the event handler in the reply continuation.
								sendStatus = () =>
									send({
										method: "event",
										params: {
											type: "status",
											...(scenario === "legacy-race" && { snapshot: true }),
											seq: 1,
											state: physical === "idle" ? "idle" : "streaming",
											streaming: physical !== "idle",
											...(physical !== "idle" &&
												negotiation?.statusAttempt && {
													attempt_id: negotiation.statusAttempt,
												}),
										},
									});
								if (scenario === "legacy-race") sendStatus();
							}
							break;
						case "change-config":
							rejectChange.resolve(() => refuse("cerastream.params.invalid"));
							break;
						case "prepare-start":
							if (negotiation?.prepare === "drop") socket.end();
							else if (scenario === "capacity") refuse(capacity);
							else {
								socket.data.prepared = true;
								reply({ attempt_id: attempt, expires_in_ms: 30_000 });
							}
							break;
						case "fence-prepare":
							reply(negotiation?.fence);
							break;
						case "start": {
							const params = startParamsSchema.parse(request.params);
							startAudio.push(params.audio);
							startInputs.push(params.input_id);
							if (params.attempt_id !== undefined)
								record.attemptId = params.attempt_id;
							entered.resolve();
							if (scenario.startsWith("source-changed")) {
								if (scenario === "source-changed-foreign") physical = "foreign";
								if (
									startAudio.length === 1 ||
									scenario === "source-changed-again"
								) {
									const causes = [
										{ device: "/dev/video1", cause: "source-changed" },
									];
									const hdmi = { device: "/dev/video0", cause: "no_signal" };
									if (scenario === "source-changed-hdmi-first")
										causes.unshift(hdmi);
									if (scenario === "source-changed-usb-first")
										causes.push(hdmi);
									send({
										id: request.id,
										error: {
											code: -32602,
											message: "capture refused",
											data: {
												code: "cerastream.params.invalid",
												capture_causes: causes,
											},
										},
									});
								} else {
									physical = "ours";
									reply({
										session_id: "cs-2",
										state: "streaming",
										attempt_id: attempt,
									});
								}
								break;
							}
							if (scenario === "legacy-race") {
								if (socket.data.index === 1) {
									physical = "ours";
									sendLaunchStatus.resolve((event) =>
										send({ method: "event", params: event }),
									);
									replyStart.resolve(() =>
										reply({
											session_id: "A",
											state: "streaming",
											attempt_id: params.attempt_id,
										}),
									);
									disconnectLaunch.resolve(() => socket.end());
									rejectStart.resolve((code) => {
										if (code === busy || code === cancelled)
											physical = "foreign";
										refuse(code);
									});
								} else if (physical !== "idle") refuse(busy);
								else {
									physical = "foreign";
									reply({ session_id: "B", state: "streaming" });
								}
								break;
							}
							if (negotiation?.invalidStart) {
								refuse("cerastream.params.invalid");
								break;
							}
							if (params.attempt_id !== undefined && !socket.data.prepared)
								refuse(notOwner);
							else if (scenario === "foreign") refuse(busy);
							else if (scenario === "malformed") refuse("cerastream.internal");
							else if (scenario === "cancelled") refuse(cancelled);
							else if (scenario === "legacy-cancelled") {
								// Models the unreleased slice-one engine: a Stop from another connection cancels
								// this Start and a successor takes the device. Released engines (v2026.11.2) mark a
								// Start cancelled only on a cancel-start naming it or on its own connection closing;
								// a Stop from another connection waits on the lifecycle lock.
								physical = "foreign";
								refuse(cancelled);
							} else if (scenario === "capacity") refuse(capacity);
							else if (scenario === "not-owner") socket.end();
							else if (scenario === "foreign-ambiguous")
								refuse("cerastream.internal");
							else if (scenario === "foreign-deadline")
								releaseLegacyStart = () => refuse(cancelled);
							else {
								physical = "ours";
								if (scenario === "lost") socket.end();
								else if (scenario === "success") {
									sendLaunchStatus.resolve((event) =>
										send({ method: "event", params: event }),
									);
									replyStart.resolve(() =>
										reply({
											session_id: "cs-1",
											state: "streaming",
											attempt_id: attempt,
										}),
									);
								} else if (scenario === "legacy-success") {
									reply({ session_id: "cs-1", state: "streaming" });
								} else if (
									scenario === "deadline" ||
									scenario === "legacy-deadline"
								) {
									releaseLegacyStart = () => refuse(cancelled);
								} else refuse("cerastream.internal");
							}
							break;
						}
						case "cancel-start": {
							const params = cancelStartSchema.parse(request.params);
							record.attemptId = params.attempt_id;
							if (
								negotiation &&
								!negotiation.cancel &&
								params.attempt_id === attempt
							)
								reply(params);
							else if (params.attempt_id !== attempt || physical !== "ours")
								refuse(notOwner);
							else {
								physical = "idle";
								reply(params);
							}
							break;
						}
						case "stop":
							physical = "idle";
							releaseLegacyStart?.();
							if (holdStop) {
								holdStop = false;
								firstStop.resolve((lost) => {
									if (lost) socket.end();
									else reply({ state: "idle" });
								});
							} else reply({ state: "idle" });
							break;
					}
				}
			},
		},
	});
	onTestFinished(async () => {
		server.stop(true);
		await rm(dir, { recursive: true, force: true });
	});
	return {
		wire,
		path,
		publishStatus: () => {
			const publish = sendStatus;
			sendStatus = undefined;
			publish?.();
		},
		entered: entered.promise,
		negotiating: negotiating.promise,
		launchClosed: launchClosed.promise,
		disconnectLaunch: disconnectLaunch.promise,
		takeOver() {
			physical = "foreign";
		},
		rejectStart: rejectStart.promise,
		rejectChange: rejectChange.promise,
		holdLegacyCleanup(holdReply = true) {
			holdHello = true;
			holdStop = holdReply;
			return { hello: freshHello.promise, stop: firstStop.promise };
		},
		sendLaunchStatus: sendLaunchStatus.promise,
		replyStart: replyStart.promise,
		capabilityReads: () =>
			requests.filter(({ method }) => method === "get-capabilities"),
		starts: () => requests.filter(({ method }) => method === "start"),
		startAudio,
		startInputs,
		prepares: () => requests.filter(({ method }) => method === "prepare-start"),
		cancels: () => requests.filter(({ method }) => method === "cancel-start"),
		stops: () => requests.filter(({ method }) => method === "stop"),
		physical: () => physical,
	};
}
