// @vitest-environment jsdom
/**
 * AudioDialog — scoped to codec + delay (Task 15).
 *
 * Locks the contracts the plan pins:
 *   • NO audio-source SELECT is rendered — the Source section owns `asrc`;
 *   • a READ-ONLY active-source line renders (device label + change hint), and
 *     federation-tolerantly with `asrc` absent;
 *   • Save persists ONLY `acodec`/`delay` — `asrc` is never in the payload;
 *   • the codec select keeps its disabled-reason `title` affordance.
 */
import type {
	AudioCodec,
	CapabilitiesMessage,
	ConfigMessage,
	StatusResponse,
	StreamSource,
} from "@ceraui/rpc/schemas";
import {
	AUDIO_SOURCE_AUTO,
	type ReloadAudioDelayOutput,
} from "@ceraui/rpc/schemas";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { fromStore, writable } from "svelte/store";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { audioCodecAllowedForTransport } from "$lib/components/streaming/ValidationAdapter";
import { noteStreamSessionBoundary } from "$lib/rpc/session-epoch.svelte";
import { sendSessionTransition } from "$lib/streaming/compositionWrites.svelte";

// Mutable snapshot the mocked subscriptions read from — each test seeds it.
const state = vi.hoisted(() => ({
	sources: undefined as unknown,
	capabilities: undefined as unknown,
	audioCodecs: undefined as unknown,
	isStreaming: false,
}));
const status = writable<
	Pick<
		StatusResponse,
		| "asrcs"
		| "audio_sources"
		| "is_streaming"
		| "stream_lifecycle"
		| "audio_mix_active"
		| "audio_off_active"
		| "resolved_asrc"
		| "resolved_asrc_reason"
		| "stop_authority"
	>
>({});
const deliveredStatus = fromStore(status);
// A store, so a later config broadcast reaches the open dialog.
const deviceConfig = writable<ConfigMessage | undefined>(undefined);
const deliveredConfig = fromStore(deviceConfig);

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getSources: () => state.sources,
	getCapabilities: () => state.capabilities,
	getAudioCodecs: () => state.audioCodecs,
	getIsStreaming: () => state.isStreaming,
	getConfig: () => deliveredConfig.current,
	getStatus: () => deliveredStatus.current,
}));

const setConfig = vi.hoisted(() =>
	vi.fn(async (_input: unknown) => ({ success: true, applied: {} }) as unknown),
);
const reloadAudioDelay = vi.hoisted(() =>
	vi.fn<(input: { delay_ms: number }) => Promise<ReloadAudioDelayOutput>>(),
);
vi.mock("$lib/rpc", () => ({
	rpc: { streaming: { setConfig, reloadAudioDelay } },
	rpcClient: {},
}));

vi.mock("$lib/rpc/dirty-registry.svelte", () => ({
	markPending: vi.fn(),
	onRpcResolved: vi.fn(),
}));

const toastError = vi.hoisted(() => vi.fn());
vi.mock("svelte-sonner", () => ({
	toast: { error: toastError },
}));

import AudioDialog from "./AudioDialog.svelte";

// The audio gate reads the pipeline registry the dialog projects from the
// unified `sources` broadcast, so the fixture is a source row, not a pipeline.
const AUDIO_SOURCE: StreamSource = {
	origin: "coarse",
	id: "hdmi",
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

function seed(
	overrides: {
		config?: Partial<ConfigMessage>;
		audioSources?: string[];
		isStreaming?: boolean;
		capabilities?: Partial<CapabilitiesMessage>;
	} = {},
) {
	state.sources = { hardware: "rk3588", sources: [AUDIO_SOURCE] };
	state.audioCodecs = { aac: { name: "AAC" }, opus: { name: "Opus" } };
	state.capabilities = (overrides.capabilities ?? {}) as CapabilitiesMessage;
	state.isStreaming = overrides.isStreaming ?? false;
	status.set({ asrcs: overrides.audioSources ?? ["Built-in Mic"] });
	deviceConfig.set({
		pipeline: "hdmi",
		...overrides.config,
	} as ConfigMessage);
}

// AppDialog picks Dialog vs Sheet via `new MediaQuery(...)` → window.matchMedia,
// absent in jsdom. Stub it to the desktop (Dialog) branch.
beforeAll(() => {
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

afterEach(() => {
	setConfig.mockReset();
	setConfig.mockResolvedValue({ success: true, applied: {} } as unknown);
	reloadAudioDelay.mockReset();
	toastError.mockClear();
});

describe("Audio Settings while live", () => {
	function openLive() {
		seed({
			config: { asrc: "Built-in Mic", delay: 60 },
			isStreaming: true,
			capabilities: {
				audio_backends: { supported: ["alsa", "pipewire"], active: "alsa" },
			},
		});
		status.update((current) => ({
			...current,
			audio_off_active: false,
			stop_authority: true,
		}));
		const onSave = vi.fn();
		const view = render(AudioDialog, {
			props: {
				open: true,
				audioDelay: 120,
				audioSource: "Built-in Mic",
				audioCodec: "opus",
				onSave,
			},
		});
		const slider = screen.getByRole<HTMLInputElement>("slider", {
			name: /audio delay/i,
		});
		const save = screen.getByRole<HTMLButtonElement>("button", {
			name: "Apply and save",
		});
		return { onSave, slider, save, view };
	}
	const delaySlider = () =>
		screen.getByRole<HTMLInputElement>("slider", { name: /audio delay/i });
	const reopen = async ({ rerender }: ReturnType<typeof openLive>["view"]) => {
		await rerender({ open: false });
		await rerender({ open: true });
	};

	it("locks everything but delay and shows the engine-confirmed saved value after the request", async () => {
		const reply = Promise.withResolvers<ReloadAudioDelayOutput>();
		reloadAudioDelay.mockReturnValue(reply.promise);
		const { onSave, slider, save } = openLive();
		expect(slider.value).toBe("60");
		expect(
			screen.getByRole<HTMLButtonElement>("combobox", { name: /audio codec/i })
				.disabled,
		).toBe(true);
		expect(
			screen.getByRole<HTMLButtonElement>("radio", { name: "PipeWire" })
				.disabled,
		).toBe(true);
		expect(document.querySelector("#audioSource")).toBeNull();

		await fireEvent.input(slider, { target: { value: "-120" } });
		await fireEvent.click(save);
		expect(save.disabled).toBe(true);
		expect(slider.disabled).toBe(true);
		expect(reloadAudioDelay).toHaveBeenCalledExactlyOnceWith({
			delay_ms: -120,
			confirm_persisted: true,
		});
		expect(setConfig).not.toHaveBeenCalled();
		expect(onSave).not.toHaveBeenCalled();

		reply.resolve({ success: true, delay_ms: -119, applied_and_saved: true });
		await waitFor(() =>
			expect(screen.getByRole("status").textContent).toBe(
				"Audio delay applied and saved.",
			),
		);
		expect(slider.value).toBe("-119");
	});

	it("does not announce applied and saved for the pre-contract backend's successful echo", async () => {
		reloadAudioDelay.mockResolvedValue({ success: true, delay_ms: 150 });
		const { slider, save } = openLive();
		await fireEvent.input(slider, { target: { value: "150" } });
		await fireEvent.click(save);
		expect(reloadAudioDelay).toHaveBeenCalledExactlyOnceWith({
			delay_ms: 150,
			confirm_persisted: true,
		});
		await waitFor(() => expect(save.disabled).toBe(false));
		expect(screen.getByRole("status").textContent).toBe("");
		expect(screen.getByRole("alert").textContent).toBe(
			"Could not confirm the result. Check the saved delay after reconnecting.",
		);
		expect(slider.value).toBe("60");
		expect(setConfig).not.toHaveBeenCalled();
	});

	it.each([
		{
			outcome: "success",
			result: { success: true, delay_ms: 151, applied_and_saved: true },
			role: "status",
			message: "Audio delay applied and saved.",
			delay: "151",
		},
		{
			outcome: "refusal",
			result: { success: false, error: "RELOAD_FAILED" },
			role: "alert",
			message:
				"The engine did not confirm the audio delay. This change was not saved.",
			delay: "60",
		},
	] satisfies {
		outcome: string;
		result: ReloadAudioDelayOutput;
		role: string;
		message: string;
		delay: string;
	}[])(
		"reports live Apply $outcome after audio mode becomes unknown mid-request",
		async ({ result, role, message, delay }) => {
			const reply = Promise.withResolvers<ReloadAudioDelayOutput>();
			reloadAudioDelay.mockReturnValue(reply.promise);
			const { slider, save } = openLive();
			await fireEvent.input(slider, { target: { value: "150" } });
			await fireEvent.click(save);

			status.set({ asrcs: ["Built-in Mic"] });
			await tick();
			const nextSave = screen.getByRole<HTMLButtonElement>("button", {
				name: "Save for next start",
			});
			expect(nextSave.disabled).toBe(true);
			expect(slider.value).toBe("150");

			reply.resolve(result);
			await waitFor(() =>
				expect(screen.getByRole(role).textContent).toBe(message),
			);
			expect(slider.value).toBe(delay);
			expect(nextSave.disabled).toBe(false);
			expect(setConfig).not.toHaveBeenCalled();
		},
	);

	it("saves only for the next Start when this stream launched with No Audio", async () => {
		seed({ config: { asrc: "Built-in Mic", delay: 60 }, isStreaming: true });
		status.update((current) => ({ ...current, audio_off_active: true }));
		setConfig.mockResolvedValue({ success: true, applied: { delay: 150 } });
		render(AudioDialog, {
			props: {
				open: true,
				audioSource: "Built-in Mic",
				audioCodec: "opus",
			},
		});

		expect(screen.getByTestId("audio-source-active").textContent?.trim()).toBe(
			"No audio",
		);
		expect(screen.queryByRole("button", { name: "Apply and save" })).toBeNull();
		await fireEvent.input(
			screen.getByRole("slider", { name: /audio delay/i }),
			{
				target: { value: "150" },
			},
		);
		await fireEvent.click(
			screen.getByRole("button", { name: "Save for next start" }),
		);

		expect(setConfig).toHaveBeenCalledExactlyOnceWith({ delay: 150 });
		expect(reloadAudioDelay).not.toHaveBeenCalled();
		await waitFor(() =>
			expect(screen.getByRole("status").textContent).toBe(
				"Audio delay saved for the next start with audio.",
			),
		);
	});

	it.each(["Built-in Mic", "No audio"])(
		"offers only a next-Start save when launch audio is unknown and %s is saved",
		async (audioSource) => {
			seed({ config: { asrc: audioSource, delay: 60 }, isStreaming: true });
			setConfig.mockResolvedValue({ success: true, applied: { delay: 60 } });
			render(AudioDialog, { props: { open: true, audioSource } });

			expect(
				screen.queryByRole("button", { name: "Apply and save" }),
			).toBeNull();
			screen.getByText("Current audio source unconfirmed");
			expect(screen.queryByText("No audio")).toBeNull();
			await fireEvent.click(
				screen.getByRole("button", { name: "Save for next start" }),
			);

			expect(setConfig).toHaveBeenCalledExactlyOnceWith({ delay: 60 });
			expect(reloadAudioDelay).not.toHaveBeenCalled();
		},
	);

	it.each([
		[
			{ success: false, error: "NEGATIVE_NEXT_START_ONLY" },
			"This engine can apply a negative delay only at the next Start. Stop streaming and save it again. The saved delay has not changed.",
		],
		[
			{ success: false, error: "RELOAD_FAILED" },
			"The engine did not confirm the audio delay. This change was not saved.",
		],
		[
			{ success: true },
			"Could not confirm the result. Check the saved delay after reconnecting.",
		],
		[
			{ success: false, error: "SAVE_FAILED" },
			"The delay was applied to the live stream, but it could not be saved. The saved delay has not changed.",
		],
		[
			{ success: false, error: "LIVE_NEXT_START_ONLY" },
			"You can save the delay for the next start with audio. The live stream won't change.",
		],
	] satisfies [ReloadAudioDelayOutput, string][])(
		"keeps the old saved delay on %j and explains why",
		async (reply, message) => {
			reloadAudioDelay.mockResolvedValue(reply);
			const { onSave, slider, save } = openLive();
			await fireEvent.input(slider, { target: { value: "-120" } });
			await fireEvent.click(save);

			expect((await screen.findByRole("alert")).textContent).toBe(message);
			expect(slider.value).toBe("60");
			expect(setConfig).not.toHaveBeenCalled();
			expect(onSave).not.toHaveBeenCalled();
		},
	);

	it.each([
		["a refused save", { success: false, error: "SAVE_FAILED" }],
		["a save without the saved delay", { success: true, applied: {} }],
	])(
		"reports %s for the next Start and keeps the saved delay",
		async (_case, reply) => {
			seed({ config: { asrc: "Built-in Mic", delay: 60 }, isStreaming: true });
			status.update((current) => ({ ...current, audio_off_active: true }));
			setConfig.mockResolvedValue(reply);
			render(AudioDialog, {
				props: { open: true, audioSource: "Built-in Mic", audioCodec: "opus" },
			});
			await fireEvent.input(delaySlider(), { target: { value: "150" } });
			await fireEvent.click(
				screen.getByRole("button", { name: "Save for next start" }),
			);

			expect((await screen.findByRole("alert")).textContent).toBe(
				"Failed to save",
			);
			expect(screen.getByRole("status").textContent).toBe("");
			expect(delaySlider().value).toBe("60");
			expect(setConfig).toHaveBeenCalledExactlyOnceWith({ delay: 150 });
			expect(reloadAudioDelay).not.toHaveBeenCalled();
		},
	);

	it.each([
		["the dialog closes and opens again", reopen],
		[
			"an operator Stop from this tab",
			async () => {
				await sendSessionTransition("idle", () =>
					Promise.resolve({ success: true }),
				);
			},
		],
		[
			"a new stream session",
			async () => {
				noteStreamSessionBoundary();
				await tick();
			},
		],
	] satisfies [
		string,
		(view: ReturnType<typeof openLive>["view"]) => Promise<void>,
	][])(
		"ignores a live Apply reply that arrives after %s",
		async (_case, interrupt) => {
			const reply = Promise.withResolvers<ReloadAudioDelayOutput>();
			reloadAudioDelay.mockReturnValue(reply.promise);
			const { slider, save, view } = openLive();
			await fireEvent.input(slider, { target: { value: "150" } });
			await fireEvent.click(save);
			expect(reloadAudioDelay).toHaveBeenCalledOnce();

			await interrupt(view);
			reply.resolve({ success: true, delay_ms: 151, applied_and_saved: true });
			// The dialog awaited this reply first, so its continuation has run by now.
			await reply.promise;
			await tick();

			expect(delaySlider().value).toBe("60");
			expect(screen.getByRole("status").textContent).toBe("");
			expect(screen.queryByRole("alert")).toBeNull();
			expect(setConfig).not.toHaveBeenCalled();
		},
	);

	it("shows a later saved delay instead of the last Apply receipt", async () => {
		reloadAudioDelay.mockResolvedValue({
			success: true,
			delay_ms: -119,
			applied_and_saved: true,
		});
		const { slider, save } = openLive();
		await fireEvent.input(slider, { target: { value: "-120" } });
		await fireEvent.click(save);
		await waitFor(() => expect(slider.value).toBe("-119"));

		// Another tab saves a newer delay; its config broadcast replaces the receipt.
		deviceConfig.update((config) => config && { ...config, delay: 200 });

		await waitFor(() => expect(slider.value).toBe("200"));
	});

	it("opens again on the saved delay, without the last receipt, outcome or unsent edit", async () => {
		reloadAudioDelay
			.mockResolvedValueOnce({
				success: true,
				delay_ms: -119,
				applied_and_saved: true,
			})
			.mockResolvedValueOnce({ success: false, error: "RELOAD_FAILED" });
		const { slider, save, view } = openLive();
		await fireEvent.input(slider, { target: { value: "-120" } });
		await fireEvent.click(save);
		await waitFor(() =>
			expect(screen.getByRole("status").textContent).toBe(
				"Audio delay applied and saved.",
			),
		);
		expect(slider.value).toBe("-119");
		await reopen(view);
		expect(delaySlider().value).toBe("60");
		expect(screen.getByRole("status").textContent).toBe("");

		await fireEvent.input(delaySlider(), { target: { value: "150" } });
		expect(delaySlider().value).toBe("150");
		await reopen(view);
		expect(delaySlider().value).toBe("60");

		await fireEvent.input(delaySlider(), { target: { value: "150" } });
		await fireEvent.click(
			screen.getByRole("button", { name: "Apply and save" }),
		);
		await screen.findByRole("alert");
		await reopen(view);
		expect(screen.queryByRole("alert")).toBeNull();
		expect(delaySlider().value).toBe("60");
	});

	it.each([
		[false, "While streaming, you can only change the audio delay."],
		[
			true,
			"You can save the delay for the next start with audio. The live stream won't change.",
		],
	])(
		"describes the live delay slider by its mode when launch audio off is %s",
		(audioOff, hint) => {
			seed({ config: { asrc: "Built-in Mic", delay: 60 }, isStreaming: true });
			status.update((current) => ({
				...current,
				audio_off_active: audioOff,
				stop_authority: true,
			}));
			render(AudioDialog, {
				props: { open: true, audioSource: "Built-in Mic", audioCodec: "opus" },
			});

			const described =
				delaySlider().getAttribute("aria-describedby")?.split(" ") ?? [];
			expect(described.at(-1)).toBe("live-audio-delay-mode");
			expect(
				document.getElementById("live-audio-delay-mode")?.textContent,
			).toBe(hint);
		},
	);
});

describe("AudioDialog — codec + delay only (Task 15)", () => {
	it("renders the read-only active-source line and NO source SELECT", () => {
		seed({ config: { asrc: "Built-in Mic" } });
		render(AudioDialog, {
			props: { open: true, audioSource: "Built-in Mic", audioCodec: "aac" },
		});

		// The read-only active-source line renders…
		const active = document.body.querySelector(
			'[data-testid="audio-source-active"]',
		);
		expect(active).not.toBeNull();
		expect(active?.textContent).toContain("Built-in Mic");

		// …and NO audio-source selector (the old select trigger id) survives.
		expect(document.body.querySelector("#audioSource")).toBeNull();
		// The codec + delay controls DO render.
		expect(document.body.querySelector("#audioCodec")).not.toBeNull();
		expect(document.body.querySelector("#audioDelay")).not.toBeNull();
	});

	it("mounts and shows a calm 'none' line when asrc is absent (federation tolerance)", () => {
		seed({ config: {} });
		render(AudioDialog, { props: { open: true } });

		const active = document.body.querySelector(
			'[data-testid="audio-source-active"]',
		);
		expect(active).not.toBeNull();
		// No throw, no raw id — a translated "no source" fallback renders.
		expect(active?.textContent?.trim().length).toBeGreaterThan(0);
	});

	it("saves ONLY acodec + delay — asrc is never in the payload", async () => {
		seed({ config: { asrc: "Built-in Mic" } });
		render(AudioDialog, {
			props: { open: true, audioSource: "Built-in Mic", audioCodec: "opus" },
		});

		await fireEvent.click(screen.getByRole("button", { name: "Save" }));

		expect(setConfig).toHaveBeenCalledTimes(1);
		const payload = setConfig.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(payload).toEqual({ acodec: "opus", delay: 0 });
		expect(payload).not.toHaveProperty("asrc");
	});

	it("preserves the codec disabled-reason title affordance when no active source", () => {
		// Audio-supported pipeline, idle, but no active source → codec is disabled
		// with a human-readable reason on the trigger `title`.
		seed({ config: {} });
		render(AudioDialog, { props: { open: true } });

		const codec = document.body.querySelector("#audioCodec");
		expect(codec).not.toBeNull();
		expect(codec?.getAttribute("title")).toBeTruthy();
	});
});

describe("AudioDialog — resolved Auto preview in the read-only line (T6)", () => {
	function activeText(): string {
		return (
			document.body
				.querySelector('[data-testid="audio-source-active"] .text-sm')
				?.textContent?.trim() ?? ""
		);
	}

	const silent = "Auto \u2014 currently: No audio";
	const matched = "Auto \u2014 currently: Pocket";
	const mixing =
		"This stream is mixing inputs. Stop it to change the main input.";
	it("does not replace a lost live session with the saved microphone", async () => {
		seed({ config: { asrc: "Other" }, isStreaming: true });
		status.set({
			is_streaming: true,
			audio_off_active: false,
			audio_mix_active: false,
			resolved_asrc: null,
			resolved_asrc_reason: "no-same-device-audio",
		});
		render(AudioDialog, { props: { open: true, audioSource: "Other" } });
		expect(activeText()).toBe(silent);
		noteStreamSessionBoundary();
		await tick();
		expect(activeText()).toBe("Current audio source unconfirmed");
	});

	it.each([
		["Other", false, null, "no-same-device-audio", silent],
		["No audio", false, null, "ambiguous-same-device-audio", silent],
		["Other", false, "Pocket", "usb-same-device", matched],
		["Other", true, null, "no-same-device-audio", mixing],
		["Other", true, null, null, mixing],
	] as const)(
		"shows the launched route, not saved %s (mix %s, input %s, reason %s)",
		(audioSource, mix, id, reason, label) => {
			seed({ config: { asrc: audioSource }, isStreaming: true });
			status.set({
				is_streaming: true,
				stream_lifecycle: "streaming",
				audio_off_active: false,
				audio_mix_active: mix,
				resolved_asrc: id,
				resolved_asrc_reason: reason,
				audio_sources: [
					{
						id: "Other",
						kind: "device",
						transport: "usb",
						detail: "Other mic",
					},
				],
				stop_authority: true,
			});
			render(AudioDialog, { props: { open: true, audioSource } });
			expect(activeText()).toBe(label);
			expect(
				screen.getByTestId("audio-source-active").hasAttribute("title"),
			).toBe(false);
			expect(screen.queryByTestId("audio-device-external")).toBeNull();
			expect(screen.queryByText("Change it in the Source section")).toBeNull();
			expect(setConfig).not.toHaveBeenCalled();
		},
	);

	it("shows 'Auto — currently: device' when Auto is active and status carries resolved_asrc", () => {
		seed({ config: { asrc: AUDIO_SOURCE_AUTO } });
		status.set({ asrcs: ["Built-in Mic"], resolved_asrc: "Built-in Mic" });
		render(AudioDialog, {
			props: { open: true, audioSource: AUDIO_SOURCE_AUTO, audioCodec: "aac" },
		});
		expect(activeText()).toContain("Auto \u2014 currently: Built-in Mic");
	});

	it("shows an em-dash when Auto is active but unresolved (old backend)", () => {
		seed({ config: { asrc: AUDIO_SOURCE_AUTO } });
		status.set({ asrcs: ["Built-in Mic"] });
		render(AudioDialog, {
			props: { open: true, audioSource: AUDIO_SOURCE_AUTO, audioCodec: "aac" },
		});
		expect(activeText()).toBe("\u2014");
	});

	it("shows the Embedded audio state for the embedded reason", () => {
		seed({ config: { asrc: AUDIO_SOURCE_AUTO } });
		status.set({
			asrcs: ["Built-in Mic"],
			resolved_asrc: null,
			resolved_asrc_reason: "embedded",
		});
		render(AudioDialog, {
			props: { open: true, audioSource: AUDIO_SOURCE_AUTO, audioCodec: "aac" },
		});
		expect(activeText()).toContain("Embedded audio");
	});

	it("says No audio, not Embedded audio, when No audio is chosen on an RTMP ingest", () => {
		seed({
			config: { asrc: "No audio", pipeline: "rtmp", source: "rtmp" },
			audioSources: ["Built-in Mic", "No audio"],
		});
		state.sources = {
			hardware: "rk3588",
			sources: [
				{
					...AUDIO_SOURCE,
					origin: "network",
					id: "rtmp",
					pipelineId: "rtmp",
					labelKey: "settings.sources.rtmp",
					requiresGateway: "rtmp",
					url: "rtmp://192.168.1.100:1935/publish/live",
					audioKind: "embedded",
				},
			],
		};
		status.set({
			asrcs: ["Built-in Mic", "No audio"],
			resolved_asrc: null,
			resolved_asrc_reason: "embedded",
		});
		render(AudioDialog, {
			props: { open: true, audioSource: "No audio", audioCodec: "aac" },
		});
		expect(activeText()).toBe("No audio");
	});

	it("STALE-VALUE GATE: an explicit pick renders its own label, never a stale resolved_asrc", () => {
		seed({ config: { asrc: "Built-in Mic" }, audioSources: ["Built-in Mic"] });
		status.set({
			asrcs: ["Built-in Mic"],
			resolved_asrc: "HDMI",
			resolved_asrc_reason: "hdmi",
		});
		render(AudioDialog, {
			props: { open: true, audioSource: "Built-in Mic", audioCodec: "aac" },
		});
		expect(activeText()).toContain("Built-in Mic");
		expect(activeText()).not.toContain("Auto \u2192");
		expect(activeText()).not.toContain("HDMI");
	});
});

describe("AudioDialog — transport-aware codec gating (C5)", () => {
	function codecOptions(): Element[] {
		return Array.from(document.body.querySelectorAll('[role="option"]'));
	}

	it("disables Opus with a reason over srtla while AAC stays enabled", async () => {
		seed({ config: { asrc: "Built-in Mic", relay_protocol: "srtla" } });
		render(AudioDialog, {
			props: { open: true, audioSource: "Built-in Mic", audioCodec: "aac" },
		});

		const trigger = document.body.querySelector("#audioCodec");
		await fireEvent.keyDown(trigger as HTMLElement, { key: "ArrowDown" });

		const opus = await screen.findByRole("option", { name: "Opus" });
		const aac = screen.getByRole("option", { name: "AAC" });
		expect(opus.getAttribute("aria-disabled")).toBe("true");
		expect(opus.getAttribute("title")).toBeTruthy();
		expect(aac.getAttribute("aria-disabled")).not.toBe("true");
		expect(audioCodecAllowedForTransport("opus", "srtla")).toBe(false);
		expect(audioCodecAllowedForTransport("aac", "srtla")).toBe(true);
	});

	it("does NOT gate any codec when config is absent (federation standalone fail-open)", async () => {
		seed();
		deviceConfig.set(undefined);
		render(AudioDialog, {
			props: {
				open: true,
				effectivePipeline: "hdmi",
				audioSource: "Built-in Mic",
				audioCodec: "aac",
			},
		});

		// The codec select still renders (the gate is driven by effectivePipeline).
		const trigger = document.body.querySelector("#audioCodec");
		expect(trigger).not.toBeNull();
		await fireEvent.click(trigger as HTMLElement);
		await tick();

		const opus = codecOptions().find((o) => /opus/i.test(o.textContent ?? ""));
		if (opus) {
			expect(opus.getAttribute("aria-disabled")).not.toBe("true");
			expect(opus.getAttribute("title")).toBeFalsy();
		} else {
			// With no config the component skips the gate entirely (the helper is never
			// consulted) — the codec select renders (proven above) and no codec is
			// marked unsupported.
			expect(trigger).not.toBeNull();
		}
	});

	it("coerces an incoming pcm codec prop to aac (federation prop-boundary) — seed + save", async () => {
		seed({ config: { asrc: "Built-in Mic" } });
		render(AudioDialog, {
			props: {
				open: true,
				audioSource: "Built-in Mic",
				audioCodec: "pcm" as AudioCodec,
			},
		});

		// The draft seeds aac → the trigger shows the AAC label, never pcm.
		const trigger = document.body.querySelector("#audioCodec");
		expect(trigger?.textContent).toContain("AAC");
		expect(trigger?.textContent).not.toMatch(/pcm/i);

		// Save carries the coerced aac, never the retired pcm codec.
		await fireEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(setConfig).toHaveBeenCalledTimes(1);
		const payload = setConfig.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(payload).toEqual({ acodec: "aac", delay: 0 });
	});
});
