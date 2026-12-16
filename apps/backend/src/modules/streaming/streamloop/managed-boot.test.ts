import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logger } from "../../../helpers/logger.ts";
import { getConfig } from "../../config.ts";
import { initControlChannel } from "../../remote-control/channel.ts";
import { initPipelines } from "../pipelines.ts";
import * as srtla from "../srtla.ts";
import { runStreamRestoration } from "../stream-restoration.ts";
import { streamSessionProductionDeps } from "../stream-session-production.ts";
import { autoStartStream } from "./autostart.ts";
import * as preparation from "./srtla-ip-preparation.ts";
import * as launcher from "./start-stream.ts";

test.each(["boot autostart", "crash restoration"])(
	"%s reaches the saved IPv4 destination before the control hub connects",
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
				{ reason: "hub_disconnected" },
			);
			expect(launch.mock.calls[0]?.slice(1, 4)).toEqual([
				restoring ? "192.0.2.66" : "192.0.2.55",
				5001,
				restoring ? "marker-stream" : "fixture-stream",
			]);
		} finally {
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
