// @vitest-environment jsdom
/**
 * SourceSection — Landscape or Portrait for the selected USB camera.
 *
 * The control sits beside the capture-format picker and follows the same rules:
 * shown only when the engine advertises `source-orientation` and the camera's
 * governing format offers both orientations, saved at once, locked while
 * streaming. A saved Portrait disables a format without portrait modes, with the
 * reason tied to it; it never disables a resolution or frame rate.
 */
import type {
	CapabilitiesMessage,
	CaptureStreamSource,
	DeviceMode,
	NetworkStreamSource,
	SourcesMessage,
	StreamSource,
} from "@ceraui/rpc/schemas";
import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

import { en } from "../../../tests/helpers/catalog";

vi.mock("$lib/helpers/NetworkHelper", () => ({
	generateDeviceAccessQr: vi.fn(
		async (url: string) => `data:image/png;qr(${url})`,
	),
}));

const toastError = vi.hoisted(() => vi.fn());
vi.mock("svelte-sonner", () => ({
	toast: { success: vi.fn(), error: toastError },
}));

const setConfig = vi.hoisted(() =>
	vi.fn(async () => ({ success: true, applied: {} }) as unknown),
);
vi.mock("$lib/rpc", () => ({
	rpc: { streaming: { setConfig } },
	rpcClient: {},
}));

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getAudioLevel: () => undefined,
	getConfig: () => undefined,
}));

import {
	destroyFieldSyncState,
	getFieldState,
} from "$lib/rpc/field-sync-state.svelte";
import SourceSection from "./SourceSection.svelte";

const H264 = "video/x-h264";
const MJPEG = "image/jpeg";

const ladder = (
	mediaType: string,
	...modes: [number, number][]
): DeviceMode[] =>
	modes.map(([width, height]) => ({
		width,
		height,
		framerates: [30],
		media_type: mediaType,
	}));

function camera(
	id: string,
	h264: DeviceMode[],
	mjpeg: DeviceMode[],
	selectedInputMode: "uvc_h264" | "mjpeg" = "uvc_h264",
): CaptureStreamSource {
	return {
		origin: "capture",
		id,
		pipelineId: selectedInputMode === "mjpeg" ? "usb_mjpeg" : "libuvch264",
		kind: "uvc_h264",
		displayName: `DJI Osmo Pocket 3 (${id})`,
		devicePath: `/dev/${id}`,
		modes: [...h264, ...mjpeg],
		inputModes: [
			{
				inputMode: "uvc_h264",
				mediaType: H264,
				pipelineId: "libuvch264",
				modes: h264,
			},
			{
				inputMode: "mjpeg",
				mediaType: MJPEG,
				pipelineId: "usb_mjpeg",
				modes: mjpeg,
			},
		],
		selectedInputMode,
		supportsAudio: true,
		supportsResolutionOverride: true,
		supportsFramerateOverride: true,
		audioKind: "selectable",
		available: true,
	};
}

const POCKET3 = camera(
	"pocket3",
	ladder(H264, [3840, 2160], [1920, 1080], [1080, 1920]),
	ladder(MJPEG, [1920, 1080], [1280, 720]),
);
const HDMI: CaptureStreamSource = {
	...camera("hdmi-rx", ladder("video/x-raw", [1920, 1080], [1080, 1920]), []),
	kind: "hdmi",
	pipelineId: "hdmi",
	inputModes: undefined,
	selectedInputMode: undefined,
};
const RTMP: NetworkStreamSource = {
	origin: "network",
	id: "rtmp",
	pipelineId: "rtmp",
	labelKey: "settings.sources.rtmp",
	requiresGateway: "rtmp",
	url: "rtmp://192.168.1.100:1935/publish/live",
	modes: [],
	supportsAudio: true,
	supportsResolutionOverride: false,
	supportsFramerateOverride: false,
	audioKind: "embedded",
	available: true,
} as NetworkStreamSource;

function caps(features?: string[]): CapabilitiesMessage {
	return {
		platform: {
			supports_h265: true,
			hardware_accelerated: true,
			max_resolution: "2160p",
		},
		encoder: {
			codecs: ["h264"],
			bitrate_range: { min: 500, max: 50000, unit: "kbps" },
		},
		sources: [],
		...(features === undefined ? {} : { features }),
	} as CapabilitiesMessage;
}
const CAPABLE = caps(["picture-shape", "source-orientation"]);

const sourcesMsg = (list: StreamSource[]): SourcesMessage => ({
	hardware: "rk3588",
	sources: list,
});

function mount(props: Record<string, unknown>) {
	return render(SourceSection, { props: { capabilities: CAPABLE, ...props } });
}

const q = (container: HTMLElement, testid: string) =>
	container.querySelector<HTMLElement>(`[data-testid="${testid}"]`);

afterEach(() => {
	setConfig.mockClear();
	toastError.mockClear();
	destroyFieldSyncState();
	document.body.innerHTML = "";
});

describe("SourceSection — camera orientation", () => {
	it("is a named choice on the selected camera; nothing is checked until one is saved", () => {
		const { container } = mount({
			sources: sourcesMsg([POCKET3]),
			config: { source: POCKET3.id },
		});
		const group = q(container, "source-orientation-pocket3")?.querySelector(
			'[role="radiogroup"]',
		);
		expect(group?.getAttribute("aria-label")).toBe(
			en.live.source.orientation.label,
		);
		const landscape = q(container, "source-orientation-pocket3-landscape");
		const portrait = q(container, "source-orientation-pocket3-portrait");
		expect(landscape?.getAttribute("role")).toBe("radio");
		expect(landscape?.textContent?.trim()).toBe(
			en.live.source.orientation.landscape,
		);
		expect(portrait?.textContent?.trim()).toBe(
			en.live.source.orientation.portrait,
		);
		expect([
			landscape?.getAttribute("aria-checked"),
			portrait?.getAttribute("aria-checked"),
		]).toEqual(["false", "false"]);
	});

	it("its one-line tooltip says it is how the camera captures", async () => {
		const { container } = mount({
			sources: sourcesMsg([POCKET3]),
			config: { source: POCKET3.id },
		});
		await fireEvent.click(
			q(container, "source-orientation-info-pocket3") as HTMLElement,
		);
		await waitFor(() =>
			expect(document.body.textContent).toContain(
				en.live.source.orientation.hint,
			),
		);
	});

	it("checks the saved choice", () => {
		const { container } = mount({
			sources: sourcesMsg([POCKET3]),
			config: { source: POCKET3.id, source_orientation: "portrait" },
		});
		expect(
			q(container, "source-orientation-pocket3-portrait")?.getAttribute(
				"aria-checked",
			),
		).toBe("true");
	});

	it("renders nothing without the engine's token, even with a saved choice", () => {
		for (const capabilities of [caps(), caps(["picture-shape"]), undefined]) {
			const { container, unmount } = mount({
				capabilities,
				sources: sourcesMsg([POCKET3]),
				config: { source: POCKET3.id, source_orientation: "portrait" },
			});
			expect(q(container, "source-orientation-pocket3")).toBeNull();
			unmount();
		}
	});

	it("renders nothing where the governing format has one orientation, on HDMI, RTMP, or another row", () => {
		const split = camera(
			"split",
			ladder(H264, [1920, 1080]),
			ladder(MJPEG, [1080, 1920]),
		);
		const cases: Array<[StreamSource[], Record<string, unknown>, string]> = [
			[[split], { source: "split" }, "split"],
			[[split], { source: "split", input_mode: "mjpeg" }, "split"],
			[
				[{ ...POCKET3, selectedInputMode: "mjpeg" }],
				{ source: POCKET3.id },
				"pocket3",
			],
			[[HDMI], { source: HDMI.id }, "hdmi-rx"],
			[[RTMP], { source: "rtmp" }, "rtmp"],
			[
				[POCKET3, camera("other", POCKET3.inputModes?.[0]?.modes ?? [], [])],
				{ source: POCKET3.id },
				"other",
			],
		];
		for (const [list, config, id] of cases) {
			const { container, unmount } = mount({
				sources: sourcesMsg(list),
				config,
			});
			expect(q(container, `source-orientation-${id}`)).toBeNull();
			unmount();
		}
	});

	it("a square mode counts as landscape, so square plus portrait offers both", () => {
		const square = camera(
			"square",
			ladder(H264, [1080, 1080], [1080, 1920]),
			ladder(MJPEG, [1280, 720]),
		);
		const { container } = mount({
			sources: sourcesMsg([square]),
			config: { source: "square" },
		});
		expect(q(container, "source-orientation-square")).not.toBeNull();
	});

	it("picking Portrait saves it at once through the field-sync lock", async () => {
		setConfig.mockImplementationOnce(
			async () =>
				({
					success: true,
					applied: { source_orientation: "portrait" },
				}) as unknown,
		);
		const { container } = mount({
			sources: sourcesMsg([POCKET3]),
			config: { source: POCKET3.id },
		});

		await fireEvent.click(
			q(container, "source-orientation-pocket3-portrait") as HTMLElement,
		);

		await waitFor(() =>
			expect(setConfig).toHaveBeenCalledWith({
				source_orientation: "portrait",
			}),
		);
		await waitFor(() =>
			expect(getFieldState("source_orientation")).toBe("applied"),
		);
	});

	it("is locked while streaming, like the format", async () => {
		const { container } = mount({
			sources: sourcesMsg([POCKET3]),
			config: { source: POCKET3.id, source_orientation: "landscape" },
			isStreaming: true,
		});
		const portrait = q(
			container,
			"source-orientation-pocket3-portrait",
		) as HTMLButtonElement;
		expect(portrait.disabled).toBe(true);
		await fireEvent.click(portrait);
		expect(setConfig).not.toHaveBeenCalled();
	});

	for (const [error, copy] of [
		["source_orientation_streaming", "lockedWhileStreaming"],
		["source_orientation_unavailable", "unavailable"],
	] as const) {
		it(`a refused save (${error}) says why and releases the lock as failed`, async () => {
			setConfig.mockImplementationOnce(
				async () => ({ success: false, error }) as unknown,
			);
			const { container } = mount({
				sources: sourcesMsg([POCKET3]),
				config: { source: POCKET3.id },
			});

			await fireEvent.click(
				q(container, "source-orientation-pocket3-portrait") as HTMLElement,
			);

			await waitFor(() =>
				expect(toastError).toHaveBeenCalledWith(
					en.live.source.orientation[copy],
				),
			);
			await waitFor(() =>
				expect(getFieldState("source_orientation")).toBe("failed"),
			);
		});
	}

	for (const [outcome, reply, toasts] of [
		["refused", { success: false, error: "source_orientation_unavailable" }, 1],
		[
			"successful",
			{ success: true, applied: { source_orientation: "portrait" } },
			0,
		],
	] as const) {
		it(`an older ${outcome} save cannot settle a newer pick`, async () => {
			const older = Promise.withResolvers<unknown>();
			const newer = Promise.withResolvers<unknown>();
			setConfig
				.mockReturnValueOnce(older.promise)
				.mockReturnValueOnce(newer.promise);
			const { container, rerender } = mount({
				sources: sourcesMsg([POCKET3]),
				config: { source: POCKET3.id },
			});
			const landscape = q(
				container,
				"source-orientation-pocket3-landscape",
			) as HTMLElement;
			await fireEvent.click(
				q(container, "source-orientation-pocket3-portrait") as HTMLElement,
			);
			await fireEvent.click(landscape);

			older.resolve(reply);
			await older.promise;
			await tick();
			expect(toastError).toHaveBeenCalledTimes(toasts);
			expect(getFieldState("source_orientation")).toBe("applying");
			expect(landscape.getAttribute("aria-checked")).toBe("true");

			await rerender({
				config: { source: POCKET3.id, source_orientation: "landscape" },
			});
			newer.resolve({
				success: true,
				applied: { source_orientation: "landscape" },
			});
			await waitFor(() =>
				expect(getFieldState("source_orientation")).toBe("applied"),
			);
			expect(landscape.getAttribute("aria-checked")).toBe("true");
		});
	}

	it("a pick still being saved never shows on another camera", async () => {
		const save = Promise.withResolvers<unknown>();
		setConfig.mockReturnValueOnce(save.promise);
		const other: CaptureStreamSource = { ...POCKET3, id: "other" };
		const { container, rerender } = mount({
			sources: sourcesMsg([POCKET3, other]),
			config: { source: POCKET3.id },
		});
		await fireEvent.click(
			q(container, "source-orientation-pocket3-portrait") as HTMLElement,
		);
		await rerender({ config: { source: other.id } });
		expect(
			q(container, "source-orientation-other-portrait")?.getAttribute(
				"aria-checked",
			),
		).toBe("false");
		save.resolve({
			success: true,
			applied: { source_orientation: "portrait" },
		});
		await waitFor(() =>
			expect(getFieldState("source_orientation")).toBe("applied"),
		);
	});

	it("with Portrait saved, a format without portrait modes is disabled with its reason; resolutions are untouched", () => {
		const { container } = mount({
			sources: sourcesMsg([POCKET3]),
			config: { source: POCKET3.id, source_orientation: "portrait" },
		});
		const mjpeg = q(
			container,
			"source-mode-pocket3-mjpeg",
		) as HTMLButtonElement;
		const h264 = q(
			container,
			"source-mode-pocket3-uvc_h264",
		) as HTMLButtonElement;
		expect(mjpeg.disabled).toBe(true);
		expect(h264.disabled).toBe(false);
		const reason = container.querySelector(
			`#${mjpeg.getAttribute("aria-describedby")}`,
		);
		expect(reason?.textContent?.trim()).toBe(
			en.live.source.orientation.formatNoPortrait,
		);
	});

	it("without the token a saved Portrait never disables a format", () => {
		const { container } = mount({
			capabilities: caps(["picture-shape"]),
			sources: sourcesMsg([POCKET3]),
			config: { source: POCKET3.id, source_orientation: "portrait" },
		});
		expect(
			(q(container, "source-mode-pocket3-mjpeg") as HTMLButtonElement).disabled,
		).toBe(false);
	});
});
