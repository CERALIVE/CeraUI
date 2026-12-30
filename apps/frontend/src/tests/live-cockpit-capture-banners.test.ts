// @vitest-environment jsdom
import type { ActiveEncode } from "@ceraui/rpc/schemas";
import { cleanup, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

import { deriveActiveSummary } from "$lib/streaming/sourceSummary";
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

const staleLink = (conn_id: string) => ({
	conn_id,
	iface: `eth${conn_id}`,
	rtt_ms: 0,
	nak_count: 0,
	weight_percent: 100,
	stale: true,
});

const captureBlock = (overrides: Record<string, unknown> = {}) => ({
	state: "normal",
	live_inputs: ["cam0"],
	degraded_inputs: [],
	failover_rate_policy: "retime",
	...overrides,
});

function activeEncode(
	activeInput: string,
	capture: Record<string, unknown>,
	switchTargets: Record<string, unknown>[] = [
		{ input_id: "cam0", kind: "capture" },
		{ input_id: "cam1", kind: "capture" },
	],
) {
	return {
		active_input: activeInput,
		codec: "h265",
		resolution: "1920x1080",
		framerate: 30,
		switch_targets: switchTargets,
		capture,
	};
}

const twoCameras = {
	config: { source: "cam0" },
	sources: { hardware: [], sources: [capture("cam0"), capture("cam1")] },
};

const CAPTURE_BANNERS = [
	"capture-standby-banner",
	"composition-suspended-banner",
	"passthrough-suspended-banner",
	"rate-adapted-banner",
] as const;

afterEach(() => cleanup());

describe("LiveCockpit — capture standby band", () => {
	it("shows the standby band when the engine reports capture.state standby", async () => {
		const { getByTestId } = render(
			LiveCockpit,
			baseProps({
				...twoCameras,
				sources: {
					hardware: [],
					sources: [capture("cam0", true), capture("cam1", true)],
				},
				activeEncode: activeEncode(
					"standby",
					captureBlock({ state: "standby" }),
					[],
				),
			}),
		);
		await tick();
		const band = getByTestId("capture-standby-banner");
		expect(band.getAttribute("role")).toBe("status");
		expect(band.textContent).toContain(en.live.capture.standbyTitle);
		expect(band.textContent).toContain(en.live.capture.standbyBody);
	});

	it("names the stopped network video and the restart, never a camera return, while cameras are attached", async () => {
		for (const config of [
			{ source: "rtmp" },
			{ source: "srt" },
			{ pipeline: "srt" },
		]) {
			const { getByTestId, unmount } = render(
				LiveCockpit,
				baseProps({
					...twoCameras,
					config,
					activeEncode: activeEncode(
						"standby",
						captureBlock({ state: "standby", live_inputs: [] }),
						[],
					),
				}),
			);
			await tick();
			const band = getByTestId("capture-standby-banner");
			expect(band.textContent).toContain(
				en.live.source.signalLostStreamingTitle,
			);
			expect(band.textContent).toContain(en.notifications.networkInputStandby);
			expect(band.textContent).not.toContain(en.live.capture.standbyTitle);
			expect(band.textContent).not.toContain(en.live.capture.standbyBody);
			unmount();
		}
	});

	it("says the picture returns by itself when the engine does, and asks for a restart when it does not", async () => {
		for (const [network_auto_resume, shown, hidden] of [
			[
				true,
				en.notifications.networkInputReturns,
				en.notifications.networkInputStandby,
			],
			[
				false,
				en.notifications.networkInputStandby,
				en.notifications.networkInputReturns,
			],
		] as const) {
			const { getByTestId, unmount } = render(
				LiveCockpit,
				baseProps({
					...twoCameras,
					activeEncode: activeEncode(
						"standby",
						captureBlock({
							state: "standby",
							live_inputs: [],
							network_auto_resume,
						}),
						[],
					),
				}),
			);
			await tick();
			const band = getByTestId("capture-standby-banner");
			expect(band.textContent).toContain(
				en.live.source.signalLostStreamingTitle,
			);
			expect(band.textContent).toContain(shown);
			expect(band.textContent).not.toContain(hidden);
			unmount();
		}
	});

	it("HIDES the source-lost and video-signal-lost bands while on standby — one outage, one sentence", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({
				...twoCameras,
				videoSignalLost: true,
				sources: {
					hardware: [],
					sources: [capture("cam0", true), capture("cam1", true)],
				},
				activeEncode: activeEncode(
					"standby",
					captureBlock({ state: "standby" }),
					[],
				),
			}),
		);
		await tick();
		expect(queryByTestId("capture-standby-banner")).toBeTruthy();
		expect(queryByTestId("active-source-lost-banner")).toBeNull();
		expect(queryByTestId("video-signal-lost-banner")).toBeNull();
	});

	it("keeps the all-links-down band INDEPENDENT of standby — a dead bond is a different fact", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({
				...twoCameras,
				telemetry: {
					links: ["1", "2"].map((id) => ({ ...staleLink(id), stale: false })),
					active_links: 0,
				},
				activeEncode: activeEncode(
					"standby",
					captureBlock({ state: "standby" }),
					[],
				),
			}),
		);
		await tick();
		expect(queryByTestId("capture-standby-banner")).toBeTruthy();
		expect(queryByTestId("all-links-down-banner")).toBeTruthy();
	});

	it("does NOT show on a normal session, and renders nothing for an unknown state", async () => {
		for (const state of ["normal", "degraded", "not_a_state"]) {
			const { queryByTestId, unmount } = render(
				LiveCockpit,
				baseProps({
					...twoCameras,
					activeEncode: activeEncode("cam0", captureBlock({ state })),
				}),
			);
			await tick();
			for (const banner of CAPTURE_BANNERS) {
				expect(queryByTestId(banner)).toBeNull();
			}
			unmount();
		}
	});

	it("does NOT show in summaryMode or while idle", async () => {
		const standby = activeEncode(
			"standby",
			captureBlock({ state: "standby" }),
			[],
		);
		for (const overrides of [{ summaryMode: true }, { isStreaming: false }]) {
			const { queryByTestId, unmount } = render(
				LiveCockpit,
				baseProps({ ...twoCameras, activeEncode: standby, ...overrides }),
			);
			await tick();
			expect(queryByTestId("capture-standby-banner")).toBeNull();
			unmount();
		}
	});
});

describe("LiveCockpit — suspension bands", () => {
	it("shows the composition-suspended band for composition_primary_absent", async () => {
		const { getByTestId, queryByTestId } = render(
			LiveCockpit,
			baseProps({
				...twoCameras,
				activeEncode: activeEncode(
					"cam1",
					captureBlock({
						state: "degraded",
						suspension: {
							kind: "composition_primary_absent",
							since_ms: 1,
							resume_attempts: 0,
						},
					}),
				),
			}),
		);
		await tick();
		const band = getByTestId("composition-suspended-banner");
		expect(band.getAttribute("role")).toBe("status");
		expect(band.textContent).toContain(
			en.live.capture.compositionSuspendedTitle,
		);
		expect(band.textContent).toContain(
			en.live.capture.compositionSuspendedBody,
		);
		expect(queryByTestId("capture-standby-banner")).toBeNull();
		expect(queryByTestId("active-source-lost-banner")).toBeNull();
	});

	it("shows the passthrough-suspended band for passthrough_source_absent", async () => {
		const { getByTestId } = render(
			LiveCockpit,
			baseProps({
				...twoCameras,
				activeEncode: activeEncode(
					"cam1",
					captureBlock({
						state: "degraded",
						suspension: {
							kind: "passthrough_source_absent",
							since_ms: 1,
							resume_attempts: 0,
						},
					}),
				),
			}),
		);
		await tick();
		const band = getByTestId("passthrough-suspended-banner");
		expect(band.textContent).toContain(
			en.live.capture.passthroughSuspendedTitle,
		);
		expect(band.textContent).toContain(
			en.live.capture.passthroughSuspendedBody,
		);
	});

	it("shows the standby band alone while a layout, passthrough or rate waits on black", async () => {
		for (const kind of [
			"composition_primary_absent",
			"passthrough_source_absent",
			"rate_adapted",
		]) {
			const { queryByTestId, unmount } = render(
				LiveCockpit,
				baseProps({
					...twoCameras,
					activeEncode: activeEncode(
						"standby",
						captureBlock({
							state: "standby",
							live_inputs: [],
							degraded_inputs: [{ input_id: "cam0" }],
							suspension: { kind, since_ms: 1, resume_attempts: 0 },
						}),
						[],
					),
				}),
			);
			await tick();
			expect(
				CAPTURE_BANNERS.filter((banner) => queryByTestId(banner) !== null),
			).toEqual(["capture-standby-banner"]);
			unmount();
		}
	});

	it("names no backup once the picked camera is on air again, before passthrough resumes", async () => {
		// It can be back under another number, and an empty HDMI input keeps the state degraded.
		for (const config of [
			{ source: "cam0" },
			{ source: "cam0-before-replug" },
			{ source: "hdmi", selected_video_input: "cam0" },
		]) {
			for (const state of ["normal", "degraded"]) {
				const { queryByTestId, unmount } = render(
					LiveCockpit,
					baseProps({
						config,
						sources: {
							hardware: [],
							sources: [
								{ ...capture("cam0"), previousIds: ["cam0-before-replug"] },
								capture("cam1"),
							],
						},
						activeEncode: activeEncode(
							"cam0",
							captureBlock({
								state,
								suspension: {
									kind: "passthrough_source_absent",
									since_ms: 1,
									resume_attempts: 0,
								},
							}),
						),
					}),
				);
				await tick();
				for (const banner of CAPTURE_BANNERS) {
					expect(queryByTestId(banner)).toBeNull();
				}
				unmount();
			}
		}
	});

	it.each([
		["has no rows yet", { source: "cam0" }, [], []],
		[
			"lacks the camera, which was chosen as an input",
			{ source: "hdmi", selected_video_input: "cam0" },
			[capture("cam1")],
			[],
		],
		// Its number has changed, and nothing says which camera that is.
		[
			"cannot tell which camera is on air",
			{ source: "cam9" },
			[capture("cam1")],
			["passthrough-suspended-banner"],
		],
	])(
		"decides without a name for the camera on air when the list %s",
		async (_, config, listed, bands) => {
			const props = (sources: unknown[]) =>
				baseProps({
					config,
					sources: { hardware: [], sources },
					activeEncode: activeEncode(
						"cam0",
						captureBlock({
							suspension: {
								kind: "passthrough_source_absent",
								since_ms: 1,
								resume_attempts: 0,
							},
						}),
					),
				});
			const { queryByTestId, rerender } = render(LiveCockpit, props(listed));
			await tick();
			const shown = () =>
				CAPTURE_BANNERS.filter((banner) => queryByTestId(banner) !== null);
			expect(shown()).toEqual(bands);
			const replugged = { ...capture("cam0"), previousIds: ["cam9"] };
			await rerender(props([replugged, capture("cam1")]));
			expect(shown()).toEqual([]);
		},
	);

	// The camera on air sends 720p30. The engine keeps a smaller or a differently shaped
	// picture as it is, so what viewers get can have another size.
	it.each([
		[
			"a smaller vertical picture",
			{ resolution: "480x852", tier: "480p", picture_shape: "vertical" },
			"480p vertical 30fps",
		],
		[
			"a picture in the shape of the feed",
			{ resolution: "960x720", tier: "720p", picture_shape: "match-feed" },
			"960x720 30fps",
		],
		["the camera's own size", { resolution: "1280x720" }, "720p 30fps"],
		[
			"another frame rate",
			{ resolution: "1280x720", framerate: 25 },
			"720p 25fps",
		],
	])("names the real output on the band: %s", async (_, output, mode) => {
		const encode = {
			...activeEncode(
				"cam1",
				captureBlock({
					state: "degraded",
					suspension: {
						kind: "rate_adapted",
						since_ms: 1,
						resume_attempts: 0,
					},
					active_source: {
						input_id: "cam1",
						width: 1280,
						height: 720,
						framerate: 30,
						retimed: false,
						rescaled: false,
					},
				}),
			),
			...output,
		};
		const { getByTestId } = render(
			LiveCockpit,
			baseProps({
				...twoCameras,
				activeEncode: encode,
				liveSummary: deriveActiveSummary(
					undefined,
					encode as ActiveEncode,
					undefined,
				),
			}),
		);
		await tick();
		const band = getByTestId("rate-adapted-banner");
		expect(band.textContent).toContain(en.live.capture.rateAdaptedTitle);
		expect(band.textContent).toContain(
			en.live.capture.rateAdaptedBody.replace("{mode}", mode),
		);
		expect(band.getAttribute("data-mode")).toBe(mode);
	});

	it("names no size on the rate-adapted band while the real output is unknown", async () => {
		const { getByTestId } = render(
			LiveCockpit,
			baseProps({
				...twoCameras,
				activeEncode: activeEncode(
					"cam1",
					captureBlock({
						state: "degraded",
						suspension: {
							kind: "rate_adapted",
							since_ms: 1,
							resume_attempts: 0,
						},
					}),
				),
			}),
		);
		await tick();
		const band = getByTestId("rate-adapted-banner");
		expect(band.textContent).toContain(
			en.live.capture.rateAdaptedBodyUnknownMode,
		);
		expect(band.textContent).not.toContain("{mode}");
	});

	it("renders NO suspension band for a kind this build does not know", async () => {
		const { queryByTestId } = render(
			LiveCockpit,
			baseProps({
				...twoCameras,
				activeEncode: activeEncode(
					"cam1",
					captureBlock({
						state: "degraded",
						suspension: {
							kind: "gravity_reversed",
							since_ms: 1,
							resume_attempts: 0,
						},
					}),
				),
			}),
		);
		await tick();
		for (const banner of CAPTURE_BANNERS) {
			expect(queryByTestId(banner)).toBeNull();
		}
	});

	it("uses the calm warning register, never the destructive one", async () => {
		const { getByTestId } = render(
			LiveCockpit,
			baseProps({
				...twoCameras,
				activeEncode: activeEncode(
					"cam1",
					captureBlock({
						state: "degraded",
						suspension: {
							kind: "composition_primary_absent",
							since_ms: 1,
							resume_attempts: 0,
						},
					}),
				),
			}),
		);
		await tick();
		const band = getByTestId("composition-suspended-banner");
		expect(band.className).toContain("status-warning");
		expect(band.className).not.toContain("destructive");
	});
});

describe("LiveCockpit — operator copy never leaks engine tokens", () => {
	it("shows no wire enum token or input id on any capture band", async () => {
		for (const [activeInput, state, banner] of [
			["standby", "standby", "capture-standby-banner"],
			["/dev/video7", "degraded", "rate-adapted-banner"],
		] as const) {
			const { getByTestId, unmount } = render(
				LiveCockpit,
				baseProps({
					...twoCameras,
					activeEncode: activeEncode(
						activeInput,
						captureBlock({
							state,
							suspension: {
								kind: "rate_adapted",
								since_ms: 1,
								resume_attempts: 0,
							},
							active_source: {
								input_id: "/dev/video7",
								width: 1920,
								height: 1080,
								framerate: 30,
								retimed: true,
								rescaled: false,
							},
						}),
						[],
					),
				}),
			);
			await tick();
			const text = getByTestId(banner).textContent;
			for (const token of [
				"rate_adapted",
				"standby_since",
				"/dev/video7",
				"retime",
			]) {
				expect(text).not.toContain(token);
			}
			unmount();
		}
	});
});
