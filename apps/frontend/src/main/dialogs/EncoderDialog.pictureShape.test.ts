// @vitest-environment jsdom
/**
 * EncoderDialog — Picture shape (widescreen, vertical or match the feed).
 *
 * Offered only when the engine advertises `picture-shape`: anywhere else the
 * control renders zero nodes, because nothing would apply the choice. With a
 * two-camera layout every shape but widescreen is visible and unavailable, with
 * the reason on screen and tied to the option for a screen reader.
 */
import type {
	CapabilitiesMessage,
	CaptureStreamSource,
	PictureShape,
	SourcesMessage,
} from "@ceraui/rpc/schemas";
import { fireEvent, render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import {
	reactiveConfig,
	reactiveSources,
} from "../../tests/fixtures/reactive-subscriptions.svelte";
import { en } from "../../tests/helpers/catalog";
import type { EncoderConfig } from "./EncoderDialog.svelte";
import EncoderDialog from "./EncoderDialog.svelte";

const state = vi.hoisted(() => ({
	capabilities: undefined as CapabilitiesMessage | undefined,
	streaming: false,
}));

vi.mock("$lib/rpc/subscriptions.svelte", async () => {
	const { reactiveConfig, reactiveSources } = await import(
		"../../tests/fixtures/reactive-subscriptions.svelte"
	);
	return {
		getPipelines: () => ({ hardware: "rk3588", pipelines: {} }),
		getCapabilities: () => state.capabilities,
		getDevices: () => undefined,
		getIsStreaming: () => state.streaming,
		getConfig: () => reactiveConfig.value,
		getSources: () => reactiveSources.value,
	};
});

// The dialog's own bitrate helper decides whether a save goes live; only the
// write it would send is caught.
const updateBitrate = vi.hoisted(() => vi.fn(async (_bitrate: number) => {}));
vi.mock("$lib/helpers/SystemHelper", () => ({ updateBitrate }));

vi.mock("$lib/rpc", () => ({
	rpc: {
		system: {
			mintPreviewToken: vi.fn(async () => ({ token: "tok-1", ttlMs: 30000 })),
		},
	},
}));

function caps(features?: string[]): CapabilitiesMessage {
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
		...(features ? { features } : {}),
	} as CapabilitiesMessage;
}

const draft: EncoderConfig = {
	resolution: "1080p",
	framerate: 30,
	bitrate: 6000,
	bitrateOverlay: false,
};

const q = (testid: string): HTMLElement | null =>
	document.body.querySelector(`[data-testid="${testid}"]`);

function option(shape: PictureShape): HTMLElement {
	const element = q(`picture-shape-${shape}`);
	if (!element) throw new Error(`${shape} option not rendered`);
	return element;
}

async function setBitrate(value: number): Promise<void> {
	const input = document.body.querySelector("#encoder-bitrate");
	if (!(input instanceof HTMLInputElement))
		throw new Error("bitrate input not rendered");
	await fireEvent.input(input, { target: { value: String(value) } });
}

async function chooseApplyNow(): Promise<void> {
	const now = q("encoder-apply-now");
	if (!now) throw new Error("apply-now choice not rendered");
	await fireEvent.click(now);
	flushSync();
}

async function save(): Promise<void> {
	const button = Array.from(document.body.querySelectorAll("button")).find(
		(b) => b.textContent?.trim() === "Save",
	);
	if (!button) throw new Error("save button not rendered");
	await fireEvent.click(button);
}

function open(onSave = vi.fn()) {
	render(EncoderDialog, { props: { open: true, config: draft, onSave } });
	flushSync();
	return onSave;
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
	reactiveConfig.reset();
	reactiveSources.reset();
	state.capabilities = caps(["picture-shape"]);
	state.streaming = false;
	updateBitrate.mockClear();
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

vi.setConfig({ testTimeout: 15000 });

describe("EncoderDialog — Picture shape", () => {
	it("renders zero nodes when the engine does not advertise picture-shape", () => {
		for (const value of [caps(["composition"]), caps(), undefined]) {
			state.capabilities = value;
			const { unmount } = render(EncoderDialog, {
				props: { open: true, config: draft },
			});
			flushSync();
			expect(q("encoder-picture-shape")).toBeNull();
			unmount();
			document.body.innerHTML = "";
		}
	});

	it("is a named radio group whose options carry their names and selected state", () => {
		reactiveConfig.value = { picture_shape: "vertical" } as never;
		open();

		const group = q("encoder-picture-shape")?.querySelector(
			'[role="radiogroup"]',
		);
		expect(group?.getAttribute("aria-label")).toBe(
			en.live.encoder.pictureShape.title,
		);
		expect(option("widescreen").getAttribute("role")).toBe("radio");
		expect(option("widescreen").textContent?.trim()).toBe(
			en.live.encoder.pictureShape.widescreen,
		);
		expect(option("vertical").textContent?.trim()).toBe(
			en.live.encoder.pictureShape.vertical,
		);
		expect(option("match-feed").textContent?.trim()).toBe(
			en.live.encoder.pictureShape["match-feed"],
		);
		expect(option("vertical").getAttribute("aria-checked")).toBe("true");
		expect(option("widescreen").getAttribute("aria-checked")).toBe("false");
		expect(option("match-feed").getAttribute("aria-checked")).toBe("false");
	});

	it("seeds widescreen when nothing was saved, and an untouched Save writes no shape", async () => {
		const onSave = open();
		expect(option("widescreen").getAttribute("aria-checked")).toBe("true");

		await save();
		expect(onSave.mock.calls[0]?.[0].pictureShape).toBeUndefined();
	});

	it("its one-line tooltip says it sets what viewers get", async () => {
		open();
		const info = q("picture-shape-info");
		if (!info) throw new Error("picture shape tooltip not rendered");
		await fireEvent.click(info);
		flushSync();
		expect(document.body.textContent).toContain(
			en.live.encoder.pictureShape.tooltip,
		);
	});

	it.each(["vertical", "match-feed"] as const)(
		"puts a picked %s on the draft",
		async (shape) => {
			const onSave = open();
			await fireEvent.click(option(shape));
			flushSync();
			expect(option(shape).getAttribute("aria-checked")).toBe("true");

			await save();
			expect(onSave.mock.calls[0]?.[0]).toMatchObject({
				pictureShape: shape,
				applyNow: false,
			});
		},
	);

	it("says that video must arrive first only while Match the feed is picked", async () => {
		open();
		const hint = () => q("picture-shape-hint")?.textContent?.trim();
		expect(hint()).toBe(en.live.encoder.pictureShape.hint);
		await fireEvent.click(option("match-feed"));
		flushSync();
		expect(hint()).toBe(en.live.encoder.pictureShape.matchFeedHint);
	});

	it.each(["vertical", "match-feed"] as const)(
		"with a two-camera layout, %s is unavailable and says why",
		async (shape) => {
			reactiveConfig.value = {
				composition: { layout: "pip-top-right", secondary_input_id: "cam-2" },
			} as never;
			const onSave = open();

			const blocked = option(shape);
			expect(blocked.getAttribute("aria-disabled")).toBe("true");
			const reason = q("picture-shape-reason");
			expect(reason?.textContent?.trim()).toBe(
				en.live.encoder.pictureShape.needsOneCamera,
			);
			expect(blocked.getAttribute("aria-describedby")).toBe(reason?.id);

			await fireEvent.click(blocked);
			flushSync();
			expect(blocked.getAttribute("aria-checked")).toBe("false");
			await save();
			expect(onSave.mock.calls[0]?.[0].pictureShape).toBeUndefined();
		},
	);

	it("a shape changed while live asks when to apply it", async () => {
		state.streaming = true;
		const onSave = open();
		expect(q("encoder-apply-choice")).toBeNull();

		await fireEvent.click(option("vertical"));
		flushSync();
		expect(q("encoder-apply-choice")).not.toBeNull();
		const now = q("encoder-apply-now");
		if (!now) throw new Error("apply-now choice not rendered");
		await fireEvent.click(now);
		flushSync();

		await save();
		expect(onSave.mock.calls[0]?.[0]).toMatchObject({
			pictureShape: "vertical",
			applyNow: true,
		});
	});

	it("a live Vertical Apply sends no bitrate ahead of the device's verdict", async () => {
		state.streaming = true;
		const onSave = open();
		await setBitrate(5500);
		await fireEvent.click(option("vertical"));
		flushSync();
		await chooseApplyNow();

		await save();
		expect(onSave.mock.calls[0]?.[0]).toMatchObject({
			bitrate: 5500,
			pictureShape: "vertical",
			applyNow: true,
		});
		expect(updateBitrate).not.toHaveBeenCalled();
	});

	it("beside two cameras a saved vertical runs widescreen: Widescreen is selected and an untouched Save keeps the choice", async () => {
		reactiveConfig.value = {
			picture_shape: "vertical",
			composition: { layout: "pip-top-right", secondary_input_id: "cam-2" },
		} as never;
		const onSave = open();

		expect(option("widescreen").getAttribute("aria-checked")).toBe("true");
		expect(option("vertical").getAttribute("aria-checked")).toBe("false");
		expect(option("vertical").getAttribute("aria-disabled")).toBe("true");
		await save();
		expect(onSave.mock.calls[0]?.[0].pictureShape).toBeUndefined();
	});

	it("a live bitrate change without a shape still goes live at once", async () => {
		state.streaming = true;
		const onSave = open();
		await setBitrate(5500);

		await save();
		expect(onSave.mock.calls[0]?.[0]).toMatchObject({ bitrate: 5500 });
		expect(updateBitrate).toHaveBeenCalledWith(5500);
	});
});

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

// The route line answers whether the camera's own stream can go out untouched:
// only a single camera running widescreen can, whatever shape is saved.
describe("EncoderDialog — the route line reads the shape that runs", () => {
	for (const [name, features, shape, composition, outcome] of [
		[
			"a saved vertical alone is re-encoded",
			["picture-shape", ...CAMERA_STREAM],
			"vertical",
			undefined,
			"sameFormatFixed",
		],
		[
			"a saved match the feed alone is re-encoded",
			["picture-shape", ...CAMERA_STREAM],
			"match-feed",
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
			state.capabilities = caps([...features]);
			reactiveSources.value = {
				hardware: "rk3588",
				sources: [UVC_H264],
			} as SourcesMessage;
			reactiveConfig.value = {
				source: "uvc-0",
				pipeline: "libuvch264",
				video_codec: "h264",
				balancer: "fixed",
				video_passthrough: "on",
				picture_shape: shape,
				...(composition === undefined ? {} : { composition }),
			} as never;
			render(EncoderDialog, {
				props: { open: true, config: { ...draft, codec: "h264" } },
			});
			flushSync();

			expect(q("encoder-route")?.getAttribute("data-route")).toBe(outcome);
		});
	}
});
