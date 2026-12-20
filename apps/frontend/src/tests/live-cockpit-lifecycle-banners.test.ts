// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

import { STALE_THRESHOLD_MS } from "$lib/stores/hud/constants";

import { en } from "./helpers/catalog";

vi.mock("$lib/components/custom/IngestStats.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/live/BitrateAdjuster.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/live/LiveSourceSwitch.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/live/LiveSummaryStrip.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/live/StreamControlButton.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/live/StreamTelemetryStrip.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));

import LiveCockpit from "../main/live/LiveCockpit.svelte";

// biome-ignore lint/suspicious/noExplicitAny: minimal props shim for a presentational cockpit render
function baseProps(overrides: Record<string, any>): any {
	return {
		liveSummary: { source: "HDMI", parts: [] },
		bitrate: "6.0",
		bitrateDraft: 6000,
		bitrateLabel: "6.0 Mbps",
		bitrateMin: 500,
		bitrateMax: 12000,
		sliderMin: 500,
		sliderMax: 12000,
		step: 100,
		onStep: () => {},
		onSliderChange: () => {},
		onSliderCommit: () => {},
		telemetry: null,
		isStreaming: true,
		optimismState: "streaming",
		onStop: () => {},
		...overrides,
	};
}

const capture = (id: string, lost = false) => ({
	id,
	origin: "capture" as const,
	kind: "hdmi" as const,
	displayName: id,
	lost,
	available: true,
	modes: [],
	audioKind: "none" as const,
});

const link = (stale: boolean) => ({
	conn_id: stale ? "1" : "2",
	iface: stale ? "eth0" : "wlan0",
	rtt_ms: 0,
	nak_count: 0,
	weight_percent: 100,
	stale,
});

afterEach(() => cleanup());

describe("LiveCockpit — active video source loss banner", () => {
	it("shows when the running source vanished from the list", async () => {
		const { getByTestId } = render(
			LiveCockpit,
			baseProps({
				config: { source: "cam0" },
				sources: { hardware: [], sources: [capture("cam1")] },
			}),
		);
		await tick();
		expect(getByTestId("active-source-lost-banner").textContent).toContain(
			en.live.source.lostStreamingTitle,
		);
	});

	it("shows when the running source is present but flagged lost", async () => {
		const { getByTestId } = render(
			LiveCockpit,
			baseProps({
				config: { source: "cam0" },
				sources: { hardware: [], sources: [capture("cam0", true)] },
			}),
		);
		await tick();
		expect(getByTestId("active-source-lost-banner")).toBeTruthy();
	});

	it("does NOT show when the running source is present and healthy", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({
				config: { source: "cam0" },
				sources: { hardware: [], sources: [capture("cam0")] },
			}),
		);
		await tick();
		expect(queryByTestId("active-source-lost-banner")).toBeNull();
	});

	it("does NOT show before the first sources snapshot arrives", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({
				config: { source: "cam0" },
				sources: { hardware: [], sources: [] },
			}),
		);
		await tick();
		expect(queryByTestId("active-source-lost-banner")).toBeNull();
	});

	it("does NOT show while idle (not streaming)", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({
				isStreaming: false,
				config: { source: "cam0" },
				sources: { hardware: [], sources: [capture("cam1")] },
			}),
		);
		await tick();
		expect(queryByTestId("active-source-lost-banner")).toBeNull();
	});

	it("prefers engine active_input over config.source for the running id", async () => {
		const { getByTestId } = render(
			LiveCockpit,
			baseProps({
				config: { source: "cam0" },
				activeEncode: { active_input: "cam9" },
				sources: { hardware: [], sources: [capture("cam0")] },
			}),
		);
		await tick();
		expect(getByTestId("active-source-lost-banner")).toBeTruthy();
	});
});

describe("LiveCockpit — active audio device loss banner", () => {
	it("shows the silence-failover banner when audioSourceLost is true", async () => {
		const { getByTestId } = render(
			LiveCockpit,
			baseProps({ audioSourceLost: true }),
		);
		await tick();
		expect(getByTestId("active-audio-lost-banner").textContent).toContain(
			en.live.source.audioLostStreamingTitle,
		);
	});

	it("does NOT show when audioSourceLost is false", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({ audioSourceLost: false }),
		);
		await tick();
		expect(queryByTestId("active-audio-lost-banner")).toBeNull();
	});

	it("does NOT show while idle even if audioSourceLost is true", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({ isStreaming: false, audioSourceLost: true }),
		);
		await tick();
		expect(queryByTestId("active-audio-lost-banner")).toBeNull();
	});
});

describe("LiveCockpit — all-links-down banner", () => {
	it("allows one bounded registration window for a newly started bond", async () => {
		vi.useFakeTimers();
		try {
			const { rerender, queryByTestId, getByTestId } = render(
				LiveCockpit,
				baseProps({ isStreaming: false, optimismState: "starting" }),
			);
			await rerender({
				isStreaming: true,
				optimismState: "idle",
				telemetry: { links: [link(false)], active_links: 0 },
			});
			expect(queryByTestId("all-links-down-banner")).toBeNull();

			vi.advanceTimersByTime(STALE_THRESHOLD_MS - 1);
			await rerender({ telemetry: { links: [link(false)], active_links: 0 } });
			expect(queryByTestId("all-links-down-banner")).toBeNull();

			vi.advanceTimersByTime(1);
			await tick();
			expect(getByTestId("all-links-down-banner").getAttribute("role")).toBe(
				"alert",
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("alarms immediately after a connected link drops and resets for the next Start", async () => {
		vi.useFakeTimers();
		try {
			const down = { links: [link(false)], active_links: 0 };
			const { rerender, queryByTestId, getByTestId } = render(
				LiveCockpit,
				baseProps({ isStreaming: false, optimismState: "starting" }),
			);
			await rerender({
				isStreaming: true,
				optimismState: "idle",
				telemetry: { ...down, active_links: 1 },
			});
			expect(queryByTestId("all-links-down-banner")).toBeNull();
			await rerender({ telemetry: down });
			expect(getByTestId("all-links-down-banner").getAttribute("role")).toBe(
				"alert",
			);
			await rerender({
				isStreaming: false,
				summaryMode: true,
				telemetry: null,
			});
			await rerender({ optimismState: "starting", summaryMode: false });
			await rerender({
				isStreaming: true,
				optimismState: "idle",
				telemetry: down,
			});
			expect(queryByTestId("all-links-down-banner")).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("reports observation loss, not a dead bond, when every link is stale", async () => {
		const { getByTestId, queryByTestId } = render(
			LiveCockpit,
			baseProps({
				telemetry: { links: [link(true), { ...link(false), stale: true }] },
			}),
		);
		await tick();
		expect(getByTestId("link-observation-lost-banner").textContent).toContain(
			en.live.glance.linkDown,
		);
		expect(queryByTestId("all-links-down-banner")).toBeNull();
	});

	it("reports a dead bond only with fresh sender connection evidence", async () => {
		const { getByTestId, queryByTestId } = render(
			LiveCockpit,
			baseProps({ telemetry: { links: [link(false)], active_links: 0 } }),
		);
		await tick();
		expect(getByTestId("all-links-down-banner").textContent).toContain(
			en.live.source.linksDownStreamingTitle,
		);
		expect(queryByTestId("link-observation-lost-banner")).toBeNull();
	});

	it("does NOT show when at least one link is active (partial drop)", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({
				telemetry: {
					links: [{ ...link(true), stale: false }, link(false)],
					active_links: 1,
				},
			}),
		);
		await tick();
		expect(queryByTestId("all-links-down-banner")).toBeNull();
	});

	it("does NOT show with no links reported", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({ telemetry: { links: [], active_links: 0 } }),
		);
		await tick();
		expect(queryByTestId("all-links-down-banner")).toBeNull();
	});

	it("does NOT show while idle", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({
				isStreaming: false,
				telemetry: { links: [link(false)], active_links: 0 },
			}),
		);
		await tick();
		expect(queryByTestId("all-links-down-banner")).toBeNull();
	});
});

describe("LiveCockpit — video-signal-lost banner", () => {
	// Wave H: unplugging HDMI mid-stream left the ENTIRE cockpit blank. The
	// onboard RK3588 HDMI-RX stays enumerated when its cable is pulled, so the
	// source is neither missing nor `lost` — every existing banner stayed silent
	// while the operator broadcast dead air.
	const stillPresent = {
		config: { source: "cam0" },
		sources: { hardware: [], sources: [capture("cam0")] },
	};

	it("shows when frames stopped on a source that is still connected", async () => {
		const { getByTestId } = render(
			LiveCockpit,
			baseProps({ ...stillPresent, videoSignalLost: true }),
		);
		await tick();
		expect(getByTestId("video-signal-lost-banner").textContent).toContain(
			en.live.source.signalLostStreamingTitle,
		);
	});

	it("is the ONLY banner that fires for that state — the regression itself", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({ ...stillPresent, videoSignalLost: true }),
		);
		await tick();
		expect(queryByTestId("video-signal-lost-banner")).toBeTruthy();
		expect(queryByTestId("active-source-lost-banner")).toBeNull();
		expect(queryByTestId("active-audio-lost-banner")).toBeNull();
		expect(queryByTestId("all-links-down-banner")).toBeNull();
	});

	it("does NOT blame the camera while the sender is dead", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({ ...stillPresent, videoSignalLost: true, streamDead: true }),
		);
		await tick();
		expect(queryByTestId("video-signal-lost-banner")).toBeNull();
	});

	it("does NOT show when frames are flowing", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({ ...stillPresent, videoSignalLost: false }),
		);
		await tick();
		expect(queryByTestId("video-signal-lost-banner")).toBeNull();
	});

	it("yields to the more specific source-lost banner instead of stacking two alerts", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({
				videoSignalLost: true,
				config: { source: "cam0" },
				sources: { hardware: [], sources: [capture("cam1")] },
			}),
		);
		await tick();
		expect(queryByTestId("active-source-lost-banner")).toBeTruthy();
		expect(queryByTestId("video-signal-lost-banner")).toBeNull();
	});

	it("does NOT show while idle", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({ ...stillPresent, isStreaming: false, videoSignalLost: true }),
		);
		await tick();
		expect(queryByTestId("video-signal-lost-banner")).toBeNull();
	});
});

describe("LiveCockpit — summary mode suppresses every lifecycle banner", () => {
	it("hides all four banners in summaryMode", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({
				summaryMode: true,
				audioSourceLost: true,
				videoSignalLost: true,
				config: { source: "cam0" },
				sources: { hardware: [], sources: [capture("cam1")] },
				telemetry: { links: [link(true)] },
			}),
		);
		await tick();
		expect(queryByTestId("active-source-lost-banner")).toBeNull();
		expect(queryByTestId("active-audio-lost-banner")).toBeNull();
		expect(queryByTestId("all-links-down-banner")).toBeNull();
		expect(queryByTestId("video-signal-lost-banner")).toBeNull();
	});
});
