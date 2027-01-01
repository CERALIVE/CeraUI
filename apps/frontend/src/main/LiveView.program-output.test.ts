// @vitest-environment jsdom
import { m } from "@ceraui/i18n/svelte";
import {
	type ActiveEncode,
	type CapabilitiesMessage,
	type CaptureStreamSource,
	CONFIG_CHANGE_EVENT,
} from "@ceraui/rpc/schemas";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/svelte";
import { tick } from "svelte";
import { toast } from "svelte-sonner";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import {
	destroyDirtyRegistry,
	isPending,
} from "$lib/rpc/dirty-registry.svelte";
import { CallTimeoutError } from "$lib/rpc/rpc-timeouts";
import { destroyStreamingOptimism } from "$lib/rpc/streaming-optimism.svelte";
import {
	getConfig,
	initSubscriptions,
	resetState,
} from "$lib/rpc/subscriptions.svelte";
import {
	button,
	installJsdomShims,
} from "../tests/fixtures/real-cockpit-harness";
import { ingest } from "../tests/harness/device-loop";
import LiveView from "./LiveView.svelte";

const setConfig = vi.hoisted(() => vi.fn());
const switchInput = vi.hoisted(() => vi.fn());
const readStatus = vi.hoisted(() => vi.fn());
const connection = vi.hoisted(() => vi.fn<(state: string) => void>());
vi.mock("$lib/config", () => ({
	navElements: { network: { label: "Network" } },
}));
vi.mock("$lib/rpc/client", async (original) => ({
	...(await original<Record<string, unknown>>()),
	rpc: {
		streaming: { setConfig, switchInput },
		status: { getStatus: readStatus },
	},
	rpcClient: {
		onMessage: vi.fn(),
		onConnectionChange: (receive: (state: string) => void) => {
			connection.mockImplementation(receive);
			receive("connected");
		},
		connect: vi.fn(),
	},
}));
vi.mock("$lib/components/preview/PreviewCanvas.svelte", async () => ({
	default: (await import("../tests/fixtures/Noop.svelte")).default,
}));

const modes = [
	{ width: 1920, height: 1080, framerates: [60], media_type: "image/jpeg" },
];
const sony: CaptureStreamSource = {
	origin: "capture",
	id: "/dev/video1",
	devicePath: "/dev/video1",
	displayName: "Sony FX30",
	kind: "mjpeg",
	pipelineId: "usb_mjpeg",
	available: true,
	audioKind: "selectable",
	supportsAudio: true,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	modes,
	selectedInputMode: "mjpeg",
	inputModes: [
		{
			inputMode: "mjpeg",
			mediaType: "image/jpeg",
			pipelineId: "usb_mjpeg",
			modes,
		},
	],
};
const capabilities: CapabilitiesMessage = {
	features: ["live-program-output"],
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "1080p",
	},
	encoder: {
		codecs: ["h264", "h265"],
		bitrate_range: { min: 500, max: 20000, unit: "kbps" },
	},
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
};
const temporary = {
	temporary_output_for: crypto.randomUUID(),
	apply_now: true,
};
const encode = {
	active_input: sony.id,
	codec: "h264",
	input_codec: "mjpeg",
	resolution: "1920x1080",
	framerate: 60,
	passthrough: false,
	capture: {
		state: "normal",
		live_inputs: [sony.id],
		degraded_inputs: [],
		failover_rate_policy: "retime",
		active_source: {
			input_id: sony.id,
			width: 1920,
			height: 1080,
			framerate: 60,
			retimed: false,
			rescaled: false,
		},
	},
} satisfies ActiveEncode;

beforeAll(() => {
	installJsdomShims(vi.fn());
	initSubscriptions();
});
beforeEach(() => {
	switchInput.mockReset();
	readStatus.mockReset().mockResolvedValue({});
	setConfig
		.mockReset()
		.mockImplementation(({ apply_now, temporary_output_for: _, ...applied }) =>
			Promise.resolve({
				success: true,
				applied,
				...(apply_now && {
					configChange: { result: "applied", attemptId: "output" },
				}),
			}),
		);
	ingest("capabilities", capabilities);
	ingest("sources", { hardware: "rk3588", sources: [sony] });
	ingest("config", {
		source: sony.id,
		pipeline: sony.pipelineId,
		input_mode: "mjpeg",
		resolution: "1080p",
		framerate: 60,
		max_br: 6000,
	});
});
afterEach(() => {
	cleanup();
	resetState();
	destroyDirtyRegistry();
	destroyStreamingOptimism();
});

function live(
	active_encode: ActiveEncode = encode,
	program_session: string | null = temporary.temporary_output_for,
) {
	ingest("status", {
		is_streaming: true,
		stream_lifecycle: "streaming",
		active_encode,
		program_session,
	});
}

async function openEncoder() {
	await fireEvent.click(screen.getByTestId("open-encoder-dialog"));
	await screen.findByTestId("axis-current", {}, { timeout: 15000 });
}

async function option(axis: string, value: string) {
	const trigger = document.getElementById(`encoder-${axis}`);
	if (!trigger) throw new Error(`Missing ${axis} selector`);
	await fireEvent.keyDown(trigger, { key: "ArrowDown" });
	const options = await screen.findAllByTestId(`${axis}-option`);
	const item = options.find((el) => el.dataset.value === value);
	if (!item) throw new Error(`Missing ${value} option`);
	return item;
}

async function choose(axis: string, value: string) {
	const item = await option(axis, value);
	expect(item.getAttribute("aria-disabled"), value).not.toBe("true");
	await fireEvent.pointerUp(item);
	await fireEvent.click(item);
}

const save = () => button(document.body, m["dialogs.save"]());

it("keeps Sony MJPEG at 1080p60 and offers 720p30 only for explicit live Apply", async () => {
	using report = vi.spyOn(toast, "success");
	setConfig.mockResolvedValueOnce({
		success: true,
		applied: { resolution: "720p", framerate: 30 },
		configChange: { result: "applied", attemptId: "output" },
	});
	ingest("status", { is_streaming: false, stream_lifecycle: "idle" });
	render(LiveView);
	await openEncoder();
	const lower = await option("resolution", "720p");
	expect(lower.getAttribute("aria-disabled")).toBe("true");
	live();
	expect(lower.getAttribute("aria-disabled")).not.toBe("true");
	await fireEvent.pointerUp(lower);
	await fireEvent.click(lower);
	await choose("framerate", "30");
	expect(screen.getByTestId("axis-device-max").textContent).toContain("1080p");
	expect(screen.getByTestId("axis-device-max").textContent).toContain("60 fps");
	expect(
		screen.getByTestId("encoder-apply-next-start").matches(":checked"),
	).toBe(true);
	expect(
		screen.getByTestId("encoder-apply-next-start").matches(":disabled"),
	).toBe(true);
	expect(save().disabled).toBe(true);
	await fireEvent.click(save());
	expect(setConfig).not.toHaveBeenCalled();
	await fireEvent.click(screen.getByTestId("encoder-apply-now"));
	await fireEvent.click(save());
	expect(setConfig.mock.calls).toEqual([
		[{ resolution: "720p", framerate: 30, ...temporary }],
	]);
	expect(report.mock.calls).toEqual([[m["live.encoder.applyPhase.applied"]()]]);
	expect(isPending("resolution") || isPending("framerate")).toBe(false);
	expect(getConfig()).toMatchObject({ resolution: "1080p", framerate: 60 });

	// The next open gets a fresh program report, not the submitted or saved pair.
	cleanup();
	live({ ...encode, resolution: "1280x720", framerate: 30 });
	render(LiveView);
	await openEncoder();
	expect(screen.getByTestId("axis-current").textContent).toContain("720p");
	expect(screen.getByTestId("axis-current").textContent).toContain("30 fps");
	await choose("resolution", "1080p");
	await choose("framerate", "60");
	expect(
		screen.getByTestId("encoder-apply-next-start").matches(":disabled"),
	).toBe(false);
	await fireEvent.click(screen.getByTestId("encoder-apply-now"));
	await fireEvent.click(save());
	expect(setConfig.mock.calls[1]).toEqual([
		{ resolution: "1080p", framerate: 60, apply_now: true },
	]);
});

it("opens Encoder Settings on air and retimes the working camera, not the saved one", async () => {
	ingest("config", {
		source: "other",
		pipeline: "libuvch264",
		input_mode: "uvc_h264",
		framerate: 30,
	});
	live();
	render(LiveView);
	const summary = screen.getByTestId("live-summary-strip");
	const settings = button(summary, m["settings.encoderSettings"]());
	expect(settings.previousElementSibling).toBe(
		button(summary, m["general.audioSettings"]()),
	);
	await fireEvent.click(settings);
	await screen.findByTestId("axis-current", {}, { timeout: 15000 });
	expect(screen.getByTestId("encoder-active-source").dataset.sourceId).toBe(
		sony.id,
	);
	expect(screen.getByTestId("axis-current").textContent).toContain("60 fps");
	await choose("framerate", "30");
	expect(screen.queryByTestId("framerate-applies-next-start")).toBeNull();
	await fireEvent.click(
		screen.getByLabelText(m["live.encoder.applyChoice.now"]()),
	);
	await fireEvent.click(save());
	expect(setConfig.mock.calls).toEqual([[{ framerate: 30, ...temporary }]]);
});

it("keeps the running rate on a size-only Apply and respects the platform ceiling", async () => {
	vi.stubGlobal("matchMedia", () =>
		Object.assign(new EventTarget(), { matches: true }),
	);
	try {
		live({ ...encode, framerate: 30 });
		render(LiveView);
		await openEncoder();
		expect(screen.getByTestId("axis-current").textContent).toContain("30 fps");
		const above = await option("resolution", "2160p");
		expect(above.getAttribute("aria-disabled")).toBe("true");
		await fireEvent.keyDown(above, { key: "Escape" });
		await choose("resolution", "720p");
		await fireEvent.click(screen.getByTestId("encoder-apply-now"));
		await fireEvent.click(save());
		expect(setConfig.mock.calls).toEqual([
			[{ resolution: "720p", ...temporary }],
		]);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("keeps a fixed H.264 camera stream at its native size until re-encoding", async () => {
	const h264 = [
		{ width: 1280, height: 720, framerates: [30], media_type: "video/x-h264" },
	];
	const pocket: CaptureStreamSource = {
		...sony,
		displayName: "Pocket",
		kind: "uvc_h264",
		pipelineId: "libuvch264",
		selectedInputMode: "uvc_h264",
		modes: h264,
		inputModes: [
			{
				inputMode: "uvc_h264",
				mediaType: "video/x-h264",
				pipelineId: "libuvch264",
				modes: h264,
			},
		],
	};
	ingest("sources", { hardware: "rk3588", sources: [pocket] });
	ingest("capabilities", {
		...capabilities,
		sources: capabilities.sources.map((row) => ({ ...row, id: "libuvch264" })),
	});
	ingest("config", {
		pipeline: pocket.pipelineId,
		input_mode: pocket.selectedInputMode,
		balancer: "fixed",
		video_passthrough: "on",
		resolution: "720p",
		framerate: 30,
	});
	const running = {
		...encode,
		resolution: "1280x720",
		framerate: 30,
		input_codec: "h264",
		capture: {
			...encode.capture,
			active_source: {
				...encode.capture.active_source,
				width: 1280,
				height: 720,
				framerate: 30,
			},
		},
	};
	ingest("status", { is_streaming: false, stream_lifecycle: "idle" });
	render(LiveView);
	await openEncoder();
	live({ ...running, passthrough: true });
	const larger = await option("resolution", "1080p");
	expect(larger.getAttribute("aria-disabled")).toBe("true");
	await fireEvent.pointerUp(larger);
	await fireEvent.click(larger);
	expect(screen.queryByTestId("encoder-apply-now")).toBeNull();
	expect(setConfig).not.toHaveBeenCalled();
	// Same saved policy and camera, but the engine now reports transcode.
	live(running);
	expect(larger.getAttribute("aria-disabled")).not.toBe("true");
});

it.each(["unknown route", "standby", "older engine", "unsupported family"])(
	"does not widen an open dialog on %s",
	async (condition) => {
		ingest("status", { is_streaming: false, stream_lifecycle: "idle" });
		render(LiveView);
		await openEncoder();
		if (condition === "older engine")
			ingest("capabilities", { ...capabilities, features: ["picture-shape"] });
		live({
			...encode,
			...(condition === "standby" && {
				active_input: "standby",
				capture: { ...encode.capture, state: "standby", live_inputs: [] },
			}),
			...(condition === "unsupported family" && { input_codec: "h265" }),
			passthrough: condition === "unknown route" ? undefined : false,
		});
		const lower = await option("resolution", "720p");
		expect(lower.getAttribute("aria-disabled")).toBe("true");
		await fireEvent.pointerUp(lower);
		await fireEvent.click(lower);
		expect(screen.queryByTestId("encoder-apply-now")).toBeNull();
		expect(setConfig).not.toHaveBeenCalled();
	},
);

it("requires fresh capabilities and program evidence after a reconnect", () => {
	live();
	render(LiveView);
	const action = () => screen.queryByTestId("open-encoder-dialog");
	expect(action()).not.toBeNull();
	connection("disconnected");
	connection("connected");
	ingest("status", { is_streaming: true, stream_lifecycle: "streaming" });
	ingest("sources", { hardware: "rk3588", sources: [sony] });
	ingest("config", { source: sony.id, pipeline: sony.pipelineId });
	expect(action()).toBeNull();
	ingest("capabilities", capabilities);
	expect(action()).toBeNull();
	live();
	expect(action()).not.toBeNull();
	ingest("capabilities", { ...capabilities, sources: [] });
	expect(action()).toBeNull();
});

it("blocks a mixed edit, then withdraws Apply during a pending transition", async () => {
	live();
	render(LiveView);
	await openEncoder();
	await choose("framerate", "25");
	await fireEvent.click(screen.getByTestId("encoder-apply-now"));
	const bitrate = document.getElementById("encoder-bitrate");
	if (!bitrate) throw new Error("Missing bitrate input");
	await fireEvent.input(bitrate, { target: { value: "7000" } });
	expect(save().disabled).toBe(true);
	await fireEvent.input(bitrate, { target: { value: "6000" } });
	expect(save().disabled).toBe(false);
	live({
		...encode,
		capture: {
			...encode.capture,
			transition: { kind: "adapt", since_ms: 1 },
		},
	});
	expect(save().disabled).toBe(true);
	await fireEvent.click(save());
	expect(setConfig).not.toHaveBeenCalled();
});

it("requires ordinary camera membership even without a source pad report", () => {
	const capture = {
		...encode.capture,
		state: "degraded",
		active_source: undefined,
	};
	live({ ...encode, capture: { ...capture, live_inputs: ["other"] } });
	render(LiveView);
	expect(screen.queryByTestId("open-encoder-dialog")).toBeNull();
	live({ ...encode, capture });
	expect(screen.getByTestId("open-encoder-dialog")).toBeTruthy();
});

it("allows one surviving inset without naming it as main, never an empty layout", async () => {
	const composition = {
		...encode,
		active_input: "main",
		route_reason: "composition",
		switch_targets: [],
		input_codec: "h264",
		capture: {
			...encode.capture,
			state: "degraded",
			degraded_inputs: [{ input_id: "main" }],
			active_source: undefined,
		},
	};
	live({
		...composition,
		capture: { ...composition.capture, live_inputs: [] },
	});
	render(LiveView);
	expect(screen.queryByTestId("open-encoder-dialog")).toBeNull();
	live({
		...composition,
		active_input: sony.id,
		input_codec: "mjpeg",
		capture: {
			...composition.capture,
			state: "normal",
			live_inputs: ["other", sony.id],
			degraded_inputs: [],
		},
	});
	expect(screen.getByTestId("open-encoder-dialog")).toBeTruthy();
	live(composition);
	await openEncoder();
	expect(screen.queryByTestId("encoder-active-source")).toBeNull();
	await choose("framerate", "25");
	await fireEvent.click(screen.getByTestId("encoder-apply-now"));
	await fireEvent.click(save());
	expect(setConfig.mock.calls).toEqual([[{ framerate: 25, ...temporary }]]);
});

it("does not claim a temporary output was saved on an ordinary save reply", async () => {
	using success = vi.spyOn(toast, "success");
	using warning = vi.spyOn(toast, "warning");
	setConfig.mockResolvedValueOnce({ success: true, applied: {} });
	live();
	render(LiveView);
	await openEncoder();
	await choose("resolution", "720p");
	await fireEvent.click(screen.getByTestId("encoder-apply-now"));
	await fireEvent.click(save());
	expect(success).not.toHaveBeenCalled();
	expect(warning.mock.calls).toEqual([
		[m["live.encoder.applyPhase.unconfirmed"]()],
	]);
});

const backupModes = [
	{ width: 1280, height: 720, framerates: [30], media_type: "image/jpeg" },
];
const backup: CaptureStreamSource = {
	...sony,
	id: "/dev/video2",
	displayName: "Backup",
	devicePath: "/dev/video2",
	stableId: "usb:backup",
	modes: backupModes,
	inputModes: [
		{
			inputMode: "mjpeg",
			mediaType: "image/jpeg",
			pipelineId: "usb_mjpeg",
			modes: backupModes,
		},
	],
};
const targets = [
	{ kind: "capture", input_id: sony.id },
	{ kind: "capture", input_id: backup.id },
] satisfies ActiveEncode["switch_targets"];

function cover() {
	return {
		...encode,
		active_input: backup.id,
		switch_targets: targets,
		capture: {
			...encode.capture,
			live_inputs: [backup.id, sony.id],
			active_source: {
				input_id: backup.id,
				width: 1280,
				height: 720,
				framerate: 30,
				retimed: true,
				rescaled: true,
			},
		},
	};
}

it.each([false, true])(
	"keeps the native MJPEG rate when only the scalar H.264 row exists (overlay %s)",
	async (overlay) => {
		const jpeg = [
			{ ...modes[0], width: 1920, height: 1080, framerates: [60, 30] },
		];
		const h264 = [
			{
				width: 1920,
				height: 1080,
				framerates: [30],
				media_type: "video/x-h264",
			},
		];
		const osmo: CaptureStreamSource = {
			...sony,
			displayName: "DJI Osmo",
			stableId: "usb:2ca3:0023:OSMO",
			kind: "uvc_h264",
			pipelineId: "libuvch264",
			modes: [...h264, ...jpeg],
			inputModes: [
				{
					inputMode: "uvc_h264",
					mediaType: "video/x-h264",
					pipelineId: "libuvch264",
					modes: h264,
				},
				{
					inputMode: "mjpeg",
					mediaType: "image/jpeg",
					pipelineId: "usb_mjpeg",
					modes: jpeg,
				},
			],
		};
		ingest("sources", { hardware: "rk3588", sources: [osmo] });
		ingest("config", { ...getConfig(), source_stable_id: osmo.stableId });
		live();
		render(LiveView);
		await openEncoder();
		await choose("framerate", "30");
		if (overlay)
			await fireEvent.click(
				screen.getByLabelText(m["settings.enableBitrateOverlay"]()),
			);
		expect(
			screen.getByTestId("encoder-apply-next-start").matches(":checked"),
		).toBe(true);
		expect(save().disabled).toBe(false);
		await fireEvent.click(save());
		expect(setConfig.mock.calls).toEqual([
			[{ framerate: 30, ...(overlay && { bitrate_overlay: true }) }],
		]);
	},
);

it("saves 50 fps under a portrait ceiling without an exact 1080p50 capture mode", async () => {
	const turned = [
		...modes,
		{ width: 1080, height: 1920, framerates: [30], media_type: "image/jpeg" },
		{ width: 720, height: 1280, framerates: [50], media_type: "image/jpeg" },
	];
	ingest("sources", {
		hardware: "rk3588",
		sources: [
			{
				...sony,
				modes: turned,
				inputModes: sony.inputModes?.map((row) => ({ ...row, modes: turned })),
			},
		],
	});
	ingest("config", {
		...getConfig(),
		source_orientation: "portrait",
		framerate: 30,
	});
	ingest("capabilities", {
		...capabilities,
		features: ["live-program-output", "source-orientation"],
	});
	live({
		...encode,
		framerate: 30,
		capture: {
			...encode.capture,
			active_source: {
				...encode.capture.active_source,
				width: 1080,
				height: 1920,
				framerate: 30,
			},
		},
	});
	render(LiveView);
	await openEncoder();
	await choose("framerate", "50");
	const later = screen.getByTestId("encoder-apply-next-start");
	expect(later.matches(":enabled:checked")).toBe(true);
	await fireEvent.click(save());
	expect(setConfig.mock.calls).toEqual([[{ framerate: 50 }]]);
});

function beginSwitch() {
	ingest("sources", { hardware: "rk3588", sources: [sony, backup] });
	const first = { ...encode, switch_targets: targets };
	live(first);
	render(LiveView);
	const reply = Promise.withResolvers<{
		success: true;
		active_input: string;
	}>();
	switchInput.mockReturnValueOnce(reply.promise);
	const next = document.querySelector(`[data-switch-input="${backup.id}"]`);
	if (!next) throw new Error("Missing switch button");
	return { first, next, reply };
}

it("waits for the switched camera's own encode before offering or sending a resize", async () => {
	const { first, next, reply } = beginSwitch();
	await fireEvent.click(next);
	expect(switchInput.mock.calls).toEqual([[{ input_id: backup.id }]]);
	const action = () => screen.queryByTestId("open-encoder-dialog");
	expect(action()).toBeNull();
	live(first);
	reply.resolve({ success: true, active_input: backup.id });
	await waitFor(() => expect(next.matches(":disabled")).toBe(false));
	live(first);
	expect(action()).toBeNull();
	live({ ...cover(), capture: first.capture });
	expect(action()).toBeNull();
	live(cover());
	await openEncoder();
	expect(screen.getByTestId("encoder-active-source").dataset.sourceId).toBe(
		backup.id,
	);
	await choose("framerate", "25");
	await fireEvent.click(screen.getByTestId("encoder-apply-now"));
	await fireEvent.click(save());
	expect(setConfig.mock.calls).toEqual([[{ framerate: 25, ...temporary }]]);
});

it("restores legacy Match Camera after Switch without offering program editing", async () => {
	ingest("capabilities", { ...capabilities, features: ["capture-standby"] });
	const { first, next, reply } = beginSwitch();
	const match = () => screen.queryByTestId("match-camera-action");
	using switched = vi.spyOn(toast, "success");
	await fireEvent.click(next);
	live(cover());
	expect(match()).toBeNull();
	reply.resolve({ success: true, active_input: backup.id });
	await waitFor(() => expect(switched).toHaveBeenCalledOnce());
	ingest("config", { ...getConfig(), source: backup.id });
	expect(match()).toBeNull();
	ingest("status", { active_encode: null });
	live(first);
	expect(match()).toBeNull();
	live({ ...cover(), active_input: sony.id });
	expect(match()).toBeNull();
	const working = cover();
	const pending = {
		...working,
		capture: {
			...working.capture,
			transition: { kind: "adapt", since_ms: 1 },
		},
	};
	live(pending);
	expect(match()).toBeNull();
	live(working);
	expect(screen.queryByTestId("open-encoder-dialog")).toBeNull();
	expect(match()).not.toBeNull();
	// Settlement does not make a later mismatched pad eligible for Match.
	live({ ...working, active_input: sony.id });
	expect(match()).toBeNull();
	live(pending);
	expect(match()).toBeNull();
	live(working);
	await fireEvent.click(button(document.body, "Match this camera (720p30)"));
	const dialog = await screen.findByRole("alertdialog");
	expect(dialog.textContent).toContain(
		m["live.capture.matchConfirmBody"]({ mode: "720p30" }),
	);
	expect(setConfig).not.toHaveBeenCalled();
	await fireEvent.click(button(dialog, "Match camera"));
	expect(setConfig.mock.calls).toEqual([
		[{ resolution: "720p", framerate: 30, apply_now: true }],
	]);
});

/** Sony, the main camera of a layout, is away. The backup covers for it alone. */
function waitForSony(
	cameras: Record<string, boolean> | null = { [backup.id]: true },
	listed = Object.keys(cameras ?? { [backup.id]: true }),
) {
	const layout_switch = cameras && { a: true, ...cameras };
	ingest("status", {
		is_streaming: true,
		stream_lifecycle: "streaming",
		program_session: temporary.temporary_output_for,
		layout_switch,
		active_encode: {
			...cover(),
			switch_targets: [
				...listed.map((input_id) => ({ kind: "capture" as const, input_id })),
				{ kind: "synthetic", input_id: "a" },
			],
			capture: {
				...cover().capture,
				state: "degraded",
				live_inputs: [backup.id],
				degraded_inputs: [{ input_id: sony.id, cause: "no_signal" }],
				...(layout_switch && {
					suspension: {
						kind: "composition_primary_absent",
						since_ms: 1,
						resume_attempts: 0,
					},
				}),
			},
		} satisfies ActiveEncode,
	});
}
const swapButton = () =>
	screen.queryByRole("button", {
		name: `${m["live.inputPicker.switch"]()} \u2013 ${backup.displayName}`,
	});

it("offers Switch on the camera that covers for a layout's main camera, once", async () => {
	ingest("sources", { hardware: "rk3588", sources: [sony, backup] });
	waitForSony();
	render(LiveView);
	const reply = Promise.withResolvers<{
		success: true;
		active_input: string;
	}>();
	switchInput.mockReturnValueOnce(reply.promise);
	const offered = swapButton();
	if (!offered) throw new Error("Missing Switch on the covering camera");
	expect(offered.textContent?.trim()).toBe(m["live.inputPicker.switch"]());
	expect(screen.getByTestId(`source-selected-${backup.id}`)).toBeTruthy();
	await fireEvent.click(offered);
	expect(switchInput.mock.calls).toEqual([[{ input_id: backup.id }]]);
	expect(swapButton()?.matches(":disabled")).toBe(true);
	expect(swapButton()?.textContent?.trim()).toBe(
		m["live.inputPicker.switching"](),
	);
	reply.resolve({ success: true, active_input: backup.id });
	// The last status still has the offer, but the press has used it.
	await waitFor(() => expect(swapButton()).toBeNull());
	waitForSony(null);
	expect(swapButton()).toBeNull();
	expect(screen.getByTestId(`source-selected-${backup.id}`)).toBeTruthy();
	// The pair can wait again later in the stream.
	waitForSony();
	expect(swapButton()).not.toBeNull();
});

it("offers the swap again after the device refuses it", async () => {
	ingest("sources", { hardware: "rk3588", sources: [sony, backup] });
	waitForSony();
	render(LiveView);
	using refused = vi.spyOn(toast, "error");
	switchInput.mockResolvedValueOnce({ success: false, error: "SWITCH_FAILED" });
	const offered = swapButton();
	if (!offered) throw new Error("Missing Switch on the covering camera");
	await fireEvent.click(offered);
	await waitFor(() =>
		expect(refused.mock.calls).toEqual([
			[m["live.inputPicker.switchFailed"]()],
		]),
	);
	expect(swapButton()?.matches(":disabled")).toBe(false);
});

it("takes the swap away when the device withdraws it, and never offers it on its own", () => {
	ingest("sources", { hardware: "rk3588", sources: [sony, backup] });
	waitForSony();
	render(LiveView);
	expect(swapButton()).not.toBeNull();
	// Another tab has swapped the pair, or the program is no longer proven.
	ingest("status", { layout_switch: null });
	expect(swapButton()).toBeNull();
	waitForSony();
	expect(swapButton()).not.toBeNull();
	ingest("status", { is_streaming: false, stream_lifecycle: "idle" });
	expect(swapButton()).toBeNull();
});

it("accepts another tab's confirmed C cut instead of waiting forever for B", async () => {
	const third = {
		...backup,
		id: "/dev/video3",
		devicePath: "/dev/video3",
		displayName: "Third",
		stableId: "usb:third",
	};
	const { first, next, reply } = beginSwitch();
	ingest("sources", { hardware: "rk3588", sources: [sony, backup, third] });
	const c = {
		...cover(),
		active_input: third.id,
		switch_targets: [...targets, { kind: "capture", input_id: third.id }],
		capture: {
			...cover().capture,
			live_inputs: [sony.id, backup.id, third.id],
			active_source: { ...cover().capture.active_source, input_id: third.id },
		},
	} satisfies ActiveEncode;
	const launch = () => screen.queryByTestId("open-encoder-dialog");
	await fireEvent.click(next);
	live(c);
	expect(launch()).toBeNull();
	reply.resolve({ success: true, active_input: backup.id });
	await waitFor(() => expect(next.matches(":disabled")).toBe(false));
	ingest("config", { ...getConfig(), source: third.id });
	ingest("status", { is_streaming: true });
	expect(launch()).toBeNull();
	live(first);
	expect(launch()).toBeNull();
	// The device withdraws the prior encode when it observes the other cut.
	ingest("status", { active_encode: null });
	expect(launch()).toBeNull();
	live({ ...c, capture: cover().capture });
	expect(launch()).toBeNull();
	cleanup();
	render(LiveView);
	expect(launch()).toBeNull();
	live({
		...c,
		capture: { ...c.capture, transition: { kind: "adapt", since_ms: 1 } },
	});
	expect(launch()).toBeNull();
	live(c);
	expect(launch()).not.toBeNull();
	expect(screen.getByTestId("match-camera-action")).toBeTruthy();
	await openEncoder();
	expect(screen.getByTestId("encoder-active-source").dataset.sourceId).toBe(
		third.id,
	);
	await choose("framerate", "25");
	await fireEvent.click(screen.getByTestId("encoder-apply-now"));
	await fireEvent.click(save());
	expect(setConfig.mock.calls).toEqual([[{ framerate: 25, ...temporary }]]);
});

it("admits the working fallback when the Switch target is lost before its first heartbeat", async () => {
	const { first, next, reply } = beginSwitch();
	const launch = () => screen.queryByTestId("open-encoder-dialog");
	const fallback = {
		...first,
		capture: {
			...first.capture,
			state: "degraded",
			live_inputs: [sony.id],
			degraded_inputs: [{ input_id: backup.id }],
		},
	};
	await fireEvent.click(next);
	live(fallback);
	expect(launch()).toBeNull();
	reply.resolve({ success: true, active_input: backup.id });
	await waitFor(() => expect(next.matches(":disabled")).toBe(false));
	// The pending report above and an unrelated later frame are not proof.
	ingest("status", { is_streaming: true });
	expect(launch()).toBeNull();
	live(first);
	expect(launch()).toBeNull();
	for (const contradiction of [
		{ degraded_inputs: [{ input_id: "other" }] },
		{ live_inputs: [sony.id, backup.id] },
		{ transition: { kind: "adapt", since_ms: 1 } },
		{ active_source: { ...first.capture.active_source, input_id: backup.id } },
	]) {
		live({ ...fallback, capture: { ...fallback.capture, ...contradiction } });
		expect(launch()).toBeNull();
	}
	// The device persisted B, but its next bound heartbeat has A serving
	// again and explicitly lists B as degraded. No heartbeat ever showed B.
	ingest("config", { ...getConfig(), source: backup.id });
	live(fallback);
	expect(launch()).not.toBeNull();
	await openEncoder();
	expect(screen.getByTestId("encoder-active-source").dataset.sourceId).toBe(
		sony.id,
	);
	await choose("framerate", "30");
	await fireEvent.click(screen.getByTestId("encoder-apply-now"));
	await fireEvent.click(save());
	expect(setConfig.mock.calls).toEqual([[{ framerate: 30, ...temporary }]]);
	expect(getConfig()?.source).toBe(backup.id);
});

it("accepts a fresh fallback after retraction without a source pad report", async () => {
	const { first, next, reply } = beginSwitch();
	const fallback = {
		...first,
		capture: {
			...first.capture,
			state: "degraded",
			active_source: undefined,
			degraded_inputs: [{ input_id: backup.id }],
		},
	};
	await fireEvent.click(next);
	live(fallback);
	reply.resolve({ success: true, active_input: backup.id });
	await waitFor(() => expect(next.matches(":disabled")).toBe(false));
	expect(screen.queryByTestId("open-encoder-dialog")).toBeNull();
	ingest("status", { active_encode: null });
	expect(screen.queryByTestId("open-encoder-dialog")).toBeNull();
	live(fallback);
	await openEncoder();
	expect(screen.getByTestId("encoder-active-source").dataset.sourceId).toBe(
		sony.id,
	);
});

it("cannot submit a draft from before a successful Switch on retained status", async () => {
	const { first, next, reply } = beginSwitch();
	await openEncoder();
	await choose("framerate", "30");
	await fireEvent.click(screen.getByTestId("encoder-apply-now"));
	expect(save().disabled).toBe(false);
	// Exercise the race at the dispatch boundary, not browser hit testing.
	await fireEvent.click(next);
	reply.resolve({ success: true, active_input: backup.id });
	await waitFor(() => expect(next.matches(":disabled")).toBe(false));
	live(first);
	await fireEvent.click(save());
	expect(setConfig).not.toHaveBeenCalled();
	expect(save().disabled).toBe(true);
});

const encoderButton = () => screen.queryByTestId("open-encoder-dialog");
/** The device does this with every cut, before it reports the camera on air again. */
const withdraw = () =>
	ingest("status", { active_encode: null, program_session: null });

it.each(
	(
		["stays open", "closes before the answer", "closes after it"] as const
	).flatMap((page) =>
		(["was seen", "was never seen"] as const).map(
			(target) => [page, target] as const,
		),
	),
)(
	"offers the encoder after another browser cut back (Live %s, the Switch target %s)",
	async (page, target) => {
		using told = results();
		const { first, next, reply } = beginSwitch();
		await fireEvent.click(next);
		if (page === "closes before the answer") cleanup();
		reply.resolve({ success: true, active_input: backup.id });
		await waitFor(() => expect(told.shown()).toHaveLength(1));
		if (page === "closes after it") cleanup();
		withdraw();
		if (target === "was seen") {
			live(cover());
			withdraw();
		}
		live(first);
		if (page !== "stays open") render(LiveView);
		await openEncoder();
		expect(screen.getByTestId("encoder-active-source").dataset.sourceId).toBe(
			sony.id,
		);
	},
);

it("takes the withdrawal that came before the answer as the one of its own cut", async () => {
	const { first, next, reply } = beginSwitch();
	await fireEvent.click(next);
	withdraw();
	reply.resolve({ success: true, active_input: backup.id });
	await waitFor(() => expect(next.matches(":disabled")).toBe(false));
	expect(encoderButton()).toBeNull();
	live(first);
	expect(encoderButton()).not.toBeNull();
});

it("does not take a stale report of the old camera as proof while Live is closed", async () => {
	const { first, next, reply } = beginSwitch();
	await fireEvent.click(next);
	reply.resolve({ success: true, active_input: backup.id });
	await waitFor(() => expect(next.matches(":disabled")).toBe(false));
	cleanup();
	live(first);
	// Another report, but the device never withdrew the old picture before it.
	live({ ...first, framerate: 30 });
	render(LiveView);
	expect(encoderButton()).toBeNull();
	live(cover());
	expect(encoderButton()).not.toBeNull();
});

it("stops waiting for the Switch target after 95 seconds", async () => {
	const { first, next, reply } = beginSwitch();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		await fireEvent.click(next);
		reply.resolve({ success: true, active_input: backup.id });
		await vi.advanceTimersByTimeAsync(0);
		live(first);
		await vi.advanceTimersByTimeAsync(94_999);
		expect(encoderButton()).toBeNull();
		await vi.advanceTimersByTimeAsync(1);
		expect(encoderButton()).not.toBeNull();
	} finally {
		vi.useRealTimers();
	}
});

async function openMatch() {
	ingest("sources", { hardware: "rk3588", sources: [sony, backup] });
	live(cover());
	render(LiveView);
	await fireEvent.click(button(document.body, "Match this camera (720p30)"));
	return screen.findByRole("alertdialog");
}

it("sends only a changed rate on Match and does not accept a clamped echo", async () => {
	ingest("sources", { hardware: "rk3588", sources: [sony, backup] });
	live({ ...cover(), resolution: "1280x720" });
	render(LiveView);
	await fireEvent.click(button(document.body, "Match this camera (720p30)"));
	const dialog = await screen.findByRole("alertdialog");
	using success = vi.spyOn(toast, "success");
	using warning = vi.spyOn(toast, "warning");
	setConfig.mockResolvedValueOnce({
		success: true,
		applied: { framerate: 60 },
		configChange: { result: "applied", attemptId: "stale" },
	});
	await fireEvent.click(button(dialog, "Match camera"));
	expect(setConfig.mock.calls).toEqual([[{ framerate: 30, ...temporary }]]);
	expect(success).not.toHaveBeenCalled();
	expect(warning.mock.calls).toEqual([
		[m["live.encoder.applyPhase.unconfirmed"]()],
	]);
});

it("withdraws a pending Match confirmation when the serving report is cleared", async () => {
	const dialog = await openMatch();
	const confirm = button(dialog, "Match camera");
	ingest("status", { active_encode: null });
	expect(screen.queryByTestId("match-camera-action")).toBeNull();
	await fireEvent.click(confirm);
	expect(setConfig).not.toHaveBeenCalled();
});

it("withholds temporary controls without a binding for the running program", () => {
	ingest("sources", { hardware: "rk3588", sources: [sony, backup] });
	live(cover(), null);
	render(LiveView);
	expect(screen.queryByTestId("open-encoder-dialog")).toBeNull();
	expect(screen.queryByTestId("match-camera-action")).toBeNull();
});

it("does not transfer a Match confirmation to an identical replacement stream", async () => {
	const dialog = await openMatch();
	live(cover(), crypto.randomUUID());
	await waitFor(() => expect(dialog.isConnected).toBe(false));
	expect(setConfig).not.toHaveBeenCalled();
});

it("cannot carry an open Apply choice across a reconnect to the same axes", async () => {
	live();
	render(LiveView);
	await openEncoder();
	await choose("framerate", "30");
	await fireEvent.click(screen.getByTestId("encoder-apply-now"));
	expect(save().disabled).toBe(false);
	const config = getConfig();
	connection("disconnected");
	connection("connected");
	ingest("config", config);
	ingest("sources", { hardware: "rk3588", sources: [sony] });
	ingest("capabilities", capabilities);
	live();
	expect(save().disabled).toBe(true);
	await fireEvent.click(save());
	expect(setConfig).not.toHaveBeenCalled();
	await fireEvent.click(screen.getByTestId("app-dialog-close"));
	await openEncoder();
	expect(screen.getByTestId("axis-current").textContent).toContain("60 fps");
	expect(screen.queryByTestId("encoder-apply-choice")).toBeNull();
});

it("does not promise saved settings for Match Camera on a temporary cover", async () => {
	const dialog = await openMatch();
	expect(dialog.textContent).not.toContain("saved");
	expect(dialog.textContent).toContain("720p30");
	expect(dialog.textContent).toContain(m["live.encoder.applyChoice.now"]());
	expect(setConfig).not.toHaveBeenCalled();
});

it.each(
	["same", "replacement", "reconnected", "stopped"].flatMap((stream) =>
		["stays open", "closes before the reply", "closes after the reply"].map(
			(page) => [stream, page] as const,
		),
	),
)(
	"reports a Match refusal after missing telemetry only for the original stream (%s, Live %s)",
	async (stream, page) => {
		const dialog = await openMatch();
		const reply = Promise.withResolvers<unknown>();
		setConfig.mockReturnValueOnce(reply.promise);
		using error = vi.spyOn(toast, "error");
		await fireEvent.click(button(dialog, "Match camera"));
		ingest("status", { active_encode: null, program_session: null });
		// Navigation unmounts Live. The change and its answer go on.
		if (page === "closes before the reply") cleanup();
		reply.resolve({
			success: false,
			configChange: { result: "rejected", attemptId: "refused" },
		});
		await reply.promise;
		await tick();
		if (page === "closes after the reply") cleanup();
		expect(error).not.toHaveBeenCalled();

		if (stream === "reconnected") {
			connection("disconnected");
			connection("connected");
		}
		if (stream === "replacement") live(cover(), crypto.randomUUID());
		if (stream === "stopped")
			ingest("status", { is_streaming: false, stream_lifecycle: "idle" });
		live(cover());
		live(cover());
		// Coming back to Live must not repeat it.
		if (page !== "stays open") render(LiveView);
		expect(error.mock.calls.map(([message]) => message)).toEqual(
			stream === "same" ? [m["notifications.saveFailed"]()] : [],
		);
		expect(setConfig).toHaveBeenCalledOnce();
	},
);

const match720 = { resolution: "720p", framerate: 30 } as const;
const answers = {
	accepted: {
		success: true,
		applied: match720,
		configChange: { result: "applied", attemptId: "match" },
	},
	saved: {
		success: true,
		applied: match720,
		configChange: {
			result: "applied",
			attemptId: "match",
			confirmation: "saved",
		},
	},
	refused: {
		success: false,
		applied: {},
		configChange: { result: "rejected", reason: "live_output_unconfirmed" },
	},
	"the end of the stream": {
		success: false,
		applied: {},
		configChange: {
			result: "rollback_failed",
			attemptId: "match",
			reason: "teardown_timeout",
		},
	},
	"cut short by Stop": {
		success: false,
		applied: {},
		configChange: {
			result: "rollback_failed",
			attemptId: "match",
			reason: "stopped",
		},
	},
	busy: { success: false, applied: {}, configChange: { result: "busy" } },
	live_session_mismatch: {
		success: false,
		error: "live_session_mismatch",
		applied: {},
		configChange: { result: "rejected", reason: "live_session_mismatch" },
	},
	live_program_unconfirmed: {
		success: false,
		error: "live_program_unconfirmed",
		applied: {},
		configChange: { result: "rejected", reason: "live_program_unconfirmed" },
	},
} as const;
type Answer = keyof typeof answers | "timed out";

/** The device keeps its last picture settings but names no program meanwhile. */
const changing = { stream_lifecycle: "reconfiguring", program_session: null };
const matched = () => ({
	...cover(),
	resolution: "1280x720",
	framerate: 30,
});

/** What the operator was told, on any page. */
function results() {
	const spies = (["success", "warning", "error"] as const).map((level) =>
		vi.spyOn(toast, level),
	);
	return {
		shown: () =>
			spies.flatMap((spy) => spy.mock.calls.map(([message]) => message)),
		[Symbol.dispose]: () => {
			for (const spy of spies) spy.mockRestore();
		},
	};
}

async function sendMatch() {
	const reply = Promise.withResolvers<unknown>();
	setConfig.mockReturnValueOnce(reply.promise);
	const dialog = await openMatch();
	await fireEvent.click(button(dialog, "Match camera"));
	expect(setConfig).toHaveBeenCalledOnce();
	return reply;
}

async function answer(reply: PromiseWithResolvers<unknown>, outcome: Answer) {
	if (outcome === "timed out") reply.reject(new CallTimeoutError("no reply"));
	else reply.resolve(answers[outcome]);
	await Promise.allSettled([reply.promise]);
	await tick();
}

const matchButton = () =>
	document.querySelector<HTMLElement>(
		'[data-testid="match-camera-action"] button',
	);

/** On screen, focusable, and described by a reason anyone can read. */
function expectHeld(
	control: HTMLElement | null,
	why = m["network.os.applying"](),
): HTMLElement {
	if (!control) throw new Error("Missing the held button");
	expect(control.getAttribute("aria-disabled")).toBe("true");
	expect(control.matches(":disabled")).toBe(false);
	const reason = screen.getByTestId("match-camera-reason");
	expect(control.getAttribute("aria-describedby")).toBe(reason.id);
	expect(reason.textContent?.trim()).toBe(why);
	return control;
}

async function expectMatchHeld() {
	const trigger = expectHeld(matchButton());
	const sent = setConfig.mock.calls.length;
	await fireEvent.click(trigger);
	await fireEvent.keyDown(trigger, { key: "Enter" });
	expect(trigger.getAttribute("aria-expanded")).toBe("false");
	expect(setConfig).toHaveBeenCalledTimes(sent);
}

function expectNotHeld() {
	expect(matchButton()?.hasAttribute("aria-disabled") ?? false).toBe(false);
	expect(screen.queryByTestId("match-camera-reason")).toBeNull();
}

it.each(
	(["temporary", "saved"] as const).flatMap((kind) =>
		(["accepted", "refused", "timed out"] as const).flatMap((outcome) =>
			(
				["stays open", "closes before the answer", "closes after it"] as const
			).map((page) => [kind, outcome, page] as const),
		),
	),
)(
	"holds a %s Match that is %s until its one result is shown (Live %s)",
	async (kind, outcome, page) => {
		using told = results();
		if (kind === "saved")
			ingest("config", { ...getConfig(), source: backup.id, ...match720 });
		const reply = await sendMatch();
		expect(setConfig.mock.calls).toEqual([
			[
				{
					...match720,
					...(kind === "saved" ? { apply_now: true } : temporary),
				},
			],
		]);
		await expectMatchHeld();
		ingest("status", changing);
		await expectMatchHeld();

		if (page === "closes before the answer") cleanup();
		await answer(
			reply,
			kind === "saved" && outcome === "accepted" ? "saved" : outcome,
		);
		if (page === "closes after it") cleanup();
		if (page !== "stays open") render(LiveView);
		expect(told.shown()).toEqual([]);
		await expectMatchHeld();

		live(outcome === "accepted" ? matched() : cover());
		live(outcome === "accepted" ? matched() : cover());
		expect(told.shown()).toEqual([
			outcome === "timed out"
				? m["live.encoder.applyPhase.unconfirmed"]()
				: outcome === "refused"
					? m["notifications.saveFailed"]()
					: kind === "saved"
						? m["notifications.saved"]()
						: m["live.encoder.applyPhase.applied"](),
		]);
		expectNotHeld();
		expect(setConfig).toHaveBeenCalledOnce();
	},
);

const streamEnds = [
	[
		"a Stop",
		() => ingest("status", { is_streaming: false, stream_lifecycle: "idle" }),
		crypto.randomUUID(),
	],
	[
		"a lost connection",
		() => {
			const config = getConfig();
			connection("disconnected");
			connection("connected");
			ingest("config", config);
			ingest("sources", { hardware: "rk3588", sources: [sony, backup] });
			ingest("capabilities", capabilities);
		},
		// The same stream can still run.
		temporary.temporary_output_for,
	],
	["a new stream", () => {}, crypto.randomUUID()],
] as const;

it.each(streamEnds)(
	"does not carry an unconfirmed Switch over %s",
	async (_, end, program) => {
		const { first, next, reply } = beginSwitch();
		await fireEvent.click(next);
		reply.resolve({ success: true, active_input: backup.id });
		await waitFor(() => expect(next.matches(":disabled")).toBe(false));
		cleanup();
		end();
		live(first, program);
		render(LiveView);
		expect(encoderButton()).not.toBeNull();
	},
);

it.each(streamEnds)(
	"frees the next change after %s and drops the old answer",
	async (_, end, program) => {
		using told = results();
		const reply = await sendMatch();
		await expectMatchHeld();
		end();
		live(cover(), program);
		expectNotHeld();
		await answer(reply, "refused");
		expect(told.shown()).toEqual([]);
		await fireEvent.click(button(document.body, "Match this camera (720p30)"));
		const dialog = await screen.findByRole("alertdialog");
		await fireEvent.click(button(dialog, "Match camera"));
		expect(setConfig).toHaveBeenCalledTimes(2);
		await waitFor(() =>
			expect(told.shown()).toEqual([m["live.encoder.applyPhase.applied"]()]),
		);
	},
);

it("gives up after 95 seconds when the device never names the program again", async () => {
	using told = results();
	const dialog = await openMatch();
	const reply = Promise.withResolvers<unknown>();
	setConfig.mockReturnValueOnce(reply.promise);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		await fireEvent.click(button(dialog, "Match camera"));
		ingest("status", changing);
		await answer(reply, "accepted");
		ingest("status", { stream_lifecycle: "streaming" });
		vi.advanceTimersByTime(94_999);
		await tick();
		expect(told.shown()).toEqual([]);
		await expectMatchHeld();
		vi.advanceTimersByTime(1);
		await tick();
		expect(told.shown()).toEqual([m["live.encoder.applyPhase.unconfirmed"]()]);
		expect(matchButton()).toBeNull();
	} finally {
		vi.useRealTimers();
	}
});

it.each([
	["temporary", "the end of the stream"],
	["saved", "the end of the stream"],
	["temporary", "cut short by Stop"],
	["saved", "cut short by Stop"],
] as const)(
	"tells what a %s change did to the stream (%s)",
	async (kind, outcome) => {
		using told = results();
		if (kind === "saved")
			ingest("config", { ...getConfig(), source: backup.id, ...match720 });
		const reply = await sendMatch();
		ingest("status", {
			is_streaming: false,
			stream_lifecycle: "idle",
			active_encode: null,
			program_session: null,
		});
		await answer(reply, outcome);
		expect(told.shown()).toEqual(
			outcome === "the end of the stream"
				? [
						`${m["live.encoder.applyPhase.rollbackFailed"]()} ${m["live.encoder.applyPhase.reasonTeardownTimeout"]()}`,
					]
				: [],
		);
	},
);

const switchOn = (id: string) =>
	document.querySelector<HTMLElement>(`[data-switch-input="${id}"]`);

async function expectSwapHeld() {
	const swap = expectHeld(swapButton());
	expect(swap.textContent?.trim()).toBe(m["live.inputPicker.switch"]());
	// The device cannot name Sony, so it gets no Switch for the time of the change either.
	expect(switchOn(sony.id)).toBeNull();
	await fireEvent.click(swap);
	expect(switchInput).not.toHaveBeenCalled();
}

it.each([
	["Match", "still offers it"],
	["Match", "has taken it back"],
	["Encoder Apply", "still offers it"],
])(
	"holds the swap of a waiting layout during %s, and then the device %s",
	async (change, then) => {
		ingest("sources", { hardware: "rk3588", sources: [sony, backup] });
		waitForSony(undefined, [backup.id, sony.id]);
		render(LiveView);
		const reply = Promise.withResolvers<unknown>();
		setConfig.mockReturnValueOnce(reply.promise);
		if (change === "Match") {
			await fireEvent.click(
				button(document.body, "Match this camera (720p30)"),
			);
			const dialog = await screen.findByRole("alertdialog");
			await fireEvent.click(button(dialog, "Match camera"));
		} else {
			await openEncoder();
			await choose("resolution", "720p");
			await fireEvent.click(screen.getByTestId("encoder-apply-now"));
			await fireEvent.click(save());
		}
		expect(setConfig).toHaveBeenCalledOnce();
		await expectSwapHeld();
		ingest("status", { ...changing, layout_switch: null });
		await expectSwapHeld();
		cleanup();
		render(LiveView);
		await answer(reply, "refused");
		await expectSwapHeld();

		waitForSony(then === "still offers it" ? undefined : null);
		expectNotHeld();
		if (then === "has taken it back") {
			expect(swapButton()).toBeNull();
			return;
		}
		const swap = swapButton();
		if (!swap) throw new Error("Missing Switch on the covering camera");
		expect(swap.hasAttribute("aria-disabled")).toBe(false);
		switchInput.mockResolvedValueOnce({
			success: true,
			active_input: backup.id,
		});
		await fireEvent.click(swap);
		expect(switchInput.mock.calls).toEqual([[{ input_id: backup.id }]]);
	},
);

it.each([
	["the covering camera", backup.id],
	["another camera", "camera-c"],
])(
	"holds Switch on %s in place until the device knows which one it is",
	async (_, id) => {
		ingest("sources", { hardware: "rk3588", sources: [sony, backup] });
		waitForSony({ [backup.id]: true, [id]: false });
		render(LiveView);
		const held = expectHeld(switchOn(id), m["network.devices.checkingTitle"]());
		expect(held.textContent?.trim()).toBe(m["live.inputPicker.switch"]());
		held.focus();
		await fireEvent.click(held);
		expect(switchInput).not.toHaveBeenCalled();

		waitForSony({ [backup.id]: true, [id]: true });
		expect(switchOn(id)).toBe(held);
		expect(document.activeElement).toBe(held);
		expectNotHeld();
		expect(held.hasAttribute("aria-disabled")).toBe(false);
		switchInput.mockResolvedValueOnce({ success: true, active_input: id });
		await fireEvent.click(held);
		expect(switchInput.mock.calls).toEqual([[{ input_id: id }]]);
	},
);

it("has no Switch for a camera that the device cannot name, until it can", () => {
	ingest("sources", { hardware: "rk3588", sources: [sony, backup] });
	const both = [backup.id, sony.id];
	waitForSony({ [backup.id]: true, [sony.id]: false }, both);
	render(LiveView);
	const shown = () =>
		[...document.querySelectorAll<HTMLElement>("[data-switch-input]")].map(
			({ dataset }) => dataset.switchInput,
		);
	expect(shown()).toEqual([...both, "a"]);
	screen.getByTestId("match-camera-reason");

	waitForSony({ [backup.id]: true }, both);
	expect(shown()).toEqual([backup.id, "a"]);
	expectNotHeld();

	waitForSony({ [backup.id]: true, [sony.id]: true }, both);
	expect(shown()).toEqual([...both, "a"]);
	expectNotHeld();
});

it("offers a swap that comes up during a change when the change is over", async () => {
	const reply = await sendMatch();
	waitForSony();
	expect(swapButton()).toBeNull();
	await answer(reply, "refused");
	expectNotHeld();
	expect(swapButton()?.matches(":enabled")).toBe(true);
	expect(swapButton()?.hasAttribute("aria-disabled")).toBe(false);
});

it("leaves Switch, Stop and audio as they were while a change is held", async () => {
	const dialog = await openMatch();
	const summary = screen.getByTestId("live-summary-strip");
	const next = document.querySelector(`[data-switch-input="${sony.id}"]`);
	if (!next) throw new Error("Missing Switch button");
	const controls = [
		button(summary, m["general.audioSettings"]()),
		button(summary, m["settings.encoderSettings"]()),
		screen.getByTestId("live-bar-stop"),
		next,
	];
	const states = () =>
		controls.map((control) => [
			control.isConnected && control.matches(":enabled"),
			control.getAttribute("aria-disabled"),
		]);
	const before = states();
	expect(before.map(([enabled]) => enabled)).toEqual([true, true, true, true]);
	const reply = Promise.withResolvers<unknown>();
	setConfig.mockReturnValueOnce(reply.promise);
	await fireEvent.click(button(dialog, "Match camera"));
	await expectMatchHeld();
	expect(states()).toEqual(before);
	switchInput.mockResolvedValueOnce({ success: true, active_input: sony.id });
	await fireEvent.click(next);
	expect(switchInput.mock.calls).toEqual([[{ input_id: sony.id }]]);
	await answer(reply, "refused");
});

it("locks Save in a reopened Encoder dialog, then offers it on the new settings", async () => {
	using told = results();
	const reply = await sendMatch();
	await openEncoder();
	const reason = () => screen.queryByTestId("app-dialog-primary-reason");
	expect(reason()?.textContent?.trim()).toBe(m["network.os.applying"]());
	expect(reason()?.getAttribute("role")).toBe("status");
	expect(save().getAttribute("aria-describedby")).toBe(reason()?.id);
	expect(save().disabled).toBe(true);
	ingest("status", changing);
	await answer(reply, "accepted");
	expect(save().disabled).toBe(true);
	live(matched());
	expect(told.shown()).toEqual([m["live.encoder.applyPhase.applied"]()]);
	expect(reason()).toBeNull();
	expect(screen.queryByTestId("encoder-save-blocked")).toBeNull();
	expect(screen.getByTestId("axis-current").textContent).toContain("720p");
	await choose("framerate", "25");
	await fireEvent.click(screen.getByTestId("encoder-apply-now"));
	await fireEvent.click(save());
	expect(setConfig.mock.calls[1]).toEqual([{ framerate: 25, ...temporary }]);
});

// Both dialogs stay clickable while they fade out.
it("sends one change when the confirmation is pressed twice at once", async () => {
	const dialog = await openMatch();
	const confirm = button(dialog, "Match camera");
	confirm.click();
	confirm.click();
	await tick();
	expect(setConfig).toHaveBeenCalledOnce();
});

it("sends one change when Save is pressed twice at once", async () => {
	live();
	render(LiveView);
	await openEncoder();
	await choose("framerate", "30");
	await fireEvent.click(screen.getByTestId("encoder-apply-now"));
	const press = save();
	press.click();
	press.click();
	await tick();
	expect(setConfig.mock.calls).toEqual([[{ framerate: 30, ...temporary }]]);
});

const others = {
	// The device says so before it answers, with the old picture still reported.
	"has begun": () => ingest("status", { stream_lifecycle: "reconfiguring" }),
	"is running": () => {
		ingest(CONFIG_CHANGE_EVENT, {
			attemptId: "another browser",
			phase: "applying",
		});
		ingest("status", changing);
	},
	"is unknown here": () => {},
};
const unjudged = [
	"busy",
	"live_session_mismatch",
	"live_program_unconfirmed",
] as const;

// Another browser's change can put these very settings on air.
it.each(
	unjudged.flatMap((refusal) =>
		(["has begun", "is running", "is unknown here"] as const).map(
			(other) => [refusal, other] as const,
		),
	),
)(
	"answers %s at once without calling it a failed save (another change %s)",
	async (refusal, other) => {
		using told = results();
		const reply = await sendMatch();
		others[other]();
		await answer(reply, refusal);
		const shown = [
			refusal === "busy" || other !== "is unknown here"
				? m["network.os.deviceBusy"]()
				: m["live.encoder.applyPhase.unconfirmed"](),
		];
		expect(told.shown()).toEqual(shown);
		ingest(CONFIG_CHANGE_EVENT, {
			attemptId: "another browser",
			phase: "applied",
		});
		live(matched());
		live(matched());
		expect(told.shown()).toEqual(shown);
		expectNotHeld();
		expect(readStatus).toHaveBeenCalledTimes(
			refusal === "live_session_mismatch" ? 1 : 0,
		);
	},
);

it.each(unjudged)(
	"keeps %s for a replaced program away from the new one",
	async (refusal) => {
		using told = results();
		const reply = await sendMatch();
		live(cover(), crypto.randomUUID());
		await answer(reply, refusal);
		expect(told.shown()).toEqual([]);
		expectNotHeld();
	},
);

it("shows what the device runs now after a mismatch", async () => {
	readStatus.mockResolvedValueOnce({
		is_streaming: true,
		stream_lifecycle: "streaming",
		active_encode: matched(),
		program_session: crypto.randomUUID(),
	});
	const reply = await sendMatch();
	expect(matchButton()).not.toBeNull();
	await answer(reply, "live_session_mismatch");
	await waitFor(() => expect(matchButton()).toBeNull());
});

it("another browser's change adds no answer here", async () => {
	using told = results();
	await openMatch();
	const other = { attemptId: "another browser" };
	ingest(CONFIG_CHANGE_EVENT, { ...other, phase: "applying" });
	ingest("status", changing);
	ingest(CONFIG_CHANGE_EVENT, { ...other, phase: "applied" });
	live(matched());
	live(matched());
	expect(told.shown()).toEqual([]);
	expect(setConfig).not.toHaveBeenCalled();
});

it("does not announce an old Match reply after the stream stopped", async () => {
	const dialog = await openMatch();
	const reply = Promise.withResolvers<unknown>();
	setConfig.mockReturnValueOnce(reply.promise);
	using success = vi.spyOn(toast, "success");
	await fireEvent.click(button(dialog, "Match camera"));
	expect(setConfig).toHaveBeenCalledOnce();
	// Stop opens the post-stream summary. Keep it mounted through its native
	// toggle event, so this test observes the reply after the transition.
	const details = document.querySelector("details[data-live-details]");
	if (!details) throw new Error("Missing stream details");
	const summary = new Promise<void>((resolve) => {
		details.addEventListener("toggle", () => resolve(), { once: true });
	});
	ingest("status", {
		is_streaming: false,
		stream_lifecycle: "idle",
		active_encode: null,
	});
	await summary;
	expect(details.matches("details[open]")).toBe(true);
	reply.resolve({
		success: true,
		applied: { resolution: "720p", framerate: 30 },
		configChange: { result: "applied", attemptId: "old-stream" },
	});
	await reply.promise;
	expect(success).not.toHaveBeenCalled();
	expect(isPending("resolution") || isPending("framerate")).toBe(false);
});

it("does not lock saved axes while the temporary Match reply is pending", async () => {
	const dialog = await openMatch();
	const reply = Promise.withResolvers<unknown>();
	setConfig.mockReturnValueOnce(reply.promise);
	using success = vi.spyOn(toast, "success");
	await fireEvent.click(button(dialog, "Match camera"));
	expect(setConfig.mock.calls).toEqual([
		[{ resolution: "720p", framerate: 30, ...temporary }],
	]);
	const locks = () => [isPending("resolution"), isPending("framerate")];
	const pending = locks();
	reply.resolve({
		success: true,
		applied: { resolution: "720p", framerate: 30 },
		configChange: { result: "applied", attemptId: "matched" },
	});
	await waitFor(() => expect(success).toHaveBeenCalledOnce());
	expect(success.mock.calls).toEqual([
		[m["live.encoder.applyPhase.applied"]()],
	]);
	expect([pending, locks()]).toEqual([
		[false, false],
		[false, false],
	]);
});

it("does not turn a contradictory Match receipt into a saved or live claim", async () => {
	const dialog = await openMatch();
	using success = vi.spyOn(toast, "success");
	using warning = vi.spyOn(toast, "warning");
	setConfig.mockResolvedValueOnce({
		success: true,
		applied: { resolution: "720p", framerate: 30 },
		configChange: {
			result: "applied",
			attemptId: "match",
			confirmation: "saved",
		},
	});
	await fireEvent.click(button(dialog, "Match camera"));
	expect(success).not.toHaveBeenCalled();
	expect(warning.mock.calls).toEqual([
		[m["live.encoder.applyPhase.unconfirmed"]()],
	]);
});

it("withdraws live controls when the route contradicts the passthrough bit", () => {
	ingest("sources", { hardware: "rk3588", sources: [sony, backup] });
	live({ ...cover(), route_reason: "passthrough", passthrough: false });
	render(LiveView);
	expect(screen.queryByTestId("open-encoder-dialog")).toBeNull();
	expect(screen.queryByTestId("match-camera-action")).toBeNull();
});

it("returns focus to Live when the encoder opener disappears", async () => {
	live();
	render(LiveView);
	screen.getByTestId("open-encoder-dialog").focus();
	await openEncoder();
	ingest("status", { active_encode: null });
	expect(screen.queryByTestId("open-encoder-dialog")).toBeNull();
	await fireEvent.click(screen.getByTestId("app-dialog-close"));
	await waitFor(() => expect(document.activeElement?.tagName).toBe("H1"));
});
