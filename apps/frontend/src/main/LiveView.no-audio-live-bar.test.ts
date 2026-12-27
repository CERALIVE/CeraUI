// @vitest-environment jsdom
/**
 * Audio across launch, sign-in and Stop. Device frames go through the real
 * serializer and subscription handler into the picker, cockpit and dialog.
 */
import type { AudioSource, StatusResponse } from "@ceraui/rpc/schemas";
import {
	setAudioMixInputSchema,
	statusUpdateSchema,
} from "@ceraui/rpc/schemas";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import { toast } from "svelte-sonner";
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
	button,
	endLiveStream,
	installJsdomShims,
} from "../tests/fixtures/real-cockpit-harness";

const noop = vi.hoisted(
	() => async () =>
		({ default: (await import("../tests/fixtures/Noop.svelte")).default }) as {
			default: unknown;
		},
);
vi.mock("$lib/config", () => ({
	navElements: { network: { label: "Network" } },
}));
type Reply = { success: boolean; error?: string };
const { setConfig, setAudioMix, start, stop } = vi.hoisted(() => ({
	setConfig: vi.fn<() => Promise<Reply>>(),
	setAudioMix: vi.fn(),
	start: vi.fn<(input: unknown) => Promise<Reply>>(),
	stop: vi.fn(async () => ({ success: true, result: "stopped" })),
}));
const connections = vi.hoisted(() => new Set<(state: string) => void>());
vi.mock("$lib/rpc/client", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	rpc: { streaming: { start, stop, setConfig, setAudioMix } },
	rpcClient: {
		onMessage: vi.fn(),
		onConnectionChange: (receive: (state: string) => void) => {
			connections.add(receive);
			receive("connected");
			return () => connections.delete(receive);
		},
		connect: vi.fn(),
	},
}));
vi.mock("$lib/components/preview/PreviewCanvas.svelte", noop);
vi.mock("$lib/components/custom/ComingSoon.svelte", noop);
vi.mock("$main/live/CapabilityTierBanner.svelte", noop);
vi.mock("$main/dialogs/ServerDialog.svelte", noop);
vi.mock("$main/dialogs/EncoderDialog.svelte", noop);

import { destroyDirtyRegistry } from "$lib/rpc/dirty-registry.svelte";
import { destroyStreamingOptimism } from "$lib/rpc/streaming-optimism.svelte";
import {
	getConfig,
	getStatus,
	ingestPulledStatus,
	initSubscriptions,
	resetState,
} from "$lib/rpc/subscriptions.svelte";
import { ingest } from "../tests/harness/device-loop";
import LiveView from "./LiveView.svelte";

beforeAll(() => {
	installJsdomShims(vi.fn());
});
beforeEach(() => {
	resetState();
	setConfig.mockReset().mockResolvedValue({ success: true });
	setAudioMix.mockReset();
	start.mockReset().mockResolvedValue({ success: true });
	stop.mockClear();
});
afterEach(() => {
	// Resetting a mounted live view would open another post-Stop disclosure.
	cleanup();
	resetState();
	destroyDirtyRegistry();
	destroyStreamingOptimism();
});

const deliver = (type: string, payload: unknown) => {
	ingest(type, payload);
	flushSync();
};
const audioLine = (container: HTMLElement) =>
	container
		.querySelector('[data-testid="live-cockpit"] [data-live-value="audio"]')
		?.textContent?.trim();

// Stop opens the phone disclosure. Its queued toggle must reach this cockpit
// before Done or test teardown removes it, even on an immediate restart.
function summaryToggle(container: HTMLElement) {
	const details = container.querySelector("details[data-live-details]");
	if (!details) throw new Error("Missing live details");
	return new Promise<void>((resolve) => {
		details.addEventListener("toggle", () => resolve(), { once: true });
	});
}

const running = {
	is_streaming: true,
	stream_lifecycle: "streaming",
	audio_off_active: false,
	audio_mix_active: false,
} satisfies StatusResponse;
const unmatched = {
	resolved_asrc: null,
	resolved_asrc_reason: "no-same-device-audio",
};

it("keeps unmatched Auto live across a later save and late mic, then shows the next manual launch", async () => {
	deliver("config", { pipeline: "hdmi", max_br: 6000, asrc: "Other" });
	deliver("status", { ...running, ...unmatched, asrcs: ["No audio"] });
	const { container, queryByTestId } = render(LiveView);
	expect(audioLine(container)).toBe("Auto \u2014 currently: No audio");
	expect(queryByTestId("active-audio-lost-banner")).toBeNull();

	deliver("status", { asrcs: ["Pocket", "Other", "No audio"] });
	deliver("config", { asrc: "No audio" });
	expect(audioLine(container)).toBe("Auto \u2014 currently: No audio");
	deliver("status", { pending_audio_follow_asrc: "Pocket" });
	expect(queryByTestId("audio-follow-pending")?.textContent).toContain(
		"Pocket",
	);
	expect(audioLine(container)).toBe("Auto \u2014 currently: No audio");

	const toggled = summaryToggle(container);
	deliver("status", { is_streaming: false, stream_lifecycle: "idle" });
	deliver("config", { asrc: "Other" });
	deliver("status", {
		resolved_asrc: null,
		resolved_asrc_reason: null,
		pending_audio_follow_asrc: null,
	});
	deliver("status", running);
	expect(audioLine(container)).toBe("Other");
	expect(queryByTestId("audio-follow-pending")).toBeNull();
	expect(setConfig).not.toHaveBeenCalled();
	await toggled;
});

function deliverSelectableSource() {
	deliver("sources", {
		hardware: "rk3588",
		sources: [
			{
				id: "hdmi",
				pipelineId: "hdmi",
				origin: "coarse",
				labelKey: "settings.sources.hdmi",
				supportsAudio: true,
				audioKind: "selectable",
				modes: [],
				available: true,
			},
		],
	});
}

const mixCapabilities = {
	encoder: {},
	audio_mix: {
		max_inputs: 4,
		max_tracks: 4,
		gain_db_min: -60,
		gain_db_max: 12,
		delay_ms_max: 2000,
	},
};

describe("live single microphone", () => {
	beforeAll(initSubscriptions);
	const row = {
		id: "Pocket",
		kind: "device",
		product_name: "Camera Mic",
		transport: "usb",
		stable_id: "usb:camera",
	} satisfies AudioSource;
	const other = { id: "Other", kind: "device", stable_id: "usb:other" };
	const listed = {
		asrcs: ["Pocket", "Other", "No audio"],
		audio_sources: [row, other],
	};
	const absent = { asrcs: ["Other", "No audio"], audio_sources: [other] };
	const proof = { source: row, inputs: null };
	const loss = () => screen.queryByTestId("active-audio-lost-banner");

	function mountListed() {
		deliver("config", { pipeline: "hdmi", max_br: 6000, asrc: "Pocket" });
		deliver("capabilities", mixCapabilities);
		deliver("status", {
			...running,
			resolved_asrc: null,
			resolved_asrc_reason: null,
			stop_authority: true,
			...listed,
		});
		return render(LiveView).container;
	}

	function expectLockedMain() {
		const strip = within(screen.getByTestId("audio-strip-Pocket"));
		const control = (name: string) =>
			strip.queryByTestId(`audio-strip-${name}`);
		const controls = [
			"enable-Pocket",
			"gain-Pocket",
			"gain-reset-Pocket",
			"mute-Pocket",
			"delay-Pocket",
			...[1, 2, 3, 4].map((n) => `track-Pocket-${n}`),
		];
		expect
			.soft({
				checked: control("enable-Pocket")?.getAttribute("aria-checked"),
				main: control("reason-Pocket")?.textContent?.trim(),
				missing: controls.filter((name) => !control(name)),
				editable: controls.filter((name) =>
					control(name)?.matches(":not([disabled], [data-disabled])"),
				),
			})
			.toEqual({
				checked: "true",
				main: "Main input · always in the mix",
				missing: [],
				editable: [],
			});
		expect(screen.getByTestId("audio-mixer-next-start").textContent).toContain(
			"Applies on next start",
		);
	}

	it("keeps the manual and Auto main controls locked across roster and preference changes", async () => {
		const container = mountListed();
		expectLockedMain();
		expect(loss()).toBeNull();
		deliver("status", absent);
		expect(loss()?.getAttribute("role")).toBe("alert");
		deliver("status", { ...listed, active_audio: proof });
		expect(audioLine(container)).toBe("Camera Mic · USB");
		expectLockedMain();
		expect(loss()).toBeNull();
		deliver("status", absent);
		expect.soft(loss()?.getAttribute("role")).toBe("alert");
		expect(audioLine(container)).toBe("Camera Mic · USB");
		deliver("status", {
			...listed,
			resolved_asrc: "Pocket",
			resolved_asrc_reason: "usb-same-device",
		});
		expectLockedMain();
		expect(loss()).toBeNull();
		deliver("config", { asrc: "Other" });
		deliver("status", { asrcs: ["Pocket", "No audio"], audio_sources: [row] });
		expect(audioLine(container)).toBe(
			"Auto \u2014 currently: Camera Mic · USB",
		);
		expectLockedMain();
		expect(loss()).toBeNull();
		deliver("status", absent);
		expect.soft(loss()?.getAttribute("role")).toBe("alert");
		deliver("status", listed);
		expect(loss()).toBeNull();
		await fireEvent.click(screen.getByTestId("audio-strip-mute-Pocket"));
		expect(setAudioMix).not.toHaveBeenCalled();
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("tracks the launched mic, not a later pick or a replacement using its key", async () => {
		const container = mountListed();
		deliverSelectableSource();
		deliver("status", { active_audio: proof });
		deliver("config", {
			asrc: "Other",
			audio_inputs: [
				{ id: "Other", tracks: [2], gain_db: -6, mute: true, delay_ms: 150 },
			],
		});
		deliver("status", { asrcs: ["Pocket", "No audio"], audio_sources: [row] });
		expect(loss()).toBeNull();
		expectLockedMain();
		deliver("status", absent);
		expect.soft(loss()?.getAttribute("role")).toBe("alert");
		deliver("status", {
			...listed,
			audio_sources: [
				{ ...row, product_name: "Desk Mic", stable_id: "usb:desk" },
				other,
			],
		});
		expect.soft(loss()?.getAttribute("role")).toBe("alert");
		expect(audioLine(container)).toBe("Camera Mic · USB");
		expect(
			container.querySelector('[data-audio-strip][data-enabled="true"]'),
		).toBeNull();
		expect(screen.getByTestId("audio-strip-Pocket").textContent).toContain(
			"Desk Mic",
		);
		await fireEvent.click(button(container, "Audio Settings"));
		const active = await screen.findByTestId("audio-source-active");
		expect(active.textContent).toContain("Camera Mic · USB");
		deliver("status", { asrcs: [], audio_sources: [] });
		expect(loss()).toBeNull();
		deliver("status", listed);
		expect(loss()).toBeNull();
		expectLockedMain();
		expect(screen.queryByTestId("audio-strip-mute-Other")).toBeNull();
		deliver("status", absent);
		expect.soft(loss()?.getAttribute("role")).toBe("alert");
		deliver("status", { active_audio: null });
		expect(loss()).toBeNull();
		expect(active.textContent).toContain("Current audio source unconfirmed");
		deliver("status", {
			...listed,
			active_audio: proof,
			audio_off_active: true,
		});
		expect(screen.queryByTestId("audio-strip-mute-Pocket")).toBeNull();
		deliver("status", absent);
		expect(loss()).toBeNull();
		deliver("status", {
			...unmatched,
			audio_off_active: false,
			active_audio: { source: null, inputs: null },
		});
		expect(loss()).toBeNull();
		expect(setAudioMix).not.toHaveBeenCalled();
		expect(setConfig).not.toHaveBeenCalled();
	});
});

describe("audio preferences across Start and Stop", () => {
	beforeAll(initSubscriptions);
	const manual = {
		...running,
		resolved_asrc: null,
		resolved_asrc_reason: null,
		resolved_asrc_candidates: null,
		pending_audio_follow_asrc: null,
		stop_authority: true,
	} as const;
	const newer = { asrc: "Other", delay: 150 };

	function mountIdle() {
		deliver("config", {
			asrc: "Initial",
			delay: 60,
			acodec: "aac",
			pipeline: "hdmi",
			source: "camera",
			relay_server: "fra",
			max_br: 6000,
		});
		deliver("sources", {
			hardware: "rk3588",
			sources: [
				{
					id: "camera",
					pipelineId: "hdmi",
					origin: "capture",
					kind: "hdmi",
					displayName: "Camera",
					devicePath: "/dev/video1",
					modes: [],
					supportsAudio: true,
					supportsResolutionOverride: false,
					supportsFramerateOverride: false,
					audioKind: "selectable",
					available: true,
				},
			],
		});
		deliver("capabilities", { encoder: {} });
		deliver("netif", { eth0: { tp: 0, ip: "192.0.2.2", enabled: true } });
		deliver("status", {
			is_streaming: false,
			stream_lifecycle: "idle",
			asrcs: ["Initial", "Pocket", "Other"],
			audio_sources: [
				{ kind: "device", id: "Initial" },
				{ kind: "device", id: "Pocket", detail: "Camera input" },
				{ kind: "device", id: "Other", detail: "Desk input", transport: "usb" },
			],
		});
		return render(LiveView).container;
	}

	async function pick(asrc: string) {
		await fireEvent.keyDown(screen.getByTestId("audio-source-select"), {
			key: "ArrowDown",
		});
		const option =
			asrc === "Auto"
				? await screen.findByTestId("audio-source-auto-option")
				: await screen.findByRole("option", { name: (name) => name === asrc });
		await fireEvent.pointerUp(option);
		await fireEvent.click(option);
		expect(setConfig).toHaveBeenLastCalledWith({ asrc, audio_pick: true });
	}

	async function stopAndReturn(container: HTMLElement) {
		await endLiveStream(container);
		expect(stop).toHaveBeenCalledTimes(1);
		const opened = summaryToggle(container);
		deliver("status", { is_streaming: false, stream_lifecycle: "idle" });
		await opened;
		await fireEvent.click(screen.getByTestId("summary-done"));
	}

	async function nextStart(container: HTMLElement) {
		const picker = container
			.querySelector("#sourceAudioSelectLabel > span")
			?.textContent?.trim();
		const before = start.mock.calls.length;
		await fireEvent.click(button(container, "Start Stream"));
		await waitFor(() => expect(start).toHaveBeenCalledTimes(before + 1));
		const input = JSON.parse(JSON.stringify(start.mock.calls[before]?.[0]));
		deliver("status", manual);
		return { picker, asrc: input.asrc, delay: input.delay };
	}

	// The public launch projection omits diagnostic details. Keep a separate
	// richer row to exercise the optional metadata path as well.
	function launchedMic(id: string, label: string): AudioSource {
		return {
			id,
			kind: "device",
			label,
			product_name: label,
			transport: "usb",
			stable_id: `usb:2ca3:0023:${label.replaceAll(" ", "")}`,
		};
	}
	const pocket = launchedMic("Pocket", "Camera Mic");
	const cameraMic = { ...pocket, detail: "Camera capture" };
	const deskMic = {
		...launchedMic("Pocket", "Desk Mic"),
		detail: "Desk capture",
	};
	const confirmed = {
		source: cameraMic,
		inputs: null,
	} satisfies StatusResponse["active_audio"];

	it("keeps a queued Remove and its refusal off the new mic using the same key", async () => {
		mountIdle();
		deliver("capabilities", mixCapabilities);
		const main = {
			id: "Other",
			tracks: [1],
			gain_db: 0,
			mute: false,
			delay_ms: 0,
		};
		const old = { ...main, id: "Pocket", tracks: [2] };
		const other = launchedMic("Other", "Main");
		deliver("config", { asrc: "Other", audio_inputs: [old] });
		deliver("status", { audio_sources: [other, cameraMic] });
		const missing = {
			id: "Pocket",
			label: "Camera Mic",
			reason: "unplugged",
			removal_revision: "camera_1",
		};
		const loss = statusUpdateSchema.parse({
			audio_sources: [other],
			audio_mix_excluded: [missing],
		});
		deliver("status", loss);

		// Freeze A's bytes before B's save, but deliver them only afterwards.
		const queue: string[] = [];
		const reply = Promise.withResolvers<Reply>();
		setAudioMix.mockImplementationOnce((input) => {
			queue.push(JSON.stringify(input));
			return reply.promise;
		});
		const remove = screen.getByRole("button", { name: "Remove Camera Mic" });
		await fireEvent.click(remove);
		deliver("config", { max_br: 5100 });
		deliver("status", loss);
		expect(remove.hasAttribute("disabled")).toBe(true);
		remove.click();
		expect(queue).toHaveLength(1);

		deliver("status", {
			audio_sources: [other, deskMic],
			audio_mix_excluded: [],
		});
		const choice = [main, { ...old, gain_db: -11 }];
		deliver("config", { audio_inputs: choice });
		expect(getConfig()?.audio_inputs).toEqual(choice);
		const desk = within(screen.getByTestId("audio-strip-Pocket"));
		expect(desk.getByText("Desk Mic · USB")).toBeDefined();
		const toggle = desk.getByRole("switch");
		expect.soft(toggle.getAttribute("aria-checked")).toBe("true");
		expect.soft(desk.queryByText("-11 dB")).not.toBeNull();
		const sent = JSON.parse(queue.shift() ?? "null");
		expect.soft(sent).toStrictEqual({
			id: "Pocket",
			include: false,
			removal_revision: "camera_1",
		});
		expect(setAudioMixInputSchema.parse(sent)).toStrictEqual(sent);
		reply.resolve({ success: false, error: "audio_input_stale" });
		await reply.promise;
		await tick();
		expect(desk.getByRole("alert").textContent?.trim()).toBe("");
		expect(toggle.getAttribute("aria-checked")).toBe("true");
		expect(setAudioMix).toHaveBeenCalledTimes(1);

		setAudioMix.mockResolvedValueOnce({
			success: true,
			applies_next_start: true,
		});
		await fireEvent.click(toggle);
		expect(setAudioMix).toHaveBeenCalledTimes(2);
		expect(setAudioMix).toHaveBeenLastCalledWith({
			id: "Pocket",
			include: false,
		});
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("does not infer a microphone or silence from null launch members", () => {
		const container = mountIdle();
		const active_audio = { source: null, inputs: null };
		deliver("status", { ...manual, active_audio });
		expect(audioLine(container)).toBe("Current audio source unconfirmed");
		deliver("status", unmatched);
		expect(audioLine(container)).toBe("Auto \u2014 currently: No audio");
		deliver("status", { ...manual, audio_off_active: true, active_audio });
		expect(audioLine(container)).toBe("No audio");
		deliver("status", { active_audio: null });
		expect(audioLine(container)).toBe("No audio");
		deliver("status", {
			...manual,
			active_audio: { ...confirmed, inputs: [] },
			audio_mix_active: true,
		});
		expect(audioLine(container)).toBe(
			"This stream is mixing inputs. Stop it to change the main input.",
		);
	});

	it("labels legacy saved audio as a preference rather than a confirmed manual route", async () => {
		const container = mountIdle();
		deliver("config", newer);
		deliver("status", manual);
		expect(audioLine(container)).toBe("Other");
		expect(screen.getByTestId("live-summary-strip").textContent).toContain(
			"Applies on next start",
		);
		await fireEvent.click(button(container, "Audio Settings"));
		const active = await screen.findByTestId("audio-source-active");
		expect(active.parentElement?.textContent).toContain(
			"Applies on next start",
		);
		expect(active.getAttribute("title")).toBeNull();
		expect(screen.queryByTestId("audio-device-external")).toBeNull();
	});

	it.each([
		["manual", "Camera Mic · USB"],
		["Auto", "Auto \u2014 currently: Camera Mic · USB"],
	])("keeps public %s sign-in metadata separate", async (mode, label) => {
		const container = mountIdle();
		deliver("status", {
			is_streaming: true,
			stream_lifecycle: "streaming",
			stop_authority: true,
			audio_off_active: false,
		});
		expect(getStatus()?.active_audio).toBeUndefined();
		deliver("config", newer);
		const active_audio = { source: pocket, inputs: null };
		deliver("status", {
			...manual,
			...(mode === "Auto" && {
				resolved_asrc: "Pocket",
				resolved_asrc_reason: "usb-same-device",
			}),
			audio_sources: [deskMic],
			active_audio,
		});
		expect(getStatus()?.active_audio).toStrictEqual(active_audio);
		await fireEvent.click(button(container, "Audio Settings"));
		const active = await screen.findByTestId("audio-source-active");
		expect(audioLine(container)).toBe(label);
		expect(active.getAttribute("title")).toBeNull();
		expect(active.textContent).toContain("Camera Mic · USB");
		expect(active.querySelector(".text-sm")?.textContent?.trim()).toBe(label);
		expect(screen.getByTestId("audio-device-external").textContent).toContain(
			"External",
		);
		deliver("status", { ...manual, active_audio: null });
		expect(audioLine(container)).toBe("Current audio source unconfirmed");
		expect(active.textContent?.trim()).toBe("Current audio source unconfirmed");
		expect(screen.queryByTestId("audio-device-external")).toBeNull();
		expect(start).not.toHaveBeenCalled();
	});

	it.each([false, true])("hydrates Third (full: %s)", async (full) => {
		const container = mountIdle();
		deliver("capabilities", mixCapabilities);
		const leg = (id: string, track: number) => ({
			id,
			tracks: [track],
			gain_db: 0,
			mute: false,
			delay_ms: 0,
		});
		const saved = [leg("Primary", 1), leg("Second", 2)];
		if (full) saved.push(leg("Fourth", 3), leg("Fifth", 4));
		deliver("config", { asrc: "Auto", audio_inputs: saved });
		const admitted = [leg("Third", 1), ...saved.slice(full ? 1 : 0)];
		const active = {
			source: launchedMic("Third", "Third Mic"),
			inputs: admitted.map((input) => ({
				...input,
				source: launchedMic(input.id, `${input.id} Mic`),
			})),
		} satisfies StatusResponse["active_audio"];
		const sample = {
			...manual,
			resolved_asrc: "Third",
			resolved_asrc_reason: "usb-same-device",
			audio_mix_active: true,
			active_audio: active,
		} satisfies StatusResponse;
		deliver("status", sample);
		deliver("config", { asrc: "Second" });
		expect(audioLine(container)).toBe(
			"This stream is mixing inputs. Stop it to change the main input.",
		);
		const enabled = () =>
			Array.from(
				container.querySelectorAll('[data-audio-strip][data-enabled="true"]'),
				(row) => row.getAttribute("data-audio-strip"),
			);
		const ids = full
			? ["Third", "Second", "Fourth", "Fifth"]
			: ["Third", "Primary", "Second"];
		expect(enabled()).toEqual(ids);
		const third = within(screen.getByTestId("audio-strip-Third"));
		expect(third.getByText("Third Mic · USB")).toBeDefined();
		const mute = third.getByTestId("audio-strip-mute-Third");
		setAudioMix.mockResolvedValueOnce({
			success: true,
			applies_next_start: false,
			applied: { id: "Third", gain_db: 0, mute: true, delay_ms: 0 },
		});
		await fireEvent.click(mute);
		expect(setAudioMix).toHaveBeenCalledExactlyOnceWith({
			id: "Third",
			mute: true,
		});
		const adjusted = {
			...active,
			inputs: active.inputs.map((input) =>
				input.id === "Third"
					? { ...input, mute: true, gain_db: -5, delay_ms: 123 }
					: input,
			),
		};
		deliver("status", { active_audio: adjusted });
		const checkValues = () => {
			expect(getStatus()?.active_audio).toStrictEqual(adjusted);
			expect(enabled()).toEqual(ids);
			expect(mute.getAttribute("aria-pressed")).toBe("true");
			expect(third.getByRole("slider").getAttribute("aria-valuenow")).toBe(
				"-5",
			);
			expect(third.getByRole<HTMLInputElement>("spinbutton").value).toBe("123");
		};
		checkValues();
		ingestPulledStatus({ ...sample, active_audio: adjusted });
		flushSync();
		checkValues();
		expect(getConfig()).toMatchObject({ asrc: "Second", audio_inputs: saved });
		expect(setConfig).not.toHaveBeenCalled();
		deliver("status", { active_audio: null });
		expect(enabled()).toEqual([]);
		expect(screen.queryByTestId("audio-strip-mute-Third")).toBeNull();
	});

	it("keeps a mix with no primary distinct from silent Auto and adoption", () => {
		const container = mountIdle();
		const other = {
			id: "Other",
			kind: "device",
			label: "Other",
			stable_id: "card:Other",
		} satisfies AudioSource;
		const active_audio = {
			source: null,
			inputs: [
				{
					id: "Other",
					gain_db: -2,
					mute: false,
					delay_ms: 0,
					tracks: [1],
					source: other,
				},
			],
		} satisfies StatusResponse["active_audio"];
		deliver("status", { ...manual, active_audio: null });
		expect(audioLine(container)).toBe("Current audio source unconfirmed");
		deliver("status", { ...manual, audio_mix_active: true, active_audio });
		expect(getStatus()?.active_audio).toStrictEqual(active_audio);
		expect(audioLine(container)).toBe(
			"This stream is mixing inputs. Stop it to change the main input.",
		);
		deliver("status", { ...manual, active_audio: null });
		expect(audioLine(container)).toBe("Current audio source unconfirmed");
		deliver("status", {
			...manual,
			active_audio: { source: other, inputs: null },
		});
		expect(audioLine(container)).toBe("Other");
	});

	it.each([
		["manual", "Camera Mic · USB"],
		["Auto", "Auto \u2014 currently: Camera Mic · USB"],
	])("hydrates %s after key reuse", async (mode, label) => {
		deliver("config", { ...newer, pipeline: "hdmi", max_br: 6000 });
		deliverSelectableSource();
		deliver("status", { is_streaming: true });
		ingestPulledStatus({
			...manual,
			...(mode === "Auto" && {
				resolved_asrc: "Pocket",
				resolved_asrc_reason: "usb-same-device",
			}),
			audio_sources: [deskMic],
			active_audio: confirmed,
		});
		const { container } = render(LiveView);
		await fireEvent.click(button(container, "Audio Settings"));
		const active = await screen.findByTestId("audio-source-active");
		const current = () => ({
			line: audioLine(container),
			dialog: active.querySelector(".text-sm")?.textContent?.trim(),
			detail: active.getAttribute("title"),
			external: screen.queryByTestId("audio-device-external") !== null,
		});
		const expected = {
			line: label,
			dialog: label,
			detail: "Camera capture",
			external: true,
		};
		expect.soft(current()).toEqual(expected);
		deliver("status", { audio_sources: [], asrcs: ["Other"] });
		deliver("config", { asrc: "No audio" });
		expect.soft(current()).toEqual(expected);
		deliver("status", { active_audio: null });
		expect(current()).toEqual({
			line: "Current audio source unconfirmed",
			dialog: "Current audio source unconfirmed",
			detail: null,
			external: false,
		});
		expect(start).not.toHaveBeenCalled();
		expect(setConfig).not.toHaveBeenCalled();
	});

	it("retains launch proof on partial updates only, never across replacement or link loss", () => {
		const sample = { ...manual, active_audio: confirmed };
		deliver("status", sample);
		deliver("status", {
			is_streaming: true,
			active_encode: null,
			audio_mix_active: false,
			audio_off_active: false,
		});
		expect(getStatus()?.active_audio).toEqual(confirmed);
		ingestPulledStatus(manual);
		expect.soft(getStatus()?.active_audio).toBeUndefined();
		deliver("status", sample);
		deliver("status", { stream_lifecycle: "starting" });
		expect.soft(getStatus()?.active_audio).toBeUndefined();
		deliver("status", sample);
		deliver("status", { is_streaming: false });
		deliver("status", manual);
		expect.soft(getStatus()?.active_audio).toBeUndefined();
		deliver("status", sample);
		for (const receive of connections) receive("disconnected");
		for (const receive of connections) receive("connected");
		deliver("status", { is_streaming: true });
		expect(getStatus()?.active_audio).toBeUndefined();
	});

	it("keeps the proven manual route until Stop and sends the new preference only on the next Start", async () => {
		const container = mountIdle();
		await pick("Pocket");
		deliver("config", { asrc: "Pocket" });
		await fireEvent.click(button(container, "Start Stream"));
		expect(start.mock.calls[0]?.[0]).toMatchObject({
			asrc: "Pocket",
			delay: 60,
		});
		deliver("config", newer);
		deliver("status", { ...manual, active_audio: confirmed });
		expect.soft(audioLine(container)).toBe("Camera Mic · USB");
		await fireEvent.click(button(container, "Audio Settings"));
		const active = await screen.findByTestId("audio-source-active");
		expect.soft(active.getAttribute("title")).toBe("Camera capture");
		deliver("status", {
			audio_sources: [deskMic, { id: "Other", kind: "device" }],
		});
		expect.soft(audioLine(container)).toBe("Camera Mic · USB");
		await fireEvent.click(screen.getByTestId("app-dialog-close"));
		await stopAndReturn(container);
		expect(await nextStart(container)).toEqual({ picker: "Other", ...newer });
		expect(start).toHaveBeenCalledTimes(2);
	});

	it.each(["reply first", "echo first", "saved before reply", "after Stop"])(
		"retires a held Auto pick across an external Start (%s)",
		async (order) => {
			const container = mountIdle();
			const pending = Promise.withResolvers<Reply>();
			setConfig.mockReturnValueOnce(pending.promise);
			await pick("Auto");
			deliver("status", manual);
			if (order === "after Stop") await stopAndReturn(container);
			const earlyEcho =
				order === "echo first" || order === "saved before reply";
			if (earlyEcho) deliver("config", { asrc: "Auto" });
			if (order === "saved before reply") deliver("config", newer);
			pending.resolve({ success: true });
			await tick();
			if (!earlyEcho) deliver("config", { asrc: "Auto" });
			if (order !== "saved before reply") deliver("config", newer);
			if (order !== "after Stop") await stopAndReturn(container);
			expect.soft(getConfig()).toMatchObject(newer);
			expect(await nextStart(container)).toEqual({ picker: "Other", ...newer });
			expect(setConfig).toHaveBeenCalledTimes(1);
		},
	);

	const refusal = { success: false, error: "audio_source_unavailable" };
	it("does not send a queued Start after another stream has started and stopped", async () => {
		const container = mountIdle();
		const pending = Promise.withResolvers<Reply>();
		setConfig.mockReturnValueOnce(pending.promise);
		await pick("Auto");
		await fireEvent.click(button(container, "Start Stream"));
		expect(start).not.toHaveBeenCalled();
		deliver("status", manual);
		deliver("config", { asrc: "Auto" });
		await stopAndReturn(container);
		pending.resolve({ success: true });
		await waitFor(() =>
			expect(button(container, "Start Stream").disabled).toBe(false),
		);
		expect(start).not.toHaveBeenCalled();
		deliver("config", newer);
		expect(await nextStart(container)).toEqual({ picker: "Other", ...newer });
	});

	it("an older answer cannot unlock the new pick or undo its rollback", async () => {
		const container = mountIdle();
		const old = Promise.withResolvers<Reply>();
		const current = Promise.withResolvers<Reply>();
		setConfig
			.mockReturnValueOnce(old.promise)
			.mockReturnValueOnce(current.promise);
		await pick("Auto");
		deliver("status", manual);
		await stopAndReturn(container);
		await pick("Pocket");
		old.resolve({ success: true });
		await tick();
		deliver("config", { asrc: "Auto" });
		deliver("config", newer);
		expect(screen.getByTestId("audio-source-select").textContent).toContain(
			"Pocket",
		);
		expect(getConfig()?.asrc).toBe("Initial");
		current.resolve(refusal);
		await waitFor(() =>
			expect(screen.getByTestId("audio-source-select").textContent).toContain(
				"Other",
			),
		);
		expect(await nextStart(container)).toEqual({ picker: "Other", ...newer });
	});

	it("a refusal spanning external Start cannot roll back to a consumed draft", async () => {
		const container = mountIdle();
		await pick("Pocket");
		deliver("config", { asrc: "Pocket" });
		const pending = Promise.withResolvers<Reply>();
		setConfig.mockReturnValueOnce(pending.promise);
		await pick("Auto");
		deliver("status", manual);
		deliver("config", newer);
		pending.resolve(refusal);
		await stopAndReturn(container);
		expect(await nextStart(container)).toEqual({ picker: "Other", ...newer });
	});

	it("an old refusal cannot undo a newer pick made after Stop", async () => {
		const container = mountIdle();
		const pending = Promise.withResolvers<Reply>();
		setConfig.mockReturnValueOnce(pending.promise);
		await pick("Auto");
		deliver("status", manual);
		deliver("config", { delay: 150 });
		await stopAndReturn(container);
		await pick("Pocket");
		deliver("config", { asrc: "Pocket" });
		const notice = vi.spyOn(toast, "error");
		pending.resolve(refusal);
		await waitFor(() =>
			expect(notice).toHaveBeenCalledWith(
				"The selected audio input is not available.",
			),
		);
		notice.mockRestore();
		expect(await nextStart(container)).toEqual({
			picker: "Pocket",
			asrc: "Pocket",
			delay: 150,
		});
	});

	it("an intermediate refusal still cancels a waiting Start even if the newest pick succeeds", async () => {
		const container = mountIdle();
		const first = Promise.withResolvers<Reply>();
		const second = Promise.withResolvers<Reply>();
		setConfig
			.mockReturnValueOnce(first.promise)
			.mockReturnValueOnce(second.promise);
		await pick("Pocket");
		await fireEvent.click(button(container, "Start Stream"));
		await pick("Auto");
		await pick("Initial");
		deliver("config", { asrc: "Initial" });
		second.resolve(refusal);
		await tick();
		first.resolve({ success: true });
		await waitFor(() =>
			expect(button(container, "Start Stream").disabled).toBe(false),
		);
		expect(start).not.toHaveBeenCalled();
		expect(await nextStart(container)).toEqual({
			picker: "Initial",
			asrc: "Initial",
			delay: 60,
		});
	});

	it("a local Start waiting for a refused pick cancels and restores the previous input", async () => {
		const container = mountIdle();
		const pending = Promise.withResolvers<Reply>();
		setConfig.mockReturnValueOnce(pending.promise);
		await pick("Auto");
		await fireEvent.click(button(container, "Start Stream"));
		expect(start).not.toHaveBeenCalled();
		pending.resolve(refusal);
		await waitFor(() =>
			expect(screen.getByTestId("audio-source-select").textContent).toContain(
				"Initial",
			),
		);
		expect(start).not.toHaveBeenCalled();
		expect(await nextStart(container)).toEqual({
			picker: "Initial",
			asrc: "Initial",
			delay: 60,
		});
	});

	it.each(["before PLAYING", "while live"])(
		"a save %s cannot become the manual Pocket route",
		async (order) => {
			const container = mountIdle();
			await pick("Pocket");
			deliver("config", { asrc: "Pocket" });
			await fireEvent.click(button(container, "Start Stream"));
			expect(start.mock.calls[0]?.[0]).toMatchObject({
				asrc: "Pocket",
				delay: 60,
			});
			if (order === "before PLAYING") deliver("config", newer);
			deliver("status", manual);
			await fireEvent.click(button(container, "Audio Settings"));
			const active = await screen.findByTestId("audio-source-active");
			if (order === "while live") {
				expect(audioLine(container)).toBe("Pocket");
				expect(active.textContent?.trim()).toBe("Pocket");
				deliver("config", newer);
			}
			const displayed = {
				line: audioLine(container),
				dialog: active.textContent?.trim(),
				detail: active.getAttribute("title"),
				external: screen.queryByTestId("audio-device-external") !== null,
			};
			expect.soft(displayed).toEqual({
				line: "Current audio source unconfirmed",
				dialog: "Current audio source unconfirmed",
				detail: null,
				external: false,
			});
			await fireEvent.click(screen.getByTestId("app-dialog-close"));
			await stopAndReturn(container);
			expect(await nextStart(container)).toEqual({ picker: "Other", ...newer });
			expect(audioLine(container)).toBe("Other");
			expect(start).toHaveBeenCalledTimes(2);
		},
	);
});

it("shows an active mix rather than an unresolved Auto primary or a later off pick", () => {
	deliver("config", { pipeline: "hdmi", max_br: 6000, asrc: "No audio" });
	deliver("status", { ...running, ...unmatched, audio_mix_active: true });
	const { container } = render(LiveView);
	expect(audioLine(container)).toBe(
		"This stream is mixing inputs. Stop it to change the main input.",
	);
});

it("requires a confirmed launch and does not carry Auto across a replacement snapshot", async () => {
	deliver("config", { pipeline: "hdmi", max_br: 6000, asrc: "Other" });
	deliver("status", { ...running, ...unmatched, stream_lifecycle: "starting" });
	const { container } = render(LiveView);
	expect(audioLine(container)).toBe("Current audio source unconfirmed");
	deliver("status", { stream_lifecycle: "streaming" });
	expect(audioLine(container)).toBe("Auto \u2014 currently: No audio");
	ingestPulledStatus(running);
	flushSync();
	expect(audioLine(container)).toBe("Other");
	ingestPulledStatus({
		is_streaming: true,
		audio_off_active: false,
		...unmatched,
	});
	flushSync();
	expect(audioLine(container)).toBe("Current audio source unconfirmed");
	deliver("status", { audio_mix_active: false });
	expect(audioLine(container)).toBe("Auto \u2014 currently: No audio");
	const toggled = summaryToggle(container);
	deliver("status", { is_streaming: false });
	deliver("status", running);
	expect(audioLine(container)).toBe("Other");
	await toggled;
});

it("returns to the saved next pick after a local Auto selection and Stop", async () => {
	deliver("config", { pipeline: "hdmi", max_br: 6000, asrc: "Other" });
	deliver("status", { is_streaming: false, asrcs: ["Other", "No audio"] });
	const { container, getByTestId, findByTestId } = render(LiveView);
	await fireEvent.keyDown(getByTestId("audio-source-select"), {
		key: "ArrowDown",
	});
	const auto = await findByTestId("audio-source-auto-option");
	await fireEvent.pointerUp(auto);
	await fireEvent.click(auto);
	expect(setConfig).toHaveBeenCalledExactlyOnceWith({
		asrc: "Auto",
		audio_pick: true,
	});
	deliver("config", { asrc: "Auto" });
	deliver("status", { ...running, ...unmatched });
	expect(audioLine(container)).toBe("Auto \u2014 currently: No audio");
	deliver("config", { asrc: "Other" });
	const opened = summaryToggle(container);
	deliver("status", { is_streaming: false, stream_lifecycle: "idle" });
	await opened;
	await fireEvent.click(getByTestId("summary-done"));
	expect(getByTestId("audio-source-select").textContent).toContain("Other");
	expect(audioLine(container)).toBeUndefined();
	expect(setConfig).toHaveBeenCalledTimes(1);
});

it("names No audio while the silent stream runs and another microphone is saved, then follows the saved pick", async () => {
	const asrcs = ["USB audio", "No audio", "Pipeline default"];
	deliver("config", { pipeline: "hdmi", max_br: 6000, asrc: "No audio" });
	deliver("status", { is_streaming: true, audio_off_active: true, asrcs });
	const { container } = render(LiveView);
	flushSync();
	expect(audioLine(container)).toBe("No audio");

	deliver("config", { asrc: "USB audio" });
	expect(audioLine(container)).toBe("No audio");

	// A frame that does not carry the fact keeps it.
	deliver("status", { is_streaming: true, audio_mix_active: false });
	expect(audioLine(container)).toBe("No audio");

	const toggled = summaryToggle(container);
	deliver("status", { is_streaming: false, audio_off_active: false });
	deliver("status", { is_streaming: true, audio_off_active: false });
	expect(audioLine(container)).toBe("USB audio");

	// "No audio" saved for the next Start is not claimed for a stream with sound.
	deliver("config", { asrc: "No audio" });
	expect(audioLine(container)).toBeUndefined();
	await toggled;
});
