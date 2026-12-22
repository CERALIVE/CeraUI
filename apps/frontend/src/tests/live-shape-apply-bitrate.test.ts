// @vitest-environment jsdom
/**
 * A live Vertical Apply is judged by the device before anything moves, so the
 * bitrate edited beside it waits for that verdict: it goes out only once the
 * change is accepted, live when the change reached the stream and saved when
 * it went in for the next start. A refused or reverted Apply sends nothing
 * that could move the bitrate, so the stream and the saved value stay as they
 * were. The verdict can take over a minute, so a bitrate chosen meanwhile is the
 * newer one and the held one is dropped.
 */
import type {
	BitrateOutput,
	StreamingSetConfigOutput,
} from "@ceraui/rpc/schemas";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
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
import type { EncoderConfig } from "$main/dialogs/EncoderDialog.svelte";
import { streamingFlag } from "./fixtures/reactive-streaming.svelte";
import { reactiveConfig } from "./fixtures/reactive-subscriptions.svelte";
import { installJsdomShims } from "./fixtures/real-cockpit-harness";

const toast = vi.hoisted(() => ({
	success: vi.fn(),
	warning: vi.fn(),
	error: vi.fn(),
	info: vi.fn(),
	dismiss: vi.fn(),
}));
const setConfig = vi.hoisted(() =>
	vi.fn<
		(input: Record<string, unknown>) => Promise<StreamingSetConfigOutput>
	>(),
);
const setBitrate = vi.hoisted(() =>
	vi.fn<(input: { max_br: number }) => Promise<BitrateOutput>>(),
);
/** The save handler LiveView gave the encoder dialog. */
const dialog = vi.hoisted(() => ({
	onSave: undefined as ((saved: EncoderConfig) => void) | undefined,
}));

vi.mock("svelte-sonner", () => ({ toast }));
vi.mock("$lib/rpc", () => ({
	rpc: { streaming: { setConfig, setBitrate } },
	rpcClient: {},
}));
vi.mock("$lib/helpers/SystemHelper", () => ({
	startStreaming: vi.fn(),
	stopStreaming: vi.fn(),
}));
vi.mock("$lib/streaming/sources-view-model", () => ({
	pipelinesFromSources: () => ({ hdmi: {} }),
}));
vi.mock("$lib/config", () => ({
	navElements: { network: { label: "Network" } },
}));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getConfig: () => reactiveConfig.value,
	getIsStreaming: () => streamingFlag.value,
	getDeviceStopProgress: () => false,
	getSensors: () => ({}),
	getLinkTelemetry: () => null,
	getAudioLevel: () => undefined,
	getDevices: () => [],
	getActiveInput: () => undefined,
	getConnectionState: () => "connected",
	getIsConnected: () => true,
	getCapabilities: () => undefined,
	getConfigChange: () => undefined,
	getNetif: () => ({}),
	getRelays: () => undefined,
	getManagedIngestAccounts: () => [],
	getStatus: () => ({}),
	getPipelines: () => ({ pipelines: {} }),
	getSources: () => undefined,
}));
vi.mock("$lib/rpc/streaming-optimism.svelte", () => ({
	getStreamingOptimismState: () => "idle",
	getStreamingStopReason: () => undefined,
	getStreamingStartFailure: () => undefined,
	getStreamingAttemptGeneration: () => 1,
	getStopStuckBannerVisible: () => false,
	startStreamingOptimism: vi.fn(),
	stopStreamingOptimism: vi.fn(),
	reconcileStreamingOptimism: vi.fn(),
	revertStreamingOptimism: vi.fn(),
	revertStreamingOptimismFailure: vi.fn(),
	retryStopStreaming: vi.fn(),
}));
vi.mock("$main/live/IdleCockpit.svelte", async () => ({
	default: (await import("./fixtures/IdleCockpitEncoderStub.svelte")).default,
}));
// Only the bitrate control of the live cockpit, and it is the real one: the
// slider itself on a wide screen, a button that opens it in a sheet on a phone.
vi.mock("$main/live/LiveCockpit.svelte", async () => ({
	default: (await import("../main/live/PhoneBitrateControl.svelte")).default,
}));
vi.mock("$main/live/LiveHeader.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/live/CapabilityTierBanner.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/dialogs/ServerDialog.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/dialogs/AudioDialog.svelte", async () => ({
	default: (await import("./fixtures/Noop.svelte")).default,
}));
vi.mock("$main/dialogs/EncoderDialog.svelte", async () => {
	const { default: Stub } = await import(
		"./fixtures/EncoderDialogShapeApplyStub.svelte"
	);
	const capture: typeof Stub = (anchor, props) => {
		dialog.onSave = props.onSave as typeof dialog.onSave;
		return Stub(anchor, props);
	};
	return { default: capture };
});

import LiveView from "../main/LiveView.svelte";

const savedConfig = (max_br: number) =>
	({ relay_server: "fra", max_br, pipeline: "hdmi" }) as const;

/** The breakpoint from which Live shows the slider without a sheet. */
let wideScreen: EventTarget & { matches: boolean };

beforeAll(() => installJsdomShims(() => {}));
beforeEach(() => {
	reactiveConfig.value = savedConfig(6000);
	wideScreen = Object.assign(new EventTarget(), { matches: true });
	vi.stubGlobal("matchMedia", (query: string) =>
		query === "(min-width: 640px)"
			? wideScreen
			: Object.assign(new EventTarget(), { matches: false }),
	);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	streamingFlag.reset();
	reactiveConfig.reset();
	setConfig.mockReset();
	setBitrate.mockReset();
	for (const fn of Object.values(toast)) fn.mockReset();
});

async function saveWith(verdict: StreamingSetConfigOutput): Promise<void> {
	setConfig
		.mockResolvedValueOnce(verdict)
		.mockResolvedValue({ success: true, applied: { max_br: 5500 } });
	setBitrate.mockResolvedValue({ success: true, applied: 5500 });
	const view = render(LiveView);
	await fireEvent.click(view.getByTestId("open-encoder"));
	await fireEvent.click(await view.findByTestId("encoder-save"));
}

function requestsMovingTheBitrate(): unknown[] {
	return [
		...setConfig.mock.calls
			.map(([input]) => input)
			.filter((input) => "max_br" in input),
		...setBitrate.mock.calls.map(([input]) => input),
	];
}

describe("LiveView: a live Vertical Apply holds its bitrate for the verdict", () => {
	it("a refused Apply sends nothing that could move the bitrate", async () => {
		await saveWith({
			success: false,
			error: "picture_shape_unsupported",
			applied: {},
		});

		await expect.poll(() => toast.error.mock.calls.length).toBe(1);
		expect(setConfig.mock.calls[0]?.[0]).toMatchObject({
			picture_shape: "vertical",
			apply_now: true,
		});
		expect(requestsMovingTheBitrate()).toEqual([]);
	});

	it("a reverted Apply sends nothing that could move the bitrate", async () => {
		await saveWith({
			success: true,
			applied: {},
			configChange: {
				result: "reverted",
				attemptId: "a1",
				reason: "change_rejected",
			},
		});

		await expect.poll(() => toast.warning.mock.calls.length).toBe(1);
		expect(requestsMovingTheBitrate()).toEqual([]);
	});

	it("an applied change sends the bitrate live after the verdict", async () => {
		await saveWith({
			success: true,
			applied: { picture_shape: "vertical" },
			configChange: { result: "applied", attemptId: "a1" },
		});

		await expect.poll(() => setBitrate.mock.calls.length).toBe(1);
		expect(setBitrate.mock.calls[0]?.[0]).toEqual({ max_br: 5500 });
		expect(setConfig).toHaveBeenCalledTimes(1);
		expect(setConfig.mock.calls[0]?.[0]).not.toHaveProperty("max_br");
		expect(setConfig.mock.invocationCallOrder[0]).toBeLessThan(
			setBitrate.mock.invocationCallOrder[0] ?? 0,
		);
	});

	it("a change saved for the next start saves the bitrate with it", async () => {
		await saveWith({
			success: true,
			applied: { picture_shape: "vertical" },
		});

		await expect.poll(() => setConfig.mock.calls.length).toBe(2);
		expect(setConfig.mock.calls[0]?.[0]).not.toHaveProperty("max_br");
		expect(setConfig.mock.calls[1]?.[0]).toEqual({ max_br: 5500 });
		expect(setBitrate).not.toHaveBeenCalled();
	});
});

// The control shows and steps the bitrate that runs, not the one the slider can.
it.each([
	["off the slider's steps", 6100, "6.1 Mbps", 6350],
	["above the slider's range", 15000, "15 Mbps", 15250],
])(
	"a bitrate %s is stepped from where it is",
	async (_where, saved, label, next) => {
		reactiveConfig.value = savedConfig(saved);
		streamingFlag.value = true;
		setBitrate.mockResolvedValue({ success: true, applied: next });
		render(LiveView);
		expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe(
			label,
		);
		await fireEvent.click(screen.getByRole("button", { name: /^\+250/ }));

		expect(setBitrate.mock.calls).toEqual([[{ max_br: next }]]);
	},
);

const VERDICTS = [
	[
		"applied",
		{
			success: true,
			applied: { picture_shape: "vertical" },
			configChange: { result: "applied", attemptId: "a1" },
		},
	],
	[
		"saved for the next start",
		{ success: true, applied: { picture_shape: "vertical" } },
	],
] as const satisfies readonly (readonly [string, StreamingSetConfigOutput])[];

/** The dialog's live Apply is with the device, which answers only when told. */
async function applyInFlight() {
	const verdict = Promise.withResolvers<StreamingSetConfigOutput>();
	setConfig
		.mockReturnValueOnce(verdict.promise)
		.mockResolvedValue({ success: true, applied: {} });
	setBitrate.mockImplementation(async ({ max_br }) => ({
		success: true,
		applied: max_br,
	}));
	const view = render(LiveView);
	await fireEvent.click(view.getByTestId("open-encoder"));
	const save = await view.findByTestId("encoder-save");
	streamingFlag.value = true;
	flushSync();
	await fireEvent.click(save);
	expect(setConfig).toHaveBeenCalledTimes(1);

	const settle = async (answer: StreamingSetConfigOutput) => {
		// The report comes last, after any bitrate the verdict still sends.
		const reported = toast.success.mock.calls.length;
		verdict.resolve(answer);
		await expect.poll(() => toast.success.mock.calls.length).toBe(reported + 1);
	};
	return Object.assign(settle, { leaveLive: () => view.unmount() });
}

const slider = () => screen.getByRole("slider");
/** Press the slider at a point of its track and keep holding it. */
async function dragTo(percent: number): Promise<number> {
	const root = slider().closest('[data-slot="slider"]') as HTMLElement;
	root.getBoundingClientRect = () => new DOMRect(0, 0, 100, 10);
	await fireEvent.pointerDown(slider(), { button: 0, clientX: percent });
	return Number(slider().getAttribute("aria-valuenow"));
}

describe("LiveView: a bitrate chosen while the Apply settles is the newer one", () => {
	const NEWER = [
		[
			"on Live's bitrate control",
			async () => {
				await fireEvent.click(screen.getByRole("button", { name: /^\+250/ }));
			},
			[{ max_br: 6250 }],
		],
		[
			"in another encoder save",
			async () => {
				dialog.onSave?.({ bitrate: 7000, applyNow: false } as EncoderConfig);
				await expect.poll(() => toast.success.mock.calls.length).toBe(1);
			},
			[{ max_br: 7000 }],
		],
		[
			"on another client",
			() => {
				reactiveConfig.value = savedConfig(8000);
				flushSync();
			},
			[],
		],
	] as const;

	describe.each(VERDICTS)("and the change is %s", (_name, answer) => {
		it.each(NEWER)("chosen %s", async (_where, choose, sent) => {
			const settle = await applyInFlight();
			await choose();
			await settle(answer);

			expect(requestsMovingTheBitrate()).toEqual(sent);
		});
	});

	// Another destination unmounts Live, and coming back mounts a new one.
	it.each([NEWER[0], NEWER[2]])(
		"chosen %s after leaving Live and coming back",
		async (_where, choose, sent) => {
			const settle = await applyInFlight();
			settle.leaveLive();
			const { getByRole } = render(LiveView);
			getByRole("slider");
			await choose();
			await settle(VERDICTS[0][1]);

			expect(requestsMovingTheBitrate()).toEqual(sent);
		},
	);

	it("a slider still being moved keeps its place, and its release is what is sent", async () => {
		const settle = await applyInFlight();
		const moved = await dragTo(80);
		expect(moved).toBeGreaterThan(6000);
		await settle(VERDICTS[0][1]);

		expect(requestsMovingTheBitrate()).toEqual([]);
		expect(slider().getAttribute("aria-valuenow")).toBe(String(moved));
		await fireEvent.pointerUp(document);
		expect(requestsMovingTheBitrate()).toEqual([{ max_br: moved }]);
	});

	it("a newer bitrate the device refused is not replaced by the held one", async () => {
		const settle = await applyInFlight();
		setBitrate.mockResolvedValue({ success: false });
		await fireEvent.click(screen.getByRole("button", { name: /^\+250/ }));
		await expect.poll(() => toast.error.mock.calls.length).toBe(1);
		await settle(VERDICTS[0][1]);

		expect(requestsMovingTheBitrate()).toEqual([{ max_br: 6250 }]);
		expect(slider().getAttribute("aria-valuenow")).toBe("6000");
	});

	it("the slider rounding a saved bitrate off its steps is not a choice", async () => {
		reactiveConfig.value = savedConfig(6100);
		const settle = await applyInFlight();
		await settle(VERDICTS[0][1]);

		expect(requestsMovingTheBitrate()).toEqual([{ max_br: 5500 }]);
	});

	// A slider given a value off its own steps or range rounds it, and reports that
	// as a change although nobody touched it.
	describe("a slider that appears meanwhile, untouched, is not a choice", () => {
		type Live = Awaited<ReturnType<typeof applyInFlight>>;
		const comeBack = (live: Live) => {
			live.leaveLive();
			render(LiveView);
		};
		const openSheet = async () => {
			await fireEvent.click(
				screen.getByRole("button", { name: /^Change bitrate limit/ }),
			);
			await screen.findByRole("slider");
		};

		it.each([
			["coming back to Live", true, comeBack],
			["opening the phone sheet", false, openSheet],
			[
				"coming back to Live on a phone and opening the sheet",
				false,
				async (live: Live) => {
					comeBack(live);
					await openSheet();
				},
			],
			[
				"widening a phone-size window",
				false,
				() => {
					wideScreen.matches = true;
					wideScreen.dispatchEvent(new Event("change"));
					flushSync();
				},
			],
		])("%s", async (_how, wide, appear) => {
			reactiveConfig.value = savedConfig(6100);
			wideScreen.matches = wide;
			const live = await applyInFlight();
			await appear(live);
			expect(slider().getAttribute("aria-valuenow")).toBe("6000");
			await live(VERDICTS[0][1]);

			expect(requestsMovingTheBitrate()).toEqual([{ max_br: 5500 }]);
			reactiveConfig.value = savedConfig(5500);
			flushSync();
			expect(slider().getAttribute("aria-valuenow")).toBe("5500");
		});

		it.each([
			["below the slider's range", 1000, "2000"],
			["above the slider's range", 15000, "12000"],
		])("with a saved bitrate %s", async (_where, saved, shown) => {
			reactiveConfig.value = savedConfig(saved);
			const live = await applyInFlight();
			comeBack(live);
			expect(slider().getAttribute("aria-valuenow")).toBe(shown);
			await live(VERDICTS[0][1]);

			expect(requestsMovingTheBitrate()).toEqual([{ max_br: 5500 }]);
		});

		it("but one step from the rounded value is", async () => {
			reactiveConfig.value = savedConfig(6100);
			const live = await applyInFlight();
			comeBack(live);
			expect(await dragTo(42.5)).toBe(6250);
			await live(VERDICTS[0][1]);

			expect(requestsMovingTheBitrate()).toEqual([]);
		});
	});
});
