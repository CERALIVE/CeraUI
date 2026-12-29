// @vitest-environment jsdom
import { m } from "@ceraui/i18n/svelte";
import type {
	ActiveEncode,
	CapabilitiesMessage,
	CaptureInputMode,
	CaptureStreamSource,
	EncoderCapability,
} from "@ceraui/rpc/schemas";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { buildEncoderSetConfig } from "$lib/streaming/encoderConfig";
import {
	isNativeProgramEdit,
	liveProgramOutput,
} from "$lib/streaming/liveProgramOutput";
import { streamLifecycleFixture } from "../../tests/fixtures/reactive-stream-lifecycle.svelte";
import {
	reactiveConfig,
	reactiveSources,
} from "../../tests/fixtures/reactive-subscriptions.svelte";
import { installJsdomShims } from "../../tests/fixtures/real-cockpit-harness";
import EncoderDialog, { type EncoderConfig } from "./EncoderDialog.svelte";

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getConfig: () => reactiveConfig.value,
	getSources: () => reactiveSources.value,
	getIsStreaming: () => streamLifecycleFixture.streaming,
	getCapabilities: () => caps,
}));
vi.mock("$lib/components/preview/PreviewCanvas.svelte", async () => ({
	default: (await import("../../tests/fixtures/Noop.svelte")).default,
}));

const caps: CapabilitiesMessage = {
	features: ["live-program-output", "video-passthrough-on"],
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "2160p",
	},
	encoder: {
		codecs: ["h264", "h265"],
		bitrate_range: { min: 500, max: 20000, unit: "kbps" },
	},
	sources: ["libuvch264", "usb_mjpeg", "v4l_mjpeg"].map((id) => ({
		id,
		supports_audio: true,
		supports_resolution_override: true,
		supports_framerate_override: true,
		default_resolution: "1920x1080",
		default_framerate: 30,
	})),
};
const jpeg: CaptureInputMode = {
	inputMode: "mjpeg",
	mediaType: "image/jpeg",
	pipelineId: "usb_mjpeg",
	modes: [
		{ width: 1920, height: 1080, framerates: [60], media_type: "image/jpeg" },
	],
};
const camera: CaptureStreamSource = {
	origin: "capture",
	id: "video1",
	devicePath: "/dev/video1",
	kind: "uvc_h265",
	pipelineId: "libuvch264",
	displayName: "Dual",
	available: true,
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	audioKind: "selectable",
	selectedInputMode: "uvc_h265",
	modes: [
		{ width: 1280, height: 720, framerates: [30], media_type: "video/x-h265" },
	],
	inputModes: [
		{
			inputMode: "uvc_h265",
			mediaType: "video/x-h265",
			pipelineId: "libuvch264",
			modes: [{ width: 1280, height: 720, framerates: [30] }],
		},
		{
			inputMode: "uvc_h264",
			mediaType: "video/x-h264",
			pipelineId: "libuvch264",
			modes: [{ width: 1920, height: 1080, framerates: [30] }],
		},
	],
};
const running = {
	active_input: camera.id,
	input_codec: "h264",
	codec: "h264",
	passthrough: false,
	resolution: "1920x1080",
	framerate: 30,
	capture: {
		state: "normal",
		live_inputs: [camera.id],
		degraded_inputs: [],
		failover_rate_policy: "retime",
	},
} satisfies ActiveEncode;

beforeAll(() => installJsdomShims(vi.fn()));
beforeEach(() => {
	reactiveConfig.value = {
		source: camera.id,
		pipeline: camera.pipelineId,
		resolution: "720p",
		framerate: 30,
		max_br: 6000,
	};
	reactiveSources.value = { hardware: "rk3588", sources: [camera] };
});
afterEach(() => {
	cleanup();
	streamLifecycleFixture.reset();
	reactiveSources.reset();
	reactiveConfig.reset();
});

const sessionId = crypto.randomUUID();
const temporary = { temporary_output_for: sessionId, apply_now: true };
function start(encode: ActiveEncode = running) {
	const program = liveProgramOutput(
		caps,
		encode,
		reactiveSources.value?.sources,
	);
	if (!program) throw new Error("Expected a live output offer");
	streamLifecycleFixture.streaming = true;
	return {
		activeEncode: encode,
		liveProgram: { ...program, session: 1, sessionId },
	};
}
async function resize(rate?: number) {
	const trigger = screen.getByRole("combobox", {
		name: rate ? /framerate/i : /resolution/i,
	});
	await fireEvent.keyDown(trigger, { key: "ArrowDown" });
	const lower = await screen.findByRole("option", {
		name: rate ? `${rate} fps` : /720p/,
	});
	await fireEvent.pointerUp(lower);
	await fireEvent.click(lower);
}
const save = () => screen.getByRole("button", { name: "Save" });

it.each([
	["encoder-adaptive", "adaptive"],
	["encoder-camera-stream", "fixed"],
] as const)(
	"drops idle %s when another tab starts streaming",
	async (id, balancer) => {
		reactiveConfig.value = {
			...reactiveConfig.value,
			balancer,
			pipeline: jpeg.pipelineId,
			input_mode: "mjpeg",
			resolution: "1080p",
			framerate: 60,
		};
		reactiveSources.value = {
			hardware: "rk3588",
			sources: [
				{
					...camera,
					kind: "mjpeg",
					pipelineId: jpeg.pipelineId,
					selectedInputMode: "mjpeg",
					modes: jpeg.modes,
					inputModes: [jpeg],
				},
			],
		};
		const onSave = vi.fn<(draft: EncoderConfig) => void>();
		const view = render(EncoderDialog, { props: { open: true, onSave } });
		const toggle = screen.getByTestId(id);
		const initial = toggle.getAttribute("aria-checked");
		await fireEvent.click(toggle);
		expect(toggle.getAttribute("aria-checked")).not.toBe(initial);
		const props = start({ ...running, input_codec: "mjpeg", framerate: 60 });
		await view.rerender(props);
		expect(toggle.getAttribute("aria-checked")).toBe(initial);
		expect(toggle.matches(":disabled")).toBe(true);
		await resize();
		expect(save().matches(":disabled")).toBe(true);
		await fireEvent.click(screen.getByTestId("encoder-apply-now"));
		await fireEvent.click(save());
		expect(
			onSave.mock.calls.map(([draft]) =>
				buildEncoderSetConfig(draft, props.liveProgram.offered),
			),
		).toEqual([{ resolution: "720p", ...temporary }]);
	},
);

it("uses the running H.264 ladder, not the saved H.265 ladder on the same pipeline", async () => {
	render(EncoderDialog, { props: { open: true, ...start() } });
	const chip = screen.getByTestId("encoder-active-input-mode");
	expect(chip.dataset.inputMode).toBe("uvc_h264");
	expect(chip.hasAttribute("title")).toBe(false);
	expect(screen.getByTestId("axis-device-max").textContent?.trim()).toBe(
		"1080p (1920×1080) · 30 fps",
	);
	await resize();
	expect(
		screen.getByTestId("encoder-apply-next-start").matches(":disabled"),
	).toBe(true);
});

it("never uses the board ceiling for a camera with no modes", async () => {
	reactiveSources.value = {
		hardware: "rk3588",
		sources: [
			{
				...camera,
				modes: [],
				inputModes: undefined,
				selectedInputMode: undefined,
				kind: "uvc_h264",
			},
		],
	};
	render(EncoderDialog, { props: { open: true, ...start() } });
	expect(screen.queryByTestId("axis-device-max")).toBeNull();
	await resize();
	expect(save().matches(":disabled")).toBe(true);
});

it("withdraws the live controls instead of offering coarse axes when evidence disappears", async () => {
	const view = render(EncoderDialog, { props: { open: true, ...start() } });
	reactiveSources.value = { hardware: "rk3588", sources: [] };
	await view.rerender({ liveProgram: undefined });
	expect(save().matches(":disabled")).toBe(true);
	expect(screen.queryByTestId("axis-device-max")).toBeNull();
	expect(
		screen.getAllByRole("combobox").map((el) => el.matches(":disabled")),
	).toEqual([true, true]);
});

const pad = {
	input_id: camera.id,
	width: 1920,
	height: 1080,
	framerate: 60,
	retimed: true,
	rescaled: false,
};

it("withdraws a contradicted maximum on a same-camera refresh without adding the observed rate to next Start", async () => {
	const encode = {
		...running,
		capture: { ...running.capture, active_source: pad },
	};
	reactiveConfig.value = {
		...reactiveConfig.value,
		input_mode: "uvc_h264",
		resolution: "1080p",
	};
	const complete: CaptureStreamSource = {
		...camera,
		inputModes: camera.inputModes?.map((family) =>
			family.inputMode === "uvc_h264"
				? {
						...family,
						modes: [{ width: 1920, height: 1080, framerates: [30, 60] }],
					}
				: family,
		),
	};
	reactiveSources.value = { hardware: "rk3588", sources: [complete] };
	const view = render(EncoderDialog, {
		props: { open: true, ...start(encode) },
	});
	expect(screen.getByTestId("axis-device-max").textContent).toContain("60 fps");
	await resize(60);
	expect(screen.getByTestId("framerate-applies-next-start")).toBeTruthy();
	reactiveSources.value = { hardware: "rk3588", sources: [camera] };
	await view.rerender(start(encode));
	expect(screen.queryByTestId("axis-device-max")).toBeNull();
	expect(screen.queryByTestId("framerate-applies-next-start")).toBeNull();
	expect(
		screen.getByTestId("encoder-apply-next-start").matches(":disabled"),
	).toBe(true);
	await fireEvent.click(screen.getByTestId("encoder-apply-now"));
	expect(save().matches(":enabled")).toBe(true);
});

it("compares device max against the pad, not a higher scaled and retimed output", () => {
	const output = { ...running, resolution: "3840x2160", framerate: 60 };
	const active = { ...pad, framerate: 30, rescaled: true };
	const withPad = (width: number) =>
		liveProgramOutput(
			caps,
			{
				...output,
				capture: { ...running.capture, active_source: { ...active, width } },
			},
			[camera],
		);
	expect(withPad(1920)?.ceiling).toEqual({
		resolution: "1080p",
		framerate: 30,
	});
	expect(withPad(2560)?.ceiling).toBeUndefined();
});

it("matches a fractional pad rate to its listed rung without confusing 59.94 and 60", () => {
	const source = {
		...camera,
		inputModes: [
			{ ...jpeg, modes: [{ width: 1920, height: 1080, framerates: [59.94] }] },
		],
	};
	const fromPad = (framerate: number) =>
		liveProgramOutput(
			caps,
			{
				...running,
				input_codec: "mjpeg",
				capture: { ...running.capture, active_source: { ...pad, framerate } },
			},
			[source],
		);
	expect(fromPad(60000 / 1001)?.ceiling).toEqual({
		resolution: "1080p",
		framerate: 59.94,
	});
	expect(fromPad(60)?.ceiling).toBeUndefined();
});

it.each(["resolution", "framerate"])(
	"does not announce a temporary %s draft as saved for next Start during withdrawal or reconnect",
	async (axis) => {
		const onSave = vi.fn();
		const props = start();
		const view = render(EncoderDialog, {
			props: { open: true, onSave, ...props },
		});
		await resize(axis === "framerate" ? 25 : undefined);
		const badge = `${axis}-applies-next-start`;
		expect(
			screen
				.getByTestId("encoder-apply-next-start")
				.matches(":disabled:checked"),
		).toBe(true);
		expect(screen.queryByTestId(badge)).toBeNull();
		for (const liveProgram of [
			undefined,
			{ ...props.liveProgram, session: 2 },
			{ ...props.liveProgram, sessionId: crypto.randomUUID() },
		]) {
			await view.rerender({ liveProgram });
			expect(screen.queryByTestId(badge)).toBeNull();
			expect(
				screen.queryByText(m["live.encoder.appliesNextStart"]()),
			).toBeNull();
			expect(screen.queryByTestId("encoder-apply-choice")).toBeNull();
			expect(screen.queryByTestId("axis-device-max")).toBeNull();
			expect(save().matches(":disabled")).toBe(true);
			await fireEvent.click(save());
			expect(onSave).not.toHaveBeenCalled();
		}
	},
);

it("requires a new opt-in after the same program returns", async () => {
	const props = start();
	const view = render(EncoderDialog, { props: { open: true, ...props } });
	await resize();
	await fireEvent.click(screen.getByTestId("encoder-apply-now"));
	expect(save().matches(":enabled")).toBe(true);
	await view.rerender({ liveProgram: undefined });
	expect(save().matches(":disabled")).toBe(true);
	await view.rerender(props);
	expect(screen.getByTestId("encoder-apply-now").matches(":checked")).toBe(
		false,
	);
	expect(screen.queryByTestId("resolution-applies-next-start")).toBeNull();
	expect(save().matches(":disabled")).toBe(true);
});

it.each(["saved", "edited", "explicit input"] as const)(
	"checks live H.265 against H.264 for next Start (%s)",
	async (selection) => {
		const dual = {
			...camera,
			inputModes: camera.inputModes?.map((family) =>
				family.inputMode === "uvc_h265"
					? {
							...family,
							modes: [
								...family.modes,
								{ width: 1920, height: 1080, framerates: [30] },
							],
						}
					: family,
			),
		};
		reactiveSources.value = { hardware: "rk3588", sources: [dual] };
		reactiveConfig.value = {
			...reactiveConfig.value,
			video_codec: selection === "edited" ? "h265" : "h264",
			resolution: "1080p",
			...(selection === "explicit input" && { input_mode: "uvc_h265" }),
		};
		const onSave = vi.fn<(draft: EncoderConfig) => void>();
		const props = start({ ...running, codec: "h265", input_codec: "h265" });
		render(EncoderDialog, { props: { open: true, onSave, ...props } });
		await resize();
		if (selection === "edited") {
			expect(screen.getByTestId("resolution-applies-next-start")).toBeTruthy();
			await fireEvent.click(screen.getByTestId("encoder-format-h264"));
		}
		expect(
			screen.getByTestId("encoder-active-input-mode").dataset.inputMode,
		).toBe("uvc_h265");
		const later = screen.getByTestId("encoder-apply-next-start");
		expect(later.matches(":disabled")).toBe(selection !== "explicit input");
		if (selection !== "explicit input") {
			expect(screen.queryByTestId("resolution-applies-next-start")).toBeNull();
			expect(save().matches(":disabled")).toBe(true);
			await fireEvent.click(screen.getByTestId("encoder-apply-now"));
		}
		await fireEvent.click(save());
		expect(
			onSave.mock.calls.map(([draft]) =>
				buildEncoderSetConfig(draft, props.liveProgram.offered),
			),
		).toEqual(
			selection === "edited"
				? []
				: selection === "saved"
					? [{ resolution: "720p", ...temporary }]
					: [{ resolution: "720p" }],
		);
	},
);

it.each([
	["h265", true],
	["h264", false],
	["x264", false],
	[undefined, false],
] as const)(
	"uses the engine default %s for an automatic dual-codec Start",
	(default_codec, native) => {
		const program = liveProgramOutput(
			{ ...caps, encoder: { ...caps.encoder, default_codec } },
			{ ...running, codec: "h265", input_codec: "h265" },
			[camera],
		);
		if (!program) throw new Error("Expected a live H.265 offer");
		expect(
			isNativeProgramEdit(program, reactiveConfig.value, {
				resolution: "720p",
			}),
		).toBe(native);
	},
);

it("allows retiming a live 15 fps V4L camera but never offers 15 fps output", async () => {
	const pipelineId = "v4l_mjpeg";
	const modes = [
		{
			width: 1280,
			height: 720,
			framerates: [],
			other_framerates: [15],
			media_type: "image/jpeg",
		},
	];
	reactiveSources.value = {
		hardware: "generic",
		sources: [
			{
				...camera,
				kind: "mjpeg",
				pipelineId,
				selectedInputMode: "mjpeg",
				modes,
				inputModes: [{ ...jpeg, pipelineId, modes }],
			},
		],
	};
	reactiveConfig.value = { ...reactiveConfig.value, pipeline: pipelineId };
	const encode = {
		...running,
		input_codec: "mjpeg",
		resolution: "1280x720",
		capture: {
			...running.capture,
			active_source: { ...pad, width: 1280, height: 720, framerate: 15 },
		},
	};
	const props = start(encode);
	expect(props.liveProgram.offered.framerates).toEqual([
		25, 29.97, 30, 50, 59.94, 60,
	]);
	expect(
		liveProgramOutput(
			caps,
			{ ...encode, framerate: 15 },
			reactiveSources.value.sources,
		),
	).toBeUndefined();
	const onSave = vi.fn<(draft: EncoderConfig) => void>();
	render(EncoderDialog, { props: { open: true, onSave, ...props } });
	expect(screen.getByTestId("axis-current").textContent).toContain("30 fps");
	expect(screen.queryByTestId("axis-device-max")).toBeNull();
	await resize(25);
	expect(
		screen.getByTestId("encoder-apply-next-start").matches(":disabled"),
	).toBe(true);
	await fireEvent.click(screen.getByTestId("encoder-apply-now"));
	await fireEvent.click(save());
	expect(
		onSave.mock.calls.map(([draft]) =>
			buildEncoderSetConfig(draft, props.liveProgram.offered),
		),
	).toEqual([{ framerate: 25, ...temporary }]);
});

it.each([
	{ route_reason: "passthrough" },
	{ input_codec: undefined },
	{ framerate: 23.98 },
	{ framerate: 24 },
	{ resolution: "1x1" },
	{ resolution: "1279x719" },
	{ resolution: "1280x800" },
	{ tier: "720p" },
	{ picture_shape: "vertical" },
])("rejects unsupported running evidence %j", (change) => {
	expect(
		liveProgramOutput(caps, { ...running, ...change }, [camera]),
	).toBeUndefined();
});

it.each([
	["640x1080", 60],
	["1080p", 25],
] as const)(
	"checks both running axes against the actual codec limit %s at %s",
	(max_resolution, max_framerate) => {
		const limit: EncoderCapability = {
			codec: "h264",
			formats: [],
			max_resolution,
			max_framerate,
			gates: { "4k60": "kept" },
		};
		expect(
			liveProgramOutput({ ...caps, encoders: [limit] }, running, [camera]),
		).toBeUndefined();
	},
);

it.each(["usb_mjpeg", "v4l_mjpeg"])(
	"uses the %s family's own modes even if absent from the flat list",
	(pipelineId) => {
		reactiveSources.value = {
			hardware: "rk3588",
			sources: [
				{
					...camera,
					inputModes: [...(camera.inputModes ?? []), { ...jpeg, pipelineId }],
				},
			],
		};
		render(EncoderDialog, {
			props: { open: true, ...start({ ...running, input_codec: "mjpeg" }) },
		});
		expect(screen.getByTestId("axis-device-max").textContent?.trim()).toBe(
			"1080p (1920×1080) · 60 fps",
		);
		expect(
			screen.getByTestId("encoder-active-input-mode").dataset.inputMode,
		).toBe("mjpeg");
	},
);

it("keeps the real 480p pixels and rate on a vertical program", () => {
	render(EncoderDialog, {
		props: {
			open: true,
			...start({
				...running,
				picture_shape: "vertical",
				resolution: "480x852",
				tier: "480p",
			}),
		},
	});
	expect(screen.getByTestId("axis-current").textContent?.trim()).toBe(
		"480p (852×480) · 30 fps",
	);
});

it("limits Match Feed choices by both sides of a nonstandard platform maximum", () => {
	const platform = { ...caps.platform, max_resolution: "1600x1080" };
	const encode = {
		...running,
		picture_shape: "match-feed",
		resolution: "960x720",
	};
	expect(
		liveProgramOutput({ ...caps, platform }, encode, [camera])?.offered
			.resolutions,
	).toEqual(["480p", "720p"]);
});

it("does not infer a native pair from a conflicting media type", () => {
	const mixed = { ...jpeg, modes: camera.modes };
	const source = { ...camera, inputModes: [mixed] };
	expect(
		liveProgramOutput(caps, { ...running, input_codec: "mjpeg" }, [source]),
	).toBeUndefined();
});
