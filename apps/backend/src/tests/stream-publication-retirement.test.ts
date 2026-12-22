import { expect, onTestFinished, spyOn, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as commands from "../helpers/run.ts";
import * as network from "../modules/network/network-interfaces.ts";
import * as scan from "../modules/network/router-cellular-scan.ts";
import { setup } from "../modules/setup.ts";
import {
	adapterCaptureHook,
	adapterReleaseHook,
	captureAdapterLeases,
	closeAdapterLeases,
	HeldAdapter,
	PublicationLeases,
	setAdapterProcDirForTest,
} from "../modules/streaming/adapter-leases.ts";
import { resetBindMapWriter } from "../modules/streaming/bind-map-writer.ts";
import * as identity from "../modules/streaming/bond-entry.ts";
import {
	currentLifecycleHolder,
	resetLifecycleInterlock,
	tryAcquireLifecycle,
	tryAcquireModemMutation,
} from "../modules/streaming/lifecycle-admission.ts";
import {
	retireLinkTelemetry,
	setControlClientFactoryForTest,
	startLinkTelemetry,
} from "../modules/streaming/link-telemetry.ts";
import {
	clearOtaStreamingMarker,
	initialOtaStreamLiveness,
	setOtaStreamingMarker,
} from "../modules/streaming/ota-streaming-marker.ts";
import { PairedBond } from "../modules/streaming/paired-bond.ts";
import * as preview from "../modules/streaming/preview-encode-replay.ts";
import {
	awaitStartRecovery,
	beginRecoveryBarrier,
	completeRecoveryBarrier,
	isRecoveryPending,
} from "../modules/streaming/recovery-barrier.ts";
import * as srtla from "../modules/streaming/srtla.ts";
import * as capabilities from "../modules/streaming/srtla-capabilities.ts";
import { StreamStartFailure } from "../modules/streaming/start-failure-taxonomy.ts";
import { bindLaunchProof } from "../modules/streaming/stream-launch-guard.ts";
import {
	currentManagedLaunch,
	currentSenderLaunch,
	currentStreamLaunchOwner,
} from "../modules/streaming/stream-launch-ownership.ts";
import { LaunchProof } from "../modules/streaming/stream-launch-proof.ts";
import { runStreamRestoration } from "../modules/streaming/stream-restoration.ts";
import * as owner from "../modules/streaming/stream-session-orchestrator.ts";
import * as streaming from "../modules/streaming/streaming.ts";
import {
	launchOnBond,
	stopFollowingNetworkChanges,
} from "../modules/streaming/streamloop/session.ts";
import * as preparation from "../modules/streaming/streamloop/srtla-ip-preparation.ts";
import * as sender from "../modules/streaming/streamloop/start-stream.ts";
import { flushEvidence } from "./helpers/stream-engine-evidence.ts";

const address = "192.0.2.3";
const refusal = {
	success: false,
	phase: "params",
	failureClass: "audio_source_unavailable",
	error: sender.AUDIO_SOURCE_PROBE_FAILED,
	reason: sender.AUDIO_SOURCE_PROBE_FAILED,
} as const;

function fixture(ports: Partial<owner.StreamSessionOrchestratorDeps> = {}) {
	const directory = mkdtempSync(join(tmpdir(), "publication-"));
	const entry = join(directory, "lo");
	const marker = join(directory, "streaming");
	const prior = process.env.CERALIVE_STREAMING_MARKER;
	process.env.CERALIVE_STREAMING_MARKER = marker;
	writeFileSync(entry, "");
	setAdapterProcDirForTest(directory);
	const fds = () =>
		readdirSync("/proc/self/fd").filter((fd) => {
			try {
				return readlinkSync(`/proc/self/fd/${fd}`) === entry;
			} catch {
				return false;
			}
		}).length;
	const boot = crypto.randomUUID();
	const proof = new LaunchProof({
		boot: () => boot,
		namespace: () => "pid:[1]/time:[2]",
		process: () => undefined,
	});
	proof.restore(() => true);
	const unbind = bindLaunchProof(proof);
	const events: string[] = [];
	const idle = Promise.withResolvers<void>();
	const timers = new Map<number, { fire: () => void; ms: number }>();
	let next = 0;
	const session = owner.createStreamSessionOrchestrator({
		createAttemptId: () => "publication",
		initialLiveness: initialOtaStreamLiveness,
		launchProof: () => proof,
		admitLifecycle: () => tryAcquireLifecycle("streaming"),
		markStreamingForOta: setOtaStreamingMarker,
		unmarkStreamingForOta: () => {
			events.push(`clear:${fds()}`);
			return clearOtaStreamingMarker();
		},
		setStreamingStatus: (live) => {
			events.push(`live:${live}`);
			if (!live) idle.resolve();
		},
		queryRuntime: async () => {
			events.push(`read:${fds()}`);
			return "idle";
		},
		stopRuntime: async () => {
			events.push("global-stop");
		},
		stopDeadlineMs: 12,
		scheduleTimeout: (fire, ms) => {
			if (ms !== 2_000) throw new Error(`unexpected retry delay: ${ms}`);
			queueMicrotask(fire);
			return ++next;
		},
		cancelTimeout: (id) => {
			if (typeof id === "number") timers.delete(id);
		},
		scheduleLaunchDeadline: (fire, ms) => {
			timers.set(++next, { fire, ms });
			return next;
		},
		cancelLaunchDeadline: (id) => {
			if (typeof id === "number") timers.delete(id);
		},
		...ports,
	});
	const expire = () => {
		for (const [id, timer] of timers)
			if (timer.ms === 12 && timers.delete(id)) timer.fire();
	};
	const publish = spyOn(
		preparation,
		"prepareSrtlaIpAddresses",
	).mockImplementation(async () => {
		await captureAdapterLeases(1, [
			{ iface: "lo", ip: "127.0.0.1", linkId: "lnk_a" },
		]);
		return { ok: true, generation: 1, changed: true, sidecarPath: "map" };
	});
	const held = async () => {
		expect(existsSync(marker)).toBe(true);
		expect(session.snapshot().state).not.toBe("idle");
		expect(session.streamLiveness()).toBe("unknown");
		expect(tryAcquireModemMutation("usb:test")).toEqual({
			admitted: false,
			refusal: "streaming_active",
		});
		expect(
			(await session.start({ origin: "ui", launch: async () => {} })).result,
		).toBe("busy");
	};
	const restore = async (
		prepareManaged?: owner.StreamStartRequest["prepareManaged"],
	) => {
		using _start = spyOn(owner, "startStreamSession").mockImplementation(
			(request) =>
				session.start(
					prepareManaged ? { ...request, prepareManaged } : request,
				),
		);
		using _snapshot = spyOn(
			owner,
			"getStreamSessionSnapshot",
		).mockImplementation(session.snapshot);
		const validated = {
			pipeline: {
				source: "hdmi",
				name: "Host",
				hardware: "rk3588",
				description: "Host",
				supportsAudio: true,
				supportsResolutionOverride: false,
				supportsFramerateOverride: false,
				audio_kind: "selectable",
			},
			srtlaAddr: address,
			srtlaPort: 5000,
			streamid: "test",
			relaySelectionCurrent: undefined,
		} as const;
		using _validate = spyOn(streaming, "validateConfig").mockImplementation(
			async () => {
				const managed = currentManagedLaunch();
				return managed
					? {
							...validated,
							managed,
							srtlaAddr: managed.endpoint.host,
							relaySelectionCurrent: managed.current,
						}
					: validated;
			},
		);
		let armed = JSON.stringify({
			bootId: boot,
			armedAt: 1,
			config: {
				pipeline: "hdmi",
				asrc: prepareManaged ? "No audio" : "HDMI",
				composition: { secondary_input_id: "b", layout: "pip-top-right" },
			},
		});
		return await runStreamRestoration({
			marker: {
				markerPath: join(directory, "armed"),
				readBootId: () => boot,
				readMarker: () => armed,
				writeMarker: (_, data) => {
					armed = data;
				},
				removeMarker: () => {
					armed = "";
				},
			},
			runtimeState: async () => "idle",
			lifecycleState: () => session.snapshot().state,
			awaitRecovery: async () => {},
			publish: () => {},
		});
	};
	onTestFinished(async () => {
		publish.mockRestore();
		stopFollowingNetworkChanges(session.snapshot().generation);
		await closeAdapterLeases(true);
		unbind();
		resetLifecycleInterlock();
		setAdapterProcDirForTest(null);
		if (prior === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
		else process.env.CERALIVE_STREAMING_MARKER = prior;
		rmSync(directory, { recursive: true, force: true });
	});
	return {
		session,
		publish,
		events,
		expire,
		fds,
		held,
		restore,
		directory,
		idle: idle.promise,
	};
}

const layoutFailure = () =>
	new StreamStartFailure({
		attemptId: "publication",
		class: "capture_source_unavailable",
		phase: "start-rpc",
		captureCause: "secondary-unavailable",
		retriable: false,
	});

test.each([
	"pair to v4",
	"v4 to pair",
	"new pair",
	"changed",
	"manual",
	"retry",
	"primary",
] as const)(
	"restoration publishes the admitted sender families: %s",
	async (mode) => {
		const pinned = mode === "retry" || mode === "primary";
		const waits: (string | undefined)[] = [];
		const h = fixture({
			recoveryPending: isRecoveryPending,
			awaitRecovery: () => {
				const wait = awaitStartRecovery();
				if (isRecoveryPending()) {
					waits.push(currentLifecycleHolder());
					queueMicrotask(completeRecoveryBarrier);
				}
				return wait;
			},
		});
		h.publish.mockRestore();
		const previous = { ips: setup.ips_file, map: setup.bind_map_file };
		const ips = join(h.directory, "ips");
		setup.ips_file = ips;
		setup.bind_map_file = join(h.directory, "map");
		resetBindMapWriter();
		const v4 = "192.0.2.101";
		const v6 = "2001:db8::102";
		const row = { enabled: true, error: 0, tp: 0, txb: 0, rxb: 0 };
		writeFileSync(join(h.directory, "test6"), "");
		using _roster = spyOn(network, "getNetworkInterfaces").mockReturnValue({
			lo: { ...row, ip: v4 },
			test6: { ...row, ipv6: v6 },
		});
		using _identity = spyOn(identity, "describeBondEntry").mockImplementation(
			(iface, ip) => {
				if (iface === "lo") return { iface, ip, linkId: "lnk_lo" };
				if (iface === "test6") return { iface, ip, linkId: "lnk_test6" };
				throw new Error(`Unexpected fixture interface: ${iface}`);
			},
		);
		using _route = spyOn(commands, "run").mockImplementation(
			async (cmd, args) => {
				if (cmd !== "ip" || args[1] !== "route") throw new Error(cmd);
				return `dev ${args.at(-1)}`;
			},
		);
		using _dns = spyOn(srtla, "resolveSrtla").mockResolvedValue(address);
		using _probe = spyOn(
			capabilities,
			"probeSrtlaSenderCapabilities",
		).mockResolvedValue({
			bindMap: true,
			bindMapSchemaVersion: 1,
			receiverPair: true,
		});
		const maps: (srtla.PublishedBond | undefined)[] = [];
		const pairs: (PairedBond | undefined)[] = [];
		using _preview = spyOn(
			preview,
			"replayPreviewEncodeMode",
		).mockImplementation(async () => {
			maps.push(srtla.getLastPublishedBond());
			pairs.push(currentManagedLaunch()?.bond);
			if (maps.length === 1) {
				if (mode === "primary") throw layoutFailure();
				if (!pinned) beginRecoveryBarrier();
				return { ok: false, failure: "unreachable", error: "unreachable" };
			}
			return { ok: true, replayed: undefined };
		});
		const sends: unknown[] = [];
		let firstCurrent: boolean | undefined;
		// Stop at the real spawn boundary without creating a sender.
		sender.setStartStreamDepsForTest({
			spawnStreamingLoop: (_, args) => {
				currentSenderLaunch()?.notCreated();
				firstCurrent = maps[0]?.current?.();
				sends.push({
					host: args[1],
					paired: args.includes("--receiver-ipv6"),
					bytes: readFileSync(ips, "utf8"),
					recovery: isRecoveryPending(),
				});
				throw new Error("synthetic spawn refusal");
			},
		});
		try {
			const host = mode === "changed" ? "192.0.2.40" : address;
			const paired = mode !== "pair to v4" && mode !== "manual";
			const outcome = await h.restore(async (attemptId) => {
				if (mode === "manual") return;
				const first = maps.length === 0;
				const pair = first ? mode !== "v4 to pair" : paired;
				return {
					attemptId,
					id: "slot",
					streamid: "test",
					current: () => true,
					endpoint: {
						host: first ? address : host,
						srtlaPort: 5000,
						...(pair && { hostIpv6: "2001:db8::10" }),
					},
					...(pair && { bond: new PairedBond() }),
				};
			});
			expect(outcome.result).toBe("failed");
			expect(waits).toEqual(pinned ? [] : [undefined]);
			expect(maps).toHaveLength(2);
			expect(maps[0]?.entries.map((entry) => entry.ip)).toEqual(
				mode === "v4 to pair" || mode === "manual" ? [v4] : [v4, v6],
			);
			expect(sends).toEqual([
				{
					host,
					paired,
					bytes: paired ? `${v4}\n${v6}` : v4,
					recovery: false,
				},
			]);
			if (paired) {
				expect(pairs[0] === pairs[1]).toBe(pinned);
				const bond = pairs[1];
				const birth = pinned ? "1" : "2";
				expect(bond?.refresh).toBeUndefined();
				expect(
					bond?.observe({
						mode: "enhanced",
						links: [
							{
								conn_id: 1,
								link_id: "lnk_test6",
								iface: "test6",
								bind_observation: {
									generation: "1",
									dev: "1",
									inode: "2",
									ifindex: "3",
									birth_map: birth,
								},
								connected: false,
								timed_out: true,
								window: 0,
								in_flight: 0,
								rtt_ms: 0,
								nak_count: 0,
								bitrate_bytes_per_sec: 0,
								base_score: 0,
								quality_multiplier: 1,
							},
						],
					}),
				).toBe(true);
				expect(bond?.family("lnk_test6", "test6", birth)).toBe("IPv6");
			}
			expect(firstCurrent).toBe(pinned);
			expect(maps[0] === maps[1]).toBe(pinned);
			expect(maps[1]?.publication).toMatchObject({
				ok: true,
				generation: pinned ? 1 : 2,
			});
			expect(h.fds()).toBe(0);
		} finally {
			completeRecoveryBarrier();
			sender.setStartStreamDepsForTest(null);
			setup.ips_file = previous.ips;
			setup.bind_map_file = previous.map;
			srtla.resetPublishedBond();
			resetBindMapWriter();
		}
	},
);

test.each(["deferred", "rejected", "stop", "fallback"] as const)(
	"restoration %s close owns the descriptor until fresh vacancy",
	async (mode) => {
		const h = fixture();
		using dns = spyOn(srtla, "resolveSrtla").mockResolvedValue(address);
		let attempts = 0;
		using start = spyOn(sender, "startStream").mockImplementation(
			async (...args) => {
				attempts++;
				if (mode === "fallback" && attempts === 1) {
					await retireLinkTelemetry();
					throw layoutFailure();
				}
				if (mode === "fallback") expect(args[6]?.composition).toBeUndefined();
				return refusal;
			},
		);
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const original = PublicationLeases.prototype.close;
		const owners: PublicationLeases[] = [];
		using _closing = spyOn(
			PublicationLeases.prototype,
			"close",
		).mockImplementation(async function (this: PublicationLeases) {
			owners.push(this);
			if (owners.length === (mode === "fallback" ? 2 : 1)) {
				entered.resolve();
				await resume.promise;
				if (mode === "rejected") throw new Error("held file");
			}
			await original.call(this);
		});
		const result = h.restore();
		try {
			expect(
				await Promise.race([entered.promise.then(() => "close"), result]),
			).toBe("close");
			expect(h.fds()).toBe(1);
			await h.held();
			if (mode === "stop") {
				const stop = h.session.stop("operator");
				h.expire();
				await flushEvidence();
				expect(await stop).toEqual({ result: "stopping" });
				expect(await result).toEqual({
					result: "blocked",
					reason: "start_cancelled",
				});
				expect(currentLifecycleHolder()).toBeUndefined();
				await h.held();
			}
			resume.resolve();
			if (mode !== "stop")
				expect(await result).toMatchObject({
					result: "failed",
					reason: "start_failed",
				});
			if (mode === "rejected") {
				await h.held();
				expect(h.events).toEqual([]);
				await h.session.reconcile();
				expect(owners[1]).toBe(owners[0]);
			}
			// Stop already answered; real file I/O can finish on a later turn.
			if (mode === "stop") await h.idle;
			await flushEvidence();
			expect(h.fds()).toBe(0);
			expect(h.events).toEqual(
				mode === "fallback"
					? ["read:0", "clear:0", "read:0", "clear:0", "live:false"]
					: ["read:0", "clear:0", "live:false"],
			);
			expect(new Set(owners).size).toBe(mode === "fallback" ? 2 : 1);
			expect(start).toHaveBeenCalledTimes(mode === "fallback" ? 2 : 1);
			expect(dns).toHaveBeenCalledTimes(1);
			expect(h.publish).toHaveBeenCalledTimes(1);
			expect(h.session.streamLiveness()).toBe("idle");
		} finally {
			resume.resolve();
			await result;
		}
	},
);

test.each(["preparation", "DNS"] as const)(
	"restoration throws during %s after capture without leaking the open file",
	async (stage) => {
		const h = fixture();
		const failure = new Error("publication interrupted");
		using dns = spyOn(srtla, "resolveSrtla").mockRejectedValue(failure);
		if (stage === "preparation") {
			h.publish.mockImplementationOnce(async () => {
				await captureAdapterLeases(1, [
					{ iface: "lo", ip: "127.0.0.1", linkId: "lnk_a" },
				]);
				throw failure;
			});
		}
		expect(await h.restore()).toMatchObject({ result: "failed" });
		expect(dns).toHaveBeenCalledTimes(stage === "preparation" ? 0 : 1);
		await flushEvidence();
		expect(h.fds()).toBe(0);
		expect(h.events).toEqual(["read:0", "clear:0", "live:false"]);
	},
);

test("layout fallback cannot reuse adapters or run past a rejected first release", async () => {
	const h = fixture();
	using dns = spyOn(srtla, "resolveSrtla").mockResolvedValue(address);
	using start = spyOn(sender, "startStream").mockRejectedValue(layoutFailure());
	using close = spyOn(
		PublicationLeases.prototype,
		"close",
	).mockRejectedValueOnce(new Error("held first publication"));
	await h.restore();
	expect(start).toHaveBeenCalledTimes(1);
	expect(dns).toHaveBeenCalledTimes(1);
	expect(close).toHaveBeenCalledTimes(1);
	expect(h.fds()).toBe(1);
	await h.held();
	await h.session.reconcile();
	expect(h.events).toEqual(["read:0", "clear:0", "live:false"]);
});

test.each(["setup", "removal"] as const)(
	"partial listener %s failure cannot skip independent retirement",
	async (stage) => {
		const h = fixture();
		let removals = 0;
		let scans = 0;
		using netif = spyOn(network, "onNetworkInterfacesChange").mockReturnValue(
			() => {
				if (++removals === 1 && stage === "removal") throw new Error("held");
			},
		);
		using usb = spyOn(scan, "onUsbNetScanCommitted").mockImplementation(() => {
			if (stage === "setup") throw new Error("registration failed");
			return () => {
				scans++;
			};
		});
		await h.session.start({
			origin: "ui",
			launch: async ({ generation, attemptId }) => {
				await launchOnBond(address, generation, attemptId, async () => refusal);
				throw new StreamStartFailure({
					attemptId,
					phase: "params",
					class: "audio_source_unavailable",
					retriable: false,
				});
			},
		});
		expect(h.fds()).toBe(0);
		expect(netif).toHaveBeenCalledTimes(1);
		expect(usb).toHaveBeenCalledTimes(1);
		expect(removals).toBe(1);
		if (stage === "removal") {
			expect(scans).toBe(1);
			await h.held();
			await h.session.reconcile();
			expect(removals).toBe(2);
			expect(scans).toBe(1);
		}
		await flushEvidence();
		expect(h.events).toEqual(["read:0", "clear:0", "live:false"]);
	},
);

test("a network event after telemetry rollback cannot reacquire an abandoned file", async () => {
	const h = fixture();
	await launchOnBond(address, 1, "cut", async () => {
		await retireLinkTelemetry();
		network.triggerNetworkInterfacesChange();
		await flushEvidence();
		return refusal;
	});
	expect(h.publish).toHaveBeenCalledTimes(1);
	expect(h.fds()).toBe(0);
});

test("telemetry retirement joins a late control client and independently closes adapters", async () => {
	const h = fixture();
	await preparation.prepareSrtlaIpAddresses(address);
	const connected = Promise.withResolvers<void>();
	const disposed = Promise.withResolvers<void>();
	const original = HeldAdapter.prototype.close;
	using closing = spyOn(HeldAdapter.prototype, "close").mockImplementation(
		async function (this: HeldAdapter) {
			await original.call(this);
			disposed.resolve();
		},
	);
	let closed = 0;
	let settled = false;
	setControlClientFactoryForTest(async () => {
		await connected.promise;
		return {
			getCapabilities: async () => null,
			subscribeStats: () => {
				throw new Error("retired session subscribed");
			},
			close: () => {
				closed++;
			},
		};
	});
	try {
		startLinkTelemetry("unused", [], {
			controlSocket: "unused",
			watch: () => ({ stop: () => {} }),
		});
		const retiring = retireLinkTelemetry().then(() => {
			settled = true;
		});
		await disposed.promise;
		await flushEvidence();
		const early = { settled, fds: h.fds() };
		connected.resolve();
		await retiring;
		expect(closing).toHaveBeenCalledTimes(1);
		expect(early).toEqual({ settled: false, fds: 0 });
		expect(closed).toBe(1);
	} finally {
		connected.resolve();
		setControlClientFactoryForTest(null);
		await retireLinkTelemetry();
	}
});

test.each(["retry", "fallback"] as const)(
	"a successful %s keeps its own adapter and bond when old callbacks return",
	async (path) => {
		const h = fixture();
		const previous = { ips: setup.ips_file, map: setup.bind_map_file };
		setup.ips_file = join(h.directory, "ips");
		setup.bind_map_file = join(h.directory, "map");
		resetBindMapWriter();
		const entries = [{ iface: "lo", ip: "127.0.0.1", linkId: "lnk_a" }];
		h.publish.mockImplementation((_address, _deps, _managed, owns) =>
			srtla.publishSrtlaBond(entries, owns ?? currentStreamLaunchOwner()),
		);
		using listeners = spyOn(network, "onNetworkInterfacesChange");
		using _dns = spyOn(srtla, "resolveSrtla").mockResolvedValue(address);
		const oldCapture = adapterCaptureHook();
		const oldRelease = adapterReleaseHook();
		let sends = 0;
		using _send = spyOn(sender, "startStream").mockImplementation(
			async (...args) => {
				srtla.runWithCurrentBond(srtla.getLastPublishedBond(), () => sends++);
				if (sends === 1) {
					await retireLinkTelemetry();
					if (path === "fallback") throw layoutFailure();
					return {
						success: false,
						phase: "connect",
						failureClass: "engine_unavailable",
						error: "engine_unavailable",
						reason: "engine_unavailable",
					};
				}
				expect(Boolean(args[6]?.composition)).toBe(path === "retry");
				return { success: true };
			},
		);
		try {
			expect(await h.restore()).toMatchObject({ result: "recovered" });
			expect(sends).toBe(2);
			expect(h.events).toEqual(["read:0", "clear:0", "live:true"]);
			expect(h.fds()).toBe(1);
			expect(listeners).toHaveBeenCalledTimes(2);
			await listeners.mock.calls[0]?.[0]();
			await oldCapture(2, [{ iface: "lo", ip: "127.0.0.1", linkId: "other" }]);
			await oldRelease();
			expect(h.publish).toHaveBeenCalledTimes(1);
			expect(h.fds()).toBe(1);
			expect(h.session.streamLiveness()).toBe("streaming");
			await retireLinkTelemetry();
			expect(h.fds()).toBe(0);
		} finally {
			setup.ips_file = previous.ips;
			setup.bind_map_file = previous.map;
			srtla.resetPublishedBond();
			resetBindMapWriter();
		}
	},
);

test("Stop during an outstanding capture retires the actual late file before handback", async () => {
	const h = fixture();
	const original = HeldAdapter.capture;
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	using _capture = spyOn(HeldAdapter, "capture").mockImplementationOnce(
		async (iface) => {
			const file = await original(iface);
			entered.resolve();
			await resume.promise;
			return file;
		},
	);
	using start = spyOn(sender, "startStream").mockResolvedValue({
		success: true,
	});
	const restoring = h.restore();
	try {
		await entered.promise;
		const stop = h.session.stop("operator");
		h.expire();
		expect(await stop).toEqual({ result: "stopping" });
		expect(await restoring).toEqual({
			result: "blocked",
			reason: "start_cancelled",
		});
		expect(h.fds()).toBe(1);
		await h.held();
		resume.resolve();
		await h.idle;
		expect(h.events).toEqual(["read:0", "clear:0", "live:false"]);
		expect(start).not.toHaveBeenCalled();
	} finally {
		resume.resolve();
		await restoring;
	}
});

test("a publisher resumed after the cut cannot open an untracked late adapter", async () => {
	const h = fixture();
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	h.publish.mockImplementationOnce(async () => {
		entered.resolve();
		await resume.promise;
		await captureAdapterLeases(1, [
			{ iface: "lo", ip: "127.0.0.1", linkId: "lnk_a" },
		]);
		return { ok: true, generation: 1, changed: true, sidecarPath: "map" };
	});
	const restoring = h.restore();
	try {
		await entered.promise;
		const stop = h.session.stop("operator");
		h.expire();
		expect(await stop).toEqual({ result: "stopping" });
		expect(await restoring).toMatchObject({ result: "blocked" });
		await h.held();
		resume.resolve();
		await h.idle;
		expect(h.events).toEqual(["read:0", "clear:0", "live:false"]);
		expect(h.fds()).toBe(0);
	} finally {
		resume.resolve();
		await restoring;
	}
});

test("a throwing file watcher cannot prevent adapter close or be forgotten", async () => {
	const h = fixture();
	await preparation.prepareSrtlaIpAddresses(address);
	let stops = 0;
	startLinkTelemetry("unused", [], {
		watch: () => ({
			stop: () => {
				if (++stops === 1) throw new Error("watcher still running");
			},
		}),
	});
	try {
		await expect(retireLinkTelemetry()).rejects.toThrow(
			"watcher still running",
		);
		expect(h.fds()).toBe(0);
		await retireLinkTelemetry();
		expect(stops).toBe(2);
	} finally {
		await retireLinkTelemetry();
	}
});

test.each(["watcher", "listener", "refresh"] as const)(
	"pending %s retirement cannot delay the descriptor or let the next owner in",
	async (kind) => {
		const h = fixture();
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const pending = () => {
			entered.resolve();
			return resume.promise;
		};
		const disposed = Promise.withResolvers<void>();
		const original = HeldAdapter.prototype.close;
		using _file = spyOn(HeldAdapter.prototype, "close").mockImplementation(
			async function (this: HeldAdapter) {
				await original.call(this);
				disposed.resolve();
			},
		);
		using listeners = spyOn(network, "onNetworkInterfacesChange");
		if (kind === "listener") listeners.mockReturnValueOnce(pending);
		let answered = false;
		const launch = launchOnBond(address, 1, "pending", async () => {
			if (kind === "watcher") {
				startLinkTelemetry("unused", [], { watch: () => ({ stop: pending }) });
				await retireLinkTelemetry();
			}
			if (kind === "refresh") {
				h.publish.mockImplementationOnce(async () => {
					await pending();
					return { ok: true, changed: true, generation: 2, sidecarPath: "map" };
				});
				network.triggerNetworkInterfacesChange();
				await entered.promise;
			}
			return refusal;
		}).then((result) => {
			answered = true;
			return result;
		});
		try {
			await Promise.all([entered.promise, disposed.promise]);
			await flushEvidence();
			expect(h.fds()).toBe(0);
			expect(answered).toBe(false);
			await expect(captureAdapterLeases(2, [])).rejects.toThrow(
				"previous adapter release unconfirmed",
			);
		} finally {
			resume.resolve();
			await launch;
		}
		expect(await launch).toEqual(refusal);
	},
);
