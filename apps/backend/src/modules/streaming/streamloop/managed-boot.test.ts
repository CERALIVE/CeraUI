import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DUAL_STACK_FIXTURES as vectors } from "@ceralive/control-protocol/fixtures";
import type { StreamingConfigInput } from "@ceraui/rpc/schemas";
import { logger } from "../../../helpers/logger.ts";
import { AUTOSTART_RETRY_DELAY } from "../../../helpers/timing-constants.ts";
import { getConfig } from "../../config.ts";
import * as channel from "../../remote-control/channel.ts";
import {
	initControlChannel,
	isConnected,
} from "../../remote-control/channel.ts";
import * as pairedBond from "../paired-bond.ts";
import { initPipelines } from "../pipelines.ts";
import * as srtla from "../srtla.ts";
import {
	StreamStartFailure,
	typedStartFailure,
} from "../start-failure-taxonomy.ts";
import { runStreamRestoration } from "../stream-restoration.ts";
import * as orchestrator from "../stream-session-orchestrator.ts";
import { streamSessionProductionDeps } from "../stream-session-production.ts";
import { autoStartStream } from "./autostart.ts";
import * as preparation from "./srtla-ip-preparation.ts";
import * as launcher from "./start-stream.ts";

test.each([
	"boot autostart",
	"crash restoration",
	"socket dialing",
	"connected legacy sender",
	"connected legacy sender, slot gone",
])(
	"%s reaches the saved IPv4 destination without pair negotiation",
	async (origin) => {
		await initControlChannel({ canDial: () => false });
		await initPipelines();
		const config = getConfig();
		const saved = { ...config };
		const directory = await mkdtemp(join(tmpdir(), "relay-boot-"));
		const marker = process.env.CERALIVE_STREAMING_MARKER;
		process.env.CERALIVE_STREAMING_MARKER = join(directory, "streaming");
		const links = spyOn(srtla, "genSrtlaIpList").mockReturnValue(["192.0.2.2"]);
		const runtime = spyOn(
			streamSessionProductionDeps,
			"queryRuntime",
		).mockResolvedValue("idle");
		const errors = spyOn(logger, "error");
		const info = spyOn(logger, "info");
		const publish = spyOn(
			preparation,
			"prepareSrtlaIpAddresses",
		).mockResolvedValue({
			ok: true,
			generation: 1,
			changed: true,
			sidecarPath: join(directory, "map"),
		});
		// End at the launch boundary, without starting an engine or leaving a live session.
		const launch = spyOn(launcher, "startStream").mockResolvedValue({
			success: false,
			phase: "params",
			error: "fixture",
			reason: "fixture",
			failureClass: "start_invalid",
		});
		try {
			const connected = origin.startsWith("connected legacy sender");
			if (origin === "socket dialing" || connected) {
				let open: (() => void) | undefined;
				let deliver: ((data: string) => void) | undefined;
				await initControlChannel({
					canDial: () => true,
					probePair: async () => false,
					getControlToken: () => "fixture",
					verifyToken: () => ({}),
					resolveEndpoint: () => ({
						url: "wss://example.test",
						host: "example.test",
						pinned: true,
					}),
					createSocket: () => ({
						onOpen(fn) {
							open = fn;
						},
						onMessage(fn) {
							deliver = fn;
						},
						onClose() {},
						onError() {},
						ping() {},
						close() {},
						send(_data, done) {
							done();
						},
					}),
				});
				if (!open || !deliver) throw new Error("Control socket did not dial");
				if (connected) {
					open();
					deliver(JSON.stringify(vectors.hubHello));
					// The live slot deliberately disagrees with all three saved fields.
					deliver(
						JSON.stringify({
							...vectors.prepareRequest,
							type: "ingest.slots",
							payload: {
								slots: origin.endsWith("slot gone")
									? []
									: [{ ...vectors.dualSlot, streamId: "live-slot-stream" }],
							},
						}),
					);
				}
				expect(isConnected()).toBe(connected);
			}
			Object.assign(config, {
				delay: 0,
				pipeline: "test",
				max_br: 5000,
				srt_latency: 2000,
				relay_protocol: "srtla",
				selected_ingest_endpoint: "slot-example",
				relay_server: undefined,
				relay_account: undefined,
				srtla_addr: "192.0.2.55",
				srtla_port: 5001,
				srt_streamid: "fixture-stream",
			});
			const restoring = origin === "crash restoration";
			if (restoring) {
				const bootId = "11111111-1111-4111-8111-111111111111";
				const snapshot = JSON.stringify({
					armedAt: 1000,
					bootId,
					config: {
						...config,
						srtla_addr: "192.0.2.66",
						srt_streamid: "marker-stream",
					},
				});
				await runStreamRestoration({
					runtimeState: async () => "idle",
					lifecycleState: () => "idle",
					marker: {
						markerPath: join(directory, "armed"),
						readMarker: () => snapshot,
						writeMarker: () => {},
						removeMarker: () => {},
						readBootId: () => bootId,
					},
					publish: () => {},
				});
			} else await autoStartStream();
			expect(errors).not.toHaveBeenCalledWith(
				"autostart failed",
				expect.objectContaining({ code: "relay_prepare_failed" }),
			);
			expect(launch).toHaveBeenCalledTimes(1);
			expect(info).toHaveBeenCalledWith(
				"Managed SRTLA: using saved destination",
				{ reason: connected ? "sender_unsupported" : "hub_disconnected" },
			);
			expect(launch.mock.calls[0]?.slice(1, 4)).toEqual([
				restoring ? "192.0.2.66" : "192.0.2.55",
				5001,
				restoring ? "marker-stream" : "fixture-stream",
			]);
		} finally {
			await initControlChannel({ canDial: () => false });
			launch.mockRestore();
			publish.mockRestore();
			errors.mockRestore();
			info.mockRestore();
			runtime.mockRestore();
			links.mockRestore();
			for (const key of Object.keys(config))
				Reflect.deleteProperty(config, key);
			Object.assign(config, saved);
			if (marker === undefined) delete process.env.CERALIVE_STREAMING_MARKER;
			else process.env.CERALIVE_STREAMING_MARKER = marker;
			await rm(directory, { recursive: true, force: true });
		}
	},
);

test("a legacy sender keeps waiting for IPv4 when only IPv6 is up at boot", async () => {
	await initControlChannel({ canDial: () => false });
	const config = getConfig();
	const saved = config.selected_ingest_endpoint;
	config.selected_ingest_endpoint = "slot-example";
	const start = spyOn(orchestrator, "startStreamSession");
	const timer = spyOn(globalThis, "setTimeout").mockImplementation(
		(() => 0) as never,
	);
	const spies = [
		start,
		timer,
		spyOn(srtla, "genSrtlaIpList").mockReturnValue([]),
		spyOn(pairedBond, "sourceOptions").mockReturnValue([
			{ iface: "usb0", ip: "2001:db8::2" } as never,
		]),
	];
	try {
		await autoStartStream();
		expect(start).not.toHaveBeenCalled();
		expect(timer).toHaveBeenCalledWith(
			expect.any(Function),
			AUTOSTART_RETRY_DELAY,
		);
	} finally {
		for (const spy of spies) spy.mockRestore();
		config.selected_ingest_endpoint = saved;
	}
});

test("a Start that names another destination never asks for the saved slot's relay", async () => {
	const config = getConfig();
	const saved = { ...config };
	const ask = spyOn(channel, "prepareManagedRelay").mockResolvedValue(
		undefined,
	);
	const runtime = spyOn(
		streamSessionProductionDeps,
		"queryRuntime",
	).mockResolvedValue("idle");
	const start = (requested: StreamingConfigInput) =>
		orchestrator.startStreamSession({
			origin: "ui",
			requested,
			launch: async ({ attemptId }) => {
				throw new StreamStartFailure(
					typedStartFailure(attemptId, "params", "start_invalid"),
				);
			},
		});
	try {
		Object.assign(config, {
			relay_protocol: "srtla",
			selected_ingest_endpoint: "slot-example",
			relay_server: undefined,
			relay_account: undefined,
			srtla_addr: "192.0.2.55",
			srtla_port: 5001,
			srt_streamid: "fixture-stream",
		});
		await start({ srtla_addr: "192.0.2.99" });
		await start({ relay_streamid_override: "one-off-stream" });
		expect(ask).not.toHaveBeenCalled();
		await start({ max_br: 4000 });
		expect(ask).toHaveBeenCalledWith("slot-example");
	} finally {
		ask.mockRestore();
		runtime.mockRestore();
		for (const key of Object.keys(config)) Reflect.deleteProperty(config, key);
		Object.assign(config, saved);
	}
});
