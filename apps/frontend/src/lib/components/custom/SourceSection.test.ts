// @vitest-environment jsdom
import { setLocale } from "@ceraui/i18n/svelte";
import type {
	AudioSource,
	CapabilitiesMessage,
	CaptureStreamSource,
	CoarseStreamSource,
	NetworkStreamSource,
	SourcesMessage,
	StreamSource,
	VirtualStreamSource,
} from "@ceraui/rpc/schemas";
import { AUDIO_SOURCE_AUTO } from "@ceraui/rpc/schemas";
import { Video } from "@lucide/svelte";
import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

// QR generation is stubbed so the unit never touches the real `qrcode` canvas
// path; it returns a deterministic data URL the render can assert against.
vi.mock("$lib/helpers/NetworkHelper", () => ({
	generateDeviceAccessQr: vi.fn(
		async (url: string) => `data:image/png;qr(${url})`,
	),
}));

const toastSuccess = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
vi.mock("svelte-sonner", () => ({
	toast: { success: toastSuccess, error: toastError },
}));

// SourceSection now owns the source-selection write: mock the RPC client so the
// setConfig({source}) dispatch is observable. The per-field-sync store is NOT
// mocked — the `source` lock is asserted against the real machine.
const setConfig = vi.hoisted(() =>
	vi.fn(async () => ({ success: true, applied: {} }) as unknown),
);
vi.mock("$lib/rpc", () => ({
	rpc: { streaming: { setConfig } },
	rpcClient: {},
}));

// The audio block now hosts the inline LiveAudioMeter, which reads the
// `audio-level` broadcast. Stub the feed so these tests stay socket-free; the
// meter's own states are covered by LiveAudioMeter.test.ts.
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getAudioLevel: () => undefined,
	getConfig: () => undefined,
}));

import {
	destroyFieldSyncState,
	getFieldState,
} from "$lib/rpc/field-sync-state.svelte";
import SourceSection from "./SourceSection.svelte";

// ── StreamSource fixtures (one per origin) ──────────────────────────────────
// The RØDE dongle: a UVC (USB) device whose display name contains "HDMI". Its
// kind is `uvc_h264`, so it must render its REAL name under a USB glyph — never
// the coarse "HDMI Capture" label (the mislabel this whole model removes).
const RODE: CaptureStreamSource = {
	origin: "capture",
	id: "usb",
	pipelineId: "libuvch264",
	kind: "uvc_h264",
	displayName: "RØDE HDMI to USB-C: RØDE HDMI",
	devicePath: "/dev/video1",
	modes: [],
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	audioKind: "selectable",
	available: true,
};
// A dual-codec UVC camera: the engine collapsed its scalar `kind` to the
// H.265-priority value, but its modes advertise BOTH hardware codecs — the badge
// must name both instead of hiding the H.264 capability behind "UVC H.265".
const DUAL_CODEC: CaptureStreamSource = {
	origin: "capture",
	id: "usb-dual",
	pipelineId: "libuvch265",
	kind: "uvc_h265",
	displayName: "Elgato Dual Codec Cam",
	devicePath: "/dev/video2",
	modes: [
		{ width: 1920, height: 1080, framerates: [30], media_type: "video/x-h265" },
		{ width: 1920, height: 1080, framerates: [30], media_type: "video/x-h264" },
	],
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	audioKind: "selectable",
	available: true,
};
const HDMI_CAPTURE: CaptureStreamSource = {
	origin: "capture",
	id: "hdmi-rx",
	pipelineId: "hdmi",
	kind: "hdmi",
	displayName: "Rockchip HDMI-RX",
	devicePath: "/dev/video0",
	modes: [],
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	audioKind: "selectable",
	available: true,
};
const COARSE_HDMI: CoarseStreamSource = {
	origin: "coarse",
	id: "hdmi",
	pipelineId: "hdmi",
	labelKey: "settings.sources.hdmi",
	modes: [],
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	audioKind: "selectable",
	available: true,
};
const VIRTUAL_TEST: VirtualStreamSource = {
	origin: "virtual",
	id: "test",
	pipelineId: "test",
	labelKey: "settings.sources.test",
	modes: [],
	supportsAudio: false,
	supportsResolutionOverride: false,
	supportsFramerateOverride: false,
	audioKind: "none",
	available: true,
};
const RTMP_URL = "rtmp://192.168.1.100:1935/publish/live";
function netRtmp(available: boolean): NetworkStreamSource {
	return {
		origin: "network",
		id: "rtmp",
		pipelineId: "rtmp",
		labelKey: "settings.sources.rtmp",
		requiresGateway: "rtmp",
		url: RTMP_URL,
		modes: [],
		supportsAudio: true,
		supportsResolutionOverride: false,
		supportsFramerateOverride: false,
		audioKind: "embedded",
		available,
		...(available
			? {}
			: { unavailableReason: "live.education.reason.gatewayInactive" }),
	};
}

// Operator-disabled (the Settings toggle is OFF): available:false carrying the
// DISTINCT disabledInSettings reason (T6/T7) — the ONLY verdict that HIDES a row
// (Task 9), as opposed to gateway-inactive which stays visible disabled-with-reason.
function netRtmpDisabledInSettings(): NetworkStreamSource {
	return {
		...netRtmp(false),
		unavailableReason: "live.education.reason.disabledInSettings",
	};
}

function sourcesMsg(list: StreamSource[]): SourcesMessage {
	return { hardware: "rk3588", sources: list };
}

function mount(props: Record<string, unknown> = {}) {
	return render(SourceSection, { props });
}

const CAPS: CapabilitiesMessage = {
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "1080p",
	},
	encoder: {
		codecs: ["h264", "h265"],
		bitrate_range: { min: 500, max: 50000, unit: "kbps" },
	},
	sources: [
		{
			id: "hdmi",
			supports_audio: true,
			supports_resolution_override: true,
			supports_framerate_override: true,
			default_resolution: "1080p",
			default_framerate: 60,
		},
	],
};

const CAPS_AUDIO_RTMP: CapabilitiesMessage = {
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "1080p",
	},
	encoder: {
		codecs: ["h264"],
		bitrate_range: { min: 500, max: 20000, unit: "kbps" },
	},
	sources: [
		{
			id: "rtmp",
			supports_audio: true,
			supports_resolution_override: false,
			supports_framerate_override: false,
			default_resolution: "1080p",
			default_framerate: 30,
		},
	],
};
const CAPS_EMBEDDED_ON: CapabilitiesMessage = {
	...CAPS_AUDIO_RTMP,
	network_embedded_audio: true,
};

afterEach(() => {
	setConfig.mockReset();
	setConfig.mockResolvedValue({ success: true, applied: {} } as unknown);
	toastSuccess.mockClear();
	toastError.mockClear();
	// Reset the per-field-sync singleton so each test starts from a clean lock.
	destroyFieldSyncState();
});

describe("SourceSection — unified device-first source list (Task 13)", () => {
	it("renders a present raw input with a neutral label and a non-streamable reason", () => {
		const raw: CaptureStreamSource = {
			...RODE,
			id: "ir",
			devicePath: "/dev/video9",
			displayName: "Logitech BRIO",
			kind: "raw_video",
			pipelineId: "",
			available: false,
			supportsAudio: false,
			audioKind: "none",
			supportsResolutionOverride: false,
			supportsFramerateOverride: false,
			unavailableReason: "live.education.reason.rawCaptureNotStreamable",
		};
		const { container } = mount({ sources: sourcesMsg([raw]) });
		const row = container.querySelector('[data-testid="source-row-ir"]');
		expect(row?.textContent).toContain("Raw video");
		expect(row?.querySelector("button")?.getAttribute("title")).toContain(
			"This raw video input is detected, but streaming from it is not supported.",
		);
		expect(row?.textContent).not.toContain("Cam Link");
		expect(row?.querySelector("button")?.disabled).toBe(true);
		expect(setConfig).not.toHaveBeenCalled();
	});
	it("renders the section and the unified source list", () => {
		const { container } = mount({ sources: sourcesMsg([RODE]) });
		expect(
			container.querySelector('[data-testid="source-section"]'),
		).not.toBeNull();
		expect(
			container.querySelector('[data-testid="source-list"]'),
		).not.toBeNull();
	});

	it("renders a capture row with the REAL device name + the SPECIFIC 'UVC H.264' pipeline badge, never 'HDMI Capture' or the coarse 'USB'", () => {
		const { container } = mount({ sources: sourcesMsg([RODE]) });
		const row = container.querySelector<HTMLElement>(
			'[data-testid="source-row-usb"]',
		);
		expect(row).not.toBeNull();
		expect(row?.textContent).toContain("RØDE HDMI to USB-C: RØDE HDMI");
		// The uvc_h264 dongle's badge names its SPECIFIC capture pipeline
		// ("UVC H.264"), not the coarse "USB" family collapse — asserted on the
		// badge element itself so the displayName's own "USB-C" can't mask it.
		const kindBadge = container.querySelector<HTMLElement>(
			'[data-source-kind="uvc_h264"]',
		);
		expect(kindBadge).not.toBeNull();
		expect(kindBadge?.textContent?.trim()).toBe("UVC H.264");
		// …never the coarse "HDMI Capture" mislabel.
		expect(row?.textContent).not.toContain("HDMI Capture");
	});

	it("names BOTH codecs on a dual-codec device whose modes advertise h264+h265, not just the collapsed kind", () => {
		const { container } = mount({ sources: sourcesMsg([DUAL_CODEC]) });
		const kindBadge = container.querySelector<HTMLElement>(
			'[data-testid="source-kind-usb-dual"]',
		);
		expect(kindBadge).not.toBeNull();
		expect(kindBadge?.textContent?.trim()).toBe("UVC H.264/H.265");
		// The raw collapsed kind stays on the data attribute as the stable hook.
		expect(kindBadge?.getAttribute("data-source-kind")).toBe("uvc_h265");
		// Never the single-codec label that hides the H.264 capability.
		expect(kindBadge?.textContent?.trim()).not.toBe("UVC H.265");
	});

	it("leaves a single-codec device's badge unchanged (one accurate codec)", () => {
		const singleH265: CaptureStreamSource = {
			...DUAL_CODEC,
			id: "usb-h265",
			modes: [
				{
					width: 1920,
					height: 1080,
					framerates: [30],
					media_type: "video/x-h265",
				},
			],
		};
		const { container } = mount({ sources: sourcesMsg([singleH265]) });
		const kindBadge = container.querySelector<HTMLElement>(
			'[data-testid="source-kind-usb-h265"]',
		);
		expect(kindBadge?.textContent?.trim()).toBe("UVC H.265");
	});

	it("renders a coarse capability source as a SELECTABLE row with its labelKey label", () => {
		const { container } = mount({ sources: sourcesMsg([COARSE_HDMI]) });
		const row = container.querySelector<HTMLElement>(
			'[data-testid="source-row-hdmi"]',
		);
		expect(row?.textContent).toContain("HDMI Capture");
		const btn = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-select-hdmi"]',
		);
		expect(btn).not.toBeNull();
		expect(btn?.disabled).toBe(false);
	});

	it("marks a coarse (unbound capability) row 'Not connected' with an explainer, and does NOT mark a concrete capture row", () => {
		const { container } = mount({ sources: sourcesMsg([RODE, COARSE_HDMI]) });
		// The coarse placeholder gets the muted "Not connected" badge + a "?" info
		// popover explaining nothing is plugged in for it.
		expect(
			container.querySelector('[data-testid="source-not-connected-hdmi"]'),
		).not.toBeNull();
		expect(
			container.querySelector('[data-testid="source-not-connected-info-hdmi"]'),
		).not.toBeNull();
		// A real connected capture device is NEVER marked "Not connected".
		expect(
			container.querySelector('[data-testid="source-not-connected-usb"]'),
		).toBeNull();
		expect(
			container.querySelector('[data-testid="source-not-connected-info-usb"]'),
		).toBeNull();
	});

	it("keeps an input's row icon whether or not its device is connected", () => {
		const coarseUvc: CoarseStreamSource = {
			...COARSE_HDMI,
			id: "libuvch264",
			pipelineId: "libuvch264",
			labelKey: "settings.sources.libuvch264",
		};
		// No device kind reaches this pipeline, so it keeps the generic camera.
		const coarseDecklink: CoarseStreamSource = {
			...COARSE_HDMI,
			id: "decklink",
			pipelineId: "decklink",
			labelKey: "settings.sources.decklink",
		};
		const { container } = mount({
			sources: sourcesMsg([
				COARSE_HDMI,
				HDMI_CAPTURE,
				coarseUvc,
				RODE,
				coarseDecklink,
			]),
		});
		const glyph = (id: string) => {
			const svg = container.querySelector(
				`[data-testid="source-select-${id}"] > svg`,
			);
			if (!svg) throw new Error(`no row icon for ${id}`);
			return svg.innerHTML;
		};
		expect(glyph("hdmi")).toBe(glyph("hdmi-rx"));
		expect(glyph("libuvch264")).toBe(glyph("usb"));
		expect(glyph("hdmi")).not.toBe(glyph("usb"));
		const camera = render(Video).container.querySelector("svg")?.innerHTML;
		expect(glyph("decklink")).toBe(camera);
	});

	it("adds a MJPEG explainer only on a mjpeg capture row, not on a hardware-encoding UVC H.264 row", () => {
		const rodeMjpeg: CaptureStreamSource = {
			...RODE,
			id: "mjpeg-cam",
			kind: "mjpeg",
			pipelineId: "mjpeg",
		};
		const { container } = mount({ sources: sourcesMsg([rodeMjpeg, RODE]) });
		expect(
			container.querySelector('[data-testid="source-mjpeg-info-mjpeg-cam"]'),
		).not.toBeNull();
		// The uvc_h264 row (hardware H.264) gets no MJPEG explainer.
		expect(
			container.querySelector('[data-testid="source-mjpeg-info-usb"]'),
		).toBeNull();
	});

	it("labels a mjpeg capture row badge 'UVC · MJPEG' — conveys the UVC transport, not a bare codec", () => {
		const rodeMjpeg: CaptureStreamSource = {
			...RODE,
			id: "mjpeg-cam",
			kind: "mjpeg",
			pipelineId: "mjpeg",
		};
		const { container } = mount({ sources: sourcesMsg([rodeMjpeg]) });
		const kindBadge = container.querySelector<HTMLElement>(
			'[data-testid="source-kind-mjpeg-cam"]',
		);
		expect(kindBadge?.getAttribute("data-source-kind")).toBe("mjpeg");
		expect(kindBadge?.textContent?.trim()).toBe("UVC · MJPEG");
	});

	it("cross-links the MJPEG explainer to the durable UVC-H.264 detection note", async () => {
		const rodeMjpeg: CaptureStreamSource = {
			...RODE,
			id: "mjpeg-cam",
			kind: "mjpeg",
			pipelineId: "mjpeg",
		};
		const { container } = mount({ sources: sourcesMsg([rodeMjpeg]) });
		const trigger = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-mjpeg-info-mjpeg-cam"]',
		);
		await fireEvent.click(trigger as HTMLButtonElement);
		const link = await waitFor(() => {
			const el = document.querySelector<HTMLAnchorElement>(
				'[data-testid="source-mjpeg-info-mjpeg-cam-learn-more"]',
			);
			if (!el) throw new Error("learn-more link not rendered yet");
			return el;
		});
		expect(link.getAttribute("href")).toBe(
			"https://github.com/CERALIVE/gstlibuvcsrc/blob/main/docs/notes/uvc-h264-detection.md",
		);
	});

	it("renders the Test-pattern virtual row exactly once", () => {
		const { container } = mount({
			sources: sourcesMsg([RODE, COARSE_HDMI, VIRTUAL_TEST, netRtmp(true)]),
		});
		expect(
			container.querySelectorAll('[data-testid="source-row-test"]'),
		).toHaveLength(1);
	});

	it("renders an unavailable network row disabled with a reason title (consumes source.available)", () => {
		const { container } = mount({ sources: sourcesMsg([netRtmp(false)]) });
		const btn = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-network-ingest-select-rtmp"]',
		);
		expect(btn?.disabled).toBe(true);
		expect(btn?.getAttribute("title")).toBeTruthy();
		expect(
			container.querySelector(
				'[data-testid="source-network-ingest-reason-rtmp"]',
			),
		).not.toBeNull();
	});
});

describe("SourceSection — operator-disabled network rows hidden, fail-visible when selected (Task 9)", () => {
	it("HIDES an operator-disabled network row that is NOT the selected source", () => {
		const { container } = mount({
			sources: sourcesMsg([RODE, netRtmpDisabledInSettings()]),
			config: {},
		});
		expect(
			container.querySelector(
				'[data-testid="source-network-ingest-select-rtmp"]',
			),
		).toBeNull();
		expect(
			container.querySelector('[data-testid="source-row-rtmp"]'),
		).toBeNull();
		expect(
			container.querySelector('[data-testid="source-row-usb"]'),
		).not.toBeNull();
	});

	it("KEEPS an operator-disabled network row visible disabled-with-reason when it IS the selected source", () => {
		const { container } = mount({
			sources: sourcesMsg([RODE, netRtmpDisabledInSettings()]),
			config: { source: "rtmp" },
		});
		const btn = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-network-ingest-select-rtmp"]',
		);
		expect(btn).not.toBeNull();
		expect(btn?.disabled).toBe(true);
		expect(btn?.getAttribute("title")).toBeTruthy();
		expect(
			container.querySelector(
				'[data-testid="source-network-ingest-reason-rtmp"]',
			),
		).not.toBeNull();
		expect(
			container.querySelector(
				'[data-testid="source-network-ingest-settings-hint-rtmp"]',
			),
		).not.toBeNull();
	});

	it("does NOT hide a gateway-inactive row — only operator-disable hides (regression)", () => {
		const { container } = mount({
			sources: sourcesMsg([RODE, netRtmp(false)]),
			config: {},
		});
		const btn = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-network-ingest-select-rtmp"]',
		);
		expect(btn).not.toBeNull();
		expect(btn?.disabled).toBe(true);
		expect(
			container.querySelector(
				'[data-testid="source-network-ingest-settings-hint-rtmp"]',
			),
		).toBeNull();
	});

	it("renders the same-LAN InfoPopover on an ENABLED network row, and NOT on a disabled one", () => {
		const enabled = mount({ sources: sourcesMsg([netRtmp(true)]), config: {} });
		expect(
			enabled.container.querySelector(
				'[data-testid="source-network-ingest-info-rtmp"]',
			),
		).not.toBeNull();

		const disabled = mount({
			sources: sourcesMsg([netRtmpDisabledInSettings()]),
			config: { source: "rtmp" },
		});
		expect(
			disabled.container.querySelector(
				'[data-testid="source-network-ingest-info-rtmp"]',
			),
		).toBeNull();
	});
});

describe("SourceSection — capture rows render without reorder affordance", () => {
	it("renders NO reorder chevrons even with two capture sources", () => {
		const { container } = mount({ sources: sourcesMsg([RODE, HDMI_CAPTURE]) });
		expect(container.querySelector("[data-move-up]")).toBeNull();
		expect(container.querySelector("[data-move-down]")).toBeNull();
		expect(
			container.querySelector('[data-testid^="source-reorder-"]'),
		).toBeNull();
	});
});

// The live operator report: on RK3588 the on-board HDMI-RX never bridges to the
// coarse `hdmi` pipeline, so that row is permanently "Not connected" — yet
// selecting it painted the same lime checkmark a working device gets, while the
// operator's actual camera (a RØDE HDMI-to-USB-C adapter) sat one row below.
describe("SourceSection — selected-but-unbound coarse row (operator confusion fix)", () => {
	const SELECTED_COARSE = { source: "hdmi" };

	it("swaps the lime affirmation for a warning band naming the connected device the operator likely meant", () => {
		const { container } = mount({
			sources: sourcesMsg([COARSE_HDMI, RODE]),
			config: SELECTED_COARSE,
		});
		const band = container.querySelector<HTMLElement>(
			'[data-testid="source-coarse-unbound-hdmi"]',
		);
		expect(band).not.toBeNull();
		expect(band?.textContent).toContain("This source has no device connected");
		// The pointer names the RØDE row verbatim — the whole point of the fix.
		expect(
			container.querySelector(
				'[data-testid="source-coarse-suggestion-lead-hdmi"]',
			)?.textContent,
		).toContain("Did you mean RØDE HDMI to USB-C: RØDE HDMI?");
		expect(
			container.querySelector('[data-testid="source-coarse-suggestion-usb"]'),
		).not.toBeNull();
		expect(
			container
				.querySelector('[data-testid="source-row-hdmi"]')
				?.getAttribute("data-unbound"),
		).toBe("true");
	});

	it("keeps the honest 'Not connected' state — the band never replaces or fakes it", () => {
		const { container } = mount({
			sources: sourcesMsg([COARSE_HDMI, RODE]),
			config: SELECTED_COARSE,
		});
		expect(
			container.querySelector('[data-testid="source-not-connected-hdmi"]'),
		).not.toBeNull();
		expect(
			container.querySelector('[data-testid="source-not-connected-info-hdmi"]'),
		).not.toBeNull();
	});

	it("switches to the suggested device in ONE tap", async () => {
		const { container } = mount({
			sources: sourcesMsg([COARSE_HDMI, RODE]),
			config: SELECTED_COARSE,
		});
		const action = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-coarse-suggestion-usb"]',
		);
		expect(action).not.toBeNull();
		if (action) {
			await fireEvent.click(action);
			expect(setConfig).toHaveBeenCalledWith({ source: "usb" });
		}
	});

	it("warns without a pointer when no connected device's name relates to the capability", () => {
		const webcam: CaptureStreamSource = {
			...RODE,
			id: "webcam",
			displayName: "Logitech BRIO Webcam",
			devicePath: "/dev/video4",
		};
		const { container } = mount({
			sources: sourcesMsg([COARSE_HDMI, webcam]),
			config: SELECTED_COARSE,
		});
		expect(
			container.querySelector('[data-testid="source-coarse-unbound-hdmi"]'),
		).not.toBeNull();
		// No false "did you mean" — a wrong pointer is worse than none.
		expect(
			container.querySelector(
				'[data-testid="source-coarse-suggestion-lead-hdmi"]',
			),
		).toBeNull();
		expect(
			container.querySelector(
				'[data-testid="source-coarse-suggestion-webcam"]',
			),
		).toBeNull();
	});

	it("never suggests a lost device", () => {
		const lostRode: CaptureStreamSource = { ...RODE, lost: true };
		const { container } = mount({
			sources: sourcesMsg([COARSE_HDMI, lostRode]),
			config: SELECTED_COARSE,
		});
		expect(
			container.querySelector('[data-testid="source-coarse-suggestion-usb"]'),
		).toBeNull();
	});

	it("leaves an UNSELECTED coarse row on its existing calm muted treatment", () => {
		const { container } = mount({
			sources: sourcesMsg([COARSE_HDMI, RODE]),
			config: { source: "usb" },
		});
		expect(
			container.querySelector('[data-testid="source-coarse-unbound-hdmi"]'),
		).toBeNull();
		expect(
			container
				.querySelector('[data-testid="source-row-hdmi"]')
				?.getAttribute("data-unbound"),
		).toBeNull();
	});

	it("never flags a selected CONCRETE capture row", () => {
		const { container } = mount({
			sources: sourcesMsg([COARSE_HDMI, RODE]),
			config: { source: "usb" },
		});
		expect(
			container.querySelector('[data-testid="source-coarse-unbound-usb"]'),
		).toBeNull();
		expect(
			container
				.querySelector('[data-testid="source-row-usb"]')
				?.getAttribute("data-unbound"),
		).toBeNull();
		expect(
			container.querySelector('[data-testid="source-selected-usb"]'),
		).not.toBeNull();
	});
});

describe("SourceSection — source selection (config.source via field-sync)", () => {
	it("dispatches setConfig({source}) when a coarse row is selected", async () => {
		const { container } = mount({
			sources: sourcesMsg([COARSE_HDMI]),
			config: {},
		});
		const btn = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-select-hdmi"]',
		);
		expect(btn).not.toBeNull();
		if (btn) {
			await fireEvent.click(btn);
			expect(setConfig).toHaveBeenCalledWith({ source: "hdmi" });
		}
	});

	it("dispatches setConfig({source}) when a network row is selected", async () => {
		const { container } = mount({
			sources: sourcesMsg([netRtmp(true)]),
			config: {},
		});
		const btn = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-network-ingest-select-rtmp"]',
		);
		expect(btn).not.toBeNull();
		if (btn) {
			await fireEvent.click(btn);
			expect(setConfig).toHaveBeenCalledWith({ source: "rtmp" });
		}
	});

	it("locks the source field until the applied echo (applying → applied)", async () => {
		let resolveSet: (value: unknown) => void = () => {};
		setConfig.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveSet = resolve;
				}),
		);
		const { container } = mount({
			sources: sourcesMsg([COARSE_HDMI]),
			config: {},
		});
		const btn = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-select-hdmi"]',
		);
		expect(btn).not.toBeNull();
		if (btn) {
			await fireEvent.click(btn);
			expect(setConfig).toHaveBeenCalledWith({ source: "hdmi" });
			// The lock is held while the RPC is in flight.
			expect(getFieldState("source")).toBe("applying");
			// Release on the applied echo — never the optimistic value.
			resolveSet({ success: true, applied: { source: "hdmi" } });
			await waitFor(() => expect(getFieldState("source")).toBe("applied"));
		}
	});

	it("releases the source lock to failed when setConfig rejects", async () => {
		let rejectSet: (reason?: unknown) => void = () => {};
		setConfig.mockImplementation(
			() =>
				new Promise((_resolve, reject) => {
					rejectSet = reject;
				}),
		);
		const { container } = mount({
			sources: sourcesMsg([COARSE_HDMI]),
			config: { source: "test" },
		});
		const btn = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-select-hdmi"]',
		);
		expect(btn).not.toBeNull();
		if (btn) {
			await fireEvent.click(btn);
			expect(getFieldState("source")).toBe("applying");
			rejectSet(new Error("boom"));
			await waitFor(() => expect(getFieldState("source")).toBe("failed"));
			expect(toastError).toHaveBeenCalled();
		}
	});

	it("does not re-dispatch when the already-selected row is clicked", async () => {
		const { container } = mount({
			sources: sourcesMsg([COARSE_HDMI]),
			config: { source: "hdmi" },
		});
		const btn = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-select-hdmi"]',
		);
		expect(btn).not.toBeNull();
		if (btn) {
			await fireEvent.click(btn);
			expect(setConfig).not.toHaveBeenCalled();
		}
	});
});

// The device refuses a Start for a camera whose number another one has now, and tells the
// operator to pick the one they want. The number alone must not show it as picked already.
describe("SourceSection — another camera has the number of the chosen one", () => {
	const TAKER = { ...DUAL_FORMAT, stableId: "usb:taker" };
	const AWAY = { source: TAKER.id, source_stable_id: "usb:chosen" };
	const find = (container: HTMLElement, testId: string) => {
		const found = container.querySelector<HTMLElement>(
			`[data-testid="${testId}"]`,
		);
		if (!found) throw new Error(`${testId} not rendered`);
		return found;
	};
	const isSelected = (container: HTMLElement) =>
		find(container, `source-row-${TAKER.id}`).dataset.selected === "true" &&
		container.querySelector(`[data-testid="source-selected-${TAKER.id}"]`) !==
			null;

	it("is not shown as selected, and a tap picks it", async () => {
		const { container } = mount({ sources: sourcesMsg([TAKER]), config: AWAY });
		expect(isSelected(container)).toBe(false);

		await fireEvent.click(find(container, `source-select-${TAKER.id}`));
		expect(setConfig.mock.calls).toEqual([[{ source: TAKER.id }]]);
	});

	it("a tap on one of its formats picks the camera first", async () => {
		setConfig.mockResolvedValueOnce({
			success: true,
			applied: { source: TAKER.id },
		} as unknown);
		const { container } = mount({ sources: sourcesMsg([TAKER]), config: AWAY });

		await fireEvent.click(find(container, `source-mode-${TAKER.id}-mjpeg`));
		await waitFor(() =>
			expect(setConfig.mock.calls).toEqual([
				[{ source: TAKER.id }],
				[{ input_mode: "mjpeg" }],
			]),
		);
	});

	it("the summary does not name it or show what it can do", () => {
		const { container } = mount({ sources: sourcesMsg([TAKER]), config: AWAY });
		expect(find(container, "source-active-config").textContent).not.toContain(
			TAKER.displayName,
		);
	});

	it.each([
		["it is the chosen one", TAKER, "usb:taker"],
		["the choice was saved without an identity", TAKER, undefined],
		["the engine has not named it yet", DUAL_FORMAT, "usb:chosen"],
	])("is selected when %s", async (_why, row, chosen) => {
		const { container } = mount({
			sources: sourcesMsg([row]),
			config: { source: row.id, source_stable_id: chosen },
		});
		expect(isSelected(container)).toBe(true);

		await fireEvent.click(find(container, `source-select-${row.id}`));
		expect(setConfig).not.toHaveBeenCalled();
	});
});

describe("SourceSection — network-ingest rows folded into the list (Task 12)", () => {
	it("renders no network rows when the list carries none", () => {
		const { container } = mount({ sources: sourcesMsg([RODE]) });
		expect(
			container.querySelector(
				'[data-testid="source-network-ingest-select-rtmp"]',
			),
		).toBeNull();
	});

	it("renders the publish URL + QR for the SELECTED active network source and copies it (Task 13)", async () => {
		const writeText = vi.fn(async () => {});
		Object.assign(navigator, { clipboard: { writeText } });
		// The "How to publish" QR/instructions block renders ONLY on the SELECTED
		// network row (Task 13) — select rtmp so the disclosure mounts.
		const { container } = mount({
			sources: sourcesMsg([netRtmp(true)]),
			config: { source: "rtmp" },
		});

		const btn = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-network-ingest-select-rtmp"]',
		);
		expect(btn).not.toBeNull();
		expect(
			container
				.querySelector('[data-testid="source-network-ingest-url-rtmp"]')
				?.textContent?.trim(),
		).toBe(RTMP_URL);

		await waitFor(() =>
			expect(
				container.querySelector(
					'[data-testid="source-network-ingest-qr-rtmp"]',
				),
			).not.toBeNull(),
		);

		const copy = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-network-ingest-copy-rtmp"]',
		);
		expect(copy).not.toBeNull();
		if (copy) {
			await fireEvent.click(copy);
			await waitFor(() => expect(writeText).toHaveBeenCalledWith(RTMP_URL));
			expect(toastSuccess).toHaveBeenCalled();
		}
	});

	it("renders the publish instructions ONLY on the selected network row, never an unselected enabled one (Task 13)", async () => {
		// UNSELECTED enabled network row: the row + status + audio chip render, but
		// the QR/instructions disclosure (toggle + details + QR) does NOT.
		const unselected = mount({ sources: sourcesMsg([netRtmp(true)]) });
		expect(
			unselected.container.querySelector(
				'[data-testid="source-network-ingest-select-rtmp"]',
			),
		).not.toBeNull();
		expect(
			unselected.container.querySelector(
				'[data-testid="source-network-ingest-status-rtmp"]',
			),
		).not.toBeNull();
		expect(
			unselected.container.querySelector(
				'[data-testid="source-network-ingest-instructions-toggle-rtmp"]',
			),
		).toBeNull();
		expect(
			unselected.container.querySelector(
				'[data-testid="source-network-ingest-instructions-rtmp"]',
			),
		).toBeNull();
		// No QR is generated for an unselected row (perf narrowing).
		await waitFor(() =>
			expect(
				unselected.container.querySelector(
					'[data-testid="source-network-ingest-qr-rtmp"]',
				),
			).toBeNull(),
		);

		// SELECTED: the disclosure toggle + details container appear.
		const selected = mount({
			sources: sourcesMsg([netRtmp(true)]),
			config: { source: "rtmp" },
		});
		expect(
			selected.container.querySelector(
				'[data-testid="source-network-ingest-instructions-toggle-rtmp"]',
			),
		).not.toBeNull();
		expect(
			selected.container.querySelector(
				'[data-testid="source-network-ingest-instructions-rtmp"]',
			),
		).not.toBeNull();
	});

	it("shows an 'includes audio' chip only when the network source advertises audio", () => {
		const withAudio = mount({ sources: sourcesMsg([netRtmp(true)]) });
		expect(
			withAudio.container.querySelector(
				'[data-testid="source-network-audio-rtmp"]',
			),
		).not.toBeNull();

		const noAudio = mount({
			sources: sourcesMsg([{ ...netRtmp(true), supportsAudio: false }]),
		});
		expect(
			noAudio.container.querySelector(
				'[data-testid="source-network-audio-rtmp"]',
			),
		).toBeNull();
	});

	it("renders per-protocol codec education under the SELECTED network row disclosure (T14, scoped to selected by Task 13)", () => {
		const netSrt: NetworkStreamSource = {
			...netRtmp(true),
			id: "srt",
			pipelineId: "srt",
			labelKey: "settings.sources.srt",
			requiresGateway: "srt",
			url: "srt://192.168.1.100:4001",
		};

		const rtmpSelected = mount({
			sources: sourcesMsg([netRtmp(true), netSrt]),
			config: { source: "rtmp" },
		});
		const rtmp = rtmpSelected.container.querySelector(
			'[data-testid="source-network-ingest-codec-education-rtmp"]',
		);
		expect(rtmp?.textContent).toContain("H.264");
		expect(rtmp?.textContent).not.toContain("H.265");
		expect(rtmp?.textContent).toContain("re-encoded");
		expect(
			rtmpSelected.container.querySelector(
				'[data-testid="source-network-ingest-codec-education-srt"]',
			),
		).toBeNull();

		const srtSelected = mount({
			sources: sourcesMsg([netRtmp(true), netSrt]),
			config: { source: "srt" },
		});
		const srt = srtSelected.container.querySelector(
			'[data-testid="source-network-ingest-codec-education-srt"]',
		);
		expect(srt?.textContent).toContain("H.265");
		expect(srt?.textContent).toContain("re-encoded");
		expect(
			srtSelected.container.querySelector(
				'[data-testid="source-network-ingest-codec-education-rtmp"]',
			),
		).toBeNull();
	});
});

describe("SourceSection — one option pattern (live design pass)", () => {
	const NET_SRT: NetworkStreamSource = {
		...netRtmp(true),
		id: "srt",
		pipelineId: "srt",
		labelKey: "settings.sources.srt",
		requiresGateway: "srt",
		url: "srt://192.168.1.100:4001",
	};

	it("summarises the selected source inside its own option, never repeating its name or its audio", () => {
		const { container } = mount({
			sources: sourcesMsg([RODE, netRtmp(true), NET_SRT, VIRTUAL_TEST]),
			capabilities: CAPS,
			config: {
				source: "srt",
				resolution: "1080p",
				framerate: 30,
				video_codec: "h265",
			},
		});
		const row = container.querySelector<HTMLElement>(
			'[data-testid="source-row-srt"]',
		);
		const summary = row?.querySelector('[data-testid="source-active-config"]');
		expect(summary, "the summary lives in the selected option").not.toBeNull();
		expect(
			container.querySelectorAll('[data-testid="source-active-config"]'),
		).toHaveLength(1);
		const value =
			summary?.querySelector('[data-testid="active-config-value"]')
				?.textContent ?? "";
		expect(value).toContain("1080p");
		// The option's own title names it; the raw `srt` id never reaches the screen.
		expect(value).not.toMatch(/srt/i);
		expect(
			summary?.querySelector('[data-testid="source-capabilities"]'),
		).not.toBeNull();
		expect(row?.textContent?.match(/Includes audio/g)).toHaveLength(1);
		expect(
			row?.querySelector(
				'[data-testid="source-network-ingest-instructions-toggle-srt"]',
			),
		).not.toBeNull();
	});

	it("says Automatic for a selected source with no saved format, instead of repeating its name", () => {
		const { container } = mount({
			sources: sourcesMsg([NET_SRT]),
			capabilities: CAPS,
			config: { source: "srt" },
		});
		expect(
			container
				.querySelector('[data-testid="active-config-value"]')
				?.textContent?.trim(),
		).toBe("Automatic");
	});

	it("keeps a standalone summary above the options only while no option is selected", () => {
		const { container } = mount({
			sources: sourcesMsg([RODE]),
			capabilities: CAPS,
		});
		const summary = container.querySelector(
			'[data-testid="source-active-config"]',
		);
		expect(summary).not.toBeNull();
		expect(summary?.closest('[data-testid^="source-row-"]')).toBeNull();
	});

	it("frames help, kind, status and badges inside each option, in the same slots", () => {
		const noSignal: CaptureStreamSource = { ...HDMI_CAPTURE, signal: "absent" };
		const { container } = mount({
			sources: sourcesMsg([noSignal, netRtmp(true), NET_SRT, COARSE_HDMI]),
			config: { source: "srt" },
		});
		const cases: [string, string][] = [
			["hdmi-rx", "source-no-signal-info-hdmi-rx"],
			["rtmp", "source-network-ingest-info-rtmp"],
			["srt", "source-network-ingest-info-srt"],
			["hdmi", "source-not-connected-info-hdmi"],
		];
		for (const [id, info] of cases) {
			const row = container.querySelector<HTMLElement>(
				`[data-testid="source-row-${id}"]`,
			);
			// The option itself is the framed tile, so its "?" sits inside the frame.
			expect(
				row?.classList.contains("border"),
				`${id} is the framed tile`,
			).toBe(true);
			expect(
				row?.querySelector(`[data-testid="${info}"]`),
				`${id} help`,
			).not.toBeNull();
		}
		// The kind opens the subtitle line under the name, and every status chip
		// follows it on that same line: never a badge ahead of it.
		const name = container.querySelector(
			'[data-testid="source-row-name-hdmi-rx"]',
		);
		const kind = container.querySelector('[data-testid="source-kind-hdmi-rx"]');
		const noSignalChip = container.querySelector(
			'[data-testid="source-no-signal-hdmi-rx"]',
		);
		const selectedChip = container.querySelector(
			'[data-testid="source-selected-srt"]',
		);
		const audio = container.querySelector(
			'[data-testid="source-network-audio-srt"]',
		);
		for (const node of [name, kind, noSignalChip, selectedChip, audio])
			expect(node).not.toBeNull();
		expect(kind?.parentElement?.parentElement).toBe(name?.parentElement);
		expect(noSignalChip?.parentElement).toBe(kind?.parentElement);
		expect(kind?.parentElement?.firstElementChild).toBe(kind);
		// Selected and every status badge share that one line.
		expect(selectedChip?.parentElement).toBe(audio?.parentElement);
	});

	it("holds the audio picker and its level meter in one box, apart from the heading", () => {
		const { container } = mount({
			sources: sourcesMsg([netRtmp(true)]),
			config: { source: "rtmp" },
			onOpenAudioDialog: vi.fn(),
		});
		const box = container.querySelector(
			'[data-testid="audio-source-embedded"]',
		)?.parentElement;
		expect(box, "the embedded-audio row sits in a box").toBeTruthy();
		expect(box?.getAttribute("data-testid")).not.toBe("source-audio");
		expect(
			box?.querySelector('[data-testid="live-audio-meter"]'),
		).not.toBeNull();
		expect(box?.querySelector('[data-testid="open-audio-dialog"]')).toBeNull();
	});
});

describe("SourceSection — capability summary (kept)", () => {
	it("derives a compact capability summary (res/fps/codec) from capabilities", () => {
		const { container } = mount({
			sources: sourcesMsg([RODE]),
			capabilities: CAPS,
		});
		const caps = container.querySelector<HTMLElement>(
			'[data-testid="source-capabilities"]',
		);
		if (!caps) throw new Error("capability summary not rendered");
		expect(caps.textContent).toContain("1080p");
		expect(caps.textContent).toContain("60fps");
		expect(caps.textContent).toContain("H.264");
		expect(caps.textContent).toContain("H.265");
		expect(container.querySelector('[data-testid="cap-audio"]')).not.toBeNull();
	});

	it("omits the capability summary entirely when no capabilities have arrived", () => {
		const { container } = mount({
			sources: sourcesMsg([RODE]),
			capabilities: undefined,
		});
		expect(
			container.querySelector('[data-testid="source-capabilities"]'),
		).toBeNull();
	});

	it("shows the ACHIEVABLE pair — 1080p + 30fps for a 1080p@30 + 720p@60 source, never the cross-mode 60fps (Todo 3)", () => {
		const CAPS_CROSSMODE: CapabilitiesMessage = {
			platform: {
				supports_h265: true,
				hardware_accelerated: true,
				max_resolution: "4k",
			},
			encoder: {
				codecs: ["h264"],
				bitrate_range: { min: 500, max: 50000, unit: "kbps" },
			},
			sources: [
				{
					id: "usb",
					supports_audio: false,
					supports_resolution_override: true,
					supports_framerate_override: true,
					default_resolution: "1080p",
					default_framerate: 60,
				},
			],
		};
		// The ladder rides the SELECTED source's own `modes` (device-quality-wave3
		// todo 11c). It used to be looked up from `capabilities.device_modes` +
		// `selected_video_input`; that path is retired because resolving a ladder
		// from anything but the active row is what let two devices' rungs pool.
		const CROSSMODE_DEVICE: CaptureStreamSource = {
			...RODE,
			modes: [
				{ width: 1920, height: 1080, framerates: [30] },
				{ width: 1280, height: 720, framerates: [30, 60] },
			],
		};
		const { container } = mount({
			sources: sourcesMsg([CROSSMODE_DEVICE]),
			capabilities: CAPS_CROSSMODE,
			config: { source: CROSSMODE_DEVICE.id, pipeline: "usb" },
		});
		const caps = container.querySelector<HTMLElement>(
			'[data-testid="source-capabilities"]',
		);
		if (!caps) throw new Error("capability summary not rendered");
		expect(caps.textContent).toContain("1080p");
		expect(caps.textContent).toContain("30fps");
		expect(caps.textContent).not.toContain("60fps");
		expect(
			container.querySelector('[data-testid="cap-device-max"]'),
		).not.toBeNull();
	});
});

describe("SourceSection — lost device explanation (from source.lost)", () => {
	it("shows an explicit lost-device banner when a capture source is lost", () => {
		const lost: CaptureStreamSource = { ...RODE, lost: true };
		const { container } = mount({ sources: sourcesMsg([lost]) });
		const banner = container.querySelector<HTMLElement>(
			'[data-testid="source-lost-banner"]',
		);
		if (!banner) throw new Error("lost banner not rendered");
		expect(banner.textContent).toMatch(/disconnect/i);
		expect(banner.textContent).toMatch(/reconnect/i);
	});

	it("hides the lost-device banner when every capture source is healthy", () => {
		const { container } = mount({ sources: sourcesMsg([RODE]) });
		expect(
			container.querySelector('[data-testid="source-lost-banner"]'),
		).toBeNull();
	});

	// The board bug (live QA, 2026-07-29 — device-quality-wave3 F13a): the operator
	// had the Osmo selected, present and healthy (`✓ Selected`, green, no Lost
	// badge) while a DIFFERENT device (a RØDE) was genuinely gone. Every individual
	// verdict on screen was true, but the banner directly ABOVE the list said
	// "Device disconnected — Reconnect the device to resume streaming from this
	// source", which reads as a header for the card — i.e. as an accusation against
	// the selected device. The predicate is deliberately global (a lost non-selected
	// device IS worth surfacing); the SENTENCE has to name what actually went.
	it("names the LOST device and never implicates the selected, healthy one", () => {
		const lostRode: CaptureStreamSource = {
			...RODE,
			lost: true,
			available: false,
		};
		const { container } = mount({
			sources: sourcesMsg([HDMI_CAPTURE, lostRode]),
			config: { source: HDMI_CAPTURE.id },
		});
		const banner = container.querySelector<HTMLElement>(
			'[data-testid="source-lost-banner"]',
		);
		if (!banner) throw new Error("lost banner not rendered");
		expect(banner.textContent).toContain(lostRode.displayName);
		// The selected device is healthy — the banner must not name it, and must not
		// speak about "this source" (which resolves to the selected row below it).
		expect(banner.textContent).not.toContain(HDMI_CAPTURE.displayName);
		expect(banner.textContent).not.toMatch(/this source/i);
	});

	it("counts and names every lost device when more than one is gone", () => {
		const lostRode: CaptureStreamSource = {
			...RODE,
			lost: true,
			available: false,
		};
		const lostDual: CaptureStreamSource = {
			...DUAL_CODEC,
			lost: true,
			available: false,
		};
		const { container } = mount({
			sources: sourcesMsg([HDMI_CAPTURE, lostRode, lostDual]),
			config: { source: HDMI_CAPTURE.id },
		});
		const banner = container.querySelector<HTMLElement>(
			'[data-testid="source-lost-banner"]',
		);
		if (!banner) throw new Error("lost banner not rendered");
		expect(banner.textContent).toContain("2");
		expect(banner.textContent).toContain(lostRode.displayName);
		expect(banner.textContent).toContain(lostDual.displayName);
		expect(banner.textContent).not.toContain(HDMI_CAPTURE.displayName);
	});

	// The per-row badges are independent and were always correct — the fix must not
	// touch them (the lost row keeps its Lost pill, the selected row its Selected
	// affirmation).
	it("leaves the per-row Selected / Lost badges untouched", () => {
		const lostRode: CaptureStreamSource = {
			...RODE,
			lost: true,
			available: false,
		};
		const { container } = mount({
			sources: sourcesMsg([HDMI_CAPTURE, lostRode]),
			config: { source: HDMI_CAPTURE.id },
		});
		expect(
			container.querySelector(`[data-testid="source-row-${lostRode.id}"]`)
				?.textContent,
		).toMatch(/lost/i);
		expect(
			container.querySelector(
				`[data-testid="source-selected-${HDMI_CAPTURE.id}"]`,
			),
		).not.toBeNull();
	});
});

describe("SourceSection — present-but-signal-less capture row (source.signal)", () => {
	// The onboard HDMI-RX with nothing on the cable: enumerated, bound, and
	// reporting zero usable modes. Before `signal` it was indistinguishable from
	// the healthy row below it.
	const SIGNAL_ABSENT: CaptureStreamSource = {
		...HDMI_CAPTURE,
		signal: "absent",
	};

	it("marks a signal-absent capture row with the No-signal badge and its explainer", () => {
		const { container } = mount({ sources: sourcesMsg([SIGNAL_ABSENT]) });
		const badge = container.querySelector<HTMLElement>(
			'[data-testid="source-no-signal-hdmi-rx"]',
		);
		if (!badge) throw new Error("no-signal badge not rendered");
		expect(badge.textContent).toMatch(/no signal/i);
		expect(
			container.querySelector('[data-testid="source-no-signal-info-hdmi-rx"]'),
		).not.toBeNull();
	});

	it("uses the amber warning register, NOT the destructive lost treatment", () => {
		const { container } = mount({ sources: sourcesMsg([SIGNAL_ABSENT]) });
		const badge = container.querySelector<HTMLElement>(
			'[data-testid="source-no-signal-hdmi-rx"]',
		);
		expect(badge?.className).toContain("bg-status-warning/10");
		expect(badge?.className).toContain("border-status-warning/60");
		expect(badge?.className).not.toContain("destructive");
	});

	it("leads the No-signal badge with a drawn glyph, like its sibling badges", () => {
		const { container } = mount({ sources: sourcesMsg([SIGNAL_ABSENT]) });
		const badge = container.querySelector<HTMLElement>(
			'[data-testid="source-no-signal-hdmi-rx"]',
		);
		const icon = badge?.firstElementChild;
		if (icon?.tagName.toLowerCase() !== "svg")
			throw new Error("no leading icon");
		expect(icon.getAttribute("aria-hidden")).toBe("true");
		// Lucide draws a dot as a 0.01-unit stroke (`M2 20h.01`): at 12 px that is a
		// speck, which left this badge with a blank gap where its icon should be.
		const isDot = (d: string | null) =>
			/^M[^a-zA-Z]+[hv]\.01$/.test(d?.trim() ?? "");
		const shapes = [
			...icon.querySelectorAll("path, circle, rect, line, polyline, polygon"),
		];
		expect(
			shapes.some(
				(s) =>
					s.tagName.toLowerCase() !== "path" || !isDot(s.getAttribute("d")),
			),
		).toBe(true);
	});

	it("keeps the signal-less row selectable and raises no lost banner", () => {
		const { container } = mount({ sources: sourcesMsg([SIGNAL_ABSENT]) });
		const select = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-select-hdmi-rx"]',
		);
		expect(select?.disabled).toBe(false);
		expect(
			container.querySelector('[data-testid="source-lost-banner"]'),
		).toBeNull();
	});

	it("is structurally distinct from a healthy row, which shows no negative marker", () => {
		const healthy: CaptureStreamSource = {
			...HDMI_CAPTURE,
			signal: "present",
		};
		const { container } = mount({ sources: sourcesMsg([healthy]) });
		expect(
			container.querySelector('[data-testid="source-no-signal-hdmi-rx"]'),
		).toBeNull();
		expect(
			container.querySelector('[data-testid="source-no-signal-info-hdmi-rx"]'),
		).toBeNull();
	});

	it("shows nothing for `unknown` or a legacy row with no signal field at all", () => {
		for (const source of [
			{ ...HDMI_CAPTURE, signal: "unknown" } as CaptureStreamSource,
			HDMI_CAPTURE,
		]) {
			const { container, unmount } = mount({ sources: sourcesMsg([source]) });
			expect(
				container.querySelector('[data-testid="source-no-signal-hdmi-rx"]'),
			).toBeNull();
			unmount();
		}
	});

	it("a lost row keeps the Lost badge and never gains the No-signal badge", () => {
		const lostAndSignalless: CaptureStreamSource = {
			...HDMI_CAPTURE,
			lost: true,
			available: false,
			signal: "absent",
		};
		const { container } = mount({ sources: sourcesMsg([lostAndSignalless]) });
		expect(
			container.querySelector('[data-testid="source-no-signal-hdmi-rx"]'),
		).toBeNull();
		expect(
			container.querySelector('[data-testid="source-lost-banner"]'),
		).not.toBeNull();
		const select = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-select-hdmi-rx"]',
		);
		expect(select?.disabled).toBe(true);
	});

	it("a coarse row still shows Not connected — the new state does not leak onto it", () => {
		const { container } = mount({ sources: sourcesMsg([COARSE_HDMI]) });
		expect(
			container.querySelector('[data-testid="source-not-connected-hdmi"]'),
		).not.toBeNull();
		expect(
			container.querySelector('[data-testid="source-no-signal-hdmi"]'),
		).toBeNull();
	});
});

describe("SourceSection — audio source single vs multiple (kept)", () => {
	it("renders a SINGLE audio source read-only (no misleading dropdown)", () => {
		const { container } = mount({ audioSources: ["alsa:usbaudio"] });
		const readonly = container.querySelector<HTMLElement>(
			'[data-testid="audio-source-readonly"]',
		);
		expect(readonly).not.toBeNull();
		expect(readonly?.textContent).toContain("alsa:usbaudio");
		expect(
			container.querySelector('[data-testid="audio-source-select"]'),
		).toBeNull();
	});

	it("renders MULTIPLE audio sources as a selectable control pre-start", () => {
		const { container } = mount({
			audioSources: ["alsa:usbaudio", "alsa:hdmi"],
		});
		expect(
			container.querySelector('[data-testid="audio-source-select"]'),
		).not.toBeNull();
		expect(
			container.querySelector('[data-testid="audio-source-readonly"]'),
		).toBeNull();
	});

	it("names the audio combobox from its visible selection", () => {
		const { container, getByRole } = mount({
			audioSources: ["alsa:usbaudio", "alsa:hdmi"],
			selectedAudioSource: "alsa:hdmi",
		});
		expect(getByRole("combobox", { name: "alsa:hdmi" })).toBe(
			container.querySelector('[data-testid="audio-source-select"]'),
		);
	});

	it("forces audio source READ-ONLY while streaming (live switch gated, Task 10)", () => {
		const { container } = mount({
			audioSources: ["alsa:usbaudio", "alsa:hdmi"],
			selectedAudioSource: "alsa:hdmi",
			isStreaming: true,
		});
		expect(
			container.querySelector('[data-testid="audio-source-select"]'),
		).toBeNull();
		const readonly = container.querySelector<HTMLElement>(
			'[data-testid="audio-source-readonly"]',
		);
		expect(readonly?.textContent).toContain("alsa:hdmi");
	});

	// Live audio belongs to the Audio card's mixer: no roadmap pill beside the picker.
	it("shows no 'Coming soon' pill beside the audio source, even with several sources while streaming", () => {
		const { container } = mount({
			audioSources: ["alsa:usbaudio", "alsa:hdmi"],
			selectedAudioSource: "alsa:hdmi",
			isStreaming: true,
		});
		const audio = container.querySelector<HTMLElement>(
			'[data-testid="source-audio"]',
		);
		// The block's one heading names it; the picked device reads beside it.
		expect(
			audio?.querySelector("#live-audio-card-title")?.textContent?.trim(),
		).toBe("Audio");
		expect(audio?.textContent).toContain("alsa:hdmi");
		expect(audio?.textContent).not.toContain("Coming soon");
	});

	it("selects another audio device from the Live screen picker before Start", async () => {
		const onSelectAudioSource = vi.fn();
		const { getByRole, findByRole } = mount({
			sources: sourcesMsg([HDMI_CAPTURE]),
			config: {
				source: HDMI_CAPTURE.id,
				pipeline: HDMI_CAPTURE.pipelineId,
				asrc: "alsa:usbaudio",
			},
			isStreaming: false,
			audioSources: ["alsa:usbaudio", "alsa:hdmi"],
			selectedAudioSource: "alsa:usbaudio",
			onSelectAudioSource,
		});

		const picker = getByRole("combobox", { name: "alsa:usbaudio" });
		await fireEvent.keyDown(picker, { key: "ArrowDown" });
		const hdmi = await findByRole("option", {
			name: (name) => name === "alsa:hdmi",
		});
		await fireEvent.pointerUp(hdmi);
		await fireEvent.click(hdmi);

		expect(onSelectAudioSource).toHaveBeenCalledTimes(1);
		expect(onSelectAudioSource).toHaveBeenCalledWith("alsa:hdmi");
	});

	it("shows an explanatory placeholder when no audio source is reported", () => {
		const { container } = mount({ audioSources: [] });
		expect(
			container.querySelector('[data-testid="audio-source-none"]'),
		).not.toBeNull();
	});

	it("fires onSelectAudioSource when a multi-source selection is made", async () => {
		const onSelectAudioSource = vi.fn();
		const { container } = mount({
			audioSources: ["alsa:usbaudio", "alsa:hdmi"],
			onSelectAudioSource,
		});
		const nativeOption = container.querySelector<HTMLOptionElement>(
			'option[value="alsa:hdmi"]',
		);
		if (nativeOption) {
			const nativeSelect = nativeOption.closest("select");
			if (nativeSelect) {
				await fireEvent.change(nativeSelect, {
					target: { value: "alsa:hdmi" },
				});
				expect(onSelectAudioSource).toHaveBeenCalledWith("alsa:hdmi");
			}
		}
	});
});

describe("SourceSection — Codec & delay affordance (one audio surface, T11)", () => {
	it("renders open-audio-dialog exactly once and dispatches onOpenAudioDialog", async () => {
		const onOpenAudioDialog = vi.fn();
		const { container } = mount({
			audioSources: ["alsa:usbaudio"],
			onOpenAudioDialog,
		});
		const buttons = container.querySelectorAll(
			'[data-testid="open-audio-dialog"]',
		);
		expect(buttons).toHaveLength(1);
		await fireEvent.click(buttons[0] as HTMLElement);
		expect(onOpenAudioDialog).toHaveBeenCalledTimes(1);
	});

	it("hides the affordance while streaming (audio surface read-only)", () => {
		const onOpenAudioDialog = vi.fn();
		const { container } = mount({
			audioSources: ["alsa:usbaudio"],
			isStreaming: true,
			onOpenAudioDialog,
		});
		expect(
			container.querySelector('[data-testid="open-audio-dialog"]'),
		).toBeNull();
	});

	it("renders no affordance when onOpenAudioDialog is not provided", () => {
		const { container } = mount({ audioSources: ["alsa:usbaudio"] });
		expect(
			container.querySelector('[data-testid="open-audio-dialog"]'),
		).toBeNull();
	});
});

describe("SourceSection — configured-but-unavailable audio source (kept)", () => {
	it("renders the configured value as a visible unavailable entry (no orphan)", () => {
		const { container } = mount({
			audioSources: ["No audio", "Pipeline default"],
			selectedAudioSource: "USB audio",
		});
		expect(
			container.querySelector('[data-testid="audio-source-select"]'),
		).not.toBeNull();
		const marker = container.querySelector<HTMLElement>(
			'[data-testid="audio-source-unavailable"]',
		);
		expect(marker).not.toBeNull();
		expect(marker?.textContent).toContain("USB audio");
	});

	it("lists the unavailable entry as non-actionable, with a reason", async () => {
		const { container } = mount({
			audioSources: ["No audio", "Pipeline default"],
			selectedAudioSource: "USB audio",
		});
		const trigger = container.querySelector<HTMLElement>(
			'[data-testid="audio-source-select"]',
		);
		await fireEvent.click(trigger as HTMLElement);
		await tick();
		const option = document.body.querySelector(
			'[data-testid="audio-option-unavailable"]',
		);
		if (option) {
			expect(option.getAttribute("aria-disabled")).toBe("true");
			expect(option.getAttribute("title")).toBeTruthy();
			expect(option.textContent).toContain("USB audio");
		} else {
			// bits-ui does not mount Select.Content under jsdom (same limitation
			// EncoderDialog.axes.test.ts documents for its resolution options). The
			// trigger still has to name the selected-but-unavailable device, which is
			// the half of the contract this environment can prove; the disabled half
			// is covered by the e2e truthfulness gate.
			const marker = container.querySelector<HTMLElement>(
				'[data-testid="audio-source-unavailable"]',
			);
			expect(marker?.textContent).toContain("USB audio");
		}
	});
});

describe("SourceSection — embedded network-ingest audio (Task 13)", () => {
	it("renders the read-only embedded state (no ALSA picker) WITH the capability", () => {
		const { container } = mount({
			audioSources: ["USB audio", "Pipeline default"],
			config: { source: "rtmp" },
			sources: sourcesMsg([netRtmp(true)]),
			capabilities: CAPS_EMBEDDED_ON,
		});
		expect(
			container.querySelector('[data-testid="audio-source-embedded"]'),
		).not.toBeNull();
		expect(
			container.querySelector('[data-testid="audio-source-select"]'),
		).toBeNull();
		expect(
			container.querySelector('[data-testid="audio-source-readonly"]'),
		).toBeNull();
	});

	// SUPERSEDES "keeps the ALSA picker WITHOUT the capability". That assertion
	// pinned the defect: `network_embedded_audio` answers whether the ENGINE can
	// ROUTE the muxed track, and the picker asks whether the SOURCE owns a card —
	// an ingest row owns none under either answer. The capability is also absent
	// from the engine-starting and engine-unavailable fallback snapshots, so the
	// old gate handed the operator a list of unrelated microphones on every engine
	// blip. The routing question keeps its own surface (IdleCockpit's roadmap
	// pill), which is why no debt marker renders here either.
	it("shows the embedded state WITHOUT the capability — an ingest row owns no card", () => {
		const { container } = mount({
			audioSources: ["USB audio", "Pipeline default"],
			config: { source: "rtmp" },
			sources: sourcesMsg([netRtmp(true)]),
			capabilities: CAPS_AUDIO_RTMP,
		});
		expect(
			container.querySelector('[data-testid="audio-source-embedded"]'),
		).not.toBeNull();
		expect(
			container.querySelector('[data-testid="audio-source-select"]'),
		).toBeNull();
		expect(
			container.querySelector('[data-debt-id="TD-embedded-audio"]'),
		).toBeNull();
	});

	// "In ANY connection state" is the operator's own wording, and the two states
	// below are the ones that reach a real board: a gateway that is up but has no
	// publisher connected, and a capability snapshot with no engine behind it.
	it("shows the embedded state while the ingest is waiting for a publisher", () => {
		for (const caps of [CAPS_EMBEDDED_ON, CAPS_AUDIO_RTMP, undefined]) {
			const { container, unmount } = mount({
				audioSources: ["USB audio", "Pipeline default"],
				config: { source: "rtmp" },
				sources: sourcesMsg([netRtmp(false)]),
				capabilities: caps,
			});
			expect(
				container.querySelector('[data-testid="audio-source-embedded"]'),
			).not.toBeNull();
			expect(
				container.querySelector('[data-testid="audio-source-select"]'),
			).toBeNull();
			unmount();
		}
	});

	it("shows the embedded state for an SRT ingest too", () => {
		const netSrt = {
			...netRtmp(true),
			id: "srt",
			pipelineId: "srt",
			labelKey: "settings.sources.srt",
			requiresGateway: "srt" as const,
		};
		const { container } = mount({
			audioSources: ["USB audio", "Pipeline default"],
			config: { source: "srt" },
			sources: sourcesMsg([netSrt]),
			capabilities: CAPS_AUDIO_RTMP,
		});
		expect(
			container.querySelector('[data-testid="audio-source-embedded"]'),
		).not.toBeNull();
		expect(
			container.querySelector('[data-testid="audio-source-select"]'),
		).toBeNull();
	});

	// "No audio" means nothing is sent, so it outranks the ingest's own sound: the
	// card says so and keeps the picker to change it back, whatever a leftover Auto
	// broadcast still reports.
	it.each(["rtmp", "srt"])(
		"says No audio and keeps the picker when No audio is chosen on a %s ingest",
		(id) => {
			const { container } = mount({
				audioSources: ["USB audio", "No audio", "Pipeline default"],
				selectedAudioSource: "No audio",
				config: { source: id, asrc: "No audio" },
				sources: sourcesMsg([{ ...netRtmp(true), id, pipelineId: id }]),
				capabilities: CAPS_EMBEDDED_ON,
				audioStatus: { resolved_asrc: null, resolved_asrc_reason: "embedded" },
			});
			expect(
				container.querySelector('[data-testid="audio-source-embedded"]'),
			).toBeNull();
			expect(
				container
					.querySelector('[data-testid="audio-source-select"]')
					?.textContent?.trim(),
			).toBe("No audio");
		},
	);

	it("says No audio, not Embedded audio, while streaming an ingest with No audio chosen", () => {
		const { container } = mount({
			audioSources: ["USB audio", "No audio", "Pipeline default"],
			selectedAudioSource: "No audio",
			config: { source: "rtmp", asrc: "No audio" },
			sources: sourcesMsg([netRtmp(true)]),
			capabilities: CAPS_EMBEDDED_ON,
			isStreaming: true,
		});
		expect(
			container.querySelector('[data-testid="audio-source-embedded"]'),
		).toBeNull();
		expect(
			container
				.querySelector('[data-testid="audio-source-readonly"]')
				?.textContent?.trim(),
		).toBe("No audio");
	});

	it("does not treat a selectable source as embedded even with the capability on", () => {
		const { container } = mount({
			audioSources: ["USB audio", "Pipeline default"],
			config: { source: "hdmi" },
			sources: sourcesMsg([COARSE_HDMI]),
			capabilities: CAPS_EMBEDDED_ON,
		});
		expect(
			container.querySelector('[data-testid="audio-source-embedded"]'),
		).toBeNull();
		expect(
			container.querySelector('[data-testid="audio-source-select"]'),
		).not.toBeNull();
	});
});

describe("SourceSection — typed audio-source model (Task 13)", () => {
	it("consumes the typed audio_sources list (pseudo read-only label)", () => {
		const { container } = mount({
			audioSources: ["Pipeline default"],
			audioSourceList: [
				{
					id: "Pipeline default",
					kind: "pipeline_default",
					labelKey: "audio.sources.pipelineDefault",
				},
			] as AudioSource[],
		});
		const readonly = container.querySelector<HTMLElement>(
			'[data-testid="audio-source-readonly"]',
		);
		expect(readonly).not.toBeNull();
		expect(readonly?.textContent).toContain("Source default (engine decides)");
	});
});

describe("SourceSection — Auto resolved preview (T6)", () => {
	it("renders the 'Auto — currently: device' resolved line when Auto is active and resolved", () => {
		const { container } = mount({
			config: { asrc: AUDIO_SOURCE_AUTO },
			audioSources: ["USB audio", "HDMI"],
			audioStatus: { resolved_asrc: "USB audio" },
		});
		const line = container.querySelector<HTMLElement>(
			'[data-testid="audio-source-auto-resolved"]',
		);
		expect(line).not.toBeNull();
		expect(line?.textContent).toContain("Auto \u2014 currently: USB audio");
	});

	it("renders an em-dash when Auto is active but unresolved (old backend)", () => {
		const { container } = mount({
			config: { asrc: AUDIO_SOURCE_AUTO },
			audioSources: ["USB audio", "HDMI"],
			audioStatus: {},
		});
		const line = container.querySelector<HTMLElement>(
			'[data-testid="audio-source-auto-resolved"]',
		);
		expect(line).not.toBeNull();
		expect(line?.textContent?.trim()).toBe("\u2014");
		// The two null cases are visually distinct: no embedded state here.
		expect(
			container.querySelector('[data-testid="audio-source-embedded"]'),
		).toBeNull();
	});

	it("renders the embedded state (not the em-dash) for the embedded reason", () => {
		const { container } = mount({
			config: { asrc: AUDIO_SOURCE_AUTO },
			audioSources: ["USB audio"],
			audioStatus: { resolved_asrc: null, resolved_asrc_reason: "embedded" },
		});
		expect(
			container.querySelector('[data-testid="audio-source-embedded"]'),
		).not.toBeNull();
		expect(
			container.querySelector('[data-testid="audio-source-auto-resolved"]'),
		).toBeNull();
	});

	it("renders the AMBIGUOUS same-device band with its candidates, and no auto-pick line", () => {
		const { container } = mount({
			config: { asrc: AUDIO_SOURCE_AUTO },
			audioSources: ["USB audio", "HDMI"],
			audioStatus: {
				resolved_asrc: null,
				resolved_asrc_reason: "ambiguous-same-device-audio",
				resolved_asrc_candidates: ["USB audio", "HDMI"],
			},
		});
		expect(
			container.querySelector('[data-testid="audio-same-device-ambiguous"]'),
		).not.toBeNull();
		expect(
			container.querySelectorAll(
				'[data-testid="audio-same-device-candidates"] li',
			),
		).toHaveLength(2);
		expect(
			container.querySelector('[data-testid="audio-source-auto-resolved"]'),
		).toBeNull();
	});

	it("renders the NO-SAME-DEVICE band instead of a silent em-dash", () => {
		const { container } = mount({
			config: { asrc: AUDIO_SOURCE_AUTO },
			audioSources: ["USB audio"],
			audioStatus: {
				resolved_asrc: null,
				resolved_asrc_reason: "no-same-device-audio",
			},
		});
		expect(
			container.querySelector('[data-testid="audio-no-same-device"]'),
		).not.toBeNull();
		expect(
			container
				.querySelector('[data-testid="audio-no-same-device"]')
				?.textContent?.trim(),
		).toBe("Current audio source unconfirmed");
		expect(
			container.querySelector('[data-testid="audio-source-auto-resolved"]'),
		).toBeNull();
		expect(
			container.querySelector('[data-testid="audio-same-device-candidates"]'),
		).toBeNull();
	});

	it("hides the idle Auto warning while the picker shows a manual choice", () => {
		const { getByTestId, queryByTestId } = mount({
			config: { asrc: AUDIO_SOURCE_AUTO },
			selectedAudioSource: "Other",
			audioSources: ["Other", "No audio"],
			audioStatus: {
				resolved_asrc: null,
				resolved_asrc_reason: "no-same-device-audio",
			},
		});
		expect(getByTestId("audio-source-select").textContent).toContain("Other");
		expect(queryByTestId("audio-no-same-device")).toBeNull();
	});

	// W4A4-F1: the HDMI-RX audio card enumerates but owns no capture PCM, so Auto
	// falls back to an explicit video-only stream. The operator must be told WHY
	// there is no audio — an "Auto → No audio" line alone reads like a choice
	// somebody made, and an em-dash reads as "still resolving".
	it("renders the NO-CAPTURE band for an input whose audio card cannot record", () => {
		const { container } = mount({
			config: { asrc: AUDIO_SOURCE_AUTO },
			audioSources: ["HDMI"],
			audioStatus: {
				resolved_asrc: "No audio",
				resolved_asrc_reason: "no-capture-audio",
			},
		});
		expect(
			container.querySelector('[data-testid="audio-no-capture"]'),
		).not.toBeNull();
		expect(
			container.querySelector('[data-testid="audio-no-same-device"]'),
		).toBeNull();
		expect(
			container.querySelector('[data-testid="audio-source-auto-resolved"]'),
		).toBeNull();
		expect(
			container.querySelector('[data-testid="audio-same-device-candidates"]'),
		).toBeNull();
	});

	it("STALE-VALUE GATE: an explicit pick shows NO Auto-resolved line despite a stale resolved_asrc", () => {
		const { container } = mount({
			config: { asrc: "USB audio" },
			audioSources: ["USB audio", "HDMI"],
			audioStatus: { resolved_asrc: "HDMI", resolved_asrc_reason: "hdmi" },
		});
		expect(
			container.querySelector('[data-testid="audio-source-auto-resolved"]'),
		).toBeNull();
	});

	it("renders the pending live-follow hint whenever pending is present (T7 slot)", () => {
		const { container } = mount({
			config: { asrc: AUDIO_SOURCE_AUTO },
			audioSources: ["USB audio", "HDMI"],
			audioStatus: {
				resolved_asrc: "USB audio",
				pending_audio_follow_asrc: "HDMI",
			},
		});
		expect(
			container.querySelector('[data-testid="audio-follow-pending"]'),
		).not.toBeNull();
	});

	it("renders NO pending hint when the pending slot is null/absent", () => {
		const { container } = mount({
			config: { asrc: AUDIO_SOURCE_AUTO },
			audioSources: ["USB audio", "HDMI"],
			audioStatus: { resolved_asrc: "USB audio" },
		});
		expect(
			container.querySelector('[data-testid="audio-follow-pending"]'),
		).toBeNull();
	});
});

describe("SourceSection — source×audio mixture matrix (M1–M6)", () => {
	it("M1: network + embedded cap → read-only embedded state, no ALSA picker", () => {
		const { container } = mount({
			audioSources: ["USB audio", "Pipeline default"],
			config: { source: "rtmp" },
			sources: sourcesMsg([netRtmp(true)]),
			capabilities: CAPS_EMBEDDED_ON,
		});
		expect(
			container.querySelector('[data-testid="audio-source-embedded"]'),
		).not.toBeNull();
		expect(
			container.querySelector('[data-testid="audio-source-select"]'),
		).toBeNull();
	});

	// M2 previously asserted the legacy ALSA picker here. The capability answers a
	// ROUTING question, not a "does this source own a card" one, so the matrix now
	// reads the same as M1 — see the superseding case in the embedded describe.
	it("M2: network WITHOUT the cap → still the embedded state, never a picker", () => {
		const { container } = mount({
			audioSources: ["USB audio", "Pipeline default"],
			config: { source: "rtmp" },
			sources: sourcesMsg([netRtmp(true)]),
			capabilities: CAPS_AUDIO_RTMP,
		});
		expect(
			container.querySelector('[data-testid="audio-source-embedded"]'),
		).not.toBeNull();
		expect(
			container.querySelector('[data-testid="audio-source-select"]'),
		).toBeNull();
	});

	it("M3: dual-USB Auto resolves to the cam's own audio → 'Auto — currently: device'", () => {
		const { container } = mount({
			config: { asrc: AUDIO_SOURCE_AUTO },
			audioSources: ["RØDE Streamer Mic", "Elgato Wave:3"],
			audioStatus: { resolved_asrc: "RØDE Streamer Mic" },
		});
		const line = container.querySelector<HTMLElement>(
			'[data-testid="audio-source-auto-resolved"]',
		);
		expect(line?.textContent).toContain(
			"Auto \u2014 currently: RØDE Streamer Mic",
		);
	});

	it("M4: HDMI video → 'Auto — currently: HDMI'", () => {
		const { container } = mount({
			config: { asrc: AUDIO_SOURCE_AUTO },
			audioSources: ["HDMI"],
			audioStatus: { resolved_asrc: "HDMI", resolved_asrc_reason: "hdmi" },
		});
		const line = container.querySelector<HTMLElement>(
			'[data-testid="audio-source-auto-resolved"]',
		);
		expect(line?.textContent).toContain("Auto \u2014 currently: HDMI");
	});

	it("M5: a disappeared selection renders the unavailable marker (config not mutated)", () => {
		const { container } = mount({
			audioSources: ["No audio", "Pipeline default"],
			selectedAudioSource: "USB audio",
		});
		const marker = container.querySelector<HTMLElement>(
			'[data-testid="audio-source-unavailable"]',
		);
		expect(marker?.textContent).toContain("USB audio");
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("M6: test-pattern/virtual → source default read-only", () => {
		const { container } = mount({ audioSources: ["Pipeline default"] });
		const readonly = container.querySelector<HTMLElement>(
			'[data-testid="audio-source-readonly"]',
		);
		expect(readonly?.textContent).toContain("Source default (engine decides)");
	});
});

// ── todo 23: capture-format selector, degraded rendering, empty state ────────

// A dual-format camera (the DJI Osmo Pocket 3 shape): ONE physical device the
// engine collapsed to a single scalar `kind`, whose two ladders are DISJOINT.
const DUAL_FORMAT: CaptureStreamSource = {
	origin: "capture",
	id: "usb-modes",
	pipelineId: "libuvch264",
	kind: "uvc_h264",
	displayName: "DJIPocket3: OsmoPocket3",
	devicePath: "/dev/video2",
	modes: [],
	inputModes: [
		{
			inputMode: "uvc_h264",
			mediaType: "video/x-h264",
			pipelineId: "libuvch264",
			modes: [
				{
					width: 1920,
					height: 1080,
					framerates: [30],
					media_type: "video/x-h264",
				},
			],
		},
		{
			inputMode: "mjpeg",
			mediaType: "image/jpeg",
			pipelineId: "usb_mjpeg",
			modes: [
				{
					width: 1920,
					height: 1080,
					framerates: [30, 60],
					media_type: "image/jpeg",
				},
			],
		},
	],
	selectedInputMode: "uvc_h264",
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	audioKind: "selectable",
	available: true,
};

describe("SourceSection — capture-format selector (todo 23)", () => {
	const H264 = "source-mode-usb-modes-uvc_h264";
	const MJPEG = "source-mode-usb-modes-mjpeg";

	async function saveMjpeg(camera = DUAL_FORMAT) {
		const save = Promise.withResolvers<unknown>();
		setConfig.mockReturnValueOnce(save.promise);
		const view = mount({
			sources: sourcesMsg([camera]),
			config: { source: camera.id, input_mode: "uvc_h264" },
		});
		await fireEvent.click(view.getByTestId(MJPEG));
		expect(view.getByTestId(MJPEG).getAttribute("aria-checked")).toBe("true");
		await view.rerender({
			config: { source: camera.id, input_mode: "mjpeg" },
		});
		save.resolve({ success: true, applied: { input_mode: "mjpeg" } });
		await waitFor(() => expect(getFieldState("input_mode")).toBe("applied"));
		await tick();
		expect(view.getByTestId(MJPEG).getAttribute("aria-checked")).toBe("true");
		return view;
	}

	afterEach(() => {
		setConfig.mockClear();
		destroyFieldSyncState();
	});

	it("renders one option per advertised format, H.264 pre-selected", () => {
		const { container } = mount({
			sources: sourcesMsg([DUAL_FORMAT]),
			config: { source: DUAL_FORMAT.id },
		});
		const group = container.querySelector<HTMLElement>(
			'[data-testid="source-modes-usb-modes"]',
		);
		if (!group) throw new Error("mode selector not rendered");

		const h264 = container.querySelector<HTMLElement>(
			'[data-testid="source-mode-usb-modes-uvc_h264"]',
		);
		const mjpeg = container.querySelector<HTMLElement>(
			'[data-testid="source-mode-usb-modes-mjpeg"]',
		);
		expect(h264?.dataset.active).toBe("true");
		expect(mjpeg?.dataset.active).toBe("false");
		// Labels resolve through the EXISTING per-kind key family — never a literal.
		expect(h264?.textContent?.trim()).toBe("UVC H.264");
		expect(mjpeg?.textContent?.trim()).toBe("UVC \u00b7 MJPEG");
	});

	it("does NOT render a selector for a single-format device", () => {
		const { container } = mount({
			sources: sourcesMsg([RODE]),
			config: { source: RODE.id },
		});
		expect(
			container.querySelector('[data-testid="source-modes-usb"]'),
		).toBeNull();
	});

	it("picking MJPEG persists input_mode through the field-sync lock", async () => {
		setConfig.mockImplementationOnce(
			async () =>
				({ success: true, applied: { input_mode: "mjpeg" } }) as unknown,
		);
		const { container } = mount({
			sources: sourcesMsg([DUAL_FORMAT]),
			config: { source: DUAL_FORMAT.id },
		});
		const mjpeg = container.querySelector<HTMLElement>(
			'[data-testid="source-mode-usb-modes-mjpeg"]',
		);
		if (!mjpeg) throw new Error("MJPEG option not rendered");

		await fireEvent.click(mjpeg);
		await waitFor(() =>
			expect(setConfig).toHaveBeenCalledWith({ input_mode: "mjpeg" }),
		);
		await waitFor(() => expect(getFieldState("input_mode")).toBe("applied"));
	});

	it("keeps MJPEG selected after save until the camera roster confirms it", async () => {
		const save = Promise.withResolvers<unknown>();
		setConfig.mockReturnValueOnce(save.promise);
		const { getByTestId, rerender } = mount({
			sources: sourcesMsg([DUAL_FORMAT]),
			config: { source: DUAL_FORMAT.id, input_mode: "uvc_h264" },
		});
		const mjpeg = () => getByTestId("source-mode-usb-modes-mjpeg");
		await fireEvent.click(mjpeg());
		await rerender({
			sources: sourcesMsg([{ ...DUAL_FORMAT }]),
			config: { source: DUAL_FORMAT.id, input_mode: "mjpeg" },
		});
		expect(mjpeg().getAttribute("aria-checked")).toBe("true");

		save.resolve({ success: true, applied: { input_mode: "mjpeg" } });
		await waitFor(() => expect(getFieldState("input_mode")).toBe("applied"));
		await tick();
		expect(mjpeg().getAttribute("aria-checked")).toBe("true");

		await rerender({
			sources: sourcesMsg([{ ...DUAL_FORMAT, selectedInputMode: "mjpeg" }]),
		});
		expect(mjpeg().dataset.active).toBe("true");
		await rerender({ sources: sourcesMsg([DUAL_FORMAT]) });
		expect(mjpeg().getAttribute("aria-checked")).toBe("false");
	});

	it.each([
		["MJPEG", ["mjpeg"]],
		["MJPEG, H.264, MJPEG", ["mjpeg", "uvc_h264", "mjpeg"]],
	] as const)(
		"keeps the last pick for %s inside one round trip, list before reply",
		async (_, modes) => {
			const saves = modes.map((mode) => ({
				mode,
				reply: Promise.withResolvers<unknown>(),
			}));
			const { getByTestId, rerender } = mount({
				sources: sourcesMsg([DUAL_FORMAT]),
				config: { source: DUAL_FORMAT.id, input_mode: "uvc_h264" },
			});
			const checked = () => getByTestId(MJPEG).getAttribute("aria-checked");
			for (const { mode, reply } of saves) {
				setConfig.mockReturnValueOnce(reply.promise);
				await fireEvent.click(getByTestId(mode === "mjpeg" ? MJPEG : H264));
			}
			expect(setConfig).toHaveBeenCalledTimes(saves.length);

			for (const { mode, reply } of saves) {
				await rerender({
					config: { source: DUAL_FORMAT.id, input_mode: mode },
				});
				await tick();
				expect(checked()).toBe("true");
				await rerender({
					sources: sourcesMsg([{ ...DUAL_FORMAT, selectedInputMode: mode }]),
				});
				await tick();
				expect(checked()).toBe("true");
				reply.resolve({ success: true, applied: { input_mode: mode } });
				await tick();
				await tick();
				expect(checked()).toBe("true");
			}
			await waitFor(() => expect(getFieldState("input_mode")).toBe("applied"));

			// The latest reply hands control back to the already received list.
			await rerender({ sources: sourcesMsg([DUAL_FORMAT]) });
			expect(checked()).toBe("false");
		},
	);

	it.each([
		[
			"another client saves H.264",
			{ source: DUAL_FORMAT.id, input_mode: "uvc_h264" },
		],
		["the saved mode is cleared", { source: DUAL_FORMAT.id }],
	] as const)("releases unconfirmed MJPEG when %s", async (_, config) => {
		const { getByTestId, rerender } = await saveMjpeg();
		await rerender({ config });
		expect(getByTestId(H264).getAttribute("aria-checked")).toBe("true");
	});

	it("keeps the H.264 re-pick through a late MJPEG roster", async () => {
		const { getByTestId, rerender } = await saveMjpeg();
		const save = Promise.withResolvers<unknown>();
		setConfig.mockReturnValueOnce(save.promise);
		await fireEvent.click(getByTestId(H264));
		expect(getByTestId(H264).getAttribute("aria-checked")).toBe("true");
		await rerender({
			config: { source: DUAL_FORMAT.id, input_mode: "uvc_h264" },
		});
		save.resolve({ success: true, applied: { input_mode: "uvc_h264" } });
		await waitFor(() => expect(getFieldState("input_mode")).toBe("applied"));

		await rerender({
			sources: sourcesMsg([{ ...DUAL_FORMAT, selectedInputMode: "mjpeg" }]),
		});
		expect(getByTestId(H264).getAttribute("aria-checked")).toBe("true");
	});

	it("does not carry a saved pick to another camera reusing the row", async () => {
		const { getByTestId, rerender } = await saveMjpeg({
			...DUAL_FORMAT,
			stableId: "original",
		});
		expect(getByTestId("source-mode-usb-modes-mjpeg").dataset.active).toBe(
			"true",
		);
		await rerender({
			sources: sourcesMsg([{ ...DUAL_FORMAT, stableId: "replacement" }]),
		});
		expect(getByTestId("source-mode-usb-modes-uvc_h264").dataset.active).toBe(
			"true",
		);
	});

	it("drops a pending pick when switching camera IDs without stable IDs", async () => {
		const other = {
			...DUAL_FORMAT,
			id: "usb-b",
			displayName: "Camera B",
			devicePath: "/dev/video4",
		};
		const save = Promise.withResolvers<unknown>();
		setConfig.mockReturnValueOnce(save.promise);
		const { getByTestId, rerender } = mount({
			sources: sourcesMsg([DUAL_FORMAT, other]),
			config: { source: DUAL_FORMAT.id, input_mode: "uvc_h264" },
		});
		await fireEvent.click(getByTestId(MJPEG));
		expect(getByTestId(MJPEG).getAttribute("aria-checked")).toBe("true");
		await rerender({ config: { source: other.id } });
		expect(getByTestId(MJPEG).getAttribute("aria-checked")).toBe("false");
		expect(getByTestId("source-mode-usb-b-uvc_h264").dataset.active).toBe(
			"true",
		);

		await rerender({
			config: { source: DUAL_FORMAT.id, input_mode: "mjpeg" },
		});
		save.resolve({ success: true, applied: { input_mode: "mjpeg" } });
		await waitFor(() => expect(getFieldState("input_mode")).toBe("applied"));
		expect(getByTestId(H264).getAttribute("aria-checked")).toBe("true");
		expect(getByTestId("source-mode-usb-b-mjpeg").dataset.active).toBe("false");
	});

	it.each([
		["lost", { lost: true }],
		["unavailable", { available: false }],
	] as const)(
		"does not restore a pick when the %s camera returns",
		async (_, state) => {
			const { getByTestId, rerender } = await saveMjpeg();
			await rerender({ sources: sourcesMsg([{ ...DUAL_FORMAT, ...state }]) });
			await rerender({ sources: sourcesMsg([{ ...DUAL_FORMAT }]) });
			expect(getByTestId(H264).getAttribute("aria-checked")).toBe("true");
		},
	);

	it("does not restore a withdrawn format when it is offered again", async () => {
		const { getByTestId, queryByTestId, rerender } = await saveMjpeg();
		const inputModes = DUAL_FORMAT.inputModes?.slice(0, 1);
		await rerender({ sources: sourcesMsg([{ ...DUAL_FORMAT, inputModes }]) });
		expect(queryByTestId(MJPEG)).toBeNull();
		await rerender({ sources: sourcesMsg([{ ...DUAL_FORMAT }]) });
		expect(getByTestId(H264).getAttribute("aria-checked")).toBe("true");
	});

	it("an older failed save cannot clear a newer H.265 pick", async () => {
		const camera: CaptureStreamSource = {
			...DUAL_FORMAT,
			inputModes: [
				...(DUAL_FORMAT.inputModes ?? []),
				{
					inputMode: "uvc_h265",
					mediaType: "video/x-h265",
					pipelineId: "libuvch265",
					modes: DUAL_CODEC.modes.slice(0, 1),
				},
			],
		};
		const older = Promise.withResolvers<unknown>();
		const newer = Promise.withResolvers<unknown>();
		setConfig
			.mockReturnValueOnce(older.promise)
			.mockReturnValueOnce(newer.promise);
		const { getByTestId, rerender } = mount({
			sources: sourcesMsg([camera]),
			config: { source: camera.id, input_mode: "uvc_h264" },
		});
		const h265 = getByTestId("source-mode-usb-modes-uvc_h265");
		await fireEvent.click(getByTestId(MJPEG));
		await fireEvent.click(h265);
		expect(h265.getAttribute("aria-checked")).toBe("true");
		older.resolve({ success: false, error: "input_mode_unsupported" });
		await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
		expect(h265.getAttribute("aria-checked")).toBe("true");
		expect(getFieldState("input_mode")).toBe("applying");

		await rerender({ config: { source: camera.id, input_mode: "uvc_h265" } });
		newer.resolve({ success: true, applied: { input_mode: "uvc_h265" } });
		await waitFor(() => expect(getFieldState("input_mode")).toBe("applied"));
		expect(h265.getAttribute("aria-checked")).toBe("true");
	});

	it("an older successful MJPEG save cannot settle a newer H.265 pick", async () => {
		const camera: CaptureStreamSource = {
			...DUAL_FORMAT,
			inputModes: [
				...(DUAL_FORMAT.inputModes ?? []),
				{
					inputMode: "uvc_h265",
					mediaType: "video/x-h265",
					pipelineId: "libuvch265",
					modes: DUAL_CODEC.modes.slice(0, 1),
				},
			],
		};
		const older = Promise.withResolvers<unknown>();
		const newer = Promise.withResolvers<unknown>();
		setConfig
			.mockReturnValueOnce(older.promise)
			.mockReturnValueOnce(newer.promise);
		const { getByTestId, rerender } = mount({
			sources: sourcesMsg([camera]),
			config: { source: camera.id, input_mode: "uvc_h264" },
		});
		const h265 = getByTestId("source-mode-usb-modes-uvc_h265");
		await fireEvent.click(getByTestId(MJPEG));
		await fireEvent.click(h265);

		older.resolve({ success: true, applied: { input_mode: "mjpeg" } });
		await older.promise;
		await tick();
		expect(getFieldState("input_mode")).toBe("applying");
		expect(h265.getAttribute("aria-checked")).toBe("true");

		await rerender({ config: { source: camera.id, input_mode: "uvc_h265" } });
		newer.resolve({ success: true, applied: { input_mode: "uvc_h265" } });
		await waitFor(() => expect(getFieldState("input_mode")).toBe("applied"));
		expect(h265.getAttribute("aria-checked")).toBe("true");
	});

	it("a rejected format change surfaces a calm error and reverts the lock", async () => {
		setConfig.mockImplementationOnce(
			async () =>
				({ success: false, error: "input_mode_unsupported" }) as unknown,
		);
		const { container } = mount({
			sources: sourcesMsg([DUAL_FORMAT]),
			config: { source: DUAL_FORMAT.id, input_mode: "uvc_h264" },
		});
		await fireEvent.click(
			container.querySelector<HTMLElement>(
				'[data-testid="source-mode-usb-modes-mjpeg"]',
			) as HTMLElement,
		);
		await waitFor(() => expect(toastError).toHaveBeenCalled());
		await waitFor(() => expect(getFieldState("input_mode")).toBe("failed"));
		expect(
			container
				.querySelector('[data-input-mode="uvc_h264"]')
				?.getAttribute("aria-checked"),
		).toBe("true");
	});

	it("locks the selector while streaming — the format is baked into the graph", () => {
		const { container } = mount({
			sources: sourcesMsg([DUAL_FORMAT]),
			config: { source: DUAL_FORMAT.id },
			isStreaming: true,
		});
		const mjpeg = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-mode-usb-modes-mjpeg"]',
		);
		expect(mjpeg?.disabled).toBe(true);
	});

	it("ends the format choices with their help, beside them on one line", () => {
		const { container } = mount({
			sources: sourcesMsg([DUAL_FORMAT]),
			config: {},
		});
		const group = container.querySelector<HTMLElement>(
			'[data-testid="source-modes-usb-modes"]',
		);
		const choices = group?.querySelector<HTMLElement>('[role="radiogroup"]');
		const help = group?.querySelector<HTMLElement>(
			'[data-testid="source-mode-info-usb-modes"]',
		);
		if (!group || !choices || !help)
			throw new Error("format group not rendered");

		expect(choices.querySelectorAll('[role="radio"]')).toHaveLength(2);
		expect(choices.nextElementSibling).toBe(help);
		// The heading is text alone: the only controls in the group are the choices and the help.
		expect(
			[...group.querySelectorAll("button")].filter(
				(button) => button !== help && !choices.contains(button),
			),
		).toEqual([]);
	});

	it("shows the restart note only while a format can be picked", () => {
		const shown = (props: Record<string, unknown>) => {
			const { container, unmount } = mount({
				sources: sourcesMsg([DUAL_FORMAT]),
				...props,
			});
			const group = container.querySelector(
				'[data-testid="source-modes-usb-modes"]',
			);
			if (!group) throw new Error("mode selector not rendered");
			const note = group.querySelector(
				':scope > [data-testid="source-mode-note-usb-modes"]',
			);
			const help = group.querySelector(
				'[data-testid="source-mode-info-usb-modes"]',
			);
			unmount();
			return { note: note !== null, help: help !== null };
		};

		expect(shown({ config: {} })).toEqual({ note: true, help: true });
		expect(shown({ config: { source: DUAL_FORMAT.id } })).toEqual({
			note: true,
			help: true,
		});
		// Locked choices (live, or the camera gone) take the note away; the "?" stays.
		expect(
			shown({ config: { source: DUAL_FORMAT.id }, isStreaming: true }),
		).toEqual({ note: false, help: true });
		expect(
			shown({
				sources: sourcesMsg([{ ...DUAL_FORMAT, lost: true }]),
				config: {},
			}),
		).toEqual({ note: false, help: true });
	});
});

describe("SourceSection — degraded SELECTED leg (todo 23)", () => {
	const DEGRADED: CaptureStreamSource = {
		...DUAL_FORMAT,
		degraded: { code: "capture_video_error", reason: "v4l2 read timeout" },
	};

	it("renders a degraded band with the engine's reason as a diagnostic detail", () => {
		const { container } = mount({
			sources: sourcesMsg([DEGRADED]),
			config: { source: DEGRADED.id },
		});
		const band = container.querySelector<HTMLElement>(
			'[data-testid="source-degraded-banner"]',
		);
		if (!band) throw new Error("degraded band not rendered");
		expect(band.dataset.degradedCode).toBe("capture_video_error");
		expect(
			container.querySelector('[data-testid="source-degraded-reason"]')
				?.textContent,
		).toContain("v4l2 read timeout");
	});

	it("is VISUALLY DISTINCT from Lost — different testid, colour AND glyph", () => {
		const { container } = mount({
			sources: sourcesMsg([DEGRADED]),
			config: { source: DEGRADED.id },
		});
		const degradedBadge = container.querySelector<HTMLElement>(
			'[data-testid="source-degraded-usb-modes"]',
		);
		if (!degradedBadge) throw new Error("degraded badge not rendered");
		// Amber warning register, never the destructive red the Lost badge owns —
		// the two call for opposite operator actions and must never be confusable.
		expect(degradedBadge.className).toContain("status-warning");
		expect(degradedBadge.className).not.toContain("destructive");
		// No Lost badge and no Lost band on a device that is merely struggling.
		expect(
			container.querySelector('[data-testid="source-lost-usb-modes"]'),
		).toBeNull();
		expect(
			container.querySelector('[data-testid="source-lost-banner"]'),
		).toBeNull();

		const lost = mount({
			sources: sourcesMsg([{ ...DUAL_FORMAT, lost: true }]),
			config: { source: DUAL_FORMAT.id },
		});
		const lostBadge = lost.container.querySelector<HTMLElement>(
			'[data-testid="source-lost-usb-modes"]',
		);
		if (!lostBadge) throw new Error("lost badge not rendered");
		expect(lostBadge.className).toContain("destructive");
		expect(lostBadge.className).not.toContain("status-warning");
		// Colour is reinforcement, never the sole signal: the glyphs differ too.
		expect(lostBadge.querySelector("svg")?.outerHTML).not.toBe(
			degradedBadge.querySelector("svg")?.outerHTML,
		);
	});

	it("renders the TOP-LEVEL mirror when the degraded row has disappeared", () => {
		// A device that degrades and is THEN unplugged has no row left to hang the
		// state on; `degradedSelected` is what makes it survive the row.
		const { container } = mount({
			sources: {
				hardware: "rk3588",
				sources: [HDMI_CAPTURE],
				degradedSelected: { code: "capture_video_error", reason: "gone" },
			},
			config: { source: HDMI_CAPTURE.id },
		});
		expect(
			container.querySelector('[data-testid="source-degraded-banner"]'),
		).not.toBeNull();
	});

	it("renders NOTHING when no degraded state is reported (absent ≠ error)", () => {
		const { container } = mount({
			sources: sourcesMsg([DUAL_FORMAT]),
			config: { source: DUAL_FORMAT.id },
		});
		expect(
			container.querySelector('[data-testid="source-degraded-banner"]'),
		).toBeNull();
	});

	// Each engine cause calls for a different operator action, so the copy splits.
	function activeEncodeWithCause(cause: string | undefined) {
		return {
			codec: "h264",
			resolution: "1920x1080",
			framerate: 30,
			active_input: DEGRADED.id,
			capture: {
				state: "degraded",
				live_inputs: [],
				degraded_inputs: [
					{ input_id: DEGRADED.id, ...(cause ? { cause } : {}) },
				],
				failover_rate_policy: "retime",
			},
		};
	}

	function degradedBody(container: HTMLElement): string {
		const body = container.querySelector<HTMLElement>(
			'[data-testid="source-degraded-banner-body"]',
		);
		if (!body) throw new Error("degraded body not rendered");
		return body.textContent ?? "";
	}

	it("picks cause-specific copy from the engine's degraded_inputs cause", () => {
		const cases: Array<[string, string]> = [
			["no_signal", "isn't carrying a signal"],
			["negotiation_failed", "signal format"],
			["device_busy", "busy"],
			["unsupported-format", "format"],
			["interlaced-unsupported", "interlaced"],
			["source-changed", "changed"],
		];
		for (const [cause, fragment] of cases) {
			const { container, unmount } = mount({
				sources: sourcesMsg([DEGRADED]),
				config: { source: DEGRADED.id },
				activeEncode: activeEncodeWithCause(cause),
			});
			const band = container.querySelector<HTMLElement>(
				'[data-testid="source-degraded-banner"]',
			);
			expect(band?.dataset.degradedCause).toBe(cause);
			expect(degradedBody(container).toLowerCase()).toContain(fragment);
			unmount();
		}
	});

	it("falls back to the generic body for an unknown cause and when no cause is reported", () => {
		for (const cause of ["something_new", undefined]) {
			const { container, unmount } = mount({
				sources: sourcesMsg([DEGRADED]),
				config: { source: DEGRADED.id },
				activeEncode: activeEncodeWithCause(cause),
			});
			const band = container.querySelector<HTMLElement>(
				'[data-testid="source-degraded-banner"]',
			);
			expect(band?.dataset.degradedCause).toBeUndefined();
			expect(degradedBody(container)).toContain(
				"The device is still connected, but the encoder reported a problem",
			);
			unmount();
		}
	});

	it("ignores a cause reported for a DIFFERENT input than the selected one", () => {
		const { container } = mount({
			sources: sourcesMsg([DEGRADED]),
			config: { source: DEGRADED.id },
			activeEncode: {
				...activeEncodeWithCause("no_signal"),
				capture: {
					state: "degraded",
					live_inputs: [DEGRADED.id],
					degraded_inputs: [{ input_id: "some-other-cam", cause: "no_signal" }],
					failover_rate_policy: "retime",
				},
			},
		});
		const band = container.querySelector<HTMLElement>(
			'[data-testid="source-degraded-banner"]',
		);
		expect(band?.dataset.degradedCause).toBeUndefined();
	});
});

describe("SourceSection — empty state + lost-banner scoping (todo 23)", () => {
	it("renders ONE generic empty state, not per-pipeline placeholder rows", () => {
		const { container } = mount({ sources: sourcesMsg([]) });
		const empty = container.querySelector<HTMLElement>(
			'[data-testid="source-empty"]',
		);
		if (!empty) throw new Error("empty state not rendered");
		expect(empty.textContent).toMatch(/no inputs detected/i);
		expect(container.querySelectorAll("[data-origin]")).toHaveLength(0);
		expect(container.querySelector('[data-testid="source-list"]')).toBeNull();
		// A device that was never streamed produces no row (todo 22), so an empty
		// list must never carry a lost banner either.
		expect(
			container.querySelector('[data-testid="source-lost-banner"]'),
		).toBeNull();
	});

	it("says NOTHING before the sources snapshot arrives", () => {
		// `undefined` is "we do not know yet", which is not the same claim as
		// "there are no inputs" — rendering the empty state here would be a lie.
		const { container } = mount({ sources: undefined });
		expect(container.querySelector('[data-testid="source-empty"]')).toBeNull();
	});

	it("names the remembered-device relationship on the lost banner", () => {
		const { container } = mount({
			sources: sourcesMsg([{ ...RODE, lost: true }]),
		});
		expect(
			container.querySelector('[data-testid="source-lost-banner-remembered"]')
				?.textContent,
		).toMatch(/last stream/i);
	});

	it("renders no lost banner when every listed device is present", () => {
		const { container } = mount({ sources: sourcesMsg([RODE, HDMI_CAPTURE]) });
		expect(
			container.querySelector('[data-testid="source-lost-banner-remembered"]'),
		).toBeNull();
	});
});

describe("SourceSection — a source that brings its own audio has no device to pick", () => {
	async function selectRtmp(
		config: Record<string, unknown>,
		extra: Record<string, unknown> = {},
	) {
		const { container } = mount({
			sources: sourcesMsg([RODE, netRtmp(true)]),
			config,
			...extra,
		});
		const btn = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-network-ingest-select-rtmp"]',
		);
		expect(btn).not.toBeNull();
		if (btn) await fireEvent.click(btn);
	}

	async function selectRode(
		config: Record<string, unknown>,
		extra: Record<string, unknown> = {},
	) {
		const { container } = mount({
			sources: sourcesMsg([RODE, netRtmp(true)]),
			config,
			...extra,
		});
		const btn = container.querySelector<HTMLButtonElement>(
			'[data-testid="source-select-usb"]',
		);
		expect(btn).not.toBeNull();
		if (btn) await fireEvent.click(btn);
	}

	it("clears a device pick onto Auto when the ingest row is selected", async () => {
		setConfig.mockResolvedValue({
			success: true,
			applied: { source: "rtmp", asrc: AUDIO_SOURCE_AUTO },
		});
		await selectRtmp({ source: "usb", asrc: "DJI Mic Mini" });

		expect(setConfig).toHaveBeenCalledWith({
			source: "rtmp",
			asrc: AUDIO_SOURCE_AUTO,
		});
	});

	it("restores nothing when the operator returns to a capture source", async () => {
		setConfig.mockResolvedValue({
			success: true,
			applied: { source: "rtmp", asrc: AUDIO_SOURCE_AUTO },
		});
		await selectRtmp({ source: "usb", asrc: "DJI Mic Mini" });

		setConfig.mockResolvedValue({ success: true, applied: { source: "usb" } });
		await selectRode({ source: "rtmp", asrc: AUDIO_SOURCE_AUTO });

		expect(setConfig).toHaveBeenLastCalledWith({ source: "usb" });
	});

	it("leaves an operator's own pick on the ingest row alone", async () => {
		setConfig.mockResolvedValue({ success: true, applied: { source: "rtmp" } });
		await selectRtmp({ source: "usb", asrc: "No audio" });
		expect(setConfig).toHaveBeenLastCalledWith({ source: "rtmp" });
	});

	// The selection's owner derives what the picker RENDERS from its own shadow of
	// `asrc`, so a source switch that writes that field behind its back leaves the
	// picker naming a device the board already replaced. Board-measured: the picker
	// read "DJI MIC MINI" for 16s while the device held `Auto` and metered HDMI.
	it("tells the selection's owner when the switch rewrote asrc", async () => {
		const onAudioSelectionApplied = vi.fn();
		setConfig.mockResolvedValue({
			success: true,
			applied: { source: "rtmp", asrc: AUDIO_SOURCE_AUTO },
		});
		await selectRtmp(
			{ source: "usb", asrc: "DJI Mic Mini" },
			{ onAudioSelectionApplied },
		);

		expect(onAudioSelectionApplied).toHaveBeenCalledWith(AUDIO_SOURCE_AUTO);
	});

	// Silence is only correct when the write left `asrc` alone — announcing an
	// unchanged field would make the owner adopt a value it was never sent.
	it("stays silent when the switch left asrc alone", async () => {
		const onAudioSelectionApplied = vi.fn();
		setConfig.mockResolvedValue({ success: true, applied: { source: "rtmp" } });
		await selectRtmp(
			{ source: "usb", asrc: "No audio" },
			{ onAudioSelectionApplied },
		);

		expect(setConfig).toHaveBeenLastCalledWith({ source: "rtmp" });
		expect(onAudioSelectionApplied).not.toHaveBeenCalled();
	});

	it("stays silent when the device refused the write", async () => {
		const onAudioSelectionApplied = vi.fn();
		setConfig.mockResolvedValue({ success: false, error: "unknown_source" });
		await selectRtmp(
			{ source: "usb", asrc: "DJI Mic Mini" },
			{ onAudioSelectionApplied },
		);

		expect(onAudioSelectionApplied).not.toHaveBeenCalled();
	});
});

it.each([
	["en", [RODE], "1 device disconnected"],
	["ar", [RODE, DUAL_FORMAT], "2 جهازان غير متصلين"],
] as const)(
	"inflects the lost-source count in %s without losing device names",
	(locale, devices, expected) => {
		setLocale(locale);
		try {
			const { getByTestId } = mount({
				sources: sourcesMsg(
					devices.map((device) => ({ ...device, lost: true })),
				),
			});
			expect(getByTestId("source-lost-banner-title").textContent?.trim()).toBe(
				expected,
			);
			for (const device of devices)
				expect(getByTestId("source-lost-banner").textContent).toContain(
					device.displayName,
				);
		} finally {
			setLocale("en");
		}
	},
);
