// @vitest-environment jsdom
/**
 * CompositionCard while live — the layout, the opacity and the second input
 * change on the running stream (Live screen contract, change 2).
 *
 *   • live, a layout tap writes that field alone (`composition_patch`) with
 *     `apply_now: true`, so the backend merges it onto its own saved composition
 *     and stages it as an apply-now transaction instead of saving it for the
 *     next start;
 *   • a change the engine refuses leaves the previous layout running, so the
 *     previous radio is checked again and the reason is on screen;
 *   • live, the opacity is sent once, when the drag or the held key is
 *     released, never once per step;
 *   • turning composition on or off still waits for the next start: only the
 *     enable switch stays locked, with the locked text beside it;
 *   • idle, the same tap is the unchanged plain save (no `apply_now`).
 */
import { m } from "@ceraui/i18n/svelte";
import type {
	CaptureStreamSource,
	ConfigMessage,
	SourcesMessage,
	StreamingSetConfigOutput,
} from "@ceraui/rpc/schemas";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/svelte";
import {
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";

import {
	clearRequestedDialog,
	getRequestedDialogContext,
} from "$lib/stores/dialog-request.svelte";
import type { ConfigChangeView } from "$lib/streaming/configChangePhase";

const setConfig = vi.hoisted(() =>
	vi.fn<
		(input: Record<string, unknown>) => Promise<StreamingSetConfigOutput>
	>(),
);
vi.mock("$lib/rpc/client", () => ({
	rpc: { streaming: { setConfig } },
	rpcClient: {},
}));

// The config-change store is fed by the socket in the app; here each test sets
// the phase it needs before rendering.
const configChange = vi.hoisted(() => ({
	view: undefined as ConfigChangeView,
}));
// The device's own word on the session, which the composition lane reads when
// it sends a write.
const session = vi.hoisted(() => ({ streaming: false, reconfiguring: false }));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getConfigChange: () => configChange.view,
	getIsStreaming: () => session.streaming,
	getStatus: () =>
		session.reconfiguring ? { stream_lifecycle: "reconfiguring" } : undefined,
}));
vi.mock("$lib/stores/navigation-lazy", () => ({
	navigateToDestination: () => undefined,
}));

import CompositionCard from "./CompositionCard.svelte";

beforeAll(() => {
	// bits-ui's Slider installs a ResizeObserver, absent in jsdom.
	if (!("ResizeObserver" in window)) {
		(window as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
			observe(): void {}
			unobserve(): void {}
			disconnect(): void {}
		};
	}
});

afterEach(() => {
	cleanup();
	setConfig.mockReset();
	configChange.view = undefined;
	session.reconfiguring = false;
});

function capture(id: string, displayName: string): CaptureStreamSource {
	return {
		origin: "capture",
		id,
		pipelineId: "hdmi",
		kind: "hdmi",
		displayName,
		devicePath: id,
		modes: [],
		supportsAudio: false,
		supportsResolutionOverride: false,
		supportsFramerateOverride: false,
		audioKind: "none",
		available: true,
	};
}

const SOURCES: SourcesMessage = {
	hardware: "rk3588",
	sources: [
		capture("/dev/video0", "Primary Cam"),
		capture("/dev/video1", "Second Cam"),
	],
};

const SAVED = {
	secondary_input_id: "/dev/video1",
	layout: "pip-top-right",
	alpha: 1,
} as const;

const CONFIG = {
	source: "/dev/video0",
	composition: SAVED,
} as unknown as ConfigMessage;

const APPLIED: StreamingSetConfigOutput = {
	success: true,
	applied: {},
	configChange: { result: "applied", attemptId: "attempt-1" },
};

// What the backend answers when the engine refuses the parameters: the save is
// accepted, the transaction never began, the previous composition is on air.
const REFUSED: StreamingSetConfigOutput = {
	success: true,
	applied: {},
	configChange: {
		result: "reverted",
		attemptId: "attempt-1",
		reason: "change_rejected",
	},
};

function renderCard(isStreaming: boolean) {
	session.streaming = isStreaming;
	return render(CompositionCard, {
		props: { sources: SOURCES, config: CONFIG, isStreaming },
	});
}

function radio(layout: string): HTMLElement {
	return screen.getByTestId(`composition-layout-${layout}`);
}

function opacityPart(slot: "slider" | "slider-thumb"): HTMLElement {
	const part = screen
		.getByTestId("composition-alpha-control")
		.querySelector<HTMLElement>(`[data-slot="${slot}"]`);
	if (part === null) throw new Error(`opacity ${slot} not rendered`);
	return part;
}

function expectOneOpacityWrite(alpha: number): void {
	expect(setConfig).toHaveBeenCalledTimes(1);
	const [input] = setConfig.mock.calls[0] ?? [];
	expect(Object.keys(input ?? {}).sort()).toEqual([
		"apply_now",
		"composition_patch",
	]);
	expect(input).toMatchObject({ apply_now: true });
	const written = input?.composition_patch as { alpha: number } | undefined;
	expect(Object.keys(written ?? {})).toEqual(["alpha"]);
	expect(written?.alpha).toBeCloseTo(alpha);
}

describe("CompositionCard — live layout, opacity and second input", () => {
	it("names the opacity thumb itself, so a screen reader announces the control it focuses", () => {
		renderCard(false);

		const thumb = screen.getByRole("slider", { name: "Second input opacity" });
		expect(thumb).toBe(opacityPart("slider-thumb"));
	});

	it("streaming: a layout tap writes the layout alone with apply_now", async () => {
		setConfig.mockResolvedValue(APPLIED);
		renderCard(true);

		await fireEvent.click(radio("pbp-left-right"));

		expect(setConfig).toHaveBeenCalledTimes(1);
		expect(setConfig).toHaveBeenCalledWith({
			composition_patch: { layout: "pbp-left-right" },
			apply_now: true,
		});
	});

	it("streaming: a refused change checks the previous radio again and shows the reason", async () => {
		let answer: (value: StreamingSetConfigOutput) => void = () => undefined;
		setConfig.mockReturnValue(
			new Promise<StreamingSetConfigOutput>((resolve) => {
				answer = resolve;
			}),
		);
		renderCard(true);

		await fireEvent.click(radio("pbp-left-right"));

		// While the engine works on it, the tapped layout shows as the choice and
		// the group says it is busy.
		await waitFor(() =>
			expect(radio("pbp-left-right").getAttribute("aria-checked")).toBe("true"),
		);
		expect(
			screen
				.getByTestId("composition-layout-selector")
				.getAttribute("aria-busy"),
		).toBe("true");

		answer(REFUSED);

		await waitFor(() =>
			expect(radio("pip-top-right").getAttribute("aria-checked")).toBe("true"),
		);
		expect(radio("pbp-left-right").getAttribute("aria-checked")).toBe("false");
		const reason = screen.getByText(/previous settings are still running/);
		expect(reason.textContent).toContain(
			"The device couldn't use those settings.",
		);
		expect(reason.closest('[role="alert"]')).not.toBeNull();
	});

	it("streaming: a layout the device refuses for a stream it did not launch checks the previous radio again and says to restart", async () => {
		setConfig.mockResolvedValue({
			success: false,
			error: "composition_running_unknown",
			applied: {},
		});
		renderCard(true);

		await fireEvent.click(radio("pbp-left-right"));

		const reason = await screen.findByText(
			m["live.layout.error.composition_running_unknown"](),
		);
		expect(reason.closest('[role="alert"]')).not.toBeNull();
		expect(radio("pip-top-right").getAttribute("aria-checked")).toBe("true");
		expect(radio("pbp-left-right").getAttribute("aria-checked")).toBe("false");
	});

	it("announces an unconfirmed live layout without a stop claim or log action", async () => {
		setConfig.mockResolvedValue({
			success: false,
			applied: {},
			configChange: {
				result: "rollback_failed",
				attemptId: "attempt-1",
				reason: "picture_unconfirmed_live",
			},
		});
		renderCard(true);
		await fireEvent.click(radio("pbp-left-right"));
		const message = await screen.findByText("Change not confirmed.");
		expect(message.closest('[role="alert"]')?.textContent?.trim()).toBe(
			"Change not confirmed.",
		);
		expect(screen.queryByTestId("view-logs-action")).toBeNull();
	});

	it("streaming: a refusal whose reason the device did not name offers View logs in its band", async () => {
		setConfig.mockResolvedValue({
			success: true,
			applied: {},
			configChange: { result: "reverted", attemptId: "attempt-1", reason: "x" },
		});
		renderCard(true);

		await fireEvent.click(radio("pbp-left-right"));

		const action = await screen.findByTestId("view-logs-action");
		expect(action.closest('[role="alert"]')).not.toBeNull();
		expect(action.className).toContain("mt-2");
		// The sentence and its action share one shrinkable column, so a long
		// reason wraps beside the icon instead of pushing the band wider.
		const column = action.parentElement;
		expect(column?.className).toContain("min-w-0");
		expect(column?.querySelector("p")?.className).toContain("text-xs");
	});

	it("streaming: View logs opens the logs at the moment the refusal arrived, not at the click", async () => {
		const answeredAt = 1_800_000_000_000;
		vi.useFakeTimers({ now: answeredAt, toFake: ["Date"] });
		onTestFinished(() => {
			vi.useRealTimers();
			clearRequestedDialog();
		});
		setConfig.mockResolvedValue({
			success: true,
			applied: {},
			configChange: { result: "reverted", attemptId: "attempt-1", reason: "x" },
		});
		renderCard(true);

		await fireEvent.click(radio("pbp-left-right"));
		const action = await screen.findByTestId("view-logs-action");
		vi.setSystemTime(answeredAt + 45_000);
		await fireEvent.click(action);

		expect(getRequestedDialogContext()).toEqual({
			tab: "raw",
			at: answeredAt,
		});
	});

	it("streaming: a named refusal, or a failed save, offers no View logs", async () => {
		setConfig.mockResolvedValueOnce(REFUSED);
		setConfig.mockResolvedValueOnce({ success: false, applied: {} });
		renderCard(true);

		await fireEvent.click(radio("pbp-left-right"));
		await screen.findByText(/couldn't use those settings/);
		expect(screen.queryByTestId("view-logs-action")).toBeNull();

		await fireEvent.click(radio("pbp-left-right"));
		await waitFor(() => expect(setConfig).toHaveBeenCalledTimes(2));
		await screen.findByText("Failed to save");
		expect(screen.queryByTestId("view-logs-action")).toBeNull();
	});

	it("streaming: a save that never got an answer says it failed, with no View logs", async () => {
		setConfig.mockRejectedValue(new Error("socket closed"));
		renderCard(true);

		await fireEvent.click(radio("pbp-left-right"));

		const sentence = await screen.findByText("Failed to save");
		expect(sentence.closest('[role="alert"]')).not.toBeNull();
		expect(screen.queryByTestId("view-logs-action")).toBeNull();
	});

	it("streaming: held arrow keys send one opacity write, when the key comes up", async () => {
		setConfig.mockResolvedValue(APPLIED);
		renderCard(true);

		const thumb = opacityPart("slider-thumb");
		await fireEvent.keyDown(thumb, { key: "ArrowLeft" });
		await fireEvent.keyDown(thumb, { key: "ArrowLeft", repeat: true });
		await fireEvent.keyDown(thumb, { key: "ArrowLeft", repeat: true });

		// Held: the value moves on screen, nothing reaches the running stream.
		expect(setConfig).not.toHaveBeenCalled();
		expect(screen.getByTestId("composition-alpha-value").textContent).toContain(
			"0.85",
		);

		await fireEvent.keyUp(thumb, { key: "ArrowLeft" });

		expectOneOpacityWrite(0.85);
	});

	it("streaming: releasing Shift while the arrow stays held sends one write, at the arrow's release", async () => {
		setConfig.mockResolvedValue(APPLIED);
		renderCard(true);

		const thumb = opacityPart("slider-thumb");
		await fireEvent.keyDown(thumb, { key: "Shift", shiftKey: true });
		await fireEvent.keyDown(thumb, { key: "ArrowLeft", shiftKey: true });
		await fireEvent.keyUp(thumb, { key: "Shift" });
		expect(setConfig).not.toHaveBeenCalled();

		await fireEvent.keyDown(thumb, { key: "ArrowLeft", repeat: true });
		expect(setConfig).not.toHaveBeenCalled();
		await fireEvent.keyUp(thumb, { key: "ArrowLeft" });

		expectOneOpacityWrite(0.9);
	});

	it("streaming: two overlapping arrow keys send one write, after both are up", async () => {
		setConfig.mockResolvedValue(APPLIED);
		renderCard(true);

		const thumb = opacityPart("slider-thumb");
		await fireEvent.keyDown(thumb, { key: "ArrowLeft" });
		await fireEvent.keyDown(thumb, { key: "ArrowDown" });
		await fireEvent.keyUp(thumb, { key: "ArrowLeft" });
		expect(setConfig).not.toHaveBeenCalled();

		await fireEvent.keyUp(thumb, { key: "ArrowDown" });

		expectOneOpacityWrite(0.9);
	});

	it("streaming: Escape or Enter released mid-hold sends nothing until the arrow comes up", async () => {
		setConfig.mockResolvedValue(APPLIED);
		renderCard(true);

		const thumb = opacityPart("slider-thumb");
		await fireEvent.keyDown(thumb, { key: "ArrowLeft" });
		await fireEvent.keyDown(thumb, { key: "Escape" });
		await fireEvent.keyUp(thumb, { key: "Escape" });
		await fireEvent.keyDown(thumb, { key: "Enter" });
		await fireEvent.keyUp(thumb, { key: "Enter" });
		expect(setConfig).not.toHaveBeenCalled();

		await fireEvent.keyDown(thumb, { key: "ArrowLeft", repeat: true });
		await fireEvent.keyUp(thumb, { key: "ArrowLeft" });

		expectOneOpacityWrite(0.9);
	});

	it("streaming: a shifted Numpad4 release still ends the adjustment it started", async () => {
		setConfig.mockResolvedValue(APPLIED);
		renderCard(true);

		const thumb = opacityPart("slider-thumb");
		await fireEvent.keyDown(thumb, { key: "ArrowLeft", code: "Numpad4" });
		await fireEvent.keyDown(thumb, {
			key: "Shift",
			code: "ShiftLeft",
			shiftKey: true,
		});
		expect(setConfig).not.toHaveBeenCalled();
		await fireEvent.keyUp(thumb, { key: "4", code: "Numpad4", shiftKey: true });

		expectOneOpacityWrite(0.95);
		await fireEvent.keyUp(thumb, { key: "Shift", code: "ShiftLeft" });
		expect(setConfig).toHaveBeenCalledTimes(1);
	});

	it("streaming: a keyup reporting a different key than its keydown releases by code", async () => {
		setConfig.mockResolvedValue(APPLIED);
		renderCard(true);

		const thumb = opacityPart("slider-thumb");
		await fireEvent.keyDown(thumb, { key: "ArrowLeft", code: "ArrowLeft" });
		expect(setConfig).not.toHaveBeenCalled();
		await fireEvent.keyUp(thumb, { key: "Unidentified", code: "ArrowLeft" });

		expectOneOpacityWrite(0.95);
	});

	it("streaming: a held key is sent once when focus leaves before the key comes up", async () => {
		setConfig.mockResolvedValue(APPLIED);
		renderCard(true);

		const thumb = opacityPart("slider-thumb");
		await fireEvent.keyDown(thumb, { key: "ArrowLeft" });
		await fireEvent.keyDown(thumb, { key: "ArrowLeft", repeat: true });
		expect(setConfig).not.toHaveBeenCalled();

		await fireEvent.focusOut(thumb);

		expectOneOpacityWrite(0.9);
	});

	it("streaming: a drag sends one opacity write, at pointer release", async () => {
		setConfig.mockResolvedValue(APPLIED);
		renderCard(true);

		// jsdom lays nothing out; give the track a 100 px width to drag across.
		const slider = opacityPart("slider");
		slider.getBoundingClientRect = () =>
			({
				left: 0,
				right: 100,
				top: 0,
				bottom: 10,
				width: 100,
				height: 10,
				x: 0,
				y: 0,
			}) as DOMRect;

		await fireEvent.pointerDown(slider, { button: 0, clientX: 80 });
		await fireEvent.pointerMove(document, { clientX: 70 });
		await fireEvent.pointerMove(document, { clientX: 60 });

		expect(setConfig).not.toHaveBeenCalled();
		expect(screen.getByTestId("composition-alpha-value").textContent).toContain(
			"0.60",
		);

		await fireEvent.pointerUp(document);

		expectOneOpacityWrite(0.6);
	});

	it("streaming: only the enable switch stays locked, with the locked text beside it", () => {
		renderCard(true);

		expect(
			screen.getByTestId("composition-enable").hasAttribute("disabled"),
		).toBe(true);
		expect(screen.getByTestId("composition-locked").textContent).toContain(
			"Stop the stream to change this.",
		);
		for (const layout of [
			"pip-top-right",
			"pip-top-left",
			"pip-bottom-right",
			"pip-bottom-left",
			"pbp-left-right",
			"pbp-top-bottom",
		]) {
			expect(radio(layout).hasAttribute("disabled")).toBe(false);
		}
		expect(
			screen
				.getByTestId("composition-secondary")
				.querySelector("#composition-secondary-trigger")
				?.hasAttribute("disabled"),
		).toBe(false);
		expect(
			screen
				.getByTestId("composition-alpha-control")
				.querySelector('[data-slot="slider"]')
				?.hasAttribute("data-disabled"),
		).toBe(false);
	});

	it.each([
		["its own camera", "usb:second", "Second Cam", "true"],
		["another camera", "usb:other", "/dev/video1", "false"],
	])(
		"with %s at the saved number, that camera shows as the second input only when it is the saved one",
		async (_holder, stableId, named, chosen) => {
			session.streaming = false;
			render(CompositionCard, {
				props: {
					sources: {
						...SOURCES,
						sources: [
							capture("/dev/video0", "Primary Cam"),
							{ ...capture("/dev/video1", "Second Cam"), stableId },
						],
					},
					config: {
						...CONFIG,
						composition: { ...SAVED, secondary_stable_id: "usb:second" },
					},
					isStreaming: false,
				},
			});

			const trigger = screen.getByLabelText(m["live.composition.secondary"]());
			expect(trigger.textContent?.trim()).toBe(named);
			await fireEvent.keyDown(trigger, { key: "ArrowDown" });
			const option = await screen.findByRole("option", { name: "Second Cam" });
			expect(option.getAttribute("aria-selected")).toBe(chosen);
		},
	);

	it("streaming: while another change is applying, the controls wait for it", async () => {
		configChange.view = { attemptId: "other", phase: "applying" };
		renderCard(true);

		expect(
			screen
				.getByTestId("composition-layout-selector")
				.getAttribute("aria-busy"),
		).toBe("true");
		expect(radio("pbp-left-right").hasAttribute("disabled")).toBe(true);
		await fireEvent.click(radio("pbp-left-right"));
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("streaming: the current lifecycle also holds writes before engine admission", async () => {
		session.reconfiguring = true;
		renderCard(true);
		expect(radio("pbp-left-right").hasAttribute("disabled")).toBe(true);
		await fireEvent.click(radio("pbp-left-right"));
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("idle: the same tap saves the layout alone without apply_now", async () => {
		setConfig.mockResolvedValue({ success: true, applied: {} });
		renderCard(false);

		expect(screen.queryByTestId("composition-locked")).toBeNull();
		await fireEvent.click(radio("pbp-left-right"));

		expect(setConfig).toHaveBeenCalledTimes(1);
		const [input] = setConfig.mock.calls[0] ?? [];
		expect(input).toEqual({ composition_patch: { layout: "pbp-left-right" } });
		expect(input).not.toHaveProperty("apply_now");
	});
});
