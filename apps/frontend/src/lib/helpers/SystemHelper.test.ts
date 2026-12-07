// @vitest-environment jsdom
/**
 * SystemHelper.startStreaming — forwards relay_streamid_override + relay_protocol.
 *
 * A managed stream with a stream-id override only resolves when start() receives
 * the override (backend resolve-endpoint.ts honors it). This locks that the
 * ConfigMessage → StreamingConfigInput mapping carries both fields (Task 19).
 */
import type { ConfigMessage } from "@ceraui/rpc/schemas";
import { toast } from "svelte-sonner";
import { describe, expect, it, vi } from "vitest";

const start = vi.hoisted(() =>
	vi.fn(async (_input: unknown) => ({ success: true })),
);
const stop = vi.hoisted(() => vi.fn());
vi.mock("$lib/rpc/client", () => ({
	rpc: { streaming: { start, stop } },
}));
vi.mock("svelte-sonner", () => ({ toast: { error: vi.fn() } }));

import { startStreaming, stopStreaming } from "./SystemHelper";

it("reports local cleanup failure after the regular Stop", async () => {
	stop.mockResolvedValueOnce({
		result: "stop_failed",
		reason: "stop_local_cleanup_failed",
		success: false,
	});

	await stopStreaming();

	expect(stop).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
	expect(toast.error).toHaveBeenCalledExactlyOnceWith(
		"The stream has stopped, but CeraUI couldn't finish cleaning up. Stop the stream again to finish.",
	);
});

describe("startStreaming — relay field forwarding (Task 19)", () => {
	it("carries relay_streamid_override and relay_protocol into the start input", async () => {
		start.mockClear();
		const config = {
			pipeline: "p",
			relay_server: "srv-eu",
			relay_streamid_override: "publish/abc",
			relay_protocol: "srtla",
		} as unknown as ConfigMessage;

		await startStreaming(() => config);

		expect(start).toHaveBeenCalledTimes(1);
		const input = start.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(input.relay_streamid_override).toBe("publish/abc");
		expect(input.relay_protocol).toBe("srtla");
		expect(input.relay_server).toBe("srv-eu");
	});
});

describe("startStreaming — device-first source forwarding", () => {
	it("carries the implicit sole-camera source into the start input", async () => {
		start.mockClear();
		const config = {
			pipeline: "hdmi",
			relay_server: "srv-eu",
			source: "video0",
		} as unknown as ConfigMessage;

		await startStreaming(() => config);

		const input = start.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(input.source).toBe("video0");
	});

	it("forwards every persisted encoder/tuning/source field so a Start preserves the full config", async () => {
		start.mockClear();
		const config = {
			pipeline: "hdmi",
			relay_server: "srv-eu",
			source: "video0",
			selected_video_input: "video0",
			video_codec: "h265",
			resolution: "1080p",
			framerate: 30,
			fec_enabled: true,
			recovery_mode: "bandwidth-saver",
			selected_ingest_endpoint: "ep-1",
			autostart: true,
		} as unknown as ConfigMessage;

		await startStreaming(() => config);

		const input = start.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(input.source).toBe("video0");
		expect(input.selected_video_input).toBe("video0");
		expect(input.video_codec).toBe("h265");
		expect(input.resolution).toBe("1080p");
		expect(input.framerate).toBe(30);
		expect(input.fec_enabled).toBe(true);
		expect(input.recovery_mode).toBe("bandwidth-saver");
		expect(input.selected_ingest_endpoint).toBe("ep-1");
		expect(input.autostart).toBe(true);
	});
});
