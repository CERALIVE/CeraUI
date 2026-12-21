// @vitest-environment jsdom
/**
 * A live Vertical Apply is judged by the device before anything moves, so the
 * bitrate edited beside it waits for that verdict: it goes out only once the
 * change is accepted, live when the change reached the stream and saved when
 * it went in for the next start. A refused or reverted Apply sends nothing
 * that could move the bitrate, so the stream and the saved value stay as they
 * were.
 */
import type {
	BitrateOutput,
	StreamingSetConfigOutput,
} from "@ceraui/rpc/schemas";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({
	success: vi.fn(),
	warning: vi.fn(),
	error: vi.fn(),
	info: vi.fn(),
	dismiss: vi.fn(),
}));
const setConfig = vi.hoisted(() =>
	vi.fn<
		(input: Record<string, unknown>) => Promise<StreamingSetConfigOutput>
	>(),
);
const setBitrate = vi.hoisted(() =>
	vi.fn<(input: { max_br: number }) => Promise<BitrateOutput>>(),
);

vi.mock("svelte-sonner", () => ({ toast }));
vi.mock("$lib/rpc", () => ({
	rpc: { streaming: { setConfig, setBitrate } },
	rpcClient: {},
}));
vi.mock("$lib/helpers/SystemHelper", () => ({
	startStreaming: vi.fn(),
	stopStreaming: vi.fn(),
}));
vi.mock("$lib/streaming/sources-view-model", () => ({
	pipelinesFromSources: () => ({ hdmi: {} }),
}));
vi.mock("$lib/config", () => ({
	navElements: { network: { label: "Network" } },
}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getConfig: () => ({ relay_server: "fra", max_br: 6000, pipeline: "hdmi" }),
	getIsStreaming: () => false,
	getDeviceStopProgress: () => false,
	getSensors: () => ({}),
	getLinkTelemetry: () => null,
	getAudioLevel: () => undefined,
	getDevices: () => [],
	getActiveInput: () => undefined,
	getConnectionState: () => "connected",
	getIsConnected: () => true,
	getCapabilities: () => undefined,
	getConfigChange: () => undefined,
	getNetif: () => ({}),
	getRelays: () => undefined,
	getManagedIngestAccounts: () => [],
	getStatus: () => ({}),
	getPipelines: () => ({ pipelines: {} }),
	getSources: () => undefined,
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
	default: (await import("./fixtures/IdleCockpitEncoderStub.svelte")).default,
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
	default: (await import("./fixtures/EncoderDialogShapeApplyStub.svelte"))
		.default,
}));

import LiveView from "../main/LiveView.svelte";

afterEach(() => {
	cleanup();
	setConfig.mockReset();
	setBitrate.mockReset();
	for (const fn of Object.values(toast)) fn.mockReset();
});

async function saveWith(verdict: StreamingSetConfigOutput): Promise<void> {
	setConfig
		.mockResolvedValueOnce(verdict)
		.mockResolvedValue({ success: true, applied: { max_br: 5500 } });
	setBitrate.mockResolvedValue({ success: true, applied: 5500 });
	const view = render(LiveView);
	await fireEvent.click(view.getByTestId("open-encoder"));
	await fireEvent.click(await view.findByTestId("encoder-save"));
}

function requestsMovingTheBitrate(): unknown[] {
	return [
		...setConfig.mock.calls
			.map(([input]) => input)
			.filter((input) => "max_br" in input),
		...setBitrate.mock.calls.map(([input]) => input),
	];
}

describe("LiveView: a live Vertical Apply holds its bitrate for the verdict", () => {
	it("a refused Apply sends nothing that could move the bitrate", async () => {
		await saveWith({
			success: false,
			error: "picture_shape_unsupported",
			applied: {},
		});

		await expect.poll(() => toast.error.mock.calls.length).toBe(1);
		expect(setConfig.mock.calls[0]?.[0]).toMatchObject({
			picture_shape: "vertical",
			apply_now: true,
		});
		expect(requestsMovingTheBitrate()).toEqual([]);
	});

	it("a reverted Apply sends nothing that could move the bitrate", async () => {
		await saveWith({
			success: true,
			applied: {},
			configChange: {
				result: "reverted",
				attemptId: "a1",
				reason: "change_rejected",
			},
		});

		await expect.poll(() => toast.warning.mock.calls.length).toBe(1);
		expect(requestsMovingTheBitrate()).toEqual([]);
	});

	it("an applied change sends the bitrate live after the verdict", async () => {
		await saveWith({
			success: true,
			applied: { picture_shape: "vertical" },
			configChange: { result: "applied", attemptId: "a1" },
		});

		await expect.poll(() => setBitrate.mock.calls.length).toBe(1);
		expect(setBitrate.mock.calls[0]?.[0]).toEqual({ max_br: 5500 });
		expect(setConfig).toHaveBeenCalledTimes(1);
		expect(setConfig.mock.calls[0]?.[0]).not.toHaveProperty("max_br");
		expect(setConfig.mock.invocationCallOrder[0]).toBeLessThan(
			setBitrate.mock.invocationCallOrder[0] ?? 0,
		);
	});

	it("a change saved for the next start saves the bitrate with it", async () => {
		await saveWith({
			success: true,
			applied: { picture_shape: "vertical" },
		});

		await expect.poll(() => setConfig.mock.calls.length).toBe(2);
		expect(setConfig.mock.calls[0]?.[0]).not.toHaveProperty("max_br");
		expect(setConfig.mock.calls[1]?.[0]).toEqual({ max_br: 5500 });
		expect(setBitrate).not.toHaveBeenCalled();
	});
});
