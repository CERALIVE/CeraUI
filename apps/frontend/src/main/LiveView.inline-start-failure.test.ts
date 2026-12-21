// @vitest-environment jsdom
import type { Notification } from "@ceraui/rpc/schemas";
import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { toast } from "svelte-sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DESKTOP_CHROME_QUERY } from "$lib/layout";
import {
	destroyAsyncOperations,
	initAsyncOperations,
	sweepOperations,
} from "$lib/rpc/async-operation.svelte";
import { rpc } from "$lib/rpc/client";
import {
	destroyStreamingOptimism,
	revertStreamingOptimismFailure,
} from "$lib/rpc/streaming-optimism.svelte";
import {
	clearRequestedDialog,
	getRequestedDialogContext,
} from "$lib/stores/dialog-request.svelte";
import {
	clearNotifications,
	getActive,
	getPersistent,
	push,
	replay,
} from "$lib/stores/notifications.svelte";
import {
	holdStartFailureNotice,
	releaseStartFailureNotice,
} from "$lib/streaming/start-failure-presentation.svelte";
import { streamLifecycleFixture as device } from "../tests/fixtures/reactive-stream-lifecycle.svelte";
import { installJsdomShims } from "../tests/fixtures/real-cockpit-harness";
import { en } from "../tests/helpers/catalog";
import LiveView from "./LiveView.svelte";
import LayoutToastHost from "./layout/LayoutToastHost.svelte";

vi.mock("$lib/config", () => ({
	navElements: { network: { label: "Network" } },
}));
vi.mock("$lib/rpc/client", async (original) => ({
	...(await original<typeof import("$lib/rpc/client")>()),
	rpc: { streaming: { start: vi.fn(), stop: vi.fn() } },
}));
vi.mock("$lib/rpc/subscriptions.svelte", async (original) =>
	(await import("../tests/fixtures/real-cockpit-harness")).subscriptionsMock(
		await original<typeof import("$lib/rpc/subscriptions.svelte")>(),
		vi.fn(),
	),
);
vi.mock("$lib/stores/navigation-lazy", () => ({
	navigateToDestination: vi.fn(),
}));
const noop = vi.hoisted(
	() => async () => import("../tests/fixtures/Noop.svelte"),
);
vi.mock("$main/live/IdleCockpit.svelte", noop);
vi.mock("$main/live/LiveCockpit.svelte", noop);
vi.mock("$main/live/CapabilityTierBanner.svelte", noop);
vi.mock("$lib/components/custom/ComingSoon.svelte", noop);

const copy =
	"Stream failed to start: streaming engine unavailable (1/5 attempts). Open Settings → System Logs for details.";
function failure(attemptId: string): Notification {
	return {
		name: "stream_start_failed",
		type: "error",
		msg: "Untranslated fallback",
		key: "notifications.streamStartEngineUnavailableFailed",
		params: { attemptId, attempt: 1, maxAttempts: 5 },
		is_dismissable: true,
		is_persistent: false,
		duration: 0,
	};
}

const desktop = Object.assign(new EventTarget(), {
	matches: false,
	media: DESKTOP_CHROME_QUERY,
	onchange: null,
	addListener: vi.fn(),
	removeListener: vi.fn(),
});
function resize(wide: boolean) {
	desktop.matches = wide;
	flushSync(() => desktop.dispatchEvent(new Event("change")));
}
function hold() {
	device.lifecycle = "reconciling";
	flushSync();
	return screen.getByTestId("unconfirmed-stream-band");
}
function advance(ms: number) {
	flushSync(() => vi.advanceTimersByTime(ms));
}
function inline() {
	const band = screen.getByTestId("unconfirmed-stream-band");
	expect(within(band).getAllByRole("button")).toEqual([
		screen.getByTestId("unconfirmed-stream-stop"),
	]);
	expect(band.nextElementSibling?.textContent).toContain(copy);
	const group = screen.getByTestId("inline-start-failure");
	expect(band.nextElementSibling).toBe(group);
	expect(screen.getAllByText(copy)).toHaveLength(1);
	return within(group);
}

let removeLayout: () => void;
beforeEach(() => {
	vi.clearAllMocks();
	vi.useFakeTimers();
	installJsdomShims(vi.fn());
	device.reset();
	device.lifecycle = "idle";
	desktop.matches = false;
	const media = window.matchMedia;
	vi.spyOn(window, "matchMedia").mockImplementation((query) =>
		query === desktop.media ? desktop : media(query),
	);
	initAsyncOperations();
	removeLayout = render(LayoutToastHost).unmount;
});
afterEach(() => {
	clearNotifications();
	clearRequestedDialog();
	toast.dismiss();
	flushSync();
	advance(250);
	destroyAsyncOperations();
	destroyStreamingOptimism();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it("#775 moves the visible failure below Stop without restarting its paused lifetime", async () => {
	const live = render(LiveView);
	push(failure("first"));
	flushSync();
	const floating = screen.getByText(copy).closest("ol");
	if (!floating) throw new Error("Missing initial toast");
	advance(1000);
	await fireEvent.mouseEnter(floating, { clientX: 1 });
	advance(5000);
	await fireEvent.mouseLeave(floating, { clientX: 50 });
	expect(getActive()).toHaveLength(1);
	hold();
	const action = inline().getByRole("button", {
		name: en.notifications.viewLogs,
	});
	advance(1000);
	await fireEvent.mouseEnter(action.closest("ol") ?? action, { clientX: 1 });
	advance(6000);
	await fireEvent.mouseLeave(action.closest("ol") ?? action, { clientX: 50 });
	resize(true);
	expect(screen.queryByTestId("inline-start-failure")).toBeNull();
	expect(screen.getAllByText(copy)).toHaveLength(1);
	resize(false);
	inline();
	await live.unmount();
	expect(screen.queryByTestId("inline-start-failure")).toBeNull();
	expect(screen.getAllByText(copy)).toHaveLength(1);
	render(LiveView);
	advance(1999);
	inline();
	advance(1);
	expect(getActive()).toEqual([]);
	advance(250);
	expect(screen.queryByText(copy)).toBeNull();
});

it("#775 keeps distinct attempts, dismiss rights, archive and original log moment", async () => {
	render(LiveView);
	hold();
	const at = Date.now();
	const notice = { ...failure("held"), is_dismissable: false, duration: 30 };
	push(notice);
	flushSync();
	advance(500);
	replay([notice]);
	push({ ...failure("other"), key: "unknown", msg: "Second attempt" });
	push({ ...notice, name: "other", key: "unknown", msg: "Unrelated" });
	flushSync();
	expect(screen.getAllByText(copy)).toHaveLength(1);
	const group = inline();
	expect(group.getByText("Second attempt")).toBeDefined();
	expect(group.queryByText("Unrelated")).toBeNull();
	expect(screen.getByText("Unrelated")).toBeDefined();
	expect(getPersistent()).toEqual([]);
	const dismiss = { name: en.notifications.panel.dismiss };
	await fireEvent.click(group.getByRole("button", dismiss));
	advance(250);
	expect(screen.queryByText("Second attempt")).toBeNull();
	expect(inline().queryByRole("button", dismiss)).toBeNull();
	await fireEvent.click(
		group.getByRole("button", { name: en.notifications.viewLogs }),
	);
	expect(getRequestedDialogContext()).toEqual({ tab: "raw", at });
	device.lifecycle = "idle";
	flushSync();
	advance(250);
	expect(screen.queryByText(copy)).toBeNull();
	expect(getActive().map((entry) => entry.name)).toEqual(["other"]);
});

it("#775 ignores a stale dismissal after relocation and a legacy notice replacement", () => {
	render(LiveView);
	const original = vi.spyOn(toast, "error");
	const { params, ...legacy } = failure("legacy");
	push({ ...legacy, msg: "First", key: "unknown" });
	flushSync();
	const stale = original.mock.lastCall?.[1]?.onDismiss;
	if (!stale) throw new Error("Missing dismissal callback");
	advance(100);
	hold();
	push({ ...legacy, params: { attempt: 1, maxAttempts: 5 } });
	flushSync();
	stale({ id: legacy.name, type: "error" });
	flushSync();
	expect(getActive().map((entry) => entry.text)).toEqual([copy]);
	inline();
});

it("#775 retains a blocked manual retry independently through Stop timeout and settlement", async () => {
	render(LiveView);
	revertStreamingOptimismFailure({
		attemptId: "manual",
		class: "start_timeout",
		phase: "connect",
		retriable: true,
	});
	flushSync();
	const retry = { name: en.live.startFailure.action.tryAgain };
	expect(screen.getByRole("button", retry)).toBeDefined();
	push({ ...failure("automatic"), duration: 30 });
	flushSync();
	const band = hold();
	vi.mocked(rpc.streaming.stop).mockResolvedValueOnce({
		success: true,
		result: "stopping",
	});
	await fireEvent.click(within(band).getByRole("button"));
	await fireEvent.click(inline().getByRole("button", retry));
	expect(rpc.streaming.start).not.toHaveBeenCalled();
	const blocked = en.live.startFailure.actionUnavailable;
	expect(inline().getByText(blocked)).toBeDefined();
	sweepOperations(Date.now() + 16_000);
	flushSync();
	expect(band.dataset.phase).toBe("timed_out");
	expect(inline().getByText(blocked)).toBeDefined();
	device.lifecycle = "idle";
	flushSync();
	expect(screen.queryByTestId("inline-start-failure")).toBeNull();
	expect(screen.getByText(blocked)).toBeDefined();
	advance(31_000);
	expect(screen.queryByText(copy)).toBeNull();
	expect(screen.getByRole("button", retry)).toBeDefined();
	expect(rpc.streaming.stop).toHaveBeenCalledTimes(1);
});

it.each(["logs", "expiry"])(
	"#775 presents the manual start-rpc failure once during reconciliation: %s",
	async (outcome) => {
		render(LiveView);
		const band = hold();
		const attemptId = `manual-rpc-${outcome}`;
		holdStartFailureNotice();
		const at = Date.now();
		try {
			push(failure(attemptId));
			flushSync();
			revertStreamingOptimismFailure({
				attemptId,
				class: "engine_unavailable",
				phase: "start-rpc",
				retriable: false,
			});
			flushSync();
		} finally {
			await releaseStartFailureNotice();
		}
		flushSync();
		expect(getActive()).toEqual([]);
		const message = `${en.live.startFailure.class.engine_unavailable} ${en.live.unconfirmedStream.body}`;
		expect(screen.getAllByText(message)).toHaveLength(1);
		expect(screen.queryByText(copy)).toBeNull();
		expect(band.nextElementSibling?.textContent).toContain(message);
		const group = within(screen.getByTestId("inline-start-failure"));
		advance(3999);
		const logs = group.getByRole("button", { name: en.notifications.viewLogs });
		if (outcome === "logs") {
			await fireEvent.click(logs);
			expect(getRequestedDialogContext()).toEqual({ tab: "raw", at });
		} else {
			advance(1);
			expect(toast.getActiveToasts()).toHaveLength(0);
		}
		advance(250);
		expect(screen.queryByText(message)).toBeNull();
	},
);

it.each([true, false])(
	"#775 resumes only the unspent duration on touch cancel, dismissible=%s",
	async (dismissible) => {
		render(LiveView);
		hold();
		push({ ...failure(`touch-${dismissible}`), is_dismissable: dismissible });
		flushSync();
		advance(1000);
		const text = inline().getByText(copy);
		Object.defineProperty(text, "setPointerCapture", { value: vi.fn() });
		const pointer = { pointerId: 7, pointerType: "touch" };
		await fireEvent.pointerDown(text, pointer);
		advance(5000);
		expect(getActive()).toHaveLength(1);
		await fireEvent.pointerCancel(text, pointer);
		advance(2000);
		if (dismissible) resize(true);
		advance(999);
		expect(getActive()).toHaveLength(1);
		advance(1);
		expect(getActive()).toEqual([]);
	},
);

it.each([true, false])(
	"#775 uses replacement dismissal rights on the same legacy ID: %s",
	async (allowed) => {
		render(LiveView);
		hold();
		const { params, ...legacy } = failure("legacy");
		const notice = { ...legacy, params: { attempt: 1, maxAttempts: 5 } };
		push({ ...notice, is_dismissable: !allowed });
		flushSync();
		advance(100);
		push({ ...notice, is_dismissable: allowed });
		flushSync();
		const group = inline();
		expect(group.getByText(copy).closest("li")?.dataset.dismissible).toBe(
			String(allowed),
		);
		const close = group.queryByRole("button", {
			name: en.notifications.panel.dismiss,
		});
		expect(Boolean(close)).toBe(allowed);
		if (close) await fireEvent.click(close);
		expect(getActive()).toHaveLength(allowed ? 0 : 1);
	},
);

it("#775 discounts the Alt+T pause when moving a failure after Escape", async () => {
	render(LiveView);
	push(failure("hotkey"));
	flushSync();
	advance(1000);
	await fireEvent.keyDown(document, { altKey: true, code: "KeyT" });
	expect(document.activeElement).toBe(screen.getByText(copy).closest("ol"));
	advance(5000);
	expect(getActive()).toHaveLength(1);
	await fireEvent.keyDown(document, { code: "Escape" });
	advance(1000);
	hold();
	advance(1999);
	inline();
	advance(1);
	expect(getActive()).toEqual([]);
});

function ordinary() {
	push({ ...failure("ordinary"), name: "saved", key: "unknown", msg: "Saved" });
	flushSync();
	const list = screen.getByText("Saved").closest("ol");
	if (!list) throw new Error("Missing ordinary notification list");
	return list;
}

it("#775 gives Alt+T to ordinary notifications once and Escape releases their pause", async () => {
	render(LiveView);
	hold();
	push(failure("keyboard"));
	const list = ordinary();
	advance(1000);
	await fireEvent.keyDown(document, { altKey: true, code: "KeyT" });
	expect(document.activeElement).toBe(list);
	advance(4000);
	expect(screen.queryByText(copy)).toBeNull();
	expect(screen.getByText("Saved")).toBeDefined();
	await fireEvent.keyDown(document, { code: "Escape" });
	advance(2999);
	expect(getActive().map((notice) => notice.name)).toEqual(["saved"]);
	advance(1);
	expect(getActive()).toEqual([]);
});

it("#775 preserves a paused arrival through relocation", async () => {
	render(LiveView);
	const list = ordinary();
	await fireEvent.mouseEnter(list, { clientX: 1 });
	push(failure("arrived-paused"));
	flushSync();
	advance(5000);
	await fireEvent.mouseLeave(list, { clientX: 50 });
	hold();
	advance(3999);
	inline();
	advance(1);
	expect(getActive()).toEqual([]);
});

it("#775 pauses on entry to an already pressed destination until release", async () => {
	render(LiveView);
	const list = ordinary();
	hold();
	push(failure("move-paused"));
	flushSync();
	advance(1000);
	await fireEvent.pointerDown(list, { pointerId: 2 });
	resize(true);
	advance(5000);
	await fireEvent.pointerUp(list, { pointerId: 2 });
	resize(false);
	advance(2999);
	inline();
	advance(1);
	expect(getActive()).toEqual([]);
});

const legacy = {
	...failure("unkeyed"),
	params: { attempt: 1, maxAttempts: 5 },
};

it.each([0, 7])(
	"#775 gives the legacy replacement its own %d second lifetime",
	(duration) => {
		render(LiveView);
		hold();
		push({ ...legacy, duration: 10 });
		flushSync();
		advance(1000);
		push({ ...legacy, duration });
		flushSync();
		advance(duration === 0 ? 3999 : 6999);
		inline();
		advance(1);
		expect(getActive()).toEqual([]);
	},
);

it("#775 replaces logs, navigation and secondary actions without stale callbacks", async () => {
	render(LiveView);
	hold();
	push(legacy);
	flushSync();
	const old = toast.getActiveToasts()[0];
	const activate = old?.action;
	if (!old?.onDismiss || !activate || typeof activate === "function") {
		throw new Error("Missing initial dismissal or log action");
	}
	const logs = { name: en.notifications.viewLogs };
	const retained = inline().getByRole("button", logs);
	if (!(retained instanceof HTMLButtonElement))
		throw new Error("Missing log button");
	const originalButton = retained;
	const click = new (class extends MouseEvent {
		override get currentTarget() {
			return originalButton;
		}
	})("click");
	advance(50);
	push({
		...legacy,
		action: {
			schema: 1,
			kind: "navigate",
			target: "updates-dialog",
			labelKey: "notifications.openUpdates",
		},
	});
	flushSync();
	expect(inline().getByRole("button", logs)).toBeDefined();
	advance(50);
	push({ ...legacy, key: "unknown", msg: "No action" });
	flushSync();
	const group = within(screen.getByTestId("inline-start-failure"));
	expect(group.getByText("No action")).toBeDefined();
	expect(group.queryByRole("button", logs)).toBeNull();
	expect(
		group.queryByRole("button", { name: en.notifications.openUpdates }),
	).toBeNull();
	const at = Date.now();
	// Two arrivals in one millisecond are different records.
	push(legacy);
	flushSync();
	activate.onClick(click);
	old.onDismiss(old);
	flushSync();
	expect(getRequestedDialogContext()).toBeUndefined();
	expect(getActive()).toHaveLength(1);
	await fireEvent.click(inline().getByRole("button", logs));
	expect(getRequestedDialogContext()).toEqual({ tab: "raw", at });
	expect(getActive()).toEqual([]);
});

it("#775 rejects a stale dismissal even with a shared arrival millisecond", () => {
	render(LiveView);
	hold();
	push(legacy);
	flushSync();
	const old = toast.getActiveToasts()[0];
	if (!old?.onDismiss) throw new Error("Missing dismissal");
	push({ ...legacy, key: "unknown", msg: "Replacement" });
	flushSync();
	old.onDismiss(old);
	flushSync();
	expect(getActive().map((notice) => notice.text)).toEqual(["Replacement"]);
	expect(screen.getByText("Replacement")).toBeDefined();
});

it("#775 drops the old log link completely and restores only the new log moment", async () => {
	render(LiveView);
	hold();
	const logs = { name: en.notifications.viewLogs };
	push({ ...legacy, duration: 30 });
	flushSync();
	expect(inline().getByRole("button", logs)).toBeDefined();
	advance(100);
	push({ ...legacy, key: "unknown", msg: "Camera offline", duration: 30 });
	flushSync();
	expect(screen.getByText("Camera offline")).toBeDefined();
	expect(screen.queryByRole("button", logs)).toBeNull();
	const [card] = toast.getActiveToasts();
	expect(card?.action).toBeUndefined();
	expect(card?.cancel).toBeUndefined();
	expect(card?.description).toBeUndefined();
	expect(card?.class).toBeUndefined();
	advance(100);
	const at = Date.now();
	push({ ...legacy, duration: 30 });
	flushSync();
	await fireEvent.click(inline().getByRole("button", logs));
	expect(getRequestedDialogContext()).toEqual({ tab: "raw", at });
	expect(getActive()).toEqual([]);
	resize(true);
	advance(250);
	expect(screen.queryByText(copy)).toBeNull();
});

it("#775 settles manual log activation even without a renderer onDismiss", async () => {
	render(LiveView);
	hold();
	revertStreamingOptimismFailure({
		attemptId: "manual-action",
		class: "engine_unavailable",
		phase: "start-rpc",
		retriable: false,
	});
	flushSync();
	const logs = { name: en.notifications.viewLogs };
	await fireEvent.click(screen.getByRole("button", logs));
	expect(getRequestedDialogContext()).toEqual({ tab: "raw", at: Date.now() });
	resize(true);
	resize(false);
	advance(250);
	expect(screen.queryByRole("button", logs)).toBeNull();
	expect(toast.getActiveToasts()).toHaveLength(0);
});

it.each(["clear", "teardown", "swipe"])(
	"#775 settles %s before relocation and never revives it",
	async (edge) => {
		render(LiveView);
		hold();
		push(failure(edge));
		flushSync();
		const text = inline().getByText(copy);
		advance(500);
		if (edge === "teardown") {
			await removeLayout();
		} else if (edge === "clear") {
			clearNotifications();
		} else {
			Object.defineProperty(text, "setPointerCapture", { value: vi.fn() });
			const pointer = { pointerId: 1, clientX: 10, clientY: 10 };
			await fireEvent.pointerDown(text, pointer);
			await fireEvent.pointerMove(text, { ...pointer, clientX: 100 });
			await fireEvent.pointerUp(text, { ...pointer, clientX: 100 });
		}
		flushSync();
		expect(getActive()).toEqual([]);
		resize(true);
		if (edge === "teardown") render(LayoutToastHost);
		resize(false);
		advance(250);
		expect(screen.queryByText(copy)).toBeNull();
		push({ ...failure(`next-${edge}`), duration: 10 });
		flushSync();
		advance(4000);
		inline();
		expect(getActive()).toHaveLength(1);
	},
);

async function acquire(list: HTMLOListElement) {
	await fireEvent.keyDown(document, { altKey: true, code: "KeyT" });
	expect(document.activeElement).toBe(list);
}

async function pressEscape() {
	await fireEvent.keyDown(document, { code: "Escape" });
}

it("#775 keeps the keyboard pause when two cards become one amid another dismissal", async () => {
	render(LiveView);
	hold();
	push(failure("keyboard-dismissal"));
	const list = ordinary();
	const other = toast.info("Another card");
	flushSync();
	expect(within(list).getAllByRole("listitem")).toHaveLength(2);
	advance(1000);
	await acquire(list);
	toast.dismiss(other);
	toast.dismiss("stream_start_failed:keyboard-dismissal");
	flushSync();
	advance(250);
	expect(within(list).getAllByRole("listitem")).toHaveLength(1);
	advance(5000);
	expect(getActive().map((notice) => notice.name)).toEqual(["saved"]);
	await pressEscape();
	expect(document.activeElement).toBe(list);
	advance(1000);
	await pressEscape();
	advance(1999);
	expect(getActive()).toHaveLength(1);
	advance(1);
	expect(getActive()).toEqual([]);
});

it.each(["ordinary", "managed", "inline"])(
	"#775 keeps %s paused between descendants and releases on external focus",
	async (kind) => {
		render(LiveView);
		if (kind === "inline") hold();
		const notice = failure(`focus-${kind}`);
		push(kind === "ordinary" ? { ...notice, name: "ordinary" } : notice);
		flushSync();
		const list = screen.getByText(copy).closest("ol");
		if (!list) throw new Error("Missing notification list");
		const card = within(list).getByRole("listitem");
		const logs = within(list).getByRole("button", {
			name: en.notifications.viewLogs,
		});
		advance(1000);
		await acquire(list);
		flushSync(() => card.focus());
		expect(document.activeElement).toBe(card);
		flushSync(() => logs.focus());
		expect(document.activeElement).toBe(logs);
		advance(5000);
		expect(getActive()).toHaveLength(1);
		const elsewhere = document.createElement("button");
		document.body.append(elsewhere);
		try {
			flushSync(() => elsewhere.focus());
			expect(document.activeElement).toBe(elsewhere);
			advance(2999);
			expect(getActive()).toHaveLength(1);
			advance(1);
			expect(getActive()).toEqual([]);
		} finally {
			elsewhere.remove();
		}
	},
);

it("#775 Escape releases keyboard ownership but not a real hover", async () => {
	const list = ordinary();
	advance(1000);
	await acquire(list);
	await fireEvent.mouseEnter(list, { clientX: 10 });
	await pressEscape();
	expect(document.activeElement).toBe(list);
	advance(5000);
	expect(getActive()).toHaveLength(1);
	await fireEvent.mouseLeave(list, { clientX: 80 });
	advance(2999);
	expect(getActive()).toHaveLength(1);
	advance(1);
	expect(getActive()).toEqual([]);
});

it.each(["update", "revive"])(
	"#775 defers same-ID %s until Escape and spends exactly its new duration",
	async (kind) => {
		const closed = vi.fn();
		const id = toast.info("First version", { duration: 2000 });
		flushSync();
		const list = screen.getByText("First version").closest("ol");
		if (!list) throw new Error("Missing initial list");
		advance(500);
		await acquire(list);
		if (kind === "revive") {
			toast.dismiss(id);
			flushSync();
			advance(50);
		}
		toast.info("Updated version", { id, duration: 3500, onAutoClose: closed });
		flushSync();
		advance(5000);
		expect(closed).not.toHaveBeenCalled();
		expect(screen.getByText("Updated version").closest("ol")).toBe(list);
		await pressEscape();
		advance(3499);
		expect(closed).not.toHaveBeenCalled();
		advance(1);
		expect(closed).toHaveBeenCalledTimes(1);
	},
);

it.each([
	["update", "expiry"],
	["update", "normal update"],
	["revive", "expiry"],
	["revive", "normal update"],
])(
	"#775 gives a paused same-ID zero-duration %s the full default lifetime after Escape, then %s",
	async (kind, then) => {
		const closed = vi.fn();
		const id = toast.info("First version", { duration: 2000 });
		flushSync();
		const list = screen.getByText("First version").closest("ol");
		if (!list) throw new Error("Missing initial list");
		advance(500);
		await acquire(list);
		if (kind === "revive") {
			toast.dismiss(id);
			flushSync();
			advance(50);
		}
		toast.info("Zero version", { id, duration: 0, onAutoClose: closed });
		flushSync();
		advance(5000);
		expect(closed).not.toHaveBeenCalled();
		expect(screen.getByText("Zero version").closest("ol")).toBe(list);
		await pressEscape();
		advance(3999);
		expect(closed).not.toHaveBeenCalled();
		if (then === "normal update") {
			toast.info("Zero again", { id, duration: 0, onAutoClose: closed });
			flushSync();
			advance(3999);
			expect(closed).not.toHaveBeenCalled();
			expect(screen.getByText("Zero again")).toBeDefined();
		}
		advance(1);
		expect(closed).toHaveBeenCalledTimes(1);
	},
);

it.each(["hover", "press"] as const)(
	"#775 never carries a %s pause across a removed list",
	async (pause) => {
		const list = ordinary();
		if (pause === "hover") await fireEvent.mouseEnter(list);
		else await fireEvent.pointerDown(list, { pointerId: 2 });
		toast.dismiss("saved");
		flushSync();
		advance(250);
		expect(list.isConnected).toBe(false);
		push(failure(`after-${pause}-list-loss`));
		flushSync();
		expect(screen.getByText(copy).closest("ol")).not.toBe(list);
		advance(3999);
		expect(getActive()).toHaveLength(1);
		advance(1);
		expect(getActive()).toEqual([]);
		advance(250);
		expect(screen.queryByText(copy)).toBeNull();
	},
);

it("#775 never carries a press to a new ordinary list", async () => {
	const list = ordinary();
	await fireEvent.pointerDown(list, { pointerId: 2 });
	toast.dismiss("saved");
	flushSync();
	advance(250);
	expect(list.isConnected).toBe(false);
	const closed = vi.fn();
	toast.info("Next notice", { duration: 4000, onAutoClose: closed });
	flushSync();
	advance(3999);
	expect(closed).not.toHaveBeenCalled();
	advance(1);
	expect(closed).toHaveBeenCalledTimes(1);
});

it("#775 never carries Alt+T across an empty or removed list", async () => {
	await fireEvent.keyDown(document, { altKey: true, code: "KeyT" });
	const list = ordinary();
	advance(4000);
	expect(getActive()).toEqual([]);
	advance(250);
	expect(list.isConnected).toBe(false);
	const next = ordinary();
	await acquire(next);
	toast.dismiss("saved");
	flushSync();
	advance(250);
	expect(next.isConnected).toBe(false);
	push(failure("after-list-loss"));
	flushSync();
	advance(3999);
	expect(getActive()).toHaveLength(1);
	advance(1);
	expect(getActive()).toEqual([]);
});
