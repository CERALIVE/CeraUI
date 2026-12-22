// @vitest-environment jsdom
/**
 * The Output card's route line reads the shape the stream will run, not the
 * shape that was saved: an engine without the shape token streams widescreen,
 * and two cameras run widescreen and are always re-encoded. Only a single camera
 * running widescreen can send the camera's own stream untouched.
 */
import type {
	CapabilitiesMessage,
	CaptureStreamSource,
} from "@ceraui/rpc/schemas";
import { cleanup, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	config: {} as Record<string, unknown>,
	capabilities: undefined as unknown,
}));

vi.mock("$lib/rpc", () => ({
	rpc: { streaming: { setConfig: vi.fn() } },
	rpcClient: {},
}));
vi.mock("$lib/helpers/SystemHelper", () => ({
	startStreaming: vi.fn(),
	stopStreaming: vi.fn(),
}));
vi.mock("$lib/config", () => ({
	navElements: { network: { label: "Network" } },
}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getConfig: () => state.config,
	getIsStreaming: () => false,
	getDeviceStopProgress: () => false,
	getSensors: () => ({}),
	getLinkTelemetry: () => null,
	getAudioLevel: () => undefined,
	getDevices: () => [],
	getActiveInput: () => undefined,
	getConnectionState: () => "connected",
	getIsConnected: () => true,
	getCapabilities: () => state.capabilities,
	getConfigChange: () => undefined,
	getNetif: () => ({}),
	getRelays: () => undefined,
	getManagedIngestAccounts: () => [],
	getStatus: () => ({}),
	getPipelines: () => ({ pipelines: {} }),
	getSources: () => ({ hardware: "rk3588", sources: [UVC_H264] }),
}));
vi.mock("$lib/rpc/streaming-optimism.svelte", () => ({
	getStreamingOptimismState: () => "idle",
	getStreamingStopReason: () => undefined,
	getStreamingStartFailure: () => undefined,
	getStreamingAttemptGeneration: () => 1,
	getStopStuckBannerVisible: () => false,
	startStreamingOptimism: vi.fn(),
	stopStreamingOptimism: vi.fn(),
	reconcileStreamingOptimism: vi.fn(),
	revertStreamingOptimism: vi.fn(),
	revertStreamingOptimismFailure: vi.fn(),
	retryStopStreaming: vi.fn(),
}));
vi.mock("$main/live/IdleCockpit.svelte", async () => ({
	default: (await import("./fixtures/IdleCockpitRouteStub.svelte")).default,
}));
vi.mock("$main/live/LiveCockpit.svelte", async () => ({
	default: (await import("./fixtures/LiveCockpitStub.svelte")).default,
}));
vi.mock("$main/live/LiveHeader.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/live/CapabilityTierBanner.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/dialogs/ServerDialog.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/dialogs/AudioDialog.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/dialogs/EncoderDialog.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));

import LiveView from "../main/LiveView.svelte";

const UVC_H264: CaptureStreamSource = {
	id: "uvc-0",
	origin: "capture",
	pipelineId: "libuvch264",
	kind: "uvc_h264",
	displayName: "UVC H.264 Cam",
	devicePath: "/dev/video1",
	modes: [{ width: 1920, height: 1080, framerates: [30] }],
	supportsAudio: false,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	audioKind: "none",
	available: true,
};
const CAMERA_STREAM = ["video-passthrough", "video-passthrough-on"];
const PIP = { layout: "pip-top-right", secondary_input_id: "cam-2" };

function caps(features: readonly string[]): CapabilitiesMessage {
	return {
		platform: {
			supports_h265: true,
			hardware_accelerated: true,
			max_resolution: "2160p",
		},
		encoder: {
			codecs: ["H264", "H265"],
			bitrate_range: { min: 500, max: 50000, unit: "kbps" },
		},
		sources: [],
		features: [...features],
	} as unknown as CapabilitiesMessage;
}

afterEach(() => {
	cleanup();
});

describe("LiveView: the Output card's route line reads the shape that runs", () => {
	for (const [name, features, shape, composition, outcome] of [
		[
			"a saved vertical alone is re-encoded",
			["picture-shape", ...CAMERA_STREAM],
			"vertical",
			undefined,
			"sameFormatFixed",
		],
		[
			"beside two cameras a saved vertical is re-encoded",
			["picture-shape", ...CAMERA_STREAM],
			"vertical",
			PIP,
			"sameFormatFixed",
		],
		[
			"two cameras are re-encoded in widescreen too",
			["picture-shape", ...CAMERA_STREAM],
			"widescreen",
			PIP,
			"sameFormatFixed",
		],
		[
			"without the shape token a saved vertical runs widescreen and can go untouched",
			CAMERA_STREAM,
			"vertical",
			undefined,
			"willTryUntouched",
		],
		[
			"without the shape token two cameras are still re-encoded",
			CAMERA_STREAM,
			"vertical",
			PIP,
			"sameFormatFixed",
		],
	] as const) {
		it(name, () => {
			state.capabilities = caps(features);
			state.config = {
				relay_server: "fra",
				max_br: 6000,
				source: "uvc-0",
				pipeline: "libuvch264",
				video_codec: "h264",
				balancer: "fixed",
				video_passthrough: "on",
				picture_shape: shape,
				...(composition === undefined ? {} : { composition }),
			};
			const view = render(LiveView);

			expect(
				view.getByTestId("idle-cockpit").getAttribute("data-encoder-route"),
			).toBe(outcome);
		});
	}
});
