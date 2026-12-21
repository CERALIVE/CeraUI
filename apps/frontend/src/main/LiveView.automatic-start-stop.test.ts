// @vitest-environment jsdom
/**
 * The operator's Stop while the device holds an automatic start back (#775).
 *
 * The device names that wait with `status.automatic_start_pending`. Nothing is
 * live yet, so the idle cockpit alone would leave no Stop on screen. Mounted
 * over the ACTUAL transport (the real `rpc` proxy and `RPCClient` on a scripted
 * socket, the real subscription store with its reconnect hydrate) with the REAL
 * cockpits, bands and header, so a Stop counts only as a `streaming.stop` the
 * device received. Readings are literal labels, never the predicate under test.
 */
import {
	COMPOSITION_FEATURE,
	COMPOSITION_GEOMETRY_FEATURE,
} from "@ceraui/rpc/schemas";
import {
	fireEvent,
	getByTestId,
	queryByTestId,
	render,
	within,
} from "@testing-library/svelte";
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
	controls,
	endLiveStream,
	header,
	installJsdomShims,
	band as unconfirmedBand,
} from "../tests/fixtures/real-cockpit-harness";
import {
	answer,
	dropLink,
	elapse,
	FakeWebSocket,
	flush,
	outstanding,
	reject,
	restoreLink,
	sentCount,
	socket,
} from "../tests/helpers/update-device";

const session = vi.hoisted(() => ({ authenticated: false }));

vi.mock("$lib/config", () => ({
	navElements: { network: { label: "Network" } },
}));
vi.mock("svelte-sonner", () => ({
	toast: {
		error: vi.fn(),
		success: vi.fn(),
		info: vi.fn(),
		warning: vi.fn(),
		dismiss: vi.fn(),
	},
}));
vi.mock("$lib/rpc/subscriptions.svelte", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("$lib/rpc/subscriptions.svelte")>();
	const { deviceGettersMock } = await import(
		"../tests/fixtures/real-store-live"
	);
	const defaults = await deviceGettersMock(real);
	return {
		...defaults,
		getCapabilities: () => real.getCapabilities() ?? defaults.getCapabilities(),
		getConfig: () =>
			real.getConfig()?.composition ? real.getConfig() : defaults.getConfig(),
		getIsConnected: real.getIsConnected,
	};
});
vi.mock("$lib/stores/auth-status.svelte", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/stores/auth-status.svelte")>()),
	authStatusStore: {
		get value() {
			return session.authenticated;
		},
	},
}));
vi.mock("$lib/helpers/NetworkHelper", () => ({
	generateDeviceAccessQr: vi.fn(async () => ""),
}));
const noop = vi.hoisted(
	() => async () =>
		({ default: (await import("../tests/fixtures/Noop.svelte")).default }) as {
			default: unknown;
		},
);
vi.mock("$lib/components/preview/PreviewCanvas.svelte", noop);
vi.mock("$lib/components/custom/ComingSoon.svelte", noop);
vi.mock("$main/live/CapabilityTierBanner.svelte", noop);
vi.mock("$main/dialogs/ServerDialog.svelte", noop);
vi.mock("$main/dialogs/AudioDialog.svelte", noop);
vi.mock("$main/dialogs/EncoderDialog.svelte", noop);

import {
	destroyAsyncOperations,
	initAsyncOperations,
} from "../lib/rpc/async-operation.svelte";
import { rpcClient } from "../lib/rpc/client";
import {
	destroyStreamingOptimism,
	getStreamingOptimismState,
} from "../lib/rpc/streaming-optimism.svelte";
import {
	getStatus,
	ingestPulledStatus,
	initSubscriptions,
	resetState,
} from "../lib/rpc/subscriptions.svelte";
import {
	captureStreamingEdit,
	sendCompositionWrite,
	sendSessionTransition,
} from "../lib/streaming/compositionWrites.svelte";
import LiveView from "./LiveView.svelte";
import LayoutDesigner from "./live/LayoutDesigner.svelte";

const IDLE = { is_streaming: false, stream_lifecycle: "idle" };
const START_ONLY = [{ label: "Start Stream", disabled: false }];
const STOP_AND_START = [
	{ label: "Stop Stream", disabled: false },
	{ label: "Start Stream", disabled: false },
];
const NOT_CANCELLED =
	"The device didn't cancel the automatic start. Try again.";
const STILL_WAITING =
	"The stop was sent, but the device still reports the automatic start waiting. You can try again.";

// biome-ignore lint/complexity/useLiteralKeys: test-only private transport seam
const realGetUrl = rpcClient["getUrl"];
const realWebSocket = globalThis.WebSocket;
let jitter: { mockRestore(): void } | undefined;

function deliverStatus(frame: Record<string, unknown>): void {
	socket().deliver({ status: frame });
	flushSync();
}

async function settle(): Promise<void> {
	await flush();
	flushSync();
}

function waitingBand(container: HTMLElement): HTMLElement | null {
	return queryByTestId(container, "automatic-start-band");
}

/** What a screen reader hears from the band's live region. */
function announcement(container: HTMLElement): string {
	return getByTestId(container, "automatic-start-status").textContent ?? "";
}

function footer(container: HTMLElement): string | undefined {
	return getByTestId(container, "live-bar")
		.querySelector("p")
		?.textContent?.trim();
}

/** Throws unless exactly one Stop is on screen, by its accessible name. */
function onlyStop(container: HTMLElement): HTMLButtonElement {
	return within(container).getByRole<HTMLButtonElement>("button", {
		name: "Stop Stream",
	});
}

beforeAll(() => {
	installJsdomShims(vi.fn());
});

beforeEach(() => {
	vi.useFakeTimers();
	jitter = vi.spyOn(Math, "random").mockReturnValue(0.5);
	FakeWebSocket.current = undefined;
	FakeWebSocket.log.length = 0;
	globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
	// biome-ignore lint/complexity/useLiteralKeys: test-only private transport seam
	rpcClient["getUrl"] = () => "ws://device.test/ws";
	localStorage.setItem("auth", "token-abc");
	resetState();
	initAsyncOperations();
	getStreamingOptimismState();
	session.authenticated = false;
	initSubscriptions();
	if (FakeWebSocket.current === undefined) rpcClient.connect();
	socket().readyState = FakeWebSocket.OPEN;
	socket().onopen?.();
	session.authenticated = true;
	deliverStatus(IDLE);
});

afterEach(async () => {
	rpcClient.disconnect();
	// A successful or lost Start leaves the tab's lane live ahead of status.
	// End that fixture lifetime without sending another request.
	if (sentCount("streaming.start") > 0)
		await sendSessionTransition("idle", async () => STOPPED);
	destroyAsyncOperations();
	destroyStreamingOptimism();
	// biome-ignore lint/complexity/useLiteralKeys: test-only private transport seam
	rpcClient["getUrl"] = realGetUrl;
	globalThis.WebSocket = realWebSocket;
	jitter?.mockRestore();
	vi.useRealTimers();
	localStorage.clear();
	document.body.innerHTML = "";
});

describe("The wait is a fact of the link and snapshot that reported it", () => {
	it("forgets the wait when its link drops", () => {
		deliverStatus({ automatic_start_pending: true });
		expect(getStatus()?.automatic_start_pending).toBe(true);
		dropLink();
		expect(getStatus()?.automatic_start_pending).toBeUndefined();
	});

	it("forgets the wait when a full snapshot omits it, but not when a patch does", () => {
		deliverStatus({ automatic_start_pending: true });
		deliverStatus(IDLE);
		expect(getStatus()?.automatic_start_pending).toBe(true);
		ingestPulledStatus(IDLE);
		expect(getStatus()?.automatic_start_pending).toBeUndefined();
	});
});

const WAIT = { automatic_start_pending: true };
const CLEAR = { automatic_start_pending: false };
const LIVE = { is_streaming: true, stream_lifecycle: "streaming" };
const SAVE = "streaming.setConfig";
const STOP = "streaming.stop";
const SAVED = { success: true, applied: {} };
const STOPPED = { success: true, result: "stopped" };

async function holdLayout(live = false) {
	socket().deliver({
		capabilities: { encoder: {}, features: [COMPOSITION_FEATURE] },
		config: {
			source: "cam-1",
			pipeline: "cam-1-pipe",
			relay_server: "fra",
			max_br: 6000,
			composition: {
				secondary_input_id: "/dev/cam-2",
				layout: "pip-top-right",
				alpha: 0.5,
			},
		},
	});
	deliverStatus({ ...WAIT, ...(live ? LIVE : IDLE) });
	const view = render(LiveView);
	await settle();
	const preset = getByTestId<HTMLButtonElement>(
		view.container,
		"composition-layout-pbp-left-right",
	);
	expect(preset.disabled).toBe(false);
	await fireEvent.click(preset);
	await settle();
	expect(preset.disabled).toBe(true);
	expect(outstanding(SAVE).map((r) => r.input)).toEqual([
		{
			composition_patch: { layout: "pbp-left-right" },
			...(live ? { apply_now: true } : {}),
		},
	]);
	return view;
}

describe("#775: Stop during a held layout save", () => {
	it.each([
		"placement first",
		"Stop first",
		"Stop timeout",
		"Start after placement",
		"Start after saves",
		"disable after Stop",
	])("saves camera off before a later Start: %s", async (order) => {
		const composition = {
			secondary_input_id: "/dev/cam-2",
			layout: "custom",
			alpha: 1,
			rect: { x: 0.1, y: 0.1, width: 0.3, height: 0.3 },
		} as const;
		socket().deliver({
			capabilities: {
				encoder: {},
				features: [COMPOSITION_FEATURE, COMPOSITION_GEOMETRY_FEATURE],
			},
			config: {
				source: "cam-1",
				pipeline: "cam-1-pipe",
				relay_server: "fra",
				max_br: 6000,
				composition,
			},
		});
		deliverStatus(WAIT);
		const { container } = render(LiveView);
		// The preview leaf is stubbed; mount its real designer on the same lane.
		const designer = render(LayoutDesigner, { props: { composition } });
		const inset = getByTestId(designer.container, "layout-inset");
		await fireEvent.keyDown(inset, { key: "ArrowRight" });
		await fireEvent.keyUp(inset, { key: "ArrowRight" });
		expect(outstanding(SAVE).map((r) => r.input)).toEqual([
			{ composition_rect: { ...composition.rect, x: 0.11 } },
		]);
		const disable = getByTestId(container, "composition-enable");
		if (order !== "disable after Stop") await fireEvent.click(disable);
		const earlier = vi.fn(async () => ({ success: true }));
		const cancelled = sendSessionTransition("live", earlier);
		onlyStop(container).click();
		expect(sentCount(STOP)).toBe(1);
		await expect(cancelled).resolves.toBeUndefined();
		expect(earlier).not.toHaveBeenCalled();
		deliverStatus(CLEAR);
		if (order === "disable after Stop") await fireEvent.click(disable);
		expect(sentCount(SAVE)).toBe(1);
		const afterPlacement = order === "Start after placement";
		if (afterPlacement) {
			answer(SAVE, SAVED);
			await settle();
		}
		const pressStart = async () => {
			const start = within(container).getByRole<HTMLButtonElement>("button", {
				name: "Start Stream",
			});
			expect(start.disabled).toBe(false);
			await fireEvent.click(start);
			await settle();
			expect(getStreamingOptimismState()).toBe("starting");
		};
		if (order !== "Start after saves") await pressStart();
		const stopFirst = order === "Stop first";
		if (stopFirst) {
			answer(STOP, STOPPED);
			await settle();
		}
		if (!afterPlacement) {
			answer(SAVE, SAVED);
			await settle();
		}
		const START = "streaming.start";
		expect(sentCount(START)).toBe(0);
		if (!stopFirst) {
			expect(sentCount(SAVE)).toBe(1);
			if (order === "Stop timeout") {
				await elapse(29_999);
				expect(sentCount(START)).toBe(0);
				expect(sentCount(SAVE)).toBe(1);
				await elapse(1);
			} else answer(STOP, STOPPED);
			await settle();
		}
		expect(outstanding(SAVE).map((r) => r.input)).toEqual([
			{ composition: null },
		]);
		expect(sentCount(START)).toBe(0);
		answer(SAVE, SAVED);
		await settle();
		if (order === "Start after saves") await pressStart();
		expect(
			FakeWebSocket.log
				.map((r) => r.path)
				.filter((path) => [SAVE, STOP, START].includes(path)),
		).toEqual([SAVE, STOP, SAVE, START]);
		answer(START, { success: true, is_streaming: true });
		deliverStatus(LIVE);
		await settle();
		expect(getByTestId(container, "live-bar-stop")).toBeDefined();
		expect(sentCount(STOP)).toBe(1);
	});

	it.each(["success", "error", "timeout"])(
		"sends once on the tap, never on save %s after handoff to live",
		async (result) => {
			const { container } = await holdLayout();
			const stop = onlyStop(container);
			stop.click();
			const immediate = sentCount(STOP);
			stop.click();
			await settle();
			expect(stop.disabled).toBe(true);
			const before = sentCount(STOP);
			deliverStatus(CLEAR);
			deliverStatus(LIVE);
			expect(getByTestId(container, "live-bar-stop")).toBeDefined();
			if (result === "success") answer(SAVE, SAVED);
			else if (result === "error") reject(SAVE, "INTERNAL_ERROR");
			else await elapse(30_000);
			await settle();
			expect(outstanding(SAVE)).toHaveLength(0);
			expect([immediate, before, sentCount(STOP)]).toEqual([1, 1, 1]);
			expect(sentCount(SAVE)).toBe(1);
		},
	);

	it("only reports a sent Stop after submission, and permits an explicit retry", async () => {
		const { container } = await holdLayout();
		onlyStop(container).click();
		await elapse(15_000);
		expect(announcement(container)).toBe("Automatic start is waiting");
		await elapse(1_000);
		await settle();
		expect(outstanding(SAVE)).toHaveLength(1);
		expect(announcement(container)).toBe(STILL_WAITING);
		expect(outstanding(STOP).map((r) => r.input)).toEqual([undefined]);
		onlyStop(container).click();
		expect(sentCount(STOP)).toBe(2);
		reject(STOP, "INTERNAL_ERROR");
		answer(SAVE, SAVED);
		await settle();
		expect(controls(container)[0]).toEqual({
			label: "Stopping...",
			disabled: true,
		});
		expect(sentCount(STOP)).toBe(2);
		answer(STOP, STOPPED);
	});

	it("cancels queued Start, invalidates edits and holds save-only work through the Stop reply", async () => {
		const { container } = await holdLayout();
		const current = captureStreamingEdit();
		const start = vi.fn(async () => ({ success: true }));
		const queued = sendSessionTransition("live", start);
		const input = { composition_patch: { alpha: 0.3 } };
		const edit = sendCompositionWrite(input, () => true);
		onlyStop(container).click();
		expect(current()).toBe(false);
		await expect(queued).resolves.toBeUndefined();
		answer(SAVE, SAVED);
		await settle();
		expect(sentCount(SAVE)).toBe(1);
		expect(sentCount(STOP)).toBe(1);
		answer(STOP, STOPPED);
		await settle();
		expect(outstanding(SAVE).map((r) => r.input)).toEqual([input]);
		answer(SAVE, SAVED);
		await expect(edit).resolves.toEqual(SAVED);
		expect(start).not.toHaveBeenCalled();
	});

	it.each(["clear", "snapshot"])(
		"retires A while away on %s and leaves B enabled through drain and A's refusal",
		async (edge) => {
			const view = await holdLayout();
			onlyStop(view.container).click();
			await settle();
			view.unmount();
			if (edge === "clear") deliverStatus(CLEAR);
			else ingestPulledStatus(IDLE);
			deliverStatus(WAIT);
			const { container } = render(LiveView);
			await settle();
			expect(onlyStop(container).disabled).toBe(false);
			expect(sentCount(STOP)).toBe(1);
			answer(SAVE, SAVED);
			reject(STOP, "INTERNAL_ERROR");
			await settle();
			expect(sentCount(STOP)).toBe(1);
			expect(announcement(container)).toBe("Automatic start is waiting");
			onlyStop(container).click();
			expect(sentCount(STOP)).toBe(2);
			answer(STOP, STOPPED);
		},
	);

	it("never replays a Stop on the replacement link", async () => {
		const { container } = await holdLayout();
		onlyStop(container).click();
		const before = sentCount(STOP);
		dropLink();
		await restoreLink();
		answer("auth.login", { success: true });
		await settle();
		answer("streaming.getConfig", {});
		answer("status.getStatus", { ...IDLE, ...WAIT });
		await settle();
		expect(onlyStop(container).disabled).toBe(false);
		expect([before, sentCount(STOP)]).toEqual([1, 1]);
	});

	it.each([true, false])(
		"ordinary live End still waits for the save and checks replacement=%s",
		async (replaced) => {
			const { container } = await holdLayout(true);
			expect(waitingBand(container)).toBeNull();
			await endLiveStream(container);
			await settle();
			expect(sentCount(STOP)).toBe(0);
			if (replaced) {
				deliverStatus({ ...IDLE, ...CLEAR });
				deliverStatus(LIVE);
			}
			answer(SAVE, SAVED);
			await settle();
			expect(sentCount(STOP)).toBe(replaced ? 0 : 1);
			if (!replaced) answer(STOP, STOPPED);
			deliverStatus(IDLE);
		},
	);
});

it.each([
	CLEAR,
	LIVE,
	{ stream_lifecycle: "reconciling" },
	{ stop_restart_required: true },
])("rejects the old button before render after %j", async (status) => {
	const { container } = render(LiveView);
	deliverStatus(WAIT);
	const stale = onlyStop(container);
	socket().deliver({ status });
	if (status === CLEAR) socket().deliver({ status: WAIT });
	stale.click();
	await settle();
	expect(sentCount(STOP)).toBe(0);
	if (status === CLEAR) {
		stale.click();
		expect(sentCount(STOP)).toBe(0);
		onlyStop(container).click();
		expect(sentCount(STOP)).toBe(1);
	}
});

it("never says sent after a send error or carries that error across batched waits", async () => {
	const { container } = render(LiveView);
	deliverStatus(WAIT);
	const send = vi.spyOn(socket(), "send").mockImplementationOnce(() => {
		throw new Error("send failed");
	});
	onlyStop(container).click();
	await settle();
	send.mockRestore();
	await elapse(16_000);
	expect(sentCount(STOP)).toBe(0);
	expect(announcement(container)).toBe(NOT_CANCELLED);
	socket().deliver({ status: CLEAR });
	socket().deliver({ status: WAIT });
	await settle();
	expect(announcement(container)).toBe("Automatic start is waiting");
});

it("keeps pending through duplicate true, stale clear and patch omission while away", async () => {
	const view = render(LiveView);
	deliverStatus({ automatic_start_pending: "true" });
	expect(waitingBand(view.container)).toBeNull();
	deliverStatus(WAIT);
	onlyStop(view.container).click();
	view.unmount();
	socket().deliver({ seq: 5, status: WAIT });
	socket().deliver({ seq: 4, status: CLEAR });
	deliverStatus(IDLE);
	const { container } = render(LiveView);
	await settle();
	expect(controls(container)[0]).toEqual({
		label: "Stopping...",
		disabled: true,
	});
	expect(sentCount(STOP)).toBe(1);
	answer(STOP, STOPPED);
});

describe("Stop for an automatic start the device is holding back", () => {
	it("replaces Ready without moving Start focus or announcing the wait twice", async () => {
		const { container } = render(LiveView);
		await settle();
		const bar = within(getByTestId(container, "live-bar"));
		const start = bar.getByRole("button", { name: "Start Stream" });
		const status = bar.getByRole("status");
		expect(footer(container)).toBe("Ready to go live");
		start.focus();

		deliverStatus(WAIT);
		await settle();
		expect(footer(container)).toBe("Automatic start is waiting");
		expect(announcement(container)).toBe("Automatic start is waiting");
		expect(status.textContent?.trim()).toBe("");
		expect(controls(container)).toEqual(STOP_AND_START);
		expect(
			bar.getByRole("button", {
				name: "Start Stream",
				description: "Automatic start is waiting",
			}),
		).toBe(start);
		expect(document.activeElement).toBe(start);

		deliverStatus(CLEAR);
		await settle();
		expect(footer(container)).toBe("Ready to go live");
		expect(status.textContent?.trim()).toBe("Ready to go live");
		expect(start.hasAttribute("aria-describedby")).toBe(false);
		expect(document.activeElement).toBe(start);
		expect(controls(container)).toEqual(START_ONLY);
	});

	it("keeps a real Start blocker and its announcement during the wait", async () => {
		socket().deliver({
			capabilities: { encoder: {}, engineUnavailable: true },
		});
		deliverStatus(WAIT);
		const { container } = render(LiveView);
		await settle();
		expect(onlyStop(container).disabled).toBe(false);
		expect(footer(container)).toBe("Streaming engine offline");
		const bar = within(getByTestId(container, "live-bar"));
		expect(bar.getByRole("status").textContent?.trim()).toBe(
			"Streaming engine offline",
		);
		expect(
			bar.getByRole<HTMLButtonElement>("button", {
				name: "Start Stream",
				description: "Streaming engine offline",
			}).disabled,
		).toBe(true);
	});

	it("offers one Stop that sends exactly one streaming.stop and claims no live stream", async () => {
		const { container } = render(LiveView);
		deliverStatus({ automatic_start_pending: true });
		await settle();

		const stop = onlyStop(container);
		expect(waitingBand(container)?.contains(stop)).toBe(true);
		expect(
			within(container).getByRole("button", {
				name: "Stop Stream",
				description:
					/^Automatic start is waiting\b.*cancel this automatic start\.$/,
			}),
		).toBe(stop);
		expect(announcement(container)).toBe("Automatic start is waiting");
		expect(controls(container)).toEqual(STOP_AND_START);
		expect(header(container)).toContain("Not streaming");
		expect(queryByTestId(container, "live-cockpit")).toBeNull();

		await fireEvent.click(stop);
		await settle();
		expect(sentCount("streaming.stop")).toBe(1);
		expect(outstanding("streaming.stop").map((r) => r.input)).toEqual([
			undefined,
		]);
		expect(getStreamingOptimismState()).toBe("idle");
		const pending = within(
			getByTestId(container, "automatic-start-band"),
		).getByRole<HTMLButtonElement>("button", { name: "Stopping..." });
		expect(pending.disabled).toBe(true);
		expect(pending.getAttribute("aria-busy")).toBe("true");
		await fireEvent.click(pending);
		await settle();
		expect(sentCount("streaming.stop")).toBe(1);

		answer("streaming.stop", { success: true, result: "stopped" });
		deliverStatus({ automatic_start_pending: false });
		await settle();
		expect(waitingBand(container)).toBeNull();
		expect(announcement(container)).toBe("");
		expect(footer(container)).toBe("Ready to go live");
		expect(controls(container)).toEqual(START_ONLY);
		expect(sentCount("streaming.stop")).toBe(1);
	});

	it("shows nothing extra for an older device, an explicit false, or no wait", async () => {
		const { container } = render(LiveView);
		await settle();
		expect(controls(container)).toEqual(START_ONLY);
		deliverStatus({ automatic_start_pending: false });
		await settle();
		expect(waitingBand(container)).toBeNull();
		expect(controls(container)).toEqual(START_ONLY);
	});

	it("keeps the wait through a same-session patch that omits it, and ends it on an explicit false", async () => {
		const { container } = render(LiveView);
		deliverStatus({ automatic_start_pending: true });
		deliverStatus(IDLE);
		deliverStatus({ updating: null });
		await settle();
		expect(controls(container)).toEqual(STOP_AND_START);

		deliverStatus({ automatic_start_pending: false });
		await settle();
		expect(waitingBand(container)).toBeNull();
		expect(controls(container)).toEqual(START_ONLY);
	});

	it("drops the wait with its link and does not revive it from frames that omit it", async () => {
		const { container } = render(LiveView);
		deliverStatus({ automatic_start_pending: true });
		await settle();
		expect(waitingBand(container)).not.toBeNull();

		dropLink();
		await settle();
		expect(getStatus()?.automatic_start_pending).toBeUndefined();
		expect(waitingBand(container)).toBeNull();

		await restoreLink();
		// The first sign-in frame omits a false wait.
		deliverStatus(IDLE);
		answer("auth.login", { success: true });
		await settle();
		expect(waitingBand(container)).toBeNull();
		answer("streaming.getConfig", {});
		answer("status.getStatus", IDLE);
		await settle();
		expect(waitingBand(container)).toBeNull();
		expect(controls(container)).toEqual(START_ONLY);
		expect(sentCount("streaming.stop")).toBe(0);
		expect(footer(container)).toBe("Ready to go live");

		// The new link's own report still counts.
		deliverStatus({ automatic_start_pending: true });
		await settle();
		expect(controls(container)).toEqual(STOP_AND_START);
		expect(footer(container)).toBe("Automatic start is waiting");
	});

	it("reads a full snapshot without the wait as no wait", async () => {
		const { container } = render(LiveView);
		deliverStatus({ automatic_start_pending: true });
		await settle();
		expect(waitingBand(container)).not.toBeNull();

		ingestPulledStatus(IDLE);
		await settle();
		expect(getStatus()?.automatic_start_pending).toBeUndefined();
		expect(waitingBand(container)).toBeNull();
		expect(footer(container)).toBe("Ready to go live");

		ingestPulledStatus({ ...IDLE, automatic_start_pending: true });
		await settle();
		expect(controls(container)).toEqual(STOP_AND_START);
	});

	it("leaves a live stream its own Stop, then offers the wait's Stop once it ends", async () => {
		const { container } = render(LiveView);
		deliverStatus({
			is_streaming: true,
			stream_lifecycle: "streaming",
			automatic_start_pending: true,
		});
		await settle();
		expect(waitingBand(container)).toBeNull();
		expect(getByTestId(container, "live-bar-stop")).toBeDefined();

		deliverStatus(IDLE);
		await settle();
		const stop = onlyStop(container);
		expect(waitingBand(container)?.contains(stop)).toBe(true);
		await fireEvent.click(stop);
		await settle();
		expect(sentCount("streaming.stop")).toBe(1);
	});

	it("leaves an unconfirmed stream its own Stop, then offers the wait's Stop once settled", async () => {
		const { container } = render(LiveView);
		deliverStatus({
			is_streaming: false,
			stream_lifecycle: "reconciling",
			automatic_start_pending: true,
		});
		await settle();
		const recovery = unconfirmedBand(container);
		expect(recovery?.contains(onlyStop(container))).toBe(true);
		expect(waitingBand(container)).toBeNull();
		expect(footer(container)).toBe("Stream state not confirmed");

		deliverStatus(IDLE);
		await settle();
		expect(unconfirmedBand(container)).toBeNull();
		expect(waitingBand(container)?.contains(onlyStop(container))).toBe(true);
	});

	it("adds no Stop while the device asks for a restart to settle one", async () => {
		const { container } = render(LiveView);
		deliverStatus({
			...IDLE,
			stop_restart_required: true,
			automatic_start_pending: true,
		});
		await settle();
		expect(getByTestId(container, "stop-restart-required")).toBeDefined();
		expect(waitingBand(container)).toBeNull();
		expect(controls(container)).toEqual([]);
	});

	it("says a refused Stop did not cancel the wait, lets it be retried, and forgets it with the wait", async () => {
		const { container } = render(LiveView);
		deliverStatus({ automatic_start_pending: true });
		await settle();
		await fireEvent.click(onlyStop(container));
		await settle();
		answer("streaming.stop", {
			result: "stop_failed",
			reason: "stop_timeout",
			success: false,
		});
		await settle();
		expect(waitingBand(container)?.textContent).toContain(NOT_CANCELLED);
		// Settled operations decay within 4 s; the device still means to start.
		await elapse(5_000);
		await settle();
		expect(waitingBand(container)?.textContent).toContain(NOT_CANCELLED);
		expect(announcement(container)).toBe(NOT_CANCELLED);

		await fireEvent.click(onlyStop(container));
		await settle();
		expect(sentCount("streaming.stop")).toBe(2);
		expect(waitingBand(container)?.textContent).not.toContain(NOT_CANCELLED);
		answer("streaming.stop", {
			result: "stop_failed",
			reason: "stop_timeout",
			success: false,
		});
		deliverStatus({ automatic_start_pending: false });
		await settle();
		expect(waitingBand(container)).toBeNull();

		deliverStatus({ automatic_start_pending: true });
		await settle();
		expect(controls(container)).toEqual(STOP_AND_START);
		expect(waitingBand(container)?.textContent).not.toContain(NOT_CANCELLED);
		expect(sentCount("streaming.stop")).toBe(2);
	});

	it("keeps the second Stop busy when the previous wait's Stop is refused", async () => {
		const { container } = render(LiveView);
		deliverStatus({ automatic_start_pending: true });
		await fireEvent.click(onlyStop(container));
		await settle();
		const [first] = outstanding("streaming.stop");
		if (!first) throw new Error("Missing first Stop");

		socket().deliver({ seq: 1, status: { automatic_start_pending: false } });
		await flush();
		expect(waitingBand(container)).toBeNull();
		socket().deliver({ seq: 2, status: { automatic_start_pending: true } });
		await flush();
		await fireEvent.click(onlyStop(container));
		await settle();
		const requests = outstanding("streaming.stop");
		expect(requests).toHaveLength(2);
		const second = requests[1];
		if (!second) throw new Error("Missing second Stop");
		expect(second.id).not.toBe(first.id);

		const refusal = {
			result: "stop_failed",
			reason: "stop_timeout",
			success: false,
		};
		socket().deliver({ id: first.id, result: refusal });
		await settle();
		expect(outstanding("streaming.stop")).toEqual([second]);
		expect(announcement(container)).toBe("Automatic start is waiting");
		expect(waitingBand(container)?.textContent).not.toContain(NOT_CANCELLED);
		const busy = within(container).getByRole<HTMLButtonElement>("button", {
			name: "Stopping...",
		});
		expect(busy.disabled).toBe(true);
		expect(busy.getAttribute("aria-busy")).toBe("true");

		socket().deliver({ id: second.id, result: refusal });
		await settle();
		expect(outstanding("streaming.stop")).toEqual([]);
		expect(announcement(container)).toBe(NOT_CANCELLED);
		expect(waitingBand(container)?.textContent).toContain(NOT_CANCELLED);
		expect(onlyStop(container).disabled).toBe(false);
		expect(sentCount("streaming.stop")).toBe(2);
	});

	it("never lets an earlier press mark a later wait, across a reply or a lost link", async () => {
		const { container } = render(LiveView);
		deliverStatus({ automatic_start_pending: true });
		await settle();
		await fireEvent.click(onlyStop(container));
		await settle();
		deliverStatus({ automatic_start_pending: false });
		deliverStatus({ automatic_start_pending: true });
		await settle();
		expect(controls(container)).toEqual(STOP_AND_START);
		answer("streaming.stop", {
			result: "stop_failed",
			reason: "stop_timeout",
			success: false,
		});
		await settle();
		expect(waitingBand(container)?.textContent).not.toContain(NOT_CANCELLED);

		await fireEvent.click(onlyStop(container));
		await settle();
		dropLink();
		await settle();
		await restoreLink();
		answer("auth.login", { success: true });
		await settle();
		answer("streaming.getConfig", {});
		answer("status.getStatus", { ...IDLE, automatic_start_pending: true });
		await settle();
		expect(controls(container)).toEqual(STOP_AND_START);
		expect(waitingBand(container)?.textContent).not.toContain(NOT_CANCELLED);
		expect(sentCount("streaming.stop")).toBe(2);
	});

	it("never claims an acknowledged Stop worked while the device still reports the wait", async () => {
		const { container } = render(LiveView);
		deliverStatus({ automatic_start_pending: true });
		await settle();
		await fireEvent.click(onlyStop(container));
		await settle();
		answer("streaming.stop", { success: true, result: "stopped" });
		await settle();
		expect(waitingBand(container)).not.toBeNull();
		expect(footer(container)).toBe("Automatic start is waiting");

		await elapse(16_000);
		await settle();
		expect(waitingBand(container)?.textContent).toContain(STILL_WAITING);
		expect(onlyStop(container).disabled).toBe(false);
		await elapse(5_000);
		await settle();
		expect(waitingBand(container)?.textContent).toContain(STILL_WAITING);
		expect(sentCount("streaming.stop")).toBe(1);
	});
});
