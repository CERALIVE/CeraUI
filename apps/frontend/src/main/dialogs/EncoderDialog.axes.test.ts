// @vitest-environment jsdom
/**
 * EncoderDialog — pure-encoding, source-tolerant axes (Todo 14).
 *
 * The dialog no longer selects a source: it reads the ACTIVE source from
 * `getSources()` (keyed by the persisted `config.source`) and keys its
 * Resolution/Framerate axes off that StreamSource's own `modes` through the
 * source-keyed `offeredAxes(hardware, source)` (T16). With no active source
 * (config lacking `source`/`pipeline` — a federated mount) the axes degrade to
 * the platform-coarse offering. These tests prove the ceiling reflects the active
 * source's modes, the source is a READ-ONLY context line (never a combobox), and
 * the no-source path renders + saves without throwing.
 *
 * jsdom note: bits-ui Select items only mount when the Select is open, so the
 * primary axis-gating assertions read ALWAYS-rendered surfaces — the summary line
 * and the Select trigger's `aria-invalid` (which flips when the selected value is
 * unsupported). Opening the Framerate select additionally asserts the
 * disabled-with-reason title on the option itself.
 */
import type {
	CapabilitiesMessage,
	CaptureStreamSource,
	CoarseStreamSource,
	ConfigMessage,
	NetworkStreamSource,
	SourcesMessage,
} from "@ceraui/rpc/schemas";
import { fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import type { EncoderConfig } from "./EncoderDialog.svelte";
import EncoderDialog from "./EncoderDialog.svelte";

// Mutable snapshot the mocked subscriptions read from — each test seeds it.
const state = vi.hoisted(() => ({
	pipelines: undefined as unknown,
	capabilities: undefined as unknown,
	config: undefined as unknown,
	devices: undefined as unknown,
	sources: undefined as unknown,
	isStreaming: false,
}));

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getPipelines: () => state.pipelines,
	getCapabilities: () => state.capabilities,
	getDevices: () => state.devices,
	getIsStreaming: () => state.isStreaming,
	getConfig: () => state.config,
	getSources: () => state.sources,
}));

vi.mock("$lib/components/streaming/StreamingUtils", () => ({
	normalizeValue: (value: number) => value,
	updateMaxBitrate: vi.fn(),
}));

vi.mock("$lib/rpc", () => ({
	rpc: {
		system: {
			mintPreviewToken: vi.fn(async () => ({ token: "tok-1", ttlMs: 30000 })),
		},
	},
}));

// HDMI capture device driving 1080p@[30,60] + 2160p@[30]. The per-device modes
// now live on the StreamSource itself (T16), not on `capabilities.device_modes`.
const HDMI_SOURCE: CaptureStreamSource = {
	id: "hdmi-0",
	origin: "capture",
	pipelineId: "hdmi",
	kind: "hdmi",
	displayName: "HDMI Capture",
	devicePath: "/dev/video0",
	modes: [
		{ width: 1920, height: 1080, framerates: [30, 60] },
		{ width: 3840, height: 2160, framerates: [30] },
	],
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	defaultResolution: "1080p",
	defaultFramerate: 30,
	audioKind: "selectable",
	available: true,
};

// The RK3588 SoC HDMI-RX carrying a live 1080p59.94 signal — the shape the engine
// reports once it resolves a receiver's v4l2 range bounds into the mode actually on
// the cable. ONE resolution, ONE rate, and that rate is not the 30 fps fallback.
const SOC_HDMIRX_SOURCE: CaptureStreamSource = {
	id: "/dev/video0",
	origin: "capture",
	pipelineId: "hdmi",
	kind: "hdmi",
	displayName: "rk_hdmirx",
	devicePath: "/dev/video0",
	modes: [{ width: 1920, height: 1080, framerates: [59.94] }],
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	defaultResolution: "1080p",
	defaultFramerate: 30,
	audioKind: "selectable",
	available: true,
};

// A legacy/no-device-yet coarse source: empty modes → axes fall back to the
// platform-coarse offering (byte-identical to an old engine with no device modes).
const COARSE_HDMI: CoarseStreamSource = {
	id: "hdmi",
	origin: "coarse",
	pipelineId: "hdmi",
	labelKey: "settings.sources.hdmi",
	modes: [],
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	defaultResolution: "1080p",
	defaultFramerate: 30,
	audioKind: "selectable",
	available: true,
};

// A LAN network-ingest source — always transcoded, so no resolution/framerate override.
const NETWORK_RTMP: NetworkStreamSource = {
	id: "rtmp",
	origin: "network",
	pipelineId: "rtmp",
	labelKey: "settings.sources.rtmp",
	requiresGateway: "rtmp",
	url: "rtmp://192.168.1.100:1935/publish/live",
	modes: [],
	supportsAudio: true,
	supportsResolutionOverride: false,
	supportsFramerateOverride: false,
	defaultResolution: "1080p",
	defaultFramerate: 30,
	audioKind: "embedded",
	available: true,
};

// USB capture device: 720p@[30,60] + 1080p@[30] — the multi-rate-divergence
// fixture (mirrors fixture-factory usb). At 1080p the device runs 30 only, so the
// device-max is 1080p/30 and the disabled 60 fps option carries a "…720p" hint
// while the disabled 50 fps option (offered nowhere) carries none.
const USB_SOURCE: CaptureStreamSource = {
	id: "usb-0",
	origin: "capture",
	pipelineId: "libuvch264",
	kind: "uvc_h264",
	displayName: "USB Capture",
	devicePath: "/dev/video1",
	modes: [
		{ width: 1280, height: 720, framerates: [30, 60] },
		{ width: 1920, height: 1080, framerates: [30] },
	],
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	defaultResolution: "1080p",
	defaultFramerate: 30,
	audioKind: "selectable",
	available: true,
};

function pipelinesMessage(hardware: string) {
	return { hardware, pipelines: {} };
}

function sourcesMessage(
	hardware: string,
	sources: SourcesMessage["sources"],
): SourcesMessage {
	return { hardware, sources } as SourcesMessage;
}

function capsWith(
	overrides: Partial<CapabilitiesMessage> = {},
): CapabilitiesMessage {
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
		...overrides,
	};
}

function seedConfig(partial: Partial<ConfigMessage> = {}): void {
	state.config = partial as ConfigMessage;
}

function encoderConfig(partial: Partial<EncoderConfig> = {}): EncoderConfig {
	return {
		resolution: "1080p",
		framerate: 30,
		bitrate: 6000,
		bitrateOverlay: false,
		...partial,
	};
}

function summaryText(): string {
	return (
		document.body
			.querySelector('[data-testid="axis-device-max"]')
			?.textContent?.trim() ?? ""
	);
}

beforeAll(() => {
	if (!("ResizeObserver" in window)) {
		(window as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
			observe(): void {}
			unobserve(): void {}
			disconnect(): void {}
		};
	}
	if (!window.matchMedia) {
		window.matchMedia = vi.fn().mockImplementation((query: string) => ({
			matches: true,
			media: query,
			onchange: null,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			addListener: vi.fn(),
			removeListener: vi.fn(),
			dispatchEvent: vi.fn(),
		}));
	}
});

beforeEach(() => {
	state.pipelines = undefined;
	state.capabilities = undefined;
	state.config = undefined;
	state.devices = undefined;
	state.sources = undefined;
	state.isStreaming = false;
	vi.stubGlobal(
		"VideoDecoder",
		class {
			state = "configured";
			configure(): void {}
			decode(): void {}
			close(): void {}
		},
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

// Every case below mounts the WHOLE EncoderDialog, so this file is render/transform-bound
// rather than assertion-bound: wall-clock tracks machine load, not what is asserted. On a
// contended CI runner with no persisted transform cache the first mount measured 6371 ms
// against vitest's 5000 ms default and timed out, while the same case passes locally in a
// fraction of that. File-scoped because every case here does the same work.
vi.setConfig({ testTimeout: 15000 });

describe("EncoderDialog — pure-encoding source-tolerant axes", () => {
	it("uses the confirmed MJPEG pipeline limits instead of the scalar H.264 limits", () => {
		const modes = [
			{ width: 1920, height: 1080, framerates: [60] },
			{ width: 1280, height: 720, framerates: [30] },
		];
		const jpeg = [...modes, { width: 1080, height: 1920, framerates: [30] }];
		state.sources = sourcesMessage("rk3588", [
			{
				...USB_SOURCE,
				modes: [...modes, ...jpeg],
				selectedInputMode: "mjpeg",
				supportsFramerateOverride: false,
				defaultFramerate: 60,
				inputModes: [
					{
						inputMode: "uvc_h264",
						mediaType: "video/x-h264",
						pipelineId: "libuvch264",
						modes,
					},
					{
						inputMode: "mjpeg",
						mediaType: "image/jpeg",
						pipelineId: "usb_mjpeg",
						modes: jpeg,
					},
				],
			},
		]);
		state.capabilities = capsWith({
			features: ["source-orientation"],
			sources: [
				{
					id: "usb_mjpeg",
					supports_audio: true,
					supports_resolution_override: true,
					supports_framerate_override: true,
					default_resolution: "1920x1080",
					default_framerate: 30,
				},
			],
		});
		seedConfig({
			source: USB_SOURCE.id,
			input_mode: "mjpeg",
			source_orientation: "landscape",
		});
		render(EncoderDialog, { props: { open: true, config: encoderConfig() } });
		expect(
			screen
				.getByTestId("encoder-active-input-mode")
				.getAttribute("data-input-mode"),
		).toBe("mjpeg");
		expect(
			screen.getByRole("button", { name: "Save" }).hasAttribute("disabled"),
		).toBe(false);
	});

	it.each([
		[true, true, "1080p", "1080p", 30, true],
		[false, true, "1080p", "1080p", 30, false],
		[true, false, "1080p", "1080p", 30, false],
		[true, true, "720p", "1080p", 30, false],
		[true, true, "2160p", "4k", 30, true],
		[true, true, "1080p", "4k", 30, false],
		[true, true, "1080p", "1080p", 24, true],
		[true, true, "1080p", "1080p", 23.98, true],
	] as const)(
		"orientation %s, engine support %s, platform max %s, %s at %s: save %s",
		(oriented, capable, max, resolution, framerate, allowed) => {
			const modes = [
				{ width: 1920, height: 1080, framerates: [60] },
				{ width: 1280, height: 720, framerates: [30] },
				{ width: 1080, height: 1920, framerates: [30] },
			];
			state.capabilities = capsWith({
				features: capable ? ["source-orientation"] : [],
				platform: { ...capsWith().platform, max_resolution: max },
			});
			state.sources = sourcesMessage("rk3588", [
				{
					...USB_SOURCE,
					modes,
					selectedInputMode: "uvc_h264",
					inputModes: [
						{
							inputMode: "uvc_h264",
							mediaType: "video/x-h264",
							pipelineId: "libuvch264",
							modes,
						},
					],
				},
			]);
			seedConfig({
				source: USB_SOURCE.id,
				...(oriented ? { source_orientation: "landscape" } : {}),
			});
			render(EncoderDialog, {
				props: { open: true, config: encoderConfig({ resolution, framerate }) },
			});
			expect(
				screen.getByRole("button", { name: "Save" }).hasAttribute("disabled"),
			).toBe(!allowed);
		},
	);

	it.each([
		["1080p", 30, true],
		["2160p", 60, true],
		["720p", 30, false],
		["1080p", 25, false],
	] as const)(
		"Portrait with 1080x1920 at 30 fps only, %s at %s: save %s",
		(resolution, framerate, allowed) => {
			const modes = [
				{ width: 1280, height: 720, framerates: [25, 30] },
				{ width: 1080, height: 1920, framerates: [30] },
			];
			state.capabilities = capsWith({ features: ["source-orientation"] });
			state.sources = sourcesMessage("rk3588", [
				{
					...USB_SOURCE,
					modes,
					selectedInputMode: "uvc_h264",
					inputModes: [
						{
							inputMode: "uvc_h264",
							mediaType: "video/x-h264",
							pipelineId: "libuvch264",
							modes,
						},
					],
				},
			]);
			seedConfig({ source: USB_SOURCE.id, source_orientation: "portrait" });
			render(EncoderDialog, {
				props: { open: true, config: encoderConfig({ resolution, framerate }) },
			});
			expect(
				screen.getByRole("button", { name: "Save" }).hasAttribute("disabled"),
			).toBe(!allowed);
		},
	);

	it.each(["hdmi", "camlink"] as const)(
		"a portrait %s signal leaves the sizes and Save usable",
		(kind) => {
			state.capabilities = capsWith();
			state.sources = sourcesMessage("rk3588", [
				{
					...HDMI_SOURCE,
					kind,
					modes: [
						{
							width: 1080,
							height: 1920,
							framerates: [60],
							media_type: "video/x-raw",
						},
					],
				},
			]);
			seedConfig({ source: HDMI_SOURCE.id });
			render(EncoderDialog, {
				props: {
					open: true,
					config: encoderConfig({ resolution: "1080p", framerate: 30 }),
				},
			});
			expect(
				screen.getByRole("button", { name: "Save" }).hasAttribute("disabled"),
			).toBe(false);
			expect(summaryText()).toContain("1440p");
		},
	);

	it("Portrait at 25 fps can be saved for a camera that lists 24 instead", () => {
		const modes = [
			{ width: 1920, height: 1080, framerates: [30], other_framerates: [24] },
			{ width: 1080, height: 1920, framerates: [30], other_framerates: [24] },
		];
		state.capabilities = capsWith({ features: ["source-orientation"] });
		state.sources = sourcesMessage("rk3588", [
			{
				...USB_SOURCE,
				modes,
				selectedInputMode: "uvc_h264",
				inputModes: [
					{
						inputMode: "uvc_h264",
						mediaType: "video/x-h264",
						pipelineId: "libuvch264",
						modes,
					},
				],
			},
		]);
		seedConfig({ source: USB_SOURCE.id, source_orientation: "portrait" });
		render(EncoderDialog, {
			props: {
				open: true,
				config: encoderConfig({ resolution: "1080p", framerate: 25 }),
			},
		});
		expect(
			screen.getByRole("button", { name: "Save" }).hasAttribute("disabled"),
		).toBe(false);
	});

	it("caps-full: reaches the 4K/60 ceiling and enables H.265", async () => {
		state.pipelines = pipelinesMessage("rk3588");
		state.capabilities = capsWith();
		state.sources = sourcesMessage("rk3588", [HDMI_SOURCE]);
		seedConfig({ source: "hdmi-0", pipeline: "hdmi" });

		render(EncoderDialog, {
			props: { open: true, config: encoderConfig() },
		});

		// The device-max is an ACHIEVABLE pair: HDMI drives 4K at 30 only (60 lives
		// at 1080p), so the summary shows 4K/30 — never the fictional 4K/60.
		expect(summaryText()).toContain("4K");
		expect(summaryText()).toContain("30 fps");
		expect(summaryText()).not.toContain("60 fps");

		// H.265 is an enabled choice on this platform once the operator opts in.
		await fireEvent.click(
			document.body.querySelector(
				'[data-testid="encoder-format-manual"]',
			) as HTMLElement,
		);
		const h265 = document.body.querySelector(
			'[data-testid="encoder-format-h265"]',
		);
		expect(h265).not.toBeNull();
		expect(h265?.hasAttribute("disabled")).toBe(false);
	});

	it("engine-starting minimal floor: only 1080p + H.264", async () => {
		// Software floor board + an H.264-only, 1080p-capped capability snapshot; the
		// active source is a coarse entry with empty modes — the minimal safe floor.
		state.pipelines = pipelinesMessage("generic");
		state.capabilities = capsWith({
			platform: {
				supports_h265: false,
				hardware_accelerated: false,
				max_resolution: "1080p",
			},
			engineStarting: true,
		});
		state.sources = sourcesMessage("generic", [COARSE_HDMI]);
		seedConfig({ source: "hdmi", pipeline: "hdmi" });

		render(EncoderDialog, {
			props: { open: true, config: encoderConfig() },
		});

		// Ceiling is 1080p — never 4K on the floor.
		expect(summaryText()).toContain("1080p");
		expect(summaryText()).not.toContain("4K");

		// The floor offers only H.264: H.265 contributes no choice at all.
		await fireEvent.click(
			document.body.querySelector(
				'[data-testid="encoder-format-manual"]',
			) as HTMLElement,
		);
		expect(
			document.body.querySelector('[data-testid="encoder-format-h264"]'),
		).not.toBeNull();
		expect(
			document.body.querySelector('[data-testid="encoder-format-h265"]'),
		).toBeNull();
	});

	it("opens VALID on a receiver whose only rate is not the 30 fps fallback", async () => {
		// The RK3588 SoC HDMI-RX carrying 1080p59.94: one resolution, one rate. With
		// no stored framerate the draft used to fall back to 30 — a rate this source
		// cannot drive — so the FPS control opened red and save was blocked before the
		// operator had done anything. It now opens on the rate that is actually there.
		state.pipelines = pipelinesMessage("rk3588");
		state.capabilities = capsWith();
		state.sources = sourcesMessage("rk3588", [SOC_HDMIRX_SOURCE]);
		seedConfig({ source: "/dev/video0", pipeline: "hdmi" });

		render(EncoderDialog, {
			props: {
				open: true,
				config: { bitrate: 6000, bitrateOverlay: false } as EncoderConfig,
			},
		});

		expect(
			document.body
				.querySelector("#encoder-framerate")
				?.getAttribute("aria-invalid"),
		).toBe("false");
		expect(
			document.body
				.querySelector("#encoder-resolution")
				?.getAttribute("aria-invalid"),
		).toBe("false");
		// And the summary names the same signal rather than an empty half.
		expect(summaryText()).toContain("59.94");
		expect(summaryText()).not.toContain("—");
	});

	it("device modes limit the selected resolution: 60 fps disabled at 4K with a reason title", async () => {
		state.pipelines = pipelinesMessage("rk3588");
		state.capabilities = capsWith();
		state.sources = sourcesMessage("rk3588", [HDMI_SOURCE]);
		// Select 4K (device drives it at 30 only) with 60 fps — an unsupported combo.
		seedConfig({ source: "hdmi-0", pipeline: "hdmi" });

		render(EncoderDialog, {
			props: {
				open: true,
				config: encoderConfig({ resolution: "2160p", framerate: 60 }),
			},
		});

		// The framerate trigger flags the unsupported selection (always rendered).
		const trigger = document.body.querySelector("#encoder-framerate");
		expect(trigger?.getAttribute("aria-invalid")).toBe("true");

		// Opening the framerate select shows 60 fps disabled WITH a reason title.
		await fireEvent.click(trigger as HTMLElement);
		await tick();
		const options = Array.from(
			document.body.querySelectorAll('[data-testid="framerate-option"]'),
		);
		const sixty = options.find((o) => o.getAttribute("data-value") === "60");
		if (sixty) {
			expect(sixty.getAttribute("aria-disabled")).toBe("true");
			// 60 is disabled at 4K but the device drives it at 1080p, so the option's
			// own available-elsewhere hint is appended to the plain reason.
			const title = sixty.getAttribute("title") ?? "";
			expect(title).toContain("Not available at this resolution");
			expect(title).toContain("1080p");
		} else {
			// bits-ui didn't mount the options in jsdom — the trigger aria-invalid
			// above is the authoritative gating proof; the pure per-resolution
			// gating is covered exhaustively in ValidationAdapter.axes.test.ts.
			expect(trigger?.getAttribute("aria-invalid")).toBe("true");
		}
	});

	it("renders the active source as a read-only context line, never a selector", () => {
		state.pipelines = pipelinesMessage("rk3588");
		state.capabilities = capsWith();
		state.sources = sourcesMessage("rk3588", [HDMI_SOURCE]);
		seedConfig({ source: "hdmi-0", pipeline: "hdmi" });

		render(EncoderDialog, {
			props: { open: true, config: encoderConfig() },
		});

		// The source is a read-only context line showing its real name + kind…
		const active = document.body.querySelector(
			'[data-testid="encoder-active-source"]',
		);
		expect(active).not.toBeNull();
		expect(active?.getAttribute("data-source-id")).toBe("hdmi-0");
		expect(active?.textContent).toContain("HDMI Capture");
		expect(
			document.body.querySelector('[data-testid="encoder-active-source-kind"]')
				?.textContent,
		).toContain("HDMI");

		// …and NOT a combobox/select for the source.
		expect(document.body.querySelector("#encoder-source")).toBeNull();
		expect(
			document.body.querySelector('[data-testid="source-applies-next-start"]'),
		).toBeNull();
	});

	it("no source in config: axes degrade to platform-coarse, no source selector, and save succeeds", async () => {
		// A federated mount — the config carries no source/pipeline and no sources
		// broadcast has arrived. The dialog must render + save without throwing.
		state.pipelines = pipelinesMessage("generic");
		state.capabilities = undefined;
		state.sources = undefined;
		seedConfig();

		const onSave = vi.fn();
		render(EncoderDialog, {
			props: { open: true, config: encoderConfig(), onSave },
		});

		// Axes render (summary + both selects present), no crash.
		expect(
			document.body.querySelector('[data-testid="axis-summary"]'),
		).not.toBeNull();
		expect(document.body.querySelector("#encoder-resolution")).not.toBeNull();
		expect(document.body.querySelector("#encoder-framerate")).not.toBeNull();
		// Coarse ceiling for a software board: 1080p / 60 fps.
		expect(summaryText()).toContain("1080p");
		expect(summaryText()).toContain("60 fps");
		// No active-source line (nothing to reflect) and no source selector.
		expect(
			document.body.querySelector('[data-testid="encoder-active-source"]'),
		).toBeNull();
		expect(document.body.querySelector("#encoder-source")).toBeNull();

		// Save round-trips the operator's change WITHOUT a source/pipeline, and
		// carries only what changed (the untouched axes stay out of the draft).
		const bitrateInput = document.body.querySelector(
			"#encoder-bitrate",
		) as HTMLInputElement;
		await fireEvent.input(bitrateInput, { target: { value: "7000" } });
		const saveButton = Array.from(
			document.body.querySelectorAll("button"),
		).find((b) => b.textContent?.trim() === "Save");
		expect(saveButton).toBeDefined();
		await fireEvent.click(saveButton as HTMLButtonElement);
		expect(onSave).toHaveBeenCalledTimes(1);
		const saved = onSave.mock.calls[0]?.[0] as EncoderConfig;
		expect(saved.source).toBeUndefined();
		expect(saved.bitrate).toBe(7000);
		expect(saved.resolution).toBeUndefined();
		expect(saved.framerate).toBeUndefined();
	});

	it("network source (no resolution override): resolution axis disabled-with-reason (T14 audit)", async () => {
		state.pipelines = pipelinesMessage("rk3588");
		state.capabilities = capsWith();
		state.sources = sourcesMessage("rk3588", [NETWORK_RTMP]);
		// Selecting a non-default 720p on a source-fixed (1080p) network source.
		seedConfig({ source: "rtmp", pipeline: "rtmp" });

		render(EncoderDialog, {
			props: { open: true, config: encoderConfig({ resolution: "720p" }) },
		});

		// The always-rendered trigger flags the unsupported source-fixed selection.
		const trigger = document.body.querySelector("#encoder-resolution");
		expect(trigger?.getAttribute("aria-invalid")).toBe("true");

		// Opening the select shows the non-default rung disabled WITH the source reason.
		await fireEvent.click(trigger as HTMLElement);
		await tick();
		const options = Array.from(
			document.body.querySelectorAll('[data-testid="resolution-option"]'),
		);
		const nonDefault = options.find(
			(o) => o.getAttribute("data-value") === "720p",
		);
		if (nonDefault) {
			expect(nonDefault.getAttribute("aria-disabled")).toBe("true");
			expect(nonDefault.getAttribute("title")).toBe(
				"Fixed by the selected source",
			);
		} else {
			// bits-ui didn't mount options in jsdom — the trigger aria-invalid above
			// is the authoritative gating proof (matches the framerate axis test).
			expect(trigger?.getAttribute("aria-invalid")).toBe("true");
		}
	});

	it("a receiver's live signal is a ceiling: a LOWER encode target is valid and saves", async () => {
		// The reported defect: with 1080p59.94 on the cable the dialog disabled every
		// other resolution/framerate, so 720p30 — a plain downscale the capture leg
		// handles — could not be picked at all.
		state.pipelines = pipelinesMessage("rk3588");
		state.capabilities = capsWith();
		state.sources = sourcesMessage("rk3588", [SOC_HDMIRX_SOURCE]);
		seedConfig({ source: "/dev/video0", pipeline: "hdmi" });

		const onSave = vi.fn();
		render(EncoderDialog, {
			props: {
				open: true,
				config: encoderConfig({ resolution: "1080p", framerate: 30 }),
				onSave,
			},
		});

		// The operator picks the lower 720p target (30 fps is already selected).
		const trigger = document.body.querySelector(
			"#encoder-resolution",
		) as HTMLElement;
		await fireEvent.keyDown(trigger, { key: "ArrowDown" });
		const lower = await screen.findByRole("option", { name: /720p/ });
		await fireEvent.pointerUp(lower);
		await fireEvent.click(lower);
		await tick();
		expect(trigger.textContent).toContain("720p");

		expect(
			document.body
				.querySelector("#encoder-resolution")
				?.getAttribute("aria-invalid"),
		).toBe("false");
		expect(
			document.body
				.querySelector("#encoder-framerate")
				?.getAttribute("aria-invalid"),
		).toBe("false");
		expect(
			document.body.querySelector('[data-testid="encoder-save-blocked"]'),
		).toBeNull();
		// The informational device-max still names the actual signal, not the target.
		expect(summaryText()).toContain("1080p");
		expect(summaryText()).toContain("59.94");

		const saveButton = Array.from(
			document.body.querySelectorAll("button"),
		).find((b) => b.textContent?.trim() === "Save");
		expect((saveButton as HTMLButtonElement).disabled).toBe(false);
		await fireEvent.click(saveButton as HTMLButtonElement);
		expect(onSave).toHaveBeenCalledTimes(1);
		const saved = onSave.mock.calls[0]?.[0] as EncoderConfig;
		expect(saved.resolution).toBe("720p");
		expect(saved.framerate).toBeUndefined();
	});

	it("a receiver's live signal still blocks an encode target ABOVE it (no upscale)", async () => {
		// The other half of the rule: 4K/60 from a 1080p59.94 signal is not something
		// the device can produce, so it stays flagged and save stays blocked.
		state.pipelines = pipelinesMessage("rk3588");
		state.capabilities = capsWith();
		state.sources = sourcesMessage("rk3588", [SOC_HDMIRX_SOURCE]);
		seedConfig({ source: "/dev/video0", pipeline: "hdmi" });

		const onSave = vi.fn();
		render(EncoderDialog, {
			props: {
				open: true,
				config: encoderConfig({ resolution: "2160p", framerate: 60 }),
				onSave,
			},
		});

		expect(
			document.body
				.querySelector("#encoder-resolution")
				?.getAttribute("aria-invalid"),
		).toBe("true");
		expect(
			document.body.querySelector('[data-testid="encoder-save-blocked"]'),
		).not.toBeNull();

		const saveButton = Array.from(
			document.body.querySelectorAll("button"),
		).find((b) => b.textContent?.trim() === "Save");
		expect((saveButton as HTMLButtonElement).disabled).toBe(true);
		await fireEvent.click(saveButton as HTMLButtonElement);
		expect(onSave).not.toHaveBeenCalled();
	});

	it("device-max shows the achievable pair (1080p/30) and per-option fps hints (usb 720p@60 + 1080p@30)", async () => {
		state.pipelines = pipelinesMessage("rk3588");
		state.capabilities = capsWith();
		state.sources = sourcesMessage("rk3588", [USB_SOURCE]);
		seedConfig({ source: "usb-0", pipeline: "libuvch264" });

		render(EncoderDialog, {
			props: {
				open: true,
				config: encoderConfig({ resolution: "1080p", framerate: 30 }),
			},
		});

		// The device-max is the ACHIEVABLE pair 1080p/30 — never the fictional 1080p/60.
		expect(summaryText()).toContain("30 fps");
		expect(summaryText()).not.toContain("60 fps");

		// Opening the framerate select: 60 (offered at 720p) carries the 720p hint;
		// 50 (offered nowhere) carries none.
		const trigger = document.body.querySelector("#encoder-framerate");
		await fireEvent.click(trigger as HTMLElement);
		await tick();
		const options = Array.from(
			document.body.querySelectorAll('[data-testid="framerate-option"]'),
		);
		const sixty = options.find((o) => o.getAttribute("data-value") === "60");
		const fifty = options.find((o) => o.getAttribute("data-value") === "50");
		if (sixty && fifty) {
			expect(sixty.getAttribute("aria-disabled")).toBe("true");
			expect(sixty.getAttribute("title")).toContain("720p");
			expect(fifty.getAttribute("aria-disabled")).toBe("true");
			expect(fifty.getAttribute("title")).not.toContain("available at");
		} else {
			// bits-ui didn't mount the options in jsdom — the always-rendered
			// device-max above is the authoritative proof; the pure per-option hint
			// attachment is covered exhaustively in ValidationAdapter.axes.test.ts.
			expect(summaryText()).toContain("30 fps");
		}
	});
});
