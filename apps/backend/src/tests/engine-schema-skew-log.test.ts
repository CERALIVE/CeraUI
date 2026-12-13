import { beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CerastreamClient,
	CerastreamConnectionError,
	CerastreamTimeoutError,
	rpcRequestSchema,
	SCHEMA_VERSION,
} from "@ceralive/cerastream";
import { setup } from "../modules/setup.ts";
import {
	beginCapabilitiesEpoch,
	type CapabilitiesLogger,
	clearCapabilitiesCache,
	defaultFetchEngineDevices,
	getCapabilities,
	invalidateCapabilities,
	MINIMAL_SAFE_CAPABILITIES,
} from "../modules/streaming/capabilities.ts";
import { CerastreamBackend } from "../modules/streaming/cerastream-backend.ts";
import { closeEngineControl } from "../modules/streaming/engine-control-loss.ts";
import { tryRefreshEngineDeviceCache } from "../modules/streaming/sources.ts";
import { evidenceHarness } from "./helpers/stream-engine-evidence.ts";

// An older engine against newer bindings (for example schema 0.21 against 0.24):
// each probe and capability read sees the same hello, several times per start.
const ENGINE_SCHEMA = "0.0.1-older";

function logSpy() {
	const warns: Array<{ msg: string; meta?: unknown }> = [];
	const logger: CapabilitiesLogger = {
		debug: () => {},
		info: () => {},
		warn: (msg, meta) => warns.push({ msg, meta }),
		error: () => {},
	};
	return {
		logger,
		skewWarnings: () => warns.filter((w) => w.msg.includes("schema_version")),
	};
}

async function helloClient(
	schemaVersion: string,
	instanceId?: string,
): Promise<CerastreamClient> {
	return {
		...(await evidenceHarness().connect()),
		hello: {
			protocol: "cerastream-ipc/1",
			schema_version: schemaVersion,
			engine_version: "2026.9.8",
			...(instanceId !== undefined ? { instance_id: instanceId } : {}),
		},
	};
}

function readCapabilities(logger: CapabilitiesLogger, schemaVersion: string) {
	return getCapabilities({
		fetchEngineCapabilities: async () => ({
			caps: {
				platform: {
					supports_h265: false,
					hardware_accelerated: false,
					max_resolution: "1920x1080",
				},
				encoder: {
					codecs: ["H264"],
					bitrate_range: { min: 500, max: 6000, unit: "kbps" },
				},
				sources: [],
			},
			schemaVersion,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
		bindingsSchemaVersion: SCHEMA_VERSION,
		logger,
	});
}

beforeEach(() => {
	clearCapabilitiesCache();
});

test("one engine connection logs the schema skew once, with both versions", async () => {
	const spy = logSpy();
	const backend = new CerastreamBackend({
		connect: () => helloClient(ENGINE_SCHEMA),
		logger: spy.logger,
	});

	await backend.probeEngine();
	await backend.probeEngine();
	const caps = await readCapabilities(spy.logger, ENGINE_SCHEMA);
	await readCapabilities(spy.logger, ENGINE_SCHEMA);

	// The flag the UI reads is not affected by the quieter log.
	expect(caps.schemaVersionMismatch).toBe(true);
	expect(spy.skewWarnings()).toHaveLength(1);
	expect(spy.skewWarnings()[0]?.meta).toMatchObject({
		engine: ENGINE_SCHEMA,
		bindings: SCHEMA_VERSION,
	});
});

test("the settled engine's control liveness probes do not repeat the skew", async () => {
	const spy = logSpy();
	const backend = new CerastreamBackend({
		connect: async () => helloClient(ENGINE_SCHEMA),
		logger: spy.logger,
	});

	// The startup probe, then the transport-only probe the reconnect monitor
	// runs about every 15 s while the engine stays up.
	await backend.probeEngine();
	for (let i = 0; i < 8; i++) await backend.probeEngine(true);

	expect(spy.skewWarnings()).toHaveLength(1);
});

test("logs the same schema skew again when a new engine answers without an observed outage", async () => {
	const spy = logSpy();
	let instance = "engine-a";
	const backend = new CerastreamBackend({
		connect: async () => helloClient(ENGINE_SCHEMA, instance),
		logger: spy.logger,
	});

	await backend.probeEngine(true);
	await backend.probeEngine(true);
	expect(spy.skewWarnings()).toHaveLength(1);

	instance = "engine-b";
	await backend.probeEngine(true);
	await backend.probeEngine(true);
	expect(spy.skewWarnings()).toHaveLength(2);
});

test("an engine that comes back after a failed probe logs the skew again", async () => {
	const spy = logSpy();
	let reachable = true;
	const backend = new CerastreamBackend({
		connect: async () => {
			if (!reachable) throw new CerastreamConnectionError("no socket");
			return helloClient(ENGINE_SCHEMA);
		},
		logger: spy.logger,
	});

	await backend.probeEngine();
	reachable = false;
	expect((await backend.probeEngine()).status).toBe("unreachable");
	reachable = true;
	await backend.probeEngine();

	expect(spy.skewWarnings()).toHaveLength(2);
});

test("availability invalidation does not re-arm the skew warning", async () => {
	const spy = logSpy();
	await readCapabilities(spy.logger, ENGINE_SCHEMA);
	await readCapabilities(spy.logger, ENGINE_SCHEMA);
	invalidateCapabilities();
	await readCapabilities(spy.logger, ENGINE_SCHEMA);

	expect(spy.skewWarnings()).toHaveLength(1);
});

test("a capability read that finds the engine gone re-arms the skew warning", async () => {
	const spy = logSpy();
	await readCapabilities(spy.logger, ENGINE_SCHEMA);
	await getCapabilities({
		fetchEngineCapabilities: async () => {
			throw new CerastreamConnectionError("engine restarting");
		},
		bindingsSchemaVersion: SCHEMA_VERSION,
		logger: spy.logger,
	});
	await readCapabilities(spy.logger, ENGINE_SCHEMA);

	expect(spy.skewWarnings()).toHaveLength(2);
});

test.each([
	{ instanceId: undefined, warningsAfterRecovery: 2 },
	{ instanceId: "engine-a", warningsAfterRecovery: 1 },
])(
	"session transport loss followed by the same hello ($instanceId) leaves $warningsAfterRecovery warning(s)",
	async ({ instanceId, warningsAfterRecovery }) => {
		const spy = logSpy();
		const lostSites: string[] = [];
		const h = evidenceHarness(false, {
			logger: spy.logger,
			instanceId,
			onSessionConnectionLost: (site) => lostSites.push(site),
		});
		try {
			await h.start();
			await h.backend.settle();
			const session = h.clients[0];
			if (session === undefined) throw new Error("No session client");
			await h.backend.probeEngine(true);
			expect(spy.skewWarnings()).toHaveLength(1);

			session.client.listDevices = async () => {
				throw new CerastreamConnectionError(
					"peer went away",
					undefined,
					"lost",
				);
			};
			await expect(h.backend.listDevicesIfActive()).resolves.toBeNull();
			await session.closed;
			expect(lostSites).toEqual(["list-devices-poll"]);
			await h.backend.probeEngine(true);

			expect(spy.skewWarnings()).toHaveLength(warningsAfterRecovery);
		} finally {
			h.dispose();
		}
	},
);

test("a session overtaken by a same-peer probe can still re-arm on transport loss", async () => {
	const spy = logSpy();
	const h = evidenceHarness(false, {
		logger: spy.logger,
		onSessionConnectionLost: () => {},
	});
	const hello = Promise.withResolvers<void>();
	h.holdConnect(hello.promise);
	try {
		const start = h.start();
		await h.connected;
		await h.backend.probeEngine(true);
		hello.resolve();
		await start;
		await h.backend.settle();
		const session = h.clients[0];
		if (session === undefined) throw new Error("No session client");
		session.client.listDevices = async () => {
			throw new CerastreamConnectionError("peer went away", undefined, "lost");
		};
		await expect(h.backend.listDevicesIfActive()).resolves.toBeNull();
		await session.closed;
		await h.backend.probeEngine(true);
		expect(spy.skewWarnings()).toHaveLength(2);
	} finally {
		hello.resolve();
		h.dispose();
	}
});

test.each(["late hello", "late loss"] as const)(
	"a session loss fence preserves the replacement warning across %s",
	async (outcome) => {
		const spy = logSpy();
		const h = evidenceHarness(false, {
			logger: spy.logger,
			onSessionConnectionLost: () => {},
		});
		try {
			await h.start();
			await h.backend.settle();
			const session = h.clients[0];
			if (session === undefined) throw new Error("No session client");
			const retired = pendingProbe(spy.logger);
			const replacement = new CerastreamBackend({
				connect: () =>
					helloClient(outcome === "late loss" ? ENGINE_SCHEMA : "0.1.0"),
				logger: spy.logger,
			});
			if (outcome === "late loss") await replacement.probeEngine(true);
			session.client.listDevices = async () => {
				throw new CerastreamConnectionError(
					"peer went away",
					undefined,
					"lost",
				);
			};
			await expect(h.backend.listDevicesIfActive()).resolves.toBeNull();
			await session.closed;
			if (outcome === "late loss") {
				retired.reject(
					new CerastreamConnectionError("no socket", undefined, "absent"),
				);
				expect((await retired.probe).status).toBe("unreachable");
			} else {
				const lateClient = await helloClient("0.1.0");
				retired.resolve({
					...lateClient,
					hello: { ...lateClient.hello, engine_version: "fake" },
				});
				expect((await retired.probe).status).toBe("compatible");
			}
			expect(spy.skewWarnings()).toHaveLength(outcome === "late hello" ? 1 : 2);
			await replacement.probeEngine(true);
			expect(spy.skewWarnings()).toHaveLength(2);
		} finally {
			h.dispose();
		}
	},
);

test.each([
	{ discard: undefined, warnings: 2 },
	{ discard: "timeout", warnings: 1 },
	{ discard: "unusable-reply", warnings: 1 },
	{ discard: "failed-restore", warnings: 1 },
] as const)(
	"an SDK disconnect between RPCs ($discard) leaves $warnings warning(s)",
	async ({ discard, warnings }) => {
		const spy = logSpy();
		const h = evidenceHarness(false, {
			logger: spy.logger,
			onSessionConnectionLost: () => {},
		});
		try {
			await h.start();
			await h.backend.settle();
			const session = h.clients[0];
			if (session === undefined) throw new Error("No session client");
			session.disconnect(
				new CerastreamConnectionError(
					"connection lost",
					undefined,
					"lost",
					discard,
				),
			);
			session.client.listDevices = async () => {
				throw new CerastreamConnectionError(
					"socket not open",
					undefined,
					"closed",
				);
			};
			await expect(h.backend.listDevicesIfActive()).resolves.toBeNull();
			await session.closed;
			await h.backend.probeEngine(true);
			expect(spy.skewWarnings()).toHaveLength(warnings);
		} finally {
			h.dispose();
		}
	},
);

test("loss of the old session does not suppress a pending replacement hello", async () => {
	const spy = logSpy();
	const h = evidenceHarness(false, {
		logger: spy.logger,
		onSessionConnectionLost: () => {},
	});
	try {
		await h.start();
		await h.backend.settle();
		const session = h.clients[0];
		if (session === undefined) throw new Error("No session client");
		const replacement = pendingProbe(spy.logger);
		session.disconnect(
			new CerastreamConnectionError("peer went away", undefined, "lost"),
		);
		replacement.resolve(
			await helloClient(ENGINE_SCHEMA, "a32d117e-2d04-4865-9af7-e2782bcedfdb"),
		);
		await expect(replacement.probe).resolves.toMatchObject({
			status: "compatible",
		});
		expect(spy.skewWarnings()).toHaveLength(2);
		expect(spy.skewWarnings()[1]?.meta).toMatchObject({
			engine: ENGINE_SCHEMA,
		});
	} finally {
		h.dispose();
	}
});

test("runtime reconciliation can observe legacy transport loss before adopting the session", async () => {
	const spy = logSpy();
	const h = evidenceHarness(false, { logger: spy.logger });
	try {
		const runtime = h.backend.reconcileRuntimeState();
		const expire = await h.probeDeadline;
		const probe = h.clients[0];
		if (probe === undefined) throw new Error("No runtime probe client");
		expect(spy.skewWarnings()).toHaveLength(1);
		probe.disconnect(
			new CerastreamConnectionError("peer went away", undefined, "lost"),
		);
		expire();
		await expect(runtime).resolves.toBe("unknown");
		await h.backend.probeEngine(true);
		expect(spy.skewWarnings()).toHaveLength(2);
	} finally {
		h.dispose();
	}
});

test.each(["getCapabilities", "subscribeEvents"] as const)(
	"a lost reconciliation socket re-arms the warning while %s is pending",
	async (method) => {
		const spy = logSpy();
		const dropped = Promise.withResolvers<never>();
		const entered = Promise.withResolvers<void>();
		const client = await helloClient(ENGINE_SCHEMA);
		client[method] = () => {
			entered.resolve();
			return dropped.promise;
		};
		let first = true;
		const backend = new CerastreamBackend({
			logger: spy.logger,
			connect: async () => {
				if (!first) return helloClient(ENGINE_SCHEMA);
				first = false;
				return client;
			},
		});
		const reconcile = backend.reconcileRuntimeState();
		await entered.promise;
		dropped.reject(
			new CerastreamConnectionError("peer went away", undefined, "lost"),
		);
		await expect(reconcile).resolves.toBe("unknown");
		await backend.probeEngine(true);
		expect(spy.skewWarnings()).toHaveLength(2);
	},
);

test("fresh confirmation restores warning-loss authority to a session that finished connecting after a loss", async () => {
	const spy = logSpy();
	const h = evidenceHarness(false, {
		logger: spy.logger,
		onSessionConnectionLost: () => {},
	});
	const hello = Promise.withResolvers<void>();
	h.holdConnect(hello.promise);
	try {
		const offline = pendingProbe(spy.logger);
		const start = h.start();
		await h.connected;
		offline.reject(
			new CerastreamConnectionError("no socket", undefined, "absent"),
		);
		await offline.probe;
		hello.resolve();
		await start;
		await h.backend.settle();
		await h.backend.probeEngine(true);
		expect(spy.skewWarnings()).toHaveLength(1);
		const session = h.clients[0];
		if (session === undefined) throw new Error("No session client");
		session.disconnect(
			new CerastreamConnectionError("peer went away", undefined, "lost"),
		);
		await h.backend.probeEngine(true);
		expect(spy.skewWarnings()).toHaveLength(2);
	} finally {
		hello.resolve();
		h.dispose();
	}
});

test.each(["devices", "capabilities", "bitrate", "reload"] as const)(
	"an already-running legacy session can prove continuity with a %s reply",
	async (reply) => {
		const spy = logSpy();
		const h = evidenceHarness(false, {
			logger: spy.logger,
			onSessionConnectionLost: () => {},
		});
		try {
			await h.start();
			const session = h.clients[0];
			if (session === undefined) throw new Error("No session client");
			const offline = pendingProbe(spy.logger);
			offline.reject(
				new CerastreamConnectionError("no socket", undefined, "absent"),
			);
			await offline.probe;
			await h.backend.probeEngine(true);
			expect(spy.skewWarnings()).toHaveLength(2);
			if (reply === "devices") {
				session.client.listDevices = async () => ({ devices: [] });
				await expect(h.backend.listDevicesIfActive()).resolves.toEqual({
					devices: [],
				});
			} else if (reply === "capabilities") {
				let replies = 0;
				session.client.getCapabilities = async () => {
					replies += 1;
					return MINIMAL_SAFE_CAPABILITIES;
				};
				await h.backend.refreshCapabilities();
				expect(replies).toBe(1);
			} else if (reply === "bitrate") {
				session.client.setBitrate = async () => ({
					applied: { max_bitrate: 4500 },
					bitrate_control: "encoder",
				});
				expect(await h.backend.setBitrate({ max_br: 5000 })).toBe(4500);
			} else {
				let replies = 0;
				session.client.reloadConfig = async (params) => {
					replies += 1;
					return { applied: params };
				};
				h.backend.reloadConfig();
				await h.backend.settle();
				expect(replies).toBe(1);
			}
			session.disconnect(
				new CerastreamConnectionError("peer went away", undefined, "lost"),
			);
			await h.backend.probeEngine(true);
			expect(spy.skewWarnings()).toHaveLength(3);
		} finally {
			h.dispose();
		}
	},
);

test.each(["getCapabilities", "subscribeEvents"] as const)(
	"a Start socket lost during %s re-arms before translating the failure",
	async (method) => {
		const spy = logSpy();
		const client = await helloClient("0.99.0");
		const entered = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<never>();
		client[method] = () => {
			entered.resolve();
			return reply.promise;
		};
		const backend = new CerastreamBackend({
			logger: spy.logger,
			connect: async () => client,
		});
		const start = backend.start(
			{
				max_br: 8000,
				srt_latency: 2000,
				balancer: "adaptive",
				pipeline: "test",
			},
			{ pipeline: "test", host: "127.0.0.1", port: 9000, streamid: "test" },
		);
		await entered.promise;
		expect(spy.skewWarnings()).toHaveLength(1);
		reply.reject(
			new CerastreamConnectionError("peer went away", undefined, "lost"),
		);
		await expect(start).rejects.toThrow();
		await backend.probeEngine(true);
		expect(spy.skewWarnings()).toHaveLength(2);
	},
);

test.each([
	"Start reply",
	"adopted status",
	"Start reply with same peer pending",
	"Start reply with replacement pending",
] as const)(
	"after another socket drops, an owned %s respects the warning loss fence",
	async (proof) => {
		const spy = logSpy();
		const h = evidenceHarness(false, {
			logger: spy.logger,
			onSessionConnectionLost: () => {},
		});
		const reply = Promise.withResolvers<void>();
		h.holdStart(reply.promise);
		try {
			const starting = proof !== "adopted status";
			const observation = starting
				? h.start()
				: h.backend.reconcileRuntimeState();
			await (starting ? h.startDispatched : h.probeDeadline);
			expect(spy.skewWarnings()).toHaveLength(1);
			const offline = pendingProbe(spy.logger);
			offline.reject(
				new CerastreamConnectionError("no socket", undefined, "absent"),
			);
			await offline.probe;
			const pending = proof.endsWith("pending")
				? pendingProbe(spy.logger)
				: undefined;
			const session = h.clients[0];
			if (session === undefined) throw new Error("No session client");
			if (starting) reply.resolve();
			else
				session.emit({
					type: "status",
					seq: 1,
					state: "streaming",
					streaming: true,
				});
			await observation;
			await h.backend.settle();
			if (pending === undefined) {
				await h.backend.probeEngine(true);
				expect(spy.skewWarnings()).toHaveLength(2);
			}
			session.disconnect(
				new CerastreamConnectionError("peer went away", undefined, "lost"),
			);
			if (pending === undefined) {
				await h.backend.probeEngine(true);
				expect(spy.skewWarnings()).toHaveLength(3);
			} else {
				const samePeer = proof === "Start reply with same peer pending";
				pending.resolve(
					samePeer
						? await h.connect()
						: await helloClient(
								ENGINE_SCHEMA,
								"a32d117e-2d04-4865-9af7-e2782bcedfdb",
							),
				);
				await expect(pending.probe).resolves.toMatchObject({
					status: "compatible",
				});
				expect(spy.skewWarnings()).toHaveLength(samePeer ? 1 : 2);
				if (samePeer) {
					await h.backend.probeEngine(true);
					expect(spy.skewWarnings()).toHaveLength(2);
				}
			}
		} finally {
			reply.resolve();
			h.dispose();
		}
	},
);

test.each([
	"same peer",
	"replacement",
	"retired caller",
	"retired sources",
] as const)(
	"loss during the current device scan re-arms the legacy warning for %s",
	async (peerIdentity) => {
		const spy = logSpy();
		const work = await mkdtemp(join(tmpdir(), "cs"));
		const unix = join(work, "s");
		const previous = setup.cerastream_socket;
		const scanEntered = Promise.withResolvers<() => void>();
		const release = peerIdentity === "replacement" ? "2026.9.9" : "2026.9.8";
		let version = "2026.9.8";
		let current = true;
		const backend = new CerastreamBackend({
			connect: async () => {
				const client = await helloClient(ENGINE_SCHEMA);
				return {
					...client,
					hello: { ...client.hello, engine_version: version },
				};
			},
			logger: spy.logger,
		});
		const server = Bun.listen<{ pending: string }>({
			unix,
			socket: {
				open(peer) {
					peer.data = { pending: "" };
				},
				data(peer, chunk) {
					const lines = (peer.data.pending + chunk.toString()).split("\n");
					peer.data.pending = lines.pop() ?? "";
					for (const line of lines) {
						const { id, method } = rpcRequestSchema.parse(JSON.parse(line));
						if (method === "list-devices") {
							scanEntered.resolve(() => peer.terminate());
						} else if (method === "hello") {
							const result = {
								protocol: "cerastream-ipc/1",
								schema_version: ENGINE_SCHEMA,
								engine_version: release,
							};
							peer.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
						}
					}
				},
			},
		});
		setup.cerastream_socket = unix;
		try {
			await backend.probeEngine(true);
			const scan =
				peerIdentity === "retired caller"
					? getCapabilities(
							{
								fetchEngineCapabilities: async () => ({
									caps: MINIMAL_SAFE_CAPABILITIES,
									schemaVersion: ENGINE_SCHEMA,
									engineVersion: version,
								}),
								logger: spy.logger,
							},
							() => current,
						)
					: peerIdentity === "retired sources"
						? tryRefreshEngineDeviceCache(undefined, () => current)
						: defaultFetchEngineDevices();
			const drop = await Promise.race([
				scanEntered.promise,
				scan.then(() => {
					throw new Error(
						"Device scan completed before the fixture saw its request",
					);
				}),
			]);
			if (peerIdentity === "same peer") await backend.probeEngine(true);
			const retired = peerIdentity.startsWith("retired");
			if (retired) current = false;
			drop();
			if (retired) await scan;
			else await expect(scan).rejects.toMatchObject({ code: "lost" });
			version = release;
			await backend.probeEngine(true);
			expect(spy.skewWarnings()).toHaveLength(retired ? 1 : 2);
		} finally {
			server.stop(true);
			if (previous === undefined) delete setup.cerastream_socket;
			else setup.cerastream_socket = previous;
			await rm(work, { recursive: true, force: true });
		}
	},
);

test.each(["reply", "loss"] as const)(
	"a capability socket's late %s cannot replace or re-arm a newer legacy hello",
	async (outcome) => {
		const spy = logSpy();
		const work = await mkdtemp(join(tmpdir(), "cs"));
		const unix = join(work, "s");
		const previous = setup.cerastream_socket;
		const request =
			Promise.withResolvers<(outcome: "reply" | "loss") => void>();
		const server = Bun.listen<{ pending: string }>({
			unix,
			socket: {
				open(peer) {
					peer.data = { pending: "" };
				},
				data(peer, chunk) {
					const lines = (peer.data.pending + chunk.toString()).split("\n");
					peer.data.pending = lines.pop() ?? "";
					for (const line of lines) {
						const { id, method } = rpcRequestSchema.parse(JSON.parse(line));
						const reply = (result: unknown) => {
							peer.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
						};
						if (method === "hello") {
							reply({
								protocol: "cerastream-ipc/1",
								schema_version: ENGINE_SCHEMA,
								engine_version: "2026.9.8",
								instance_id: "d03dbe58-2c8b-4b87-95c1-e393416131f6",
							});
						} else if (method === "get-capabilities") {
							request.resolve((result) => {
								if (result === "loss") peer.terminate();
								else reply(MINIMAL_SAFE_CAPABILITIES);
							});
						}
					}
				},
			},
		});
		setup.cerastream_socket = unix;
		const read = getCapabilities({
			fetchEngineDevices: async () => undefined,
			logger: spy.logger,
		});
		try {
			const finish = await request.promise;
			const warningsBeforeReply = spy.skewWarnings().length;
			const replacement = new CerastreamBackend({
				connect: () => helloClient(ENGINE_SCHEMA),
				logger: spy.logger,
			});
			await replacement.probeEngine(true);
			finish(outcome);
			const caps = await read;
			expect(caps.engineUnavailable).toBe(outcome === "loss");
			if (outcome === "reply") expect(caps.schemaVersionMismatch).toBe(true);
			await replacement.probeEngine(true);
			expect(spy.skewWarnings()).toHaveLength(2);
			expect(warningsBeforeReply).toBe(1);
		} finally {
			server.stop(true);
			await read;
			if (previous === undefined) delete setup.cerastream_socket;
			else setup.cerastream_socket = previous;
			await rm(work, { recursive: true, force: true });
		}
	},
);

test("a different engine schema is logged at once", async () => {
	const spy = logSpy();
	await readCapabilities(spy.logger, ENGINE_SCHEMA);
	await readCapabilities(spy.logger, "0.0.2-older");

	expect(spy.skewWarnings()).toHaveLength(2);
	expect(spy.skewWarnings()[1]?.meta).toMatchObject({
		engine: "0.0.2-older",
		bindings: SCHEMA_VERSION,
	});
});

function pendingRead(logger: CapabilitiesLogger, current?: () => boolean) {
	let settle!: {
		resolve: (schemaVersion: string) => void;
		reject: (error: Error) => void;
	};
	const answer = new Promise<string>((resolve, reject) => {
		settle = { resolve, reject };
	});
	const deps = {
		fetchEngineCapabilities: async () => ({
			caps: {
				platform: {
					supports_h265: false,
					hardware_accelerated: false,
					max_resolution: "1920x1080",
				},
				encoder: {
					codecs: ["H264"],
					bitrate_range: { min: 500, max: 6000, unit: "kbps" },
				},
				sources: [],
			},
			schemaVersion: await answer,
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
		bindingsSchemaVersion: SCHEMA_VERSION,
		logger,
	} satisfies NonNullable<Parameters<typeof getCapabilities>[0]>;
	const read = getCapabilities(deps, current);
	return { read, ...settle };
}

test("a capability read superseded by a new epoch cannot consume the schema warning", async () => {
	const spy = logSpy();
	const retired = pendingRead(spy.logger);
	beginCapabilitiesEpoch();
	retired.resolve(ENGINE_SCHEMA);
	await retired.read;
	expect(spy.skewWarnings()).toHaveLength(0);

	await readCapabilities(spy.logger, ENGINE_SCHEMA);
	expect(spy.skewWarnings()).toHaveLength(1);
});

test("a capability read whose caller retired cannot consume the schema warning", async () => {
	const spy = logSpy();
	let current = true;
	const retired = pendingRead(spy.logger, () => current);
	current = false;
	retired.resolve(ENGINE_SCHEMA);
	await retired.read;
	expect(spy.skewWarnings()).toHaveLength(0);

	await readCapabilities(spy.logger, ENGINE_SCHEMA);
	expect(spy.skewWarnings()).toHaveLength(1);
});

test("a late probe from the replaced engine cannot re-arm the current instance's warning", async () => {
	const spy = logSpy();
	const first = new CerastreamBackend({
		connect: async () => helloClient(ENGINE_SCHEMA, "engine-a"),
		logger: spy.logger,
	});
	await first.probeEngine(true);
	const stale = pendingProbe(spy.logger);
	const replacement = new CerastreamBackend({
		connect: async () => helloClient(ENGINE_SCHEMA, "engine-b"),
		logger: spy.logger,
	});

	await replacement.probeEngine(true);
	stale.resolve(await helloClient(ENGINE_SCHEMA, "engine-a"));
	await stale.probe;
	await replacement.probeEngine(true);

	expect(spy.skewWarnings()).toHaveLength(2);
});

test("a late probe from an identified engine cannot reclaim the warning from its legacy replacement", async () => {
	const spy = logSpy();
	const identified = new CerastreamBackend({
		connect: async () => helloClient(ENGINE_SCHEMA, "engine-a"),
		logger: spy.logger,
	});
	await identified.probeEngine(true);
	const retired = pendingProbe(spy.logger);
	const legacy = new CerastreamBackend({
		connect: async () => helloClient(ENGINE_SCHEMA),
		logger: spy.logger,
	});
	await legacy.probeEngine(true);
	retired.resolve(await helloClient(ENGINE_SCHEMA, "engine-a"));
	await retired.probe;
	await legacy.probeEngine(true);

	expect(spy.skewWarnings()).toHaveLength(2);
});

test("a late legacy probe cannot make an identified replacement warn twice", async () => {
	const spy = logSpy();
	const legacy = new CerastreamBackend({
		connect: async () => helloClient(ENGINE_SCHEMA),
		logger: spy.logger,
	});
	await legacy.probeEngine(true);
	const retired = pendingProbe(spy.logger);
	const replacement = new CerastreamBackend({
		connect: async () => helloClient(ENGINE_SCHEMA, "engine-b"),
		logger: spy.logger,
	});
	await replacement.probeEngine(true);
	retired.resolve(await helloClient(ENGINE_SCHEMA));
	await retired.probe;
	await replacement.probeEngine(true);

	expect(spy.skewWarnings()).toHaveLength(2);
});

test("overlapping probes report each replacement that answers in connection order", async () => {
	const spy = logSpy();
	const initial = new CerastreamBackend({
		connect: async () => helloClient(ENGINE_SCHEMA, "engine-a"),
		logger: spy.logger,
	});
	await initial.probeEngine(true);
	const first = pendingProbe(spy.logger);
	const second = pendingProbe(spy.logger);
	first.resolve(await helloClient(ENGINE_SCHEMA, "engine-b"));
	await first.probe;
	second.resolve(await helloClient(ENGINE_SCHEMA, "engine-c"));
	await second.probe;

	expect(spy.skewWarnings()).toHaveLength(3);
});

test("an intentionally closed legacy session capability read does not re-arm the warning", async () => {
	const spy = logSpy();
	const lostSites: string[] = [];
	const h = evidenceHarness(false, {
		logger: spy.logger,
		onSessionConnectionLost: (site) => lostSites.push(site),
	});
	const { promise: entered, resolve: enter } = Promise.withResolvers<void>();
	const { promise: answer, reject } = Promise.withResolvers<never>();
	try {
		await h.start();
		expect(spy.skewWarnings()).toHaveLength(1);
		const session = h.clients[0];
		if (session === undefined) throw new Error("No session client");
		const { client } = session;
		client.getCapabilities = () => {
			enter();
			return answer;
		};
		const close = client.close;
		client.close = async () => {
			reject(
				new CerastreamConnectionError(
					"control connection closed",
					undefined,
					"lost",
				),
			);
			await close();
		};
		const refresh = h.backend.refreshCapabilities();
		await entered;
		await closeEngineControl(client);
		await refresh;
		await h.backend.probeEngine(true);
		expect(lostSites).toEqual([]);
		expect(spy.skewWarnings()).toHaveLength(1);
	} finally {
		h.dispose();
	}
});

test("a read from a retired connection does not use up the next connection's warning", async () => {
	const spy = logSpy();
	const retired = pendingRead(spy.logger);
	invalidateCapabilities();
	retired.resolve(ENGINE_SCHEMA);
	await retired.read;
	expect(spy.skewWarnings()).toHaveLength(0);

	await readCapabilities(spy.logger, ENGINE_SCHEMA);
	expect(spy.skewWarnings()).toHaveLength(1);
});

test("a read from a retired connection that fails does not re-arm the current one", async () => {
	const spy = logSpy();
	const retired = pendingRead(spy.logger);
	invalidateCapabilities();
	await readCapabilities(spy.logger, ENGINE_SCHEMA);
	retired.reject(new CerastreamConnectionError("old socket closed"));
	await retired.read;
	await readCapabilities(spy.logger, ENGINE_SCHEMA);

	expect(spy.skewWarnings()).toHaveLength(1);
});

test("a skew that comes back after a matching engine is logged again", async () => {
	const spy = logSpy();
	await readCapabilities(spy.logger, ENGINE_SCHEMA);
	await readCapabilities(spy.logger, SCHEMA_VERSION);
	await readCapabilities(spy.logger, ENGINE_SCHEMA);

	expect(spy.skewWarnings()).toHaveLength(2);
});

test("a probe that sees a matching engine between two skewed ones logs twice", async () => {
	const spy = logSpy();
	let schema = ENGINE_SCHEMA;
	const backend = new CerastreamBackend({
		connect: async () => helloClient(schema),
		logger: spy.logger,
	});

	await backend.probeEngine();
	schema = SCHEMA_VERSION;
	await backend.probeEngine();
	schema = ENGINE_SCHEMA;
	await backend.probeEngine();

	expect(spy.skewWarnings()).toHaveLength(2);
});

test("matching schemas log nothing", async () => {
	const spy = logSpy();
	await readCapabilities(spy.logger, SCHEMA_VERSION);
	expect(spy.skewWarnings()).toHaveLength(0);
});

test("an inconclusive liveness probe keeps the skew warning used up", async () => {
	const spy = logSpy();
	let fail: Error | undefined;
	const backend = new CerastreamBackend({
		connect: async () => {
			if (fail) throw fail;
			return helloClient(ENGINE_SCHEMA);
		},
		logger: spy.logger,
	});

	await backend.probeEngine(true);
	// A hello timeout is not proof the engine is gone; the monitor treats the
	// engine as still reachable.
	fail = new CerastreamTimeoutError("hello", 2_000);
	expect((await backend.probeEngine(true)).status).toBe("error");
	fail = undefined;
	await backend.probeEngine(true);
	expect(spy.skewWarnings()).toHaveLength(1);

	// A lost control connection is proof, so the next connection reports again.
	fail = new CerastreamConnectionError("no socket");
	expect((await backend.probeEngine(true)).status).toBe("unreachable");
	fail = undefined;
	await backend.probeEngine(true);
	expect(spy.skewWarnings()).toHaveLength(2);
});

function pendingProbe(logger: CapabilitiesLogger) {
	let settle!: {
		resolve: (client: CerastreamClient) => void;
		reject: (error: Error) => void;
	};
	const connected = new Promise<CerastreamClient>((resolve, reject) => {
		settle = { resolve, reject };
	});
	const backend = new CerastreamBackend({
		connect: () => connected,
		logger,
	});
	return { probe: backend.probeEngine(true), ...settle };
}

test("a retired dial failure cannot use up a fresh legacy recovery warning", async () => {
	const spy = logSpy();
	const backend = new CerastreamBackend({
		connect: () => helloClient(ENGINE_SCHEMA),
		logger: spy.logger,
	});
	await backend.probeEngine(true);
	expect(spy.skewWarnings()).toHaveLength(1);

	const first = pendingProbe(spy.logger);
	const retired = pendingProbe(spy.logger);
	first.reject(new CerastreamConnectionError("no socket", undefined, "absent"));
	expect((await first.probe).status).toBe("unreachable");

	const recovery = pendingProbe(spy.logger);
	retired.reject(
		new CerastreamConnectionError("no socket", undefined, "absent"),
	);
	expect((await retired.probe).status).toBe("unreachable");
	recovery.resolve(await helloClient(ENGINE_SCHEMA));
	expect((await recovery.probe).status).toBe("compatible");
	expect(spy.skewWarnings()).toHaveLength(2);
});

test("a retired same-peer hello cannot give its socket loss authority", async () => {
	const spy = logSpy();
	const observer = new CerastreamBackend({
		connect: () => helloClient(ENGINE_SCHEMA),
		logger: spy.logger,
	});
	await observer.probeEngine(true);
	expect(spy.skewWarnings()).toHaveLength(1);

	const offline = pendingProbe(spy.logger);
	const connecting = Promise.withResolvers<CerastreamClient>();
	const dialEntered = Promise.withResolvers<void>();
	const earlyRpc = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<never>();
	const backend = new CerastreamBackend({
		connect: () => {
			dialEntered.resolve();
			return connecting.promise;
		},
		logger: spy.logger,
	});
	const start = backend.start(
		{
			max_br: 8000,
			srt_latency: 2000,
			balancer: "adaptive",
			pipeline: "test",
		},
		{ pipeline: "test", host: "127.0.0.1", port: 9000, streamid: "test" },
	);
	await dialEntered.promise;
	offline.reject(
		new CerastreamConnectionError("no socket", undefined, "absent"),
	);
	await offline.probe;
	const recovery = pendingProbe(spy.logger);
	connecting.resolve({
		...(await helloClient(ENGINE_SCHEMA)),
		getCapabilities: () => {
			earlyRpc.resolve();
			return reply.promise;
		},
	});
	await earlyRpc.promise;
	reply.reject(
		new CerastreamConnectionError("peer went away", undefined, "lost"),
	);
	await expect(start).rejects.toThrow();
	recovery.resolve(await helloClient(ENGINE_SCHEMA));
	expect((await recovery.probe).status).toBe("compatible");
	expect(spy.skewWarnings()).toHaveLength(2);
});

test("a probe from a retired connection that succeeds late does not use up the next connection's warning", async () => {
	const spy = logSpy();
	const retired = pendingProbe(spy.logger);
	const loss = new CerastreamBackend({
		connect: async () => {
			throw new CerastreamConnectionError("no socket", undefined, "absent");
		},
		logger: spy.logger,
	});
	expect((await loss.probeEngine(true)).status).toBe("unreachable");
	retired.resolve(await helloClient(ENGINE_SCHEMA));
	await retired.probe;
	expect(spy.skewWarnings()).toHaveLength(0);

	await readCapabilities(spy.logger, ENGINE_SCHEMA);
	expect(spy.skewWarnings()).toHaveLength(1);
});

test("a probe from a retired connection that fails late does not re-arm the current one", async () => {
	const spy = logSpy();
	const retired = pendingProbe(spy.logger);
	invalidateCapabilities();
	await readCapabilities(spy.logger, ENGINE_SCHEMA);
	retired.reject(new CerastreamConnectionError("old socket closed"));
	expect((await retired.probe).status).toBe("unreachable");
	await readCapabilities(spy.logger, ENGINE_SCHEMA);

	expect(spy.skewWarnings()).toHaveLength(1);
});

test("a capability read that reports the skew first names the engine release", async () => {
	const spy = logSpy();
	await getCapabilities({
		fetchEngineCapabilities: async () => ({
			caps: {
				platform: {
					supports_h265: false,
					hardware_accelerated: false,
					max_resolution: "1920x1080",
				},
				encoder: {
					codecs: ["H264"],
					bitrate_range: { min: 500, max: 6000, unit: "kbps" },
				},
				sources: [],
			},
			schemaVersion: ENGINE_SCHEMA,
			engineVersion: "2026.9.8",
		}),
		fetchEngineDevices: async () => ({ devices: [] }),
		bindingsSchemaVersion: SCHEMA_VERSION,
		logger: spy.logger,
	});

	expect(spy.skewWarnings()).toHaveLength(1);
	expect(spy.skewWarnings()[0]?.meta).toEqual({
		engine: ENGINE_SCHEMA,
		bindings: SCHEMA_VERSION,
		engineVersion: "2026.9.8",
	});
});

test("a capability read that times out keeps the skew warning used up", async () => {
	const spy = logSpy();
	const backend = new CerastreamBackend({
		connect: async () => helloClient(ENGINE_SCHEMA),
		logger: spy.logger,
	});

	await backend.probeEngine(true);
	// The request exceeded its deadline; that does not prove the engine is gone.
	const caps = await getCapabilities({
		fetchEngineCapabilities: async () => {
			throw new CerastreamTimeoutError("get-capabilities", 2_000);
		},
		bindingsSchemaVersion: SCHEMA_VERSION,
		logger: spy.logger,
	});
	expect(caps.engineUnavailable).toBe(true);
	await backend.probeEngine(true);

	expect(spy.skewWarnings()).toHaveLength(1);
});

test("a read that saw a matching engine before a skewed probe does not clear the probe's warning", async () => {
	const spy = logSpy();
	const scanning = Promise.withResolvers<void>();
	const scanEntered = Promise.withResolvers<void>();
	const read = getCapabilities({
		fetchEngineCapabilities: async () => ({
			caps: {
				platform: {
					supports_h265: false,
					hardware_accelerated: false,
					max_resolution: "1920x1080",
				},
				encoder: {
					codecs: ["H264"],
					bitrate_range: { min: 500, max: 6000, unit: "kbps" },
				},
				sources: [],
			},
			schemaVersion: SCHEMA_VERSION,
		}),
		fetchEngineDevices: async () => {
			scanEntered.resolve();
			await scanning.promise;
			return { devices: [] };
		},
		bindingsSchemaVersion: SCHEMA_VERSION,
		logger: spy.logger,
	});
	const backend = new CerastreamBackend({
		connect: async () => helloClient(ENGINE_SCHEMA),
		logger: spy.logger,
	});

	// The read has its matching answer and is still scanning devices when a
	// later probe sees the skew.
	await scanEntered.promise;
	await backend.probeEngine(true);
	scanning.resolve();
	await read;
	await backend.probeEngine(true);

	expect(spy.skewWarnings()).toHaveLength(1);
});
