// @vitest-environment jsdom
/**
 * AudioMixer — one strip per audio input in the Audio card (Live screen
 * contract, change 4).
 *
 *   • without the engine's `audio_mix` capability nothing renders;
 *   • idle, every change sends only that input's delta to `setAudioMix` (the
 *     strip, and `null` once only the main input is left at its defaults;
 *   • live on a mix session, level, mute and delay go to `setAudioMix` (never
 *     `setConfig`), the level at most every 100 ms while dragging and once on
 *     release, while the enable switches and track chips wait for the next start;
 *   • live on a session started without the mix, every control waits;
 *   • every refusal the UI shows is the copy of one backend token, whether the
 *     backend sent it or the UI caught the same rule first;
 *   • every bound comes from the capability: gain, delay, tracks and inputs.
 */
import type {
	CapabilitiesMessage,
	ConfigMessage,
	SetAudioMixOutput,
	StreamingSetConfigOutput,
} from "@ceraui/rpc/schemas";
import {
	setAudioMixInputSchema,
	statusResponseSchema,
} from "@ceraui/rpc/schemas";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getConfig, resetState } from "$lib/rpc/subscriptions.svelte";
import { heldRpc, ingest } from "../../tests/harness/device-loop";

const setConfig = vi.hoisted(() =>
	vi.fn<
		(input: Record<string, unknown>) => Promise<StreamingSetConfigOutput>
	>(),
);
const setAudioMix = vi.hoisted(() =>
	vi.fn<(input: Record<string, unknown>) => Promise<SetAudioMixOutput>>(),
);
vi.mock("$lib/rpc", async (original) => ({
	...(await original<Record<string, unknown>>()),
	rpc: { streaming: { setConfig, setAudioMix } },
}));

// The socket-fed getters, set per test before rendering; reactive, so a test can
// also change the device roster mid-session.
vi.mock("$lib/rpc/subscriptions.svelte", async (original) => {
	const subscriptions =
		await original<typeof import("$lib/rpc/subscriptions.svelte")>();
	const { getAudioLevel, getIsConnected, getSources, getStatus } = await import(
		"./__fixtures__/mixer-feed.svelte"
	);
	return {
		...subscriptions,
		getAudioLevel,
		getIsConnected,
		getSources,
		getStatus,
	};
});

import { feed } from "./__fixtures__/mixer-feed.svelte";
import AudioMixer from "./AudioMixer.svelte";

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
	vi.useRealTimers();
	setConfig.mockReset();
	setAudioMix.mockReset();
	feed.status = undefined;
	feed.level = undefined;
	feed.sources = undefined;
	feed.connected = true;
});

const MIX = {
	max_inputs: 4,
	max_tracks: 4,
	gain_db_min: -60,
	gain_db_max: 12,
	delay_ms_max: 2000,
};

function caps(mix: Partial<typeof MIX> = {}): CapabilitiesMessage {
	return { audio_mix: { ...MIX, ...mix } } as unknown as CapabilitiesMessage;
}

// Three selectable devices (caps-full has three), a pseudo-source and one row
// the engine cannot open: only the three devices get a strip.
const AUDIO_SOURCES = [
	{ id: "usb-a", kind: "device", label: "RODE AI-Micro" },
	{ id: "usb-b", kind: "device", label: "Elgato Wave:3" },
	{ id: "hdmi", kind: "device", label: "HDMI Input" },
	{ id: "No audio", kind: "none", labelKey: "audio.sources.noAudio" },
	{
		id: "old-mic",
		kind: "device",
		label: "Old mic",
		unavailable_reason: "engine_update_required",
	},
];

const DEFAULTS = { tracks: [1], gain_db: 0, mute: false, delay_ms: 0 };

type Input = {
	id: string;
	tracks: number[];
	gain_db: number;
	mute: boolean;
	delay_ms: number;
};

function input(id: string, fields: Partial<Input> = {}): Input {
	return { id, ...DEFAULTS, ...fields };
}

const EDIT_OK: SetAudioMixOutput = { success: true, applies_next_start: true };

function mixer(
	options: {
		config?: Record<string, unknown>;
		capabilities?: CapabilitiesMessage | undefined;
		isStreaming?: boolean;
		mixActive?: boolean;
		status?: Record<string, unknown>;
	} = {},
) {
	const {
		config = { asrc: "usb-a", pipeline: "hdmi" },
		isStreaming = false,
		mixActive = false,
		status = {},
	} = options;
	// An explicit `capabilities: undefined` is a case of its own, not the default.
	const capabilities =
		"capabilities" in options ? options.capabilities : caps();
	feed.status = {
		audio_sources: AUDIO_SOURCES,
		asrcs: AUDIO_SOURCES.map((source) => source.id),
		audio_mix_active: mixActive,
		...status,
	};
	return render(AudioMixer, {
		props: {
			config: config as unknown as ConfigMessage,
			capabilities,
			isStreaming,
		},
	});
}

const strip = (id: string) => screen.getByTestId(`audio-strip-${id}`);
const enable = (id: string) => screen.getByTestId(`audio-strip-enable-${id}`);
const mute = (id: string) => screen.getByTestId(`audio-strip-mute-${id}`);
const delay = (id: string) =>
	screen.getByTestId(`audio-strip-delay-${id}`) as HTMLInputElement;
const chip = (id: string, n: number) =>
	screen.getByTestId(`audio-strip-track-${id}-${n}`);
const gainRoot = (id: string) => screen.getByTestId(`audio-strip-gain-${id}`);
const gainThumb = (id: string) => within(gainRoot(id)).getByRole("slider");
const errorOf = (id: string) => screen.getByTestId(`audio-strip-error-${id}`);
const reasonOf = (id: string) => screen.getByTestId(`audio-strip-reason-${id}`);

function stripIds(): string[] {
	return Array.from(
		document.querySelectorAll<HTMLElement>("[data-audio-strip]"),
	).map((el) => el.dataset.audioStrip ?? "");
}

function expectDisabled(el: HTMLElement): void {
	expect(
		el.hasAttribute("disabled") || el.hasAttribute("data-disabled"),
		`${el.dataset.testid} is disabled`,
	).toBe(true);
}

function expectEnabled(el: HTMLElement): void {
	expect(
		el.hasAttribute("disabled") || el.hasAttribute("data-disabled"),
		`${el.dataset.testid} is enabled`,
	).toBe(false);
}

const NEXT_START = "Applies on next start";
const GAP =
	"Use tracks in order from Track 1, with no gaps. Track 1 always needs an input.";

describe("AudioMixer — capability gate", () => {
	it("renders no strip and no mixer node without the audio_mix capability", () => {
		mixer({ capabilities: {} as CapabilitiesMessage });
		expect(screen.queryByTestId("audio-mixer")).toBeNull();
		expect(stripIds()).toEqual([]);
	});

	it("renders nothing for an undefined capabilities snapshot", () => {
		mixer({ capabilities: undefined });
		expect(screen.queryByTestId("audio-mixer")).toBeNull();
	});

	it("renders one strip per selectable audio device, never a pseudo-source or an unopenable one", () => {
		mixer();
		expect(stripIds()).toEqual(["usb-a", "usb-b", "hdmi"]);
		expect(within(strip("usb-b")).getByText("Elgato Wave:3")).toBeTruthy();
		expect(screen.getByTestId("audio-mixer-track-hint").textContent).toContain(
			"Most receivers play only Track 1.",
		);
	});
});

describe("AudioMixer — idle", () => {
	it("with nothing saved, the main strip is on at level 0, unmuted, delay 0, Track 1 only", () => {
		mixer();
		expect(enable("usb-a").getAttribute("aria-checked")).toBe("true");
		expect(gainThumb("usb-a").getAttribute("aria-valuenow")).toBe("0");
		expect(mute("usb-a").getAttribute("aria-pressed")).toBe("false");
		expect(delay("usb-a").value).toBe("0");
		expect(chip("usb-a", 1).getAttribute("aria-pressed")).toBe("true");
		for (const n of [2, 3, 4]) {
			expect(chip("usb-a", n).getAttribute("aria-pressed")).toBe("false");
		}
		// The others are off and carry no level, mute, delay or track controls.
		expect(enable("usb-b").getAttribute("aria-checked")).toBe("false");
		expect(screen.queryByTestId("audio-strip-gain-usb-b")).toBeNull();
		expect(screen.queryByTestId("audio-strip-track-usb-b-1")).toBeNull();
	});

	it("the main strip shows today's meter; the others say their level shows once live", () => {
		mixer();
		expect(within(strip("usb-a")).getByTestId("live-audio-meter")).toBeTruthy();
		expect(within(strip("usb-b")).queryByTestId("live-audio-meter")).toBeNull();
		expect(
			within(strip("usb-b")).getByText("Level shows once you go live"),
		).toBeTruthy();
	});

	it("the main strip cannot be turned off: its switch is disabled with the reason beside it", async () => {
		mixer();
		expectDisabled(enable("usb-a"));
		expect(reasonOf("usb-a").textContent).toContain("Main input");
		expect(enable("usb-a").getAttribute("aria-describedby")).toContain(
			reasonOf("usb-a").id,
		);
		await fireEvent.click(enable("usb-a"));
		expect(setConfig).not.toHaveBeenCalled();
		expect(setAudioMix).not.toHaveBeenCalled();
	});

	it("each strip keeps its own explanation after a device is plugged in ahead of it", async () => {
		mixer({ capabilities: caps({ max_inputs: 1 }) });
		feed.status = {
			...feed.status,
			audio_sources: [
				{ id: "usb-new", kind: "device", label: "New mic" },
				...AUDIO_SOURCES,
			],
		};
		await tick();
		expect(stripIds()).toEqual(["usb-new", "usb-a", "usb-b", "hdmi"]);
		for (const id of stripIds()) {
			const described = enable(id).getAttribute("aria-describedby") ?? "";
			expect(document.getElementById(described)).toBe(reasonOf(id));
		}
	});

	it("enabling a second input sends only that input in; the device composes the mix", async () => {
		setAudioMix.mockResolvedValue(EDIT_OK);
		mixer();
		await fireEvent.click(enable("usb-b"));
		expect(setAudioMix).toHaveBeenCalledTimes(1);
		expect(setAudioMix).toHaveBeenCalledWith({ id: "usb-b", include: true });
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("a mute change sends only that input's mute, never the other inputs' values", async () => {
		setAudioMix.mockResolvedValue(EDIT_OK);
		mixer({
			config: {
				asrc: "usb-a",
				audio_inputs: [
					input("usb-a", { gain_db: -6 }),
					input("usb-b", { tracks: [1, 2], delay_ms: 120 }),
				],
			},
		});
		await fireEvent.click(mute("usb-b"));
		expect(setAudioMix.mock.calls).toEqual([[{ id: "usb-b", mute: true }]]);
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("resetting the only enabled strip's level sends only its level; the device clears the saved mix", async () => {
		setAudioMix.mockResolvedValue(EDIT_OK);
		mixer({
			config: {
				asrc: "usb-a",
				audio_inputs: [input("usb-a", { gain_db: -6 })],
			},
		});
		await fireEvent.click(screen.getByTestId("audio-strip-gain-reset-usb-a"));
		expect(setAudioMix.mock.calls).toEqual([[{ id: "usb-a", gain_db: 0 }]]);
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("turning off the last other input sends only that input out; the device clears the saved mix", async () => {
		setAudioMix.mockResolvedValue(EDIT_OK);
		mixer({
			config: { asrc: "usb-a", audio_inputs: [input("usb-a"), input("usb-b")] },
		});
		await fireEvent.click(enable("usb-b"));
		expect(setAudioMix.mock.calls).toEqual([[{ id: "usb-b", include: false }]]);
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("a level change is saved once, on release, with the new level", async () => {
		setAudioMix.mockResolvedValue(EDIT_OK);
		mixer();
		await fireEvent.keyDown(gainThumb("usb-a"), { key: "ArrowLeft" });
		expect(setAudioMix).toHaveBeenCalledTimes(1);
		expect(setAudioMix).toHaveBeenCalledWith({ id: "usb-a", gain_db: -1 });
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("turning off the only chip on Track 1 is refused with the reason, and nothing is saved", async () => {
		mixer({
			config: {
				asrc: "usb-a",
				audio_inputs: [
					input("usb-a", { tracks: [1, 2] }),
					input("usb-b", { tracks: [2] }),
				],
			},
		});
		await fireEvent.click(chip("usb-a", 1));
		expect(setConfig).not.toHaveBeenCalled();
		expect(setAudioMix).not.toHaveBeenCalled();
		expect(chip("usb-a", 1).getAttribute("aria-pressed")).toBe("true");
		expect(errorOf("usb-a").textContent).toContain(GAP);
		expect(errorOf("usb-a").getAttribute("role")).toBe("alert");
	});

	it("turning on a chip past an unused track is refused as a gap", async () => {
		mixer({
			config: { asrc: "usb-a", audio_inputs: [input("usb-a"), input("usb-b")] },
		});
		await fireEvent.click(chip("usb-b", 3));
		expect(setConfig).not.toHaveBeenCalled();
		expect(setAudioMix).not.toHaveBeenCalled();
		expect(errorOf("usb-b").textContent).toContain(GAP);
	});

	it.each(["missing", "unavailable"])(
		"track checks retain a saved input whose strip is %s",
		async (visibility) => {
			setAudioMix.mockResolvedValue(EDIT_OK);
			mixer({
				config: {
					asrc: "usb-a",
					audio_inputs: [
						input("usb-a", { tracks: [1, 2] }),
						input("usb-b", { tracks: [3] }),
					],
				},
				status: {
					audio_sources: AUDIO_SOURCES.filter(
						(source) => source.id !== "usb-b" || visibility !== "missing",
					).map((source) =>
						source.id === "usb-b"
							? { ...source, unavailable_reason: "engine_update_required" }
							: source,
					),
				},
			});
			await fireEvent.click(chip("usb-a", 2));
			expect(setAudioMix).not.toHaveBeenCalled();
			expect(errorOf("usb-a").textContent).toContain(GAP);
			expect(chip("usb-a", 2).getAttribute("aria-pressed")).toBe("true");
		},
	);

	it("a saved input hidden by a stale roster still fills a track gap", async () => {
		setAudioMix.mockResolvedValue(EDIT_OK);
		mixer({
			config: {
				asrc: "usb-a",
				audio_inputs: [
					input("usb-a", { tracks: [2] }),
					input("usb-b", { tracks: [1] }),
				],
			},
			status: {
				audio_sources: AUDIO_SOURCES.filter((source) => source.id !== "usb-b"),
			},
		});
		await fireEvent.click(chip("usb-a", 3));
		expect(setAudioMix.mock.calls).toEqual([
			[{ id: "usb-a", track: { number: 3, on: true } }],
		]);
	});

	it.each([
		{
			id: "usb-b",
			reason: "unplugged",
			label: "Elgato Wave:3",
			description: "Unplugged",
		},
		{
			id: "rtmp",
			reason: "other_source",
			label: "RTMP",
			description: "Used only with RTMP",
		},
	])(
		"shows a saved $reason input and removes only that input",
		async ({ id, reason, label, description }) => {
			const subscriptions = await vi.importActual<
				typeof import("$lib/rpc/subscriptions.svelte")
			>("$lib/rpc/subscriptions.svelte");
			const rpc = holdMixerRpc();
			try {
				ingest("config", {
					asrc: "usb-a",
					audio_inputs: [input("usb-a"), input(id)],
				});
				ingest("status", {
					audio_sources: AUDIO_SOURCES.filter((source) => source.id !== id),
					audio_mix_excluded: [{ id, reason, label }],
				});
				const view = mixer({
					config: getConfig(),
					status: { ...subscriptions.getStatus() },
				});
				const row = within(strip(id));
				expect(row.getByText(description).textContent).toBe(description);
				const remove = row.getByRole("button", { name: `Remove ${label}` });
				await fireEvent.click(remove);
				expect(rpc.calls.map((call) => call.input)).toEqual([
					{ id, include: false },
				]);
				rpc.calls[0]?.resolve(EDIT_OK);
				ingest("config", { asrc: "usb-a", audio_inputs: [input("usb-a")] });
				await view.rerender({ config: getConfig() });
				expect(screen.queryByTestId(`audio-strip-${id}`)).toBeNull();
			} finally {
				resetState();
			}
		},
	);

	it("turning off an input's last chip is refused: every input needs a track", async () => {
		mixer({
			config: {
				asrc: "usb-a",
				audio_inputs: [input("usb-a"), input("usb-b", { tracks: [1] })],
			},
		});
		await fireEvent.click(chip("usb-b", 1));
		expect(setConfig).not.toHaveBeenCalled();
		expect(setAudioMix).not.toHaveBeenCalled();
		expect(errorOf("usb-b").textContent).toContain(
			"Every input needs at least one track.",
		);
	});

	it("putting a second input on Track 2 is saved", async () => {
		setAudioMix.mockResolvedValue(EDIT_OK);
		mixer({
			config: { asrc: "usb-a", audio_inputs: [input("usb-a"), input("usb-b")] },
		});
		await fireEvent.click(chip("usb-b", 2));
		await fireEvent.click(chip("usb-b", 1));
		expect(setAudioMix).toHaveBeenNthCalledWith(1, {
			id: "usb-b",
			track: { number: 2, on: true },
		});
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("a save the backend refuses shows its reason beside the strip and leaves the chips as they were", async () => {
		let answer: (value: SetAudioMixOutput) => void = () => undefined;
		setAudioMix.mockReturnValue(
			new Promise<SetAudioMixOutput>((resolve) => {
				answer = resolve;
			}),
		);
		mixer({
			config: { asrc: "usb-a", audio_inputs: [input("usb-a"), input("usb-b")] },
		});
		await fireEvent.click(chip("usb-b", 2));
		// While the device works on it, the tapped chip shows as the choice.
		await waitFor(() =>
			expect(chip("usb-b", 2).getAttribute("aria-pressed")).toBe("true"),
		);
		answer({ success: false, error: "audio_tracks_gap" });
		await waitFor(() =>
			expect(chip("usb-b", 2).getAttribute("aria-pressed")).toBe("false"),
		);
		expect(errorOf("usb-b").textContent).toContain(GAP);
		expect(errorOf("usb-a").textContent).toBe("");
	});

	it.each([
		["audio_mix_unsupported", "This device can't mix audio inputs."],
		[
			"audio_input_unknown",
			"This input isn't available any more. Reconnect it or turn it off.",
		],
		[
			"audio_input_primary",
			"The main input always stays in the mix. To turn it off, choose another audio source.",
		],
		["audio_inputs_empty", "Keep at least one input in the mix."],
		[
			"audio_input_duplicate",
			"This input is in the mix twice. Turn it off, then on again.",
		],
		["audio_inputs_too_many", "The mix is full. Turn another input off first."],
		["audio_tracks_invalid", "Every input needs at least one track."],
		["audio_tracks_gap", GAP],
		["audio_gain_range", "Gain must be between -60 and 12 dB."],
		["audio_delay_range", "Delay must be a whole number from 0 to 2000 ms."],
		[
			"cerastream.params.invalid",
			"The device refused this change, so nothing changed.",
		],
	])(
		"a refused save with %s shows its copy, never the raw token",
		async (token, copy) => {
			setAudioMix.mockResolvedValue({ success: false, error: token });
			mixer();
			await fireEvent.click(enable("usb-b"));
			await waitFor(() => expect(errorOf("usb-b").textContent).toContain(copy));
			expect(errorOf("usb-b").textContent).not.toContain(token);
		},
	);

	it("a save that throws says it failed", async () => {
		setAudioMix.mockRejectedValue(new Error("socket closed"));
		mixer();
		await fireEvent.click(enable("usb-b"));
		await waitFor(() => expect(errorOf("usb-b").textContent).not.toBe(""));
	});
});

describe("AudioMixer — which input is the main one", () => {
	it("Auto follows the input the device resolved, and turning another input on sends only that input", async () => {
		setAudioMix.mockResolvedValue(EDIT_OK);
		mixer({
			config: { asrc: "Auto", pipeline: "hdmi" },
			status: { resolved_asrc: "usb-b" },
		});
		expectDisabled(enable("usb-b"));
		expect(enable("usb-b").getAttribute("aria-checked")).toBe("true");
		expectEnabled(enable("usb-a"));
		await fireEvent.click(enable("usb-a"));
		expect(setAudioMix.mock.calls).toEqual([[{ id: "usb-a", include: true }]]);
	});

	it("an edit on a strip that is not the main one sends only that strip's change", async () => {
		setAudioMix.mockResolvedValue(EDIT_OK);
		mixer({
			config: {
				asrc: "Auto",
				pipeline: "hdmi",
				audio_inputs: [input("usb-b"), input("usb-a")],
			},
			status: { resolved_asrc: "usb-b" },
		});
		await fireEvent.click(mute("usb-a"));
		expect(setAudioMix.mock.calls).toEqual([[{ id: "usb-a", mute: true }]]);
	});

	it("a network source's embedded audio is the main strip; turning another input on sends only that input", async () => {
		setAudioMix.mockResolvedValue(EDIT_OK);
		feed.sources = {
			hardware: "rk3588",
			sources: [
				{
					origin: "network",
					id: "rtmp",
					pipelineId: "rtmp",
					labelKey: "settings.sources.rtmp",
					requiresGateway: "rtmp",
					modes: [],
					supportsAudio: true,
					supportsResolutionOverride: false,
					supportsFramerateOverride: false,
					audioKind: "embedded",
					available: true,
				},
			],
		};
		mixer({
			config: { asrc: "Auto", pipeline: "rtmp", source: "rtmp" },
			capabilities: {
				audio_mix: MIX,
				network_embedded_audio: true,
			} as unknown as CapabilitiesMessage,
		});
		expect(stripIds()).toEqual(["rtmp", "usb-a", "usb-b", "hdmi"]);
		expectDisabled(enable("rtmp"));
		await fireEvent.click(enable("usb-a"));
		expect(setAudioMix.mock.calls).toEqual([[{ id: "usb-a", include: true }]]);
	});

	it("without a main input, no other input can be turned on and the reason is shown", async () => {
		mixer({ config: { asrc: "No audio", pipeline: "hdmi" } });
		for (const id of ["usb-a", "usb-b", "hdmi"]) {
			expectDisabled(enable(id));
			expect(reasonOf(id).textContent).toContain(
				"Pick an audio source above to mix other inputs with it.",
			);
		}
		// Today's meter is still on screen, above the strips.
		expect(screen.getByTestId("live-audio-meter")).toBeTruthy();
		await fireEvent.click(enable("usb-b"));
		expect(setConfig).not.toHaveBeenCalled();
		expect(setAudioMix).not.toHaveBeenCalled();
	});
});

function holdMixerRpc() {
	const rpc = heldRpc();
	const send = rpc.streaming.setAudioMix;
	if (!send) throw new Error("Missing setAudioMix transport");
	setAudioMix.mockImplementation(
		(update) => send(update) as Promise<SetAudioMixOutput>,
	);
	return rpc;
}

describe("AudioMixer — latest intent", () => {
	const saved = {
		asrc: "usb-a",
		audio_inputs: [input("usb-a"), input("usb-b", { tracks: [2] })],
	};
	const on = (mute: boolean) => ({
		success: true,
		applied: { ...DEFAULTS, id: "usb-b", mute },
	});

	function heldMixer(isStreaming: boolean) {
		const rpc = holdMixerRpc();
		ingest("status", { is_streaming: isStreaming });
		ingest("config", saved);
		const view = mixer({
			config: getConfig(),
			isStreaming,
			mixActive: isStreaming,
		});
		return { rpc, view };
	}

	async function pressMute() {
		await fireEvent.click(mute("usb-b"));
	}

	afterEach(resetState);

	it("binds Remove to one missing membership even when its ID and label repeat", async () => {
		const rpc = holdMixerRpc();
		const status = (revision: string) => ({
			audio_sources: AUDIO_SOURCES.filter(({ id }) => id !== "usb-b"),
			audio_mix_excluded: [
				{
					id: "usb-b",
					label: "Wave",
					reason: "unplugged",
					removal_revision: revision,
				},
			],
		});
		const view = mixer({ config: saved, status: status("first") });
		const remove = () => screen.getByRole("button", { name: "Remove Wave" });
		const old = remove();
		await fireEvent.pointerDown(old, { button: 0 });
		feed.status = status("second");
		await tick();
		await fireEvent.pointerUp(old, { button: 0 });
		old.click();
		await tick();
		expect(rpc.calls).toHaveLength(0);

		await fireEvent.click(remove());
		expectDisabled(remove());
		feed.status = status("third");
		await tick();
		expectEnabled(remove());
		await fireEvent.click(remove());
		expect(rpc.calls.map(({ input }) => input)).toStrictEqual([
			{ id: "usb-b", include: false, removal_revision: "second" },
			{ id: "usb-b", include: false, removal_revision: "third" },
		]);
		rpc.calls[0]?.resolve({ success: false, error: "audio_input_stale" });
		await tick();
		expectDisabled(remove());
		expect(errorOf("usb-b").textContent?.trim()).toBe("");
		rpc.calls[1]?.resolve(EDIT_OK);
		await tick();
		await view.rerender({ config: { asrc: "usb-a" } });
		expect(screen.queryByTestId("audio-strip-usb-b")).toBeNull();
	});

	it("keeps a current Remove refusal until that exclusion is replaced", async () => {
		const row = { id: "rtmp", label: "RTMP", reason: "other_source" };
		const excluded = (removal_revision: string) =>
			statusResponseSchema.parse({
				audio_mix_excluded: [{ ...row, removal_revision }],
			});
		mixer({
			config: { asrc: "usb-a", audio_inputs: [input("rtmp")] },
			status: excluded("first"),
		});
		setAudioMix.mockResolvedValueOnce({
			success: false,
			error: "audio_input_stale",
		});
		await fireEvent.click(screen.getByRole("button", { name: "Remove RTMP" }));
		expect(setAudioMix).toHaveBeenCalledExactlyOnceWith({
			id: "rtmp",
			include: false,
			removal_revision: "first",
		});
		const sent = setAudioMix.mock.calls[0]?.[0];
		expect(setAudioMixInputSchema.parse(sent)).toStrictEqual(sent);
		feed.status = { ...feed.status, ...excluded("first") };
		await tick();
		expect(errorOf("rtmp").textContent).toContain(
			"The device refused this change, so nothing changed.",
		);
		feed.status = { ...feed.status, ...excluded("second") };
		await tick();
		expect(errorOf("rtmp").textContent?.trim()).toBe("");
		expect(setAudioMix).toHaveBeenCalledTimes(1);
	});

	it("never downgrades a malformed removal revision to legacy Remove", () => {
		mixer({
			config: saved,
			status: {
				audio_mix_excluded: [
					{
						id: "usb-b",
						label: "Wave",
						reason: "unplugged",
						removal_revision: null,
					},
				],
			},
		});
		const remove = screen.getByRole("button", { name: "Remove Wave" });
		expectDisabled(remove);
		remove.click();
		expect(setAudioMix).not.toHaveBeenCalled();
	});

	it.each([
		["live", [0, 1]],
		["live", [1, 0]],
		["idle", [0, 1]],
		["idle", [1, 0]],
	] as const)(
		"double-click sends unmute in %s with reply order %j",
		async (mode, order) => {
			const { rpc, view } = heldMixer(mode === "live");
			await pressMute();
			await pressMute();
			expect(rpc.calls.map(({ input }) => input)).toEqual([
				{ id: "usb-b", mute: true },
				{ id: "usb-b", mute: false },
			]);

			for (const index of order) {
				rpc.calls[index]?.resolve(on(index === 0));
				await setAudioMix.mock.results[index]?.value;
				await tick();
				expect(mute("usb-b").getAttribute("aria-pressed")).toBe("false");
			}
			ingest("config", saved);
			await view.rerender({ config: getConfig() });
			expect(mute("usb-b").getAttribute("aria-pressed")).toBe("false");
		},
	);

	it("five rapid clicks settle on the fifth choice", async () => {
		const { rpc } = heldMixer(true);
		for (let i = 0; i < 5; i++) await pressMute();
		const choices = [true, false, true, false, true];
		expect(rpc.calls.map(({ input }) => input)).toEqual(
			choices.map((mute) => ({ id: "usb-b", mute })),
		);

		for (const index of [4, 0, 1, 2, 3]) {
			rpc.calls[index]?.resolve(on(choices[index] === true));
			await setAudioMix.mock.results[index]?.value;
			await tick();
		}
		expect(mute("usb-b").getAttribute("aria-pressed")).toBe("true");
	});

	it.each([[[0, 1, 2]], [[2, 1, 0]]] as const)(
		"live gain -6, Reset, -6 settles at -6 with reply order %j",
		async (order) => {
			const { rpc } = heldMixer(true);
			const track = gainRoot("usb-b");
			track.getBoundingClientRect = () => new DOMRect(0, 0, 72, 10);
			const chooseMinusSix = async () => {
				await fireEvent.pointerDown(track, { button: 0, clientX: 54 });
				await fireEvent.pointerUp(document, { button: 0, clientX: 54 });
			};

			await chooseMinusSix();
			await fireEvent.click(screen.getByTestId("audio-strip-gain-reset-usb-b"));
			await chooseMinusSix();
			const choices = [-6, 0, -6];
			expect(rpc.calls.map(({ input }) => input)).toEqual(
				choices.map((gain_db) => ({ id: "usb-b", gain_db })),
			);
			for (const index of order) {
				rpc.calls[index]?.resolve({
					success: true,
					applied: { ...DEFAULTS, id: "usb-b", gain_db: choices[index] },
				});
				await setAudioMix.mock.results[index]?.value;
				await tick();
			}
			expect(gainThumb("usb-b").getAttribute("aria-valuenow")).toBe("-6");
		},
	);

	it("an old refusal after a newer success does not show an error", async () => {
		const { rpc } = heldMixer(true);
		await pressMute();
		await pressMute();
		rpc.calls[1]?.resolve(on(false));
		await setAudioMix.mock.results[1]?.value;
		rpc.calls[0]?.resolve({ success: false, error: "audio_input_unknown" });
		await setAudioMix.mock.results[0]?.value;
		await tick();
		expect(errorOf("usb-b").textContent?.trim()).toBe("");
		expect(mute("usb-b").getAttribute("aria-pressed")).toBe("false");
	});

	it("Stop discards a pending live edit and its late rejection", async () => {
		const { rpc, view } = heldMixer(true);
		await pressMute();
		ingest("status", { is_streaming: false, stream_lifecycle: "idle" });
		await view.rerender({ isStreaming: false });
		rpc.calls[0]?.reject(new Error("late failure"));
		await expect(setAudioMix.mock.results[0]?.value).rejects.toThrow(
			"late failure",
		);
		await tick();
		expect(errorOf("usb-b").textContent?.trim()).toBe("");
		expect(mute("usb-b").getAttribute("aria-pressed")).toBe("false");
	});

	it("a replacement session ignores the old success even while the mixer remains live", async () => {
		const { rpc } = heldMixer(true);
		await pressMute();
		ingest("status", { is_streaming: false, stream_lifecycle: "idle" });
		ingest("status", { is_streaming: true, stream_lifecycle: "streaming" });
		rpc.calls[0]?.resolve(on(true));
		await setAudioMix.mock.results[0]?.value;
		await tick();
		expect(mute("usb-b").getAttribute("aria-pressed")).toBe("false");
		expect(errorOf("usb-b").textContent?.trim()).toBe("");
	});

	it("an idle applied delay settles without overwriting a pending mute", async () => {
		const { rpc } = heldMixer(false);
		await fireEvent.change(delay("usb-b"), { target: { value: "250" } });
		await pressMute();
		rpc.calls[0]?.resolve({
			success: true,
			applied: { ...DEFAULTS, id: "usb-b", delay_ms: 240 },
		});
		await setAudioMix.mock.results[0]?.value;
		await tick();
		expect(delay("usb-b").value).toBe("240");
		expect(mute("usb-b").getAttribute("aria-pressed")).toBe("true");

		rpc.calls[1]?.resolve({ success: false, error: "audio_input_unknown" });
		await setAudioMix.mock.results[1]?.value;
		await tick();
		expect(delay("usb-b").value).toBe("240");
		expect(mute("usb-b").getAttribute("aria-pressed")).toBe("false");
		const reason = errorOf("usb-b").querySelector("p");
		expect(reason?.textContent?.trim()).toBeTruthy();
		expect(
			mute("usb-b").getAttribute("aria-describedby")?.split(" "),
		).toContain(reason?.id);
		expect(
			delay("usb-b").getAttribute("aria-describedby")?.split(" ") ?? [],
		).not.toContain(reason?.id);
	});
});

describe("AudioMixer — live on a mix session", () => {
	const LIVE_CONFIG = {
		asrc: "usb-a",
		audio_inputs: [input("usb-a"), input("usb-b", { tracks: [2] })],
	};

	function applied(id: string, fields: Partial<Input> = {}): SetAudioMixOutput {
		return {
			success: true,
			applied: { id, gain_db: 0, mute: false, delay_ms: 0, ...fields },
			applies_next_start: false,
		};
	}

	// A config broadcast of LIVE_CONFIG with these values on usb-b.
	const withB = (fields: Partial<Input>) => ({
		asrc: "usb-a",
		audio_inputs: [input("usb-a"), input("usb-b", { tracks: [2], ...fields })],
	});

	// The next `count` answers of setAudioMix, each held until the test releases it.
	function holdAnswers(
		count: number,
	): Array<(value: SetAudioMixOutput) => void> {
		const release: Array<(value: SetAudioMixOutput) => void> = [];
		for (let n = 0; n < count; n++) {
			setAudioMix.mockReturnValueOnce(
				new Promise<SetAudioMixOutput>((resolve) => {
					release.push(resolve);
				}),
			);
		}
		return release;
	}

	const third = {
		id: "Third",
		kind: "device",
		stable_id: "usb:camera:X",
		product_name: "Camera Mic",
		transport: "usb",
	};
	const reused = {
		...third,
		product_name: "Desk Mic",
		stable_id: "usb:desk:Y",
	};
	const leg = (id: string, track: number) => ({
		...input(id, { tracks: [track] }),
		source: id === "Third" ? third : { id, kind: "device", label: id },
	});
	const liveThird = {
		is_streaming: true,
		audio_off_active: false,
		resolved_asrc: "Third",
		resolved_asrc_reason: "usb-same-device",
		audio_sources: [reused, { id: "Primary", kind: "device" }],
		active_audio: {
			source: third,
			inputs: [leg("Third", 1), leg("Primary", 1), leg("Second", 2)],
		},
	};

	it.each(["rtmp", "srt"])(
		"labels an admitted %s leg as embedded without guessing the main input",
		async (id) => {
			const label = "Embedded audio (from the incoming stream)";
			const embedded = { ...input(id), source: null };
			const mic = leg("Second", 2);
			const view = mixer({
				isStreaming: true,
				mixActive: true,
				config: { pipeline: id, source: id, asrc: "Auto" },
				status: {
					is_streaming: true,
					audio_off_active: false,
					active_audio: { source: null, inputs: [embedded, mic] },
				},
			});
			expect.soft(strip(id).textContent).toContain(label);
			expect(screen.queryByTestId(`audio-strip-reason-${id}`)).toBeNull();
			await view.rerender({
				config: { pipeline: "hdmi", source: "camera", asrc: "Second" },
			});
			expect.soft(strip(id).textContent).toContain(label);
			expect(screen.queryByTestId("audio-strip-reason-Second")).toBeNull();

			feed.status = {
				...feed.status,
				active_audio: { source: mic.source, inputs: [mic, embedded] },
			};
			await tick();
			expect(reasonOf("Second").textContent).toContain("Main input");
			expect(screen.queryByTestId(`audio-strip-reason-${id}`)).toBeNull();
			expect.soft(strip(id).textContent).toContain(label);
			expectDisabled(chip(id, 1));
			setAudioMix.mockResolvedValueOnce(applied(id, { mute: true }));
			await fireEvent.click(mute(id));
			expect(setAudioMix).toHaveBeenCalledExactlyOnceWith({ id, mute: true });

			feed.status = { ...feed.status, active_audio: null };
			await tick();
			expect(screen.queryByTestId(`audio-strip-${id}`)).toBeNull();
			expect(setConfig).not.toHaveBeenCalled();
		},
	);

	it("prefers a supplied device row and leaves gateway lookalikes unconfirmed", () => {
		mixer({
			isStreaming: true,
			mixActive: true,
			status: {
				is_streaming: true,
				audio_off_active: false,
				active_audio: {
					source: null,
					inputs: [
						{ ...input("rtmp"), source: { ...third, id: "rtmp" } },
						{ ...input("srt-usb"), source: null },
					],
				},
			},
		});
		expect(strip("rtmp").textContent).toContain("Camera Mic · USB");
		expect(strip("srt-usb").textContent).toContain(
			"Current audio source unconfirmed",
		);
	});

	it.each(["rtmp", "srt"])(
		"shows Main only while the launch identifies the admitted %s input",
		async (id) => {
			const mic = leg("Second", 1);
			const gateway = { ...input(id, { tracks: [2] }), source: null };
			const mix = { source: null, inputs: [mic, gateway] };
			const confirmed = { ...mix, embedded_primary_id: id };
			const view = mixer({
				isStreaming: true,
				mixActive: true,
				config: { asrc: "Second" },
				status: {
					is_streaming: true,
					audio_off_active: false,
					active_audio: confirmed,
				},
			});
			const main = () =>
				screen.queryByTestId(`audio-strip-reason-${id}`)?.textContent?.trim();
			const label = "Embedded audio (from the incoming stream)";
			expect.soft(main()).toBe("Main input · always in the mix");
			expect(strip(id).querySelector("p[title]")?.textContent?.trim()).toBe(
				label,
			);
			expect(screen.queryByTestId("audio-strip-reason-Second")).toBeNull();
			expectDisabled(chip(id, 2));
			await view.rerender({ config: { asrc: "No audio", pipeline: "hdmi" } });
			expect.soft(main()).toBe("Main input · always in the mix");
			setAudioMix.mockResolvedValueOnce(applied(id, { mute: true }));
			await fireEvent.click(
				within(strip(id)).getByRole("button", { name: `Mute ${label}` }),
			);
			expect(setAudioMix).toHaveBeenCalledExactlyOnceWith({ id, mute: true });

			feed.status = { ...feed.status, active_audio: mix };
			await tick();
			expect(main()).toBeUndefined();
			expectEnabled(mute(id));
			feed.status = { ...feed.status, active_audio: confirmed };
			await tick();
			expect.soft(main()).toBe("Main input · always in the mix");
			feed.status = { ...feed.status, active_audio: null };
			await tick();
			expect(screen.queryByTestId(`audio-strip-${id}`)).toBeNull();
			expect(setConfig).not.toHaveBeenCalled();
		},
	);

	it.each(["rtmp", "srt"])(
		"rejects conflicting or missing %s launch evidence without promoting a secondary",
		async (id) => {
			const mic = leg("Second", 2);
			const gateway = { ...input(id), source: null };
			const mix = {
				source: null,
				inputs: [gateway, mic],
				embedded_primary_id: id,
			};
			const live = {
				is_streaming: true,
				audio_mix_active: true,
				audio_off_active: false,
			};
			mixer({
				isStreaming: true,
				config: { asrc: "Auto", source: id, pipeline: id },
				status: { ...live, active_audio: { ...mix, source: mic.source } },
			});
			expect(reasonOf("Second").textContent).toContain("Main input");
			expect(screen.queryByTestId(`audio-strip-reason-${id}`)).toBeNull();
			expectEnabled(mute(id));
			for (const active_audio of [
				{ ...mix, embedded_primary_id: id === "rtmp" ? "srt" : "rtmp" },
				{ ...mix, embedded_primary_id: null },
				{ ...mix, embedded_primary_id: id.toUpperCase() },
				{ ...mix, source: undefined },
				{ ...mix, source: third },
				{ ...mix, source: leg(id, 1).source },
				{ ...mix, inputs: [input(id), mic] },
				{ ...mix, inputs: [leg(id, 1), mic] },
				{
					...mix,
					inputs: [
						gateway,
						{ ...input(id === "rtmp" ? "srt" : "rtmp"), source: null },
					],
				},
				{ ...mix, inputs: null },
				{
					...mix,
					inputs: [{ ...input("unknown"), source: null }],
					embedded_primary_id: "unknown",
				},
			]) {
				feed.status = { ...live, active_audio };
				await tick();
				expect
					.soft(screen.queryByText("Main input · always in the mix"))
					.toBeNull();
			}
			for (const flags of [
				{ audio_off_active: true },
				{ audio_off_active: undefined },
				{ audio_mix_active: false },
				{ stream_lifecycle: "stopping" },
				{ is_streaming: false },
			]) {
				feed.status = { ...live, ...flags, active_audio: mix };
				await tick();
				expect(screen.queryByText("Main input · always in the mix")).toBeNull();
			}
			expect(setAudioMix).not.toHaveBeenCalled();
		},
	);

	it("does not carry an idle embedded Main into a live legacy mix", async () => {
		feed.sources = {
			hardware: "rk3588",
			sources: [
				{
					id: "rtmp",
					pipelineId: "rtmp",
					origin: "network",
					audioKind: "embedded",
					supportsAudio: true,
					available: true,
					modes: [],
				},
			],
		};
		const view = mixer({
			config: {
				pipeline: "rtmp",
				asrc: "Auto",
				audio_inputs: [input("rtmp"), input("usb-a")],
			},
			capabilities: { ...caps(), network_embedded_audio: true },
			status: { resolved_asrc_reason: "embedded" },
		});
		expect(reasonOf("rtmp").textContent).toContain("Main input");
		feed.status = {
			...feed.status,
			is_streaming: true,
			audio_mix_active: true,
		};
		await view.rerender({ isStreaming: true });
		expect(screen.queryByTestId("audio-strip-reason-rtmp")).toBeNull();
		expectEnabled(mute("rtmp"));
	});

	it("never claims Main or edits an ambiguous duplicate gateway ID", () => {
		const gateway = { ...input("rtmp"), source: null };
		mixer({
			isStreaming: true,
			mixActive: true,
			status: {
				is_streaming: true,
				audio_off_active: false,
				active_audio: {
					source: null,
					embedded_primary_id: "rtmp",
					inputs: [gateway, leg("Second", 2), { ...gateway, tracks: [2] }],
				},
			},
		});
		expect(screen.queryByText("Main input · always in the mix")).toBeNull();
		expect(screen.queryByTestId("audio-strip-mute-rtmp")).toBeNull();
		expectEnabled(mute("Second"));
	});

	it("uses admitted Third for live meters and edits despite later saves and key reuse", async () => {
		const view = mixer({
			isStreaming: true,
			mixActive: true,
			config: {
				asrc: "Second",
				audio_inputs: [input("Primary"), input("Second")],
			},
			status: liveThird,
		});
		expect(strip("Third").dataset.enabled).toBe("true");
		expect(strip("Third").textContent).toContain("Camera Mic · USB");
		expect(strip("Third").textContent).not.toContain("Desk Mic");
		expect(reasonOf("Third").textContent).toContain("Main input");
		expectDisabled(enable("Third"));
		expectDisabled(chip("Third", 1));
		feed.level = {
			inputs: [
				{ input_id: "Third", channels: 1, rms_db: [-20], peak_db: [-10] },
			],
		};
		await view.rerender({ config: { asrc: "No audio" } });
		expect(
			within(strip("Third")).getByTestId("audio-level-meter").dataset
				.unavailable,
		).toBe("false");
		expect(chip("Second", 2).getAttribute("aria-pressed")).toBe("true");
		setAudioMix
			.mockResolvedValueOnce(applied("Third", { mute: true }))
			.mockResolvedValueOnce(applied("Third", { gain_db: -3 }))
			.mockResolvedValueOnce(applied("Third", { delay_ms: 120 }));
		await fireEvent.click(mute("Third"));
		await fireEvent.keyDown(gainThumb("Third"), { key: "ArrowLeft" });
		await fireEvent.change(delay("Third"), { target: { value: "130" } });
		expect(setAudioMix.mock.calls.map(([call]) => call)).toEqual([
			{ id: "Third", mute: true },
			{ id: "Third", gain_db: -1 },
			{ id: "Third", delay_ms: 130 },
		]);
		expect(mute("Third").getAttribute("aria-pressed")).toBe("true");
		expect(gainThumb("Third").getAttribute("aria-valuenow")).toBe("-3");
		expect(delay("Third").value).toBe("120");
		await view.rerender({
			config: { asrc: "Other", audio_inputs: [input("Third", { gain_db: 8 })] },
		});
		expect(gainThumb("Third").getAttribute("aria-valuenow")).toBe("-3");
		feed.status = {
			...feed.status,
			active_audio: {
				source: third,
				inputs: [
					{ ...leg("Third", 1), gain_db: -5, delay_ms: 200, mute: true },
				],
			},
		};
		await tick();
		expect(gainThumb("Third").getAttribute("aria-valuenow")).toBe("-5");
		expect(delay("Third").value).toBe("200");
		expect(screen.queryByTestId("audio-strip-mute-Second")).toBeNull();
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("keeps full-mix tracks and never enables the displaced Primary", () => {
		const inputs = ["Third", "Second", "Fourth", "Fifth"].map((id, index) =>
			leg(id, index + 1),
		);
		mixer({
			isStreaming: true,
			mixActive: true,
			config: {
				asrc: "Primary",
				audio_inputs: ["Primary", "Second", "Fourth", "Fifth"].map((id) =>
					input(id),
				),
			},
			status: {
				...liveThird,
				audio_mix_excluded: [
					{ id: "Second", reason: "unplugged", label: "Second" },
				],
				active_audio: { source: third, inputs },
			},
		});
		expect(screen.queryByTestId("audio-strip-mute-Primary")).toBeNull();
		expect(strip("Primary").dataset.enabled).toBe("false");
		expectDisabled(enable("Primary"));
		for (const [index, entry] of inputs.entries()) {
			expectEnabled(mute(entry.id));
			expect(chip(entry.id, index + 1).getAttribute("aria-pressed")).toBe(
				"true",
			);
		}
		expect(setAudioMix).not.toHaveBeenCalled();
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("withdraws live edits on clear and retains only disabled next-start choices", async () => {
		mixer({
			isStreaming: true,
			mixActive: true,
			config: {
				asrc: "Primary",
				audio_inputs: [input("Primary"), input("offline")],
			},
			status: {
				...liveThird,
				audio_mix_excluded: [
					{ id: "offline", reason: "unplugged", label: "Absent mic" },
				],
			},
		});
		expect(reasonOf("offline").textContent).toContain("Unplugged");
		expectEnabled(mute("Primary"));
		feed.status = { ...feed.status, active_audio: null };
		await tick();
		expectDisabled(enable("Primary"));
		expect(screen.queryByTestId("audio-strip-mute-Primary")).toBeNull();
		expect(setAudioMix).not.toHaveBeenCalled();
	});

	it("does not borrow a roster label for a null leg or let a late receipt outlive a clear", async () => {
		const [answer] = holdAnswers(1);
		mixer({
			isStreaming: true,
			mixActive: true,
			config: { asrc: "Third", audio_inputs: [input("Third")] },
			status: {
				...liveThird,
				active_audio: {
					source: null,
					inputs: [{ ...leg("Third", 1), source: null }],
				},
			},
		});
		expect
			.soft(strip("Third").textContent)
			.toContain("Current audio source unconfirmed");
		await fireEvent.click(mute("Third"));
		feed.status = { ...feed.status, active_audio: null };
		await tick();
		expect.soft(screen.queryByTestId("audio-strip-mute-Third")).toBeNull();
		feed.status = { ...feed.status, active_audio: liveThird.active_audio };
		await tick();
		answer?.(applied("Third", { mute: true }));
		await setAudioMix.mock.results[0]?.value;
		await tick();
		expect(mute("Third").getAttribute("aria-pressed")).toBe("false");
		expect(setAudioMix).toHaveBeenCalledExactlyOnceWith({
			id: "Third",
			mute: true,
		});
	});

	it("edits the hydrated live values and yields to newer acknowledged leg settings", async () => {
		const [muteAnswer, gainAnswer, delayAnswer] = holdAnswers(3);
		const sample = {
			...leg("Third", 1),
			mute: true,
			gain_db: -4,
			delay_ms: 80,
		};
		mixer({
			isStreaming: true,
			mixActive: true,
			config: { asrc: "Third", audio_inputs: [input("Third")] },
			status: {
				...liveThird,
				active_audio: { source: third, inputs: [sample] },
			},
		});
		expect.soft(delay("Third").value).toBe("80");
		await fireEvent.click(mute("Third"));
		await fireEvent.keyDown(gainThumb("Third"), { key: "ArrowLeft" });
		await fireEvent.change(delay("Third"), { target: { value: "100" } });
		expect.soft(setAudioMix.mock.calls.map(([call]) => call)).toEqual([
			{ id: "Third", mute: false },
			{ id: "Third", gain_db: -5 },
			{ id: "Third", delay_ms: 100 },
		]);
		feed.status = {
			...feed.status,
			active_audio: {
				source: third,
				inputs: [{ ...sample, gain_db: -8, delay_ms: 160 }],
			},
		};
		await tick();
		muteAnswer?.(applied("Third", { mute: false }));
		gainAnswer?.(applied("Third", { gain_db: -5 }));
		delayAnswer?.(applied("Third", { delay_ms: 100 }));
		await Promise.all(setAudioMix.mock.results.map((result) => result.value));
		await tick();
		expect(mute("Third").getAttribute("aria-pressed")).toBe("false");
		expect(gainThumb("Third").getAttribute("aria-valuenow")).toBe("-8");
		expect(delay("Third").value).toBe("160");
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("a level change calls setAudioMix and never setConfig", async () => {
		setAudioMix.mockResolvedValue(applied("usb-b", { gain_db: -1 }));
		mixer({ config: LIVE_CONFIG, isStreaming: true, mixActive: true });
		await fireEvent.keyDown(gainThumb("usb-b"), { key: "ArrowLeft" });
		expect(setAudioMix).toHaveBeenCalledTimes(1);
		expect(setAudioMix).toHaveBeenCalledWith({ id: "usb-b", gain_db: -1 });
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("mute and delay go to setAudioMix with only the changed field", async () => {
		setAudioMix.mockResolvedValue(applied("usb-b"));
		mixer({ config: LIVE_CONFIG, isStreaming: true, mixActive: true });
		await fireEvent.click(mute("usb-b"));
		await fireEvent.change(delay("usb-b"), { target: { value: "250" } });
		expect(setAudioMix.mock.calls.map(([call]) => call)).toEqual([
			{ id: "usb-b", mute: true },
			{ id: "usb-b", delay_ms: 250 },
		]);
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("the level readout keeps its sign before the number in right-to-left locales", () => {
		mixer({
			config: {
				asrc: "usb-a",
				audio_inputs: [input("usb-a", { gain_db: -6 })],
			},
		});
		const value = screen.getByTestId("audio-strip-gain-value-usb-a");
		expect(value.getAttribute("dir")).toBe("ltr");
		expect(value.textContent?.trim()).toBe("-6 dB");
	});

	it("shows the values the device applied, which win over what was asked", async () => {
		setAudioMix.mockResolvedValue(applied("usb-b", { gain_db: -3 }));
		mixer({ config: LIVE_CONFIG, isStreaming: true, mixActive: true });
		await fireEvent.keyDown(gainThumb("usb-b"), { key: "ArrowLeft" });
		await waitFor(() =>
			expect(gainThumb("usb-b").getAttribute("aria-valuenow")).toBe("-3"),
		);
	});

	it("a live mute the device applies stays shown while live, ahead of the saved config", async () => {
		let answer: (value: SetAudioMixOutput) => void = () => undefined;
		setAudioMix.mockReturnValue(
			new Promise<SetAudioMixOutput>((resolve) => {
				answer = resolve;
			}),
		);
		mixer({ config: LIVE_CONFIG, isStreaming: true, mixActive: true });
		expect(mute("usb-b").getAttribute("aria-pressed")).toBe("false");
		await fireEvent.click(mute("usb-b"));
		answer(applied("usb-b", { mute: true }));
		await setAudioMix.mock.results[0]?.value;
		await tick();
		expect(mute("usb-b").getAttribute("aria-pressed")).toBe("true");
	});

	it("another tab's later mute shows here after this tab's level change, and the next mute click unmutes", async () => {
		let answer: (value: SetAudioMixOutput) => void = () => undefined;
		setAudioMix.mockReturnValueOnce(
			new Promise<SetAudioMixOutput>((resolve) => {
				answer = resolve;
			}),
		);
		const view = mixer({
			config: LIVE_CONFIG,
			isStreaming: true,
			mixActive: true,
		});

		// This tab lowers the level; the device's config echo precedes its answer.
		await fireEvent.keyDown(gainThumb("usb-b"), { key: "ArrowLeft" });
		await view.rerender({ config: withB({ gain_db: -1 }) });
		answer(applied("usb-b", { gain_db: -1 }));
		await setAudioMix.mock.results[0]?.value;
		await tick();

		// The other tab mutes the input: its config broadcast arrives here.
		await view.rerender({ config: withB({ gain_db: -1, mute: true }) });
		expect(mute("usb-b").getAttribute("aria-pressed")).toBe("true");
		expect(gainThumb("usb-b").getAttribute("aria-valuenow")).toBe("-1");

		setAudioMix.mockResolvedValueOnce(applied("usb-b", { gain_db: -1 }));
		await fireEvent.click(mute("usb-b"));
		expect(setAudioMix).toHaveBeenLastCalledWith({ id: "usb-b", mute: false });
	});

	it.each([
		[
			"mute",
			{ mute: true },
			async () => {
				expect(mute("usb-b").getAttribute("aria-pressed")).toBe("true");
				setAudioMix.mockResolvedValueOnce(applied("usb-b", { gain_db: -1 }));
				await fireEvent.click(mute("usb-b"));
				expect(setAudioMix).toHaveBeenLastCalledWith({
					id: "usb-b",
					mute: false,
				});
			},
		],
		[
			"delay",
			{ delay_ms: 120 },
			async () => expect(delay("usb-b").value).toBe("120"),
		],
		[
			"level",
			{ gain_db: -7 },
			async () =>
				expect(gainThumb("usb-b").getAttribute("aria-valuenow")).toBe("-7"),
		],
	] as const)(
		"another tab's %s arriving while this tab's level change waits for its answer stays shown after that answer",
		async (_field, fields, expectShown) => {
			const [answer] = holdAnswers(1);
			const view = mixer({
				config: LIVE_CONFIG,
				isStreaming: true,
				mixActive: true,
			});
			await fireEvent.keyDown(gainThumb("usb-b"), { key: "ArrowLeft" });
			await view.rerender({ config: withB({ gain_db: -1 }) });
			await view.rerender({ config: withB({ gain_db: -1, ...fields }) });
			answer?.(applied("usb-b", { gain_db: -1 }));
			await setAudioMix.mock.results[0]?.value;
			await tick();
			await expectShown();
		},
	);

	it("two changes answered out of order, with another tab's mute between, show the device's last saved values", async () => {
		const [first, second] = holdAnswers(2);
		const view = mixer({
			config: LIVE_CONFIG,
			isStreaming: true,
			mixActive: true,
		});
		await fireEvent.change(delay("usb-b"), { target: { value: "100" } });
		await fireEvent.change(delay("usb-b"), { target: { value: "200" } });

		// The device finishes the second change first; another tab mutes before its answer lands.
		await view.rerender({ config: withB({ delay_ms: 200 }) });
		await view.rerender({ config: withB({ delay_ms: 200, mute: true }) });
		second?.(applied("usb-b", { delay_ms: 200 }));
		await setAudioMix.mock.results[1]?.value;
		await tick();

		// The first change lands last: its echo, then its answer.
		await view.rerender({ config: withB({ delay_ms: 100, mute: true }) });
		first?.(applied("usb-b", { delay_ms: 100 }));
		await setAudioMix.mock.results[0]?.value;
		await tick();

		expect(delay("usb-b").value).toBe("100");
		expect(mute("usb-b").getAttribute("aria-pressed")).toBe("true");
	});

	it("another tab putting this tab's level back shows the level it put back", async () => {
		const [answer] = holdAnswers(1);
		const view = mixer({
			config: LIVE_CONFIG,
			isStreaming: true,
			mixActive: true,
		});
		await fireEvent.keyDown(gainThumb("usb-b"), { key: "ArrowLeft" });
		await view.rerender({ config: withB({ gain_db: -1 }) });
		answer?.(applied("usb-b", { gain_db: -1 }));
		await setAudioMix.mock.results[0]?.value;
		await tick();

		await view.rerender({ config: withB({ gain_db: 0 }) });
		expect(gainThumb("usb-b").getAttribute("aria-valuenow")).toBe("0");
	});

	const hidings: Array<[string, (sources: typeof AUDIO_SOURCES) => object[]]> =
		[
			[
				"leaves the source list",
				(sources) => sources.filter((source) => source.id !== "usb-b"),
			],
			[
				"becomes unavailable",
				(sources) =>
					sources.map((source) =>
						source.id === "usb-b"
							? { ...source, unavailable_reason: "engine_update_required" }
							: source,
					),
			],
		];

	it.each(hidings)(
		"an input that %s while its saved level changes and changes back shows the saved level when it returns",
		async (_case, hide) => {
			const [answer] = holdAnswers(1);
			const view = mixer({
				config: LIVE_CONFIG,
				isStreaming: true,
				mixActive: true,
			});
			await fireEvent.keyDown(gainThumb("usb-b"), { key: "ArrowLeft" });

			const roster = feed.status;
			feed.status = { ...roster, audio_sources: hide(AUDIO_SOURCES) };
			await tick();
			expect(screen.queryByTestId("audio-strip-usb-b")).toBeNull();
			await view.rerender({ config: withB({ gain_db: -7 }) });
			await view.rerender({ config: withB({ gain_db: 0 }) });

			feed.status = roster;
			await tick();
			answer?.(applied("usb-b", { gain_db: -1 }));
			await setAudioMix.mock.results[0]?.value;
			await tick();
			expect(gainThumb("usb-b").getAttribute("aria-valuenow")).toBe("0");
		},
	);

	it.each(hidings)(
		"a strip whose input %s mid-drag shows the saved level when it returns, not the dragged one",
		async (_case, hide) => {
			setAudioMix.mockResolvedValue(applied("usb-b", { gain_db: -10 }));
			const view = mixer({
				config: LIVE_CONFIG,
				isStreaming: true,
				mixActive: true,
			});
			// 72 px across -60..12 dB: one pixel per dB, clientX = gain + 60.
			gainRoot("usb-b").getBoundingClientRect = () =>
				({
					left: 0,
					right: 72,
					top: 0,
					bottom: 10,
					width: 72,
					height: 10,
					x: 0,
					y: 0,
				}) as DOMRect;
			await fireEvent.pointerDown(gainRoot("usb-b"), {
				button: 0,
				clientX: 50,
			});
			await setAudioMix.mock.results[0]?.value;
			await tick();

			// The strip goes away before the pointer is released, so it never sees the release.
			const roster = feed.status;
			feed.status = { ...roster, audio_sources: hide(AUDIO_SOURCES) };
			await tick();
			await view.rerender({ config: withB({ gain_db: -7 }) });
			feed.status = roster;
			await tick();
			expect(gainThumb("usb-b").getAttribute("aria-valuenow")).toBe("-7");
		},
	);

	it("a gain control that goes away mid-drag because another tab takes its input out of the mix shows the saved level when it returns", async () => {
		setAudioMix.mockResolvedValue(applied("usb-b", { gain_db: -10 }));
		const view = mixer({
			config: LIVE_CONFIG,
			isStreaming: true,
			mixActive: true,
		});
		// 72 px across -60..12 dB: one pixel per dB, clientX = gain + 60.
		gainRoot("usb-b").getBoundingClientRect = () =>
			({
				left: 0,
				right: 72,
				top: 0,
				bottom: 10,
				width: 72,
				height: 10,
				x: 0,
				y: 0,
			}) as DOMRect;
		await fireEvent.pointerDown(gainRoot("usb-b"), { button: 0, clientX: 50 });
		await setAudioMix.mock.results[0]?.value;
		await view.rerender({ config: withB({ gain_db: -10 }) });

		// Taken out of the mix for the next start: the strip stays, its controls go, the pointer is still down.
		await view.rerender({
			config: { asrc: "usb-a", audio_inputs: [input("usb-a")] },
		});
		expect(screen.queryByTestId("audio-strip-usb-b")).not.toBeNull();
		expect(screen.queryByTestId("audio-strip-gain-usb-b")).toBeNull();
		await view.rerender({ config: withB({ gain_db: -7 }) });
		expect(gainThumb("usb-b").getAttribute("aria-valuenow")).toBe("-7");
	});

	it("a level change still waiting to be sent when its control goes away is never sent", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		setAudioMix.mockResolvedValue(applied("usb-b", { gain_db: -10 }));
		const view = mixer({
			config: LIVE_CONFIG,
			isStreaming: true,
			mixActive: true,
		});
		gainRoot("usb-b").getBoundingClientRect = () =>
			({
				left: 0,
				right: 72,
				top: 0,
				bottom: 10,
				width: 72,
				height: 10,
				x: 0,
				y: 0,
			}) as DOMRect;
		await fireEvent.pointerDown(gainRoot("usb-b"), { button: 0, clientX: 50 });
		await fireEvent.pointerMove(document, { clientX: 40 });

		await view.rerender({
			config: { asrc: "usb-a", audio_inputs: [input("usb-a")] },
		});
		vi.advanceTimersByTime(500);
		expect(setAudioMix.mock.calls).toEqual([[{ id: "usb-b", gain_db: -10 }]]);
	});

	it("after a late answer another tab's level overrode, asking for the same level again sends it", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const [answer] = holdAnswers(1);
		setAudioMix.mockResolvedValue(applied("usb-b", { gain_db: 12 }));
		const view = mixer({
			config: LIVE_CONFIG,
			isStreaming: true,
			mixActive: true,
		});
		await fireEvent.keyDown(gainThumb("usb-b"), { key: "End" });
		await fireEvent.keyUp(gainThumb("usb-b"), { key: "End" });
		expect(setAudioMix.mock.calls).toEqual([[{ id: "usb-b", gain_db: 12 }]]);

		// Its echo, then another tab's -7, then the late +12 answer.
		await view.rerender({ config: withB({ gain_db: 12 }) });
		await view.rerender({ config: withB({ gain_db: -7 }) });
		answer?.(applied("usb-b", { gain_db: 12 }));
		await setAudioMix.mock.results[0]?.value;
		await tick();
		expect(gainThumb("usb-b").getAttribute("aria-valuenow")).toBe("-7");

		vi.advanceTimersByTime(101);
		await fireEvent.keyDown(gainThumb("usb-b"), { key: "End" });
		await fireEvent.keyUp(gainThumb("usb-b"), { key: "End" });
		vi.advanceTimersByTime(101);
		await tick();
		expect(setAudioMix.mock.calls).toEqual([
			[{ id: "usb-b", gain_db: 12 }],
			[{ id: "usb-b", gain_db: 12 }],
		]);
	});

	it.each(["Stop", "mix ends", "before effects flush", "unmount"])(
		"a queued gain is cancelled on %s",
		async (ending) => {
			vi.useFakeTimers();
			vi.setSystemTime(0);
			setAudioMix.mockResolvedValue(applied("usb-b", { gain_db: -10 }));
			const view = mixer({
				config: LIVE_CONFIG,
				isStreaming: true,
				mixActive: true,
			});
			gainRoot("usb-b").getBoundingClientRect = () => new DOMRect(0, 0, 72, 10);
			await fireEvent.pointerDown(gainRoot("usb-b"), {
				button: 0,
				clientX: 50,
			});
			await fireEvent.pointerMove(document, { clientX: 40 });
			expect(setAudioMix.mock.calls).toEqual([[{ id: "usb-b", gain_db: -10 }]]);

			if (ending === "unmount") view.unmount();
			else if (ending === "Stop") await view.rerender({ isStreaming: false });
			else {
				feed.status = { ...feed.status, audio_mix_active: false };
				if (ending === "mix ends") await tick();
			}
			vi.advanceTimersByTime(101);
			await tick();
			expect(setAudioMix.mock.calls).toEqual([[{ id: "usb-b", gain_db: -10 }]]);
			if (ending === "Stop") {
				expect(gainThumb("usb-b").getAttribute("aria-valuenow")).toBe("0");
			}
		},
	);

	it("an answer that lands before its own echo still yields to another tab's later change", async () => {
		const [answer] = holdAnswers(1);
		const view = mixer({
			config: LIVE_CONFIG,
			isStreaming: true,
			mixActive: true,
		});
		await fireEvent.keyDown(gainThumb("usb-b"), { key: "ArrowLeft" });
		answer?.(applied("usb-b", { gain_db: -1 }));
		await setAudioMix.mock.results[0]?.value;
		await tick();

		await view.rerender({ config: withB({ gain_db: -1 }) });
		await view.rerender({ config: withB({ gain_db: 0 }) });
		expect(gainThumb("usb-b").getAttribute("aria-valuenow")).toBe("0");
	});

	it("a config broadcast that leaves an input as it was keeps the level the device applied", async () => {
		// Only the main input at its defaults: the device saves no echo for a live change.
		setAudioMix.mockResolvedValueOnce(applied("usb-a", { gain_db: -1 }));
		const view = mixer({
			config: { asrc: "usb-a" },
			isStreaming: true,
			mixActive: true,
		});
		await fireEvent.keyDown(gainThumb("usb-a"), { key: "ArrowLeft" });
		await setAudioMix.mock.results[0]?.value;
		await tick();
		await view.rerender({ config: { asrc: "usb-a", max_br: 6000 } });
		expect(gainThumb("usb-a").getAttribute("aria-valuenow")).toBe("-1");
	});

	it("while dragging the level is sent at most every 100 ms, and once more on release", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		setAudioMix.mockResolvedValue(applied("usb-b"));
		mixer({ config: LIVE_CONFIG, isStreaming: true, mixActive: true });

		// 72 px across -60..12 dB: one pixel per dB, clientX = gain + 60.
		const track = gainRoot("usb-b");
		track.getBoundingClientRect = () =>
			({
				left: 0,
				right: 72,
				top: 0,
				bottom: 10,
				width: 72,
				height: 10,
				x: 0,
				y: 0,
			}) as DOMRect;

		await fireEvent.pointerDown(track, { button: 0, clientX: 50 });
		expect(setAudioMix.mock.calls.map(([call]) => call)).toEqual([
			{ id: "usb-b", gain_db: -10 },
		]);

		await fireEvent.pointerMove(document, { clientX: 40 });
		await fireEvent.pointerMove(document, { clientX: 30 });
		vi.advanceTimersByTime(99);
		expect(setAudioMix).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(1);
		expect(setAudioMix).toHaveBeenCalledTimes(2);
		expect(setAudioMix).toHaveBeenLastCalledWith({ id: "usb-b", gain_db: -30 });

		await fireEvent.pointerMove(document, { clientX: 25 });
		await fireEvent.pointerUp(document);
		expect(setAudioMix).toHaveBeenCalledTimes(3);
		expect(setAudioMix).toHaveBeenLastCalledWith({ id: "usb-b", gain_db: -35 });

		// The release cancelled the pending send: nothing trails it.
		vi.advanceTimersByTime(500);
		expect(setAudioMix).toHaveBeenCalledTimes(3);
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("track chips and enable switches wait for the next start, with the next-start text", () => {
		mixer({ config: LIVE_CONFIG, isStreaming: true, mixActive: true });
		const note = screen.getByTestId("audio-mixer-next-start");
		expect(note.textContent).toContain(NEXT_START);
		for (const id of ["usb-a", "usb-b", "hdmi"]) {
			expectDisabled(enable(id));
		}
		for (const n of [1, 2, 3, 4]) {
			expectDisabled(chip("usb-a", n));
			expectDisabled(chip("usb-b", n));
			expect(chip("usb-b", n).getAttribute("aria-describedby")).toContain(
				note.id,
			);
		}
		expectEnabled(gainRoot("usb-b"));
		expectEnabled(mute("usb-b"));
		expectEnabled(delay("usb-b"));
	});

	it("each input in the mix shows its own level; a muted input reads silent", () => {
		feed.level = {
			inputs: [
				{
					input_id: "usb-a",
					channels: 2,
					rms_db: [-1e6, -1e6],
					peak_db: [-1e6, -1e6],
				},
				{
					input_id: "usb-b",
					channels: 2,
					rms_db: [-20, -22],
					peak_db: [-10, -12],
				},
			],
		};
		mixer({
			config: {
				asrc: "usb-a",
				audio_inputs: [
					input("usb-a", { mute: true }),
					input("usb-b", { tracks: [2] }),
				],
			},
			isStreaming: true,
			mixActive: true,
		});
		const meterA = within(strip("usb-a")).getByTestId("audio-level-meter");
		const meterB = within(strip("usb-b")).getByTestId("audio-level-meter");
		expect(meterB.dataset.silent).toBe("false");
		expect(meterB.dataset.channels).toBe("2");
		expect(meterA.dataset.silent).toBe("true");
		expect(meterA.dataset.unavailable).toBe("false");
		expect(mute("usb-a").getAttribute("aria-pressed")).toBe("true");
		// Today's meter belongs to the summary while live, not to a strip.
		expect(screen.queryByTestId("live-audio-meter")).toBeNull();
		// An input outside the running mix has no meter.
		expect(within(strip("hdmi")).queryByTestId("audio-level-meter")).toBeNull();
	});

	it("an input with no reading, or a dropped connection, reads unavailable instead of stale bars", () => {
		feed.level = {
			inputs: [
				{
					input_id: "usb-b",
					channels: 2,
					rms_db: [-20, -22],
					peak_db: [-10, -12],
				},
			],
		};
		feed.connected = false;
		mixer({ config: LIVE_CONFIG, isStreaming: true, mixActive: true });
		for (const id of ["usb-a", "usb-b"]) {
			expect(
				within(strip(id)).getByTestId("audio-level-meter").dataset.unavailable,
			).toBe("true");
		}
	});

	it.each([
		["audio_gain_range", "Gain must be between -60 and 12 dB."],
		[
			"audio_input_unknown",
			"This input isn't available any more. Reconnect it or turn it off.",
		],
		[
			"cerastream.audio.device_not_found",
			"The device refused this change, so nothing changed.",
		],
		[
			"cerastream.params.invalid",
			"The device refused this change, so nothing changed.",
		],
	])(
		"a refused live change with %s shows its copy beside the strip",
		async (token, copy) => {
			setAudioMix.mockResolvedValue({ success: false, error: token });
			mixer({ config: LIVE_CONFIG, isStreaming: true, mixActive: true });
			await fireEvent.click(mute("usb-b"));
			await waitFor(() => expect(errorOf("usb-b").textContent).toContain(copy));
			expect(errorOf("usb-b").textContent).not.toContain(token);
			// The refused mute is not shown as applied.
			expect(mute("usb-b").getAttribute("aria-pressed")).toBe("false");
		},
	);
});

describe("AudioMixer — live on a session started without the mix", () => {
	it("every strip control is disabled with the next-start text, and nothing is sent", async () => {
		mixer({
			config: { asrc: "usb-a", audio_inputs: [input("usb-a"), input("usb-b")] },
			isStreaming: true,
			mixActive: false,
		});
		expect(screen.getByTestId("audio-mixer-next-start").textContent).toContain(
			NEXT_START,
		);
		for (const id of ["usb-a", "usb-b"]) {
			expectDisabled(enable(id));
			expectDisabled(gainRoot(id));
			expectDisabled(mute(id));
			expectDisabled(delay(id));
			expectDisabled(screen.getByTestId(`audio-strip-gain-reset-${id}`));
			for (const n of [1, 2, 3, 4]) expectDisabled(chip(id, n));
		}
		expectDisabled(enable("hdmi"));
		await fireEvent.click(mute("usb-b"));
		expect(setAudioMix).not.toHaveBeenCalled();
		expect(setConfig).not.toHaveBeenCalled();
	});
});

describe("AudioMixer — every bound comes from the capability", () => {
	it.each([
		[{}, "-60", "12"],
		[{ gain_db_min: -30, gain_db_max: 6 }, "-30", "6"],
	])(
		"the level slider runs from the minimum to the maximum (%o)",
		(mix, min, max) => {
			mixer({ capabilities: caps(mix) });
			expect(gainThumb("usb-a").getAttribute("aria-valuemin")).toBe(min);
			expect(gainThumb("usb-a").getAttribute("aria-valuemax")).toBe(max);
		},
	);

	it("idle, the level reaches both ends of the range and no further", async () => {
		setAudioMix.mockResolvedValue(EDIT_OK);
		mixer();
		await fireEvent.keyDown(gainThumb("usb-a"), { key: "End" });
		await fireEvent.keyDown(gainThumb("usb-a"), { key: "Home" });
		expect(setAudioMix.mock.calls.map(([call]) => call)).toEqual([
			{ id: "usb-a", gain_db: 12 },
			{ id: "usb-a", gain_db: -60 },
		]);
	});

	it("live, the level reaches both ends of the range and no further", async () => {
		setAudioMix.mockResolvedValue({ success: true, applies_next_start: false });
		mixer({
			config: { asrc: "usb-a", audio_inputs: [input("usb-a"), input("usb-b")] },
			isStreaming: true,
			mixActive: true,
		});
		await fireEvent.keyDown(gainThumb("usb-b"), { key: "End" });
		await fireEvent.keyDown(gainThumb("usb-b"), { key: "Home" });
		expect(setAudioMix.mock.calls.map(([call]) => call)).toEqual([
			{ id: "usb-b", gain_db: 12 },
			{ id: "usb-b", gain_db: -60 },
		]);
	});

	it("the delay field declares 0 to the maximum in steps of 10", () => {
		mixer({ capabilities: caps({ delay_ms_max: 1500 }) });
		expect(delay("usb-a").getAttribute("min")).toBe("0");
		expect(delay("usb-a").getAttribute("max")).toBe("1500");
		expect(delay("usb-a").getAttribute("step")).toBe("10");
	});

	it.each([
		["2000", true],
		["2001", false],
		["0", true],
		["-1", false],
		["12.5", false],
	])("idle, a delay of %s ms is saved: %s", async (value, accepted) => {
		setAudioMix.mockResolvedValue(EDIT_OK);
		mixer({
			config: {
				asrc: "usb-a",
				audio_inputs: [input("usb-a", { delay_ms: 100 }), input("usb-b")],
			},
		});
		await fireEvent.change(delay("usb-a"), { target: { value } });
		if (accepted) {
			expect(setAudioMix.mock.calls).toEqual([
				[{ id: "usb-a", delay_ms: Number(value) }],
			]);
			expect(errorOf("usb-a").textContent).toBe("");
		} else {
			expect(setConfig).not.toHaveBeenCalled();
			expect(setAudioMix).not.toHaveBeenCalled();
			expect(errorOf("usb-a").textContent).toContain(
				"Delay must be a whole number from 0 to 2000 ms.",
			);
			// The field goes back to the value in effect.
			expect(delay("usb-a").value).toBe("100");
		}
	});

	it.each([
		["2000", true],
		["2001", false],
		["0", true],
		["-1", false],
	])("live, a delay of %s ms is sent: %s", async (value, accepted) => {
		setAudioMix.mockResolvedValue({ success: true, applies_next_start: false });
		mixer({
			config: {
				asrc: "usb-a",
				audio_inputs: [input("usb-a"), input("usb-b", { delay_ms: 100 })],
			},
			isStreaming: true,
			mixActive: true,
		});
		await fireEvent.change(delay("usb-b"), { target: { value } });
		if (accepted) {
			expect(setAudioMix).toHaveBeenCalledWith({
				id: "usb-b",
				delay_ms: Number(value),
			});
		} else {
			expect(setAudioMix).not.toHaveBeenCalled();
			expect(errorOf("usb-b").textContent).toContain(
				"Delay must be a whole number from 0 to 2000 ms.",
			);
		}
	});

	it.each([
		[4, false],
		[2, false],
		[4, true],
		[2, true],
	])(
		"there is one chip per track up to max_tracks=%i (live: %s)",
		(maxTracks, live) => {
			mixer({
				capabilities: caps({ max_tracks: maxTracks }),
				config: {
					asrc: "usb-a",
					audio_inputs: [input("usb-a"), input("usb-b")],
				},
				isStreaming: live,
				mixActive: live,
			});
			for (let n = 1; n <= maxTracks; n++) {
				expect(chip("usb-b", n).getAttribute("aria-label")).toContain(
					`Track ${n}`,
				);
			}
			expect(
				screen.queryByTestId(`audio-strip-track-usb-b-${maxTracks + 1}`),
			).toBeNull();
			expect(screen.queryByTestId("audio-strip-track-usb-b-0")).toBeNull();
		},
	);

	it("at max_inputs enabled strips, another input cannot be turned on and says why", async () => {
		mixer({
			capabilities: caps({ max_inputs: 2 }),
			config: { asrc: "usb-a", audio_inputs: [input("usb-a"), input("usb-b")] },
		});
		expectDisabled(enable("hdmi"));
		expect(reasonOf("hdmi").textContent).toContain(
			"The mix is full. Turn another input off first.",
		);
		await fireEvent.click(enable("hdmi"));
		expect(setConfig).not.toHaveBeenCalled();
		expect(setAudioMix).not.toHaveBeenCalled();
		// Turning one off is still allowed.
		expectEnabled(enable("usb-b"));
	});

	it("one below max_inputs, another input can still be turned on", async () => {
		setAudioMix.mockResolvedValue(EDIT_OK);
		mixer({
			capabilities: caps({ max_inputs: 3 }),
			config: { asrc: "usb-a", audio_inputs: [input("usb-a"), input("usb-b")] },
		});
		expectEnabled(enable("hdmi"));
		await fireEvent.click(enable("hdmi"));
		expect(setAudioMix.mock.calls).toEqual([[{ id: "hdmi", include: true }]]);
	});

	it.each(["missing", "unavailable"])(
		"a saved input whose strip is %s still counts toward max_inputs",
		async (visibility) => {
			setAudioMix.mockResolvedValue(EDIT_OK);
			mixer({
				capabilities: caps({ max_inputs: 2 }),
				config: {
					asrc: "usb-a",
					audio_inputs: [input("usb-a"), input("usb-b")],
				},
				status: {
					audio_sources: AUDIO_SOURCES.filter(
						(source) => source.id !== "usb-b" || visibility !== "missing",
					).map((source) =>
						source.id === "usb-b"
							? { ...source, unavailable_reason: "engine_update_required" }
							: source,
					),
				},
			});
			await fireEvent.click(enable("hdmi"));
			expect(setAudioMix).not.toHaveBeenCalled();
			expectDisabled(enable("hdmi"));
			expect(reasonOf("hdmi").textContent).toContain(
				"The mix is full. Turn another input off first.",
			);
		},
	);

	it("live, the switches stay disabled even below max_inputs", () => {
		mixer({
			capabilities: caps({ max_inputs: 4 }),
			config: { asrc: "usb-a", audio_inputs: [input("usb-a"), input("usb-b")] },
			isStreaming: true,
			mixActive: true,
		});
		expectDisabled(enable("hdmi"));
	});
});

describe("AudioMixer — accessible names", () => {
	it("every switch, slider, button, field and chip carries a name that includes its input", () => {
		mixer({
			config: { asrc: "usb-a", audio_inputs: [input("usb-a"), input("usb-b")] },
		});
		expect(enable("usb-b").getAttribute("aria-label")).toBe(
			"Include Elgato Wave:3 in the mix",
		);
		expect(gainThumb("usb-b").getAttribute("aria-label")).toBe(
			"Gain for Elgato Wave:3",
		);
		expect(mute("usb-b").getAttribute("aria-label")).toBe("Mute Elgato Wave:3");
		expect(
			screen
				.getByTestId("audio-strip-gain-reset-usb-b")
				.getAttribute("aria-label"),
		).toBe("Reset gain for Elgato Wave:3 to 0 dB");
		expect(
			screen.getByLabelText("Delay for Elgato Wave:3 in milliseconds"),
		).toBe(delay("usb-b"));
		expect(chip("usb-b", 2).getAttribute("aria-label")).toBe("Track 2");
		expect(
			screen.getByRole("group", { name: "Tracks for Elgato Wave:3" }),
		).toBeTruthy();
	});
});

describe("AudioMixer — a new main input", () => {
	const SAVED = [input("usb-a"), input("usb-b", { tracks: [2] })];
	const withMain = (asrc: string, audio_inputs: Input[] = SAVED) =>
		({ asrc, pipeline: "hdmi", audio_inputs }) as unknown as ConfigMessage;

	it("a main input outside the saved mix shows in it on Track 1 and the old one stays on, saving nothing on load or on change", async () => {
		const view = mixer({ config: withMain("hdmi") });
		await tick();
		expect(enable("hdmi").getAttribute("aria-checked")).toBe("true");
		expectDisabled(enable("hdmi"));
		expect(chip("hdmi", 1).getAttribute("aria-pressed")).toBe("true");
		expect(enable("usb-a").getAttribute("aria-checked")).toBe("true");
		expectEnabled(enable("usb-a"));
		expect(enable("usb-b").getAttribute("aria-checked")).toBe("true");

		await view.rerender({ config: withMain("usb-a") });
		await view.rerender({ config: withMain("hdmi") });
		await tick();
		expect(setConfig).not.toHaveBeenCalled();
		expect(setAudioMix).not.toHaveBeenCalled();
	});

	it("after a load whose saved mix lacks the main input, an edit sends only that input's change", async () => {
		setAudioMix.mockResolvedValue(EDIT_OK);
		mixer({ config: withMain("hdmi") });
		await fireEvent.click(mute("usb-b"));
		await waitFor(() => expect(setAudioMix).toHaveBeenCalled());
		expect(setAudioMix.mock.calls).toEqual([[{ id: "usb-b", mute: true }]]);
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("Auto resolved to an input outside the saved mix shows it on as the main input, saving nothing", async () => {
		mixer({ config: withMain("Auto"), status: { resolved_asrc: "hdmi" } });
		await tick();
		expect(enable("hdmi").getAttribute("aria-checked")).toBe("true");
		expectDisabled(enable("hdmi"));
		expect(enable("usb-a").getAttribute("aria-checked")).toBe("true");
		expect(setConfig).not.toHaveBeenCalled();
		expect(setAudioMix).not.toHaveBeenCalled();
	});

	it("a main input that was already in the saved mix needs no save, and the old main input stays an ordinary input", async () => {
		const view = mixer({ config: withMain("usb-a") });
		await view.rerender({ config: withMain("usb-b") });
		await tick();
		expect(setConfig).not.toHaveBeenCalled();
		expect(setAudioMix).not.toHaveBeenCalled();
		expectDisabled(enable("usb-b"));
		expect(enable("usb-a").getAttribute("aria-checked")).toBe("true");
		expectEnabled(enable("usb-a"));
		expect(chip("usb-b", 2).getAttribute("aria-pressed")).toBe("true");
		expect(chip("usb-a", 1).getAttribute("aria-pressed")).toBe("true");
	});

	it("in a full mix the new main input takes the old one's place and its tracks, so no track is left empty", async () => {
		const full = [
			input("usb-a", { tracks: [1, 3] }),
			input("usb-b", { tracks: [2] }),
		];
		const view = mixer({
			capabilities: caps({ max_inputs: 2 }),
			config: withMain("usb-a", full),
		});
		await view.rerender({ config: withMain("hdmi", full) });
		await tick();
		expect(enable("hdmi").getAttribute("aria-checked")).toBe("true");
		expect(chip("hdmi", 1).getAttribute("aria-pressed")).toBe("true");
		expect(chip("hdmi", 3).getAttribute("aria-pressed")).toBe("true");
		expect(enable("usb-a").getAttribute("aria-checked")).toBe("false");
		expect(chip("usb-b", 2).getAttribute("aria-pressed")).toBe("true");
		expect(setConfig).not.toHaveBeenCalled();
		expect(setAudioMix).not.toHaveBeenCalled();
	});

	it("live, a main input change saves nothing: membership waits for the next start", async () => {
		const view = mixer({
			isStreaming: true,
			mixActive: true,
			config: withMain("usb-a"),
		});
		await view.rerender({ config: withMain("hdmi") });
		await tick();
		expect(setConfig).not.toHaveBeenCalled();
		expect(setAudioMix).not.toHaveBeenCalled();
	});
});
