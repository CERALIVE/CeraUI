import type {
	DeviceEvent,
	EventListInput,
	EventListOutput,
	LogAroundInput,
	LogAroundOutput,
} from "@ceraui/rpc/schemas";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BOOT_IDS } from "./__fixtures__/boots";
import {
	aroundPage,
	EVENT_AT,
	event,
	eventPage,
	EVENT_RING_EPOCH as KEPT_RING,
} from "./__fixtures__/events";
import { EventsView } from "./events-view.svelte";

type Feed = (events: DeviceEvent[]) => void;

afterEach(() => {
	vi.restoreAllMocks();
});

function setup(bootId: string | null = null) {
	const list = vi.fn<(input: EventListInput) => Promise<EventListOutput>>();
	const around = vi.fn<(input: LogAroundInput) => Promise<LogAroundOutput>>();
	let feed: Feed | undefined;
	const setFeedListener = vi.fn((listener: Feed | undefined) => {
		feed = listener;
	});
	const view = new EventsView({ list, around, setFeedListener }, bootId);
	const push = (...events: DeviceEvent[]) => feed?.(events);
	return { view, list, around, setFeedListener, push };
}

function quietErrors() {
	return vi.spyOn(console, "error").mockImplementation(() => {});
}

const ids = (view: EventsView) => view.events.map((item) => item.seq);
const e = (seq: number, extra: Partial<DeviceEvent> = {}) =>
	event(seq, "internet_lost", {}, extra);

// Rows 400 to 101 of 500 retained events, after paging past the 300-row window.
async function browsing(bootId: string | null = null, epoch = KEPT_RING) {
	const harness = setup(bootId);
	const range = (high: number) =>
		Array.from({ length: 100 }, (_, i) => e(high - i));
	for (const high of [500, 400, 300, 200])
		harness.list.mockResolvedValueOnce(
			eventPage(range(high), {
				headSeq: 500,
				nextBeforeSeq: high - 99,
				retainedFromSeq: 1,
				epoch,
			}),
		);
	await harness.view.reload();
	for (const _page of [1, 2, 3]) await harness.view.loadOlder();
	expect(harness.view.browsingHistory).toBe(true);
	return harness;
}

const NEW_RING = "6a1b9c3d-2e4f-4a5b-8c6d-7e8f9a0b1c2d";
// A different event under a seq, and so an id, that a cleared ring used before.
const refill = (seq: number) =>
	e(seq, { code: "internet_restored", at: EVENT_AT + 1_000_000 + seq });

function reconnect(view: EventsView): void {
	view.connectionChanged("disconnected");
	view.connectionChanged("connected");
}

it("keeps only the newest 300 rows as live events pass the display cap", async () => {
	const { view, list, push } = setup();
	list.mockResolvedValueOnce(eventPage([e(1)]));
	await view.reload();

	for (let seq = 2; seq <= 304; seq++) push(e(seq));

	expect(ids(view)).toEqual(Array.from({ length: 300 }, (_, i) => 304 - i));
});

// No boot pick in these tests: every View raw logs stays current.
const current = () => true;

describe("EventsView: the first page", () => {
	it("reads the newest page with only a limit when nothing is filtered", async () => {
		const { view, list } = setup();
		list.mockResolvedValue(eventPage([e(3), e(2), e(1)]));

		await view.reload();

		expect(list).toHaveBeenCalledExactlyOnceWith({ limit: 100 });
		expect(ids(view)).toEqual([3, 2, 1]);
		expect(view.loading).toBeNull();
		expect(view.failed).toBeNull();
		expect(view.nextBeforeSeq).toBeNull();
	});

	it("starts on the boot chosen in the boot picker", async () => {
		const { view, list } = setup(BOOT_IDS.clean);
		list.mockResolvedValue(eventPage([]));

		await view.reload();

		expect(list).toHaveBeenCalledExactlyOnceWith({
			limit: 100,
			bootId: BOOT_IDS.clean,
		});
		expect(view.filter).toEqual({
			families: [],
			problemsOnly: false,
			bootId: BOOT_IDS.clean,
		});
	});

	it("is loading, with no rows, until the page arrives", async () => {
		const { view, list } = setup();
		const reply = Promise.withResolvers<EventListOutput>();
		list.mockReturnValue(reply.promise);

		const read = view.reload();
		expect(view.loading).toBe("first");
		expect(view.events).toEqual([]);

		reply.resolve(eventPage([e(1)], { nextBeforeSeq: 1 }));
		await read;
		expect(view.loading).toBeNull();
		expect(view.nextBeforeSeq).toBe(1);
	});

	it("states a failed read and keeps no rows from before it", async () => {
		const { view, list } = setup();
		const errors = quietErrors();
		list.mockResolvedValueOnce(eventPage([e(1)], { nextBeforeSeq: 1 }));
		await view.reload();
		const failure = new Error("Request timeout: events.list");
		list.mockRejectedValueOnce(failure);

		await view.reload();

		expect(view.failed).toBe("first");
		expect(view.events).toEqual([]);
		expect(view.nextBeforeSeq).toBeNull();
		expect(view.loading).toBeNull();
		expect(errors).toHaveBeenCalledOnce();
		expect(errors).toHaveBeenCalledWith(expect.stringMatching(/\S/), failure);
	});

	it("turns a client that throws at once into a failed read", async () => {
		const { view, list } = setup();
		quietErrors();
		list.mockImplementation(() => {
			throw new TypeError(
				"Cannot read properties of undefined (reading 'list')",
			);
		});

		await view.reload();

		expect(view.failed).toBe("first");
	});

	it("clears the failure when it reads again", async () => {
		const { view, list } = setup();
		quietErrors();
		list.mockRejectedValueOnce(new Error("down"));
		await view.reload();
		list.mockResolvedValueOnce(eventPage([e(4)]));

		await view.reload();

		expect(view.failed).toBeNull();
		expect(ids(view)).toEqual([4]);
	});

	it("lets only the newest read settle", async () => {
		const { view, list } = setup();
		const errors = quietErrors();
		const slow = Promise.withResolvers<EventListOutput>();
		const slowFailure = Promise.withResolvers<EventListOutput>();
		list
			.mockReturnValueOnce(slow.promise)
			.mockReturnValueOnce(slowFailure.promise)
			.mockResolvedValueOnce(eventPage([e(9)]));

		const first = view.reload();
		const second = view.reload();
		const third = view.reload();
		await third;
		slow.resolve(eventPage([e(1)], { nextBeforeSeq: 1 }));
		slowFailure.reject(new Error("late"));
		await Promise.all([first, second]);

		expect(ids(view)).toEqual([9]);
		expect(view.nextBeforeSeq).toBeNull();
		expect(view.failed).toBeNull();
		expect(view.loading).toBeNull();
		expect(errors).not.toHaveBeenCalled();
	});
});

describe("EventsView: filters", () => {
	it("sends one family per selected chip and drops a chip when it is selected again", async () => {
		const { view, list } = setup();
		list.mockResolvedValue(eventPage([]));

		view.toggleFamily("stream");
		view.toggleFamily("network");
		view.toggleFamily("stream");
		view.toggleFamily("network");
		await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(4));

		expect(list.mock.calls.map(([input]) => input)).toEqual([
			{ limit: 100, families: ["stream"] },
			{ limit: 100, families: ["stream", "network"] },
			{ limit: 100, families: ["network"] },
			{ limit: 100 },
		]);
	});

	it("sends problemsOnly only while Problems only is on", () => {
		const { view, list } = setup();
		list.mockResolvedValue(eventPage([]));

		view.setProblemsOnly(true);
		view.setProblemsOnly(false);

		expect(list.mock.calls.map(([input]) => input)).toEqual([
			{ limit: 100, problemsOnly: true },
			{ limit: 100 },
		]);
	});

	it("reads the chosen boot, and choosing the same boot again reads nothing", () => {
		const { view, list } = setup();
		list.mockResolvedValue(eventPage([]));

		view.setBoot(BOOT_IDS.unclean);
		view.setBoot(BOOT_IDS.unclean);
		view.setBoot(null);
		view.setBoot(null);

		expect(list.mock.calls.map(([input]) => input)).toEqual([
			{ limit: 100, bootId: BOOT_IDS.unclean },
			{ limit: 100 },
		]);
	});

	it("Show all events clears every filter in one read", () => {
		const { view, list } = setup(BOOT_IDS.clean);
		list.mockResolvedValue(eventPage([]));
		view.toggleFamily("update");
		view.setProblemsOnly(true);
		list.mockClear();

		view.showAll();

		expect(list).toHaveBeenCalledExactlyOnceWith({ limit: 100 });
		expect(view.filter).toEqual({
			families: [],
			problemsOnly: false,
			bootId: null,
		});
	});

	it("reports whether anything narrows the list", () => {
		const { view, list } = setup();
		list.mockResolvedValue(eventPage([]));
		expect(view.filtered).toBe(false);
		view.toggleFamily("device");
		expect(view.filtered).toBe(true);
		view.toggleFamily("device");
		view.setProblemsOnly(true);
		expect(view.filtered).toBe(true);
		view.setProblemsOnly(false);
		view.setBoot(BOOT_IDS.clean);
		expect(view.filtered).toBe(true);
		view.setBoot(null);
		expect(view.filtered).toBe(false);
	});

	it("drops the rows and the next page of the previous filter at once", async () => {
		const { view, list } = setup();
		list.mockResolvedValueOnce(eventPage([e(2), e(1)], { nextBeforeSeq: 1 }));
		await view.reload();
		list.mockReturnValueOnce(new Promise(() => {}));

		view.setProblemsOnly(true);

		expect(view.events).toEqual([]);
		expect(view.nextBeforeSeq).toBeNull();
		expect(view.loading).toBe("first");
	});
});

describe("EventsView: Load older", () => {
	it("pages with beforeSeq and the same filter, appending without repeats", async () => {
		const { view, list } = setup();
		list.mockResolvedValueOnce(
			eventPage([e(5, { severity: "error" }), e(4, { severity: "error" })], {
				nextBeforeSeq: 4,
			}),
		);
		view.setProblemsOnly(true);
		await vi.waitFor(() => expect(view.loading).toBeNull());
		const older = Promise.withResolvers<EventListOutput>();
		list.mockReturnValueOnce(older.promise);

		const read = view.loadOlder();
		expect(view.loading).toBe("older");
		older.resolve(
			eventPage([e(4, { severity: "error" }), e(2, { severity: "error" })], {
				nextBeforeSeq: null,
				headSeq: 5,
			}),
		);
		await read;

		expect(list).toHaveBeenLastCalledWith({
			limit: 100,
			beforeSeq: 4,
			problemsOnly: true,
		});
		expect(ids(view)).toEqual([5, 4, 2]);
		expect(view.nextBeforeSeq).toBeNull();
		expect(view.loading).toBeNull();
	});

	it("does nothing at the end of the history or while a page is being read", async () => {
		const { view, list } = setup();
		list.mockResolvedValueOnce(eventPage([e(1)]));
		await view.reload();
		await expect(view.loadOlder()).resolves.toBeUndefined();
		expect(list).toHaveBeenCalledTimes(1);

		list.mockResolvedValueOnce(eventPage([e(3)], { nextBeforeSeq: 3 }));
		await view.reload();
		list.mockReturnValueOnce(new Promise(() => {}));
		void view.loadOlder();
		await expect(view.loadOlder()).resolves.toBeUndefined();
		expect(list).toHaveBeenCalledTimes(3);
		expect(list).toHaveBeenLastCalledWith({ limit: 100, beforeSeq: 3 });
	});

	it("keeps the rows shown when an older page fails, and can retry it", async () => {
		const { view, list } = setup();
		quietErrors();
		list.mockResolvedValueOnce(eventPage([e(3)], { nextBeforeSeq: 3 }));
		await view.reload();
		list.mockRejectedValueOnce(new Error("down"));

		await view.loadOlder();
		expect(view.failed).toBe("older");
		expect(ids(view)).toEqual([3]);
		expect(view.nextBeforeSeq).toBe(3);

		list.mockResolvedValueOnce(eventPage([e(2)]));
		await view.loadOlder();
		expect(view.failed).toBeNull();
		expect(ids(view)).toEqual([3, 2]);
	});

	it("keeps an older failure while its retry reads, and clears it when the page lands", async () => {
		const { view, list } = setup();
		quietErrors();
		list.mockResolvedValueOnce(eventPage([e(3)], { nextBeforeSeq: 3 }));
		await view.reload();
		list.mockRejectedValueOnce(new Error("down"));
		await view.loadOlder();
		const next = Promise.withResolvers<EventListOutput>();
		list.mockReturnValueOnce(next.promise);

		const retry = view.loadOlder();
		expect(view.loading).toBe("older");
		expect(view.failed).toBe("older");

		next.resolve(eventPage([e(2)]));
		await retry;
		expect(view.failed).toBeNull();
		expect(ids(view)).toEqual([3, 2]);
	});

	it("drops an older page that arrives after the list was read again", async () => {
		const { view, list } = setup();
		list.mockResolvedValueOnce(eventPage([e(3)], { nextBeforeSeq: 3 }));
		await view.reload();
		const older = Promise.withResolvers<EventListOutput>();
		list
			.mockReturnValueOnce(older.promise)
			.mockResolvedValueOnce(eventPage([e(8)]));

		const read = view.loadOlder();
		await view.reload();
		older.resolve(eventPage([e(1)], { nextBeforeSeq: 1 }));
		await read;

		expect(ids(view)).toEqual([8]);
		expect(view.nextBeforeSeq).toBeNull();
	});
});

describe("EventsView: pushed events", () => {
	async function ready(
		events: DeviceEvent[],
		extra: Partial<EventListOutput> = {},
	) {
		const harness = setup();
		harness.list.mockResolvedValueOnce(eventPage(events, extra));
		await harness.view.reload();
		return harness;
	}

	it("puts a new event first and orders by seq, never by time", async () => {
		const { view, push } = await ready([e(2), e(1)]);

		push(e(3, { at: EVENT_AT - 60_000 }));

		expect(ids(view)).toEqual([3, 2, 1]);
	});

	it("never shows an event already in the list twice", async () => {
		const { view, push, list } = await ready([e(2), e(1)]);

		push(e(3), e(3));
		push(e(2));

		expect(ids(view)).toEqual([3, 2, 1]);
		expect(list).toHaveBeenCalledTimes(1);
	});

	it("reads the list again instead of guessing when events were missed", async () => {
		const { view, push, list } = await ready([e(3)]);
		list.mockResolvedValueOnce(eventPage([e(5), e(4), e(3)]));

		push(e(5));
		await vi.waitFor(() => expect(view.loading).toBeNull());

		expect(list).toHaveBeenCalledTimes(2);
		expect(ids(view)).toEqual([5, 4, 3]);
	});

	it("keeps the shown rows through a gap re-read until its first page replaces them", async () => {
		const { view, push, list } = await ready([e(2), e(1)], { headSeq: 2 });
		const reply = Promise.withResolvers<EventListOutput>();
		list.mockReturnValueOnce(reply.promise);
		const shown = view.events;

		push(e(5));
		expect(view.loading).toBe("first");
		expect(view.events).toBe(shown);

		reply.resolve(eventPage([e(5), e(4)], { nextBeforeSeq: 4 }));
		await vi.waitFor(() => expect(view.loading).toBeNull());
		expect(ids(view)).toEqual([5, 4]);
		expect(view.nextBeforeSeq).toBe(4);
	});

	it("keeps no rows from before a gap re-read that fails", async () => {
		const { view, push, list } = await ready([e(2), e(1)], {
			headSeq: 2,
			nextBeforeSeq: 1,
		});
		quietErrors();
		list.mockRejectedValueOnce(new Error("down"));

		push(e(5));
		await vi.waitFor(() => expect(view.loading).toBeNull());

		expect(view.failed).toBe("first");
		expect(view.events).toEqual([]);
		expect(view.nextBeforeSeq).toBeNull();
	});

	it("checks for a gap on every event of a batch", async () => {
		const { push, list } = await ready([e(3)]);
		list.mockReturnValue(new Promise(() => {}));

		push(e(4), e(6));

		expect(list).toHaveBeenCalledTimes(2);
	});

	it("measures gaps from the device's head, not from the rows a filter shows", async () => {
		const { view, push, list } = await ready([], { headSeq: 10 });

		push(e(11));

		expect(list).toHaveBeenCalledTimes(1);
		expect(ids(view)).toEqual([11]);
	});

	it("keeps a push the first page was read too early to include", async () => {
		const { view, push, list } = setup();
		const reply = Promise.withResolvers<EventListOutput>();
		list.mockReturnValue(reply.promise);
		const read = view.reload();

		push(e(7));
		reply.resolve(eventPage([e(6)]));
		await read;

		expect(ids(view)).toEqual([7, 6]);
	});

	it("neither shows nor re-reads for the next push while the first page is being read", async () => {
		const { view, push, list } = setup();
		const reply = Promise.withResolvers<EventListOutput>();
		list.mockReturnValue(reply.promise);
		const read = view.reload();

		push(e(1));
		expect(view.events).toEqual([]);
		reply.resolve(eventPage([e(6)]));
		await read;

		expect(ids(view)).toEqual([6]);
		expect(list).toHaveBeenCalledTimes(1);
	});

	it("re-reads when a push held through the first page skips past that page", async () => {
		const { view, push, list } = setup();
		const reply = Promise.withResolvers<EventListOutput>();
		list
			.mockReturnValueOnce(reply.promise)
			.mockReturnValueOnce(new Promise(() => {}));
		const read = view.reload();

		push(e(8));
		reply.resolve(eventPage([e(6)]));
		await read;

		expect(list).toHaveBeenCalledTimes(2);
		expect(view.loading).toBe("first");
	});

	it("re-reads an empty history when the first push is not seq 1", async () => {
		const { view, push, list } = await ready([], { headSeq: 0 });
		list.mockReturnValueOnce(new Promise(() => {}));

		push(e(2));

		expect(list).toHaveBeenCalledTimes(2);
		expect(view.loading).toBe("first");
	});

	it("admits seq 1 as the first push to an empty history", async () => {
		const { view, push, list } = await ready([], { headSeq: 0 });

		push(e(1));

		expect(list).toHaveBeenCalledTimes(1);
		expect(ids(view)).toEqual([1]);
	});

	it("ignores pushes after a failed first page", async () => {
		const { view, push, list } = setup();
		quietErrors();
		list.mockRejectedValueOnce(new Error("down"));
		await view.reload();

		push(e(1));

		expect(view.events).toEqual([]);
	});

	it("shows only pushed events the filter admits, and still counts the rest", async () => {
		const harness = setup(BOOT_IDS.current);
		harness.list.mockResolvedValue(eventPage([], { headSeq: 1 }));
		harness.view.toggleFamily("network");
		harness.view.setProblemsOnly(true);
		await vi.waitFor(() => expect(harness.view.loading).toBeNull());
		harness.list.mockClear();

		harness.push(
			e(2, { family: "network", severity: "info" }),
			e(3, { family: "stream", severity: "error" }),
			e(4, { family: "network", severity: "error", bootId: BOOT_IDS.clean }),
			e(5, { family: "network", severity: "warning" }),
			e(6, { family: "network", severity: "error" }),
		);

		expect(ids(harness.view)).toEqual([6, 5]);
		expect(harness.list).not.toHaveBeenCalled();
	});
});

describe("EventsView: connection", () => {
	it("keeps older events and their paging position during and after reconnect", async () => {
		const { view, list } = setup();
		const range = (high: number) =>
			Array.from({ length: 100 }, (_, i) => e(high - i));
		for (const high of [500, 400, 300, 200])
			list.mockResolvedValueOnce(
				eventPage(range(high), {
					headSeq: 500,
					nextBeforeSeq: high - 99,
				}),
			);
		await view.reload();
		for (const _page of [1, 2, 3]) await view.loadOlder();
		expect(view.browsingHistory).toBe(true);
		const expected = Array.from({ length: 300 }, (_, i) => 400 - i);
		const reply = Promise.withResolvers<EventListOutput>();
		list.mockReturnValueOnce(reply.promise);
		view.connectionChanged("disconnected");

		view.connectionChanged("connected");
		expect(ids(view)).toEqual(expected);
		reply.resolve(
			eventPage([e(501)], {
				headSeq: 501,
				nextBeforeSeq: 501,
				retainedFromSeq: 1,
			}),
		);
		await vi.waitFor(() => expect(view.loading).toBeNull());
		expect(ids(view)).toEqual(expected);
		expect(view.browsingHistory).toBe(true);
		expect(view.nextBeforeSeq).toBe(101);
		expect(list).toHaveBeenLastCalledWith({ limit: 100 });
	});

	it("marks the list stale while disconnected and reads it again on reconnect", async () => {
		const { view, list } = setup();
		list.mockResolvedValue(eventPage([e(1)]));
		await view.reload();

		view.connectionChanged("disconnected");
		expect(view.stale).toBe(true);
		view.connectionChanged("connecting");
		expect(view.stale).toBe(true);
		expect(list).toHaveBeenCalledTimes(1);

		view.connectionChanged("connected");
		expect(view.stale).toBe(false);
		expect(list).toHaveBeenCalledTimes(2);
	});

	it("does not read again when it was never disconnected", () => {
		const { view, list } = setup();
		view.connectionChanged("connected");
		expect(view.stale).toBe(false);
		expect(list).not.toHaveBeenCalled();
	});

	it("keeps the list stale through a reconnect check that leaves the window, its paging and a pending action alone", async () => {
		const { view, list, around } = await browsing();
		const shown = view.events;
		const reset = view.rowReset;
		around.mockReturnValueOnce(new Promise(() => {}));
		void view.viewRaw(e(150), vi.fn(), current);
		const reply = Promise.withResolvers<EventListOutput>();
		list.mockReturnValueOnce(reply.promise);

		reconnect(view);
		expect(view.stale).toBe(true);
		reply.resolve(eventPage([e(501)], { headSeq: 501, retainedFromSeq: 101 }));
		await vi.waitFor(() => expect(view.loading).toBeNull());

		expect(view.stale).toBe(false);
		expect(view.liveEdgeFailed).toBe(false);
		expect(view.events).toBe(shown);
		expect(view.nextBeforeSeq).toBe(101);
		expect(view.rawLink).toEqual({ id: e(150).id, state: "pending" });
		expect(view.rowReset).toBe(reset);
	});

	it.each([
		{ pending: 150, expires: true },
		{ pending: 250, expires: false },
	])(
		"expires only rows below a newer retained floor on reconnect (pending action on $pending)",
		async ({ pending, expires }) => {
			const { view, list, around } = await browsing();
			const raw = Promise.withResolvers<LogAroundOutput>();
			around.mockReturnValueOnce(raw.promise);
			const open = vi.fn();
			const opening = view.viewRaw(e(pending), open, current);
			list.mockResolvedValueOnce(
				eventPage([e(501)], { headSeq: 501, retainedFromSeq: 201 }),
			);

			reconnect(view);
			await vi.waitFor(() => expect(view.loading).toBeNull());

			expect(ids(view)).toEqual(Array.from({ length: 200 }, (_, i) => 400 - i));
			expect(view.browsingHistory).toBe(true);
			expect(view.nextBeforeSeq).toBe(101);
			expect(view.stale).toBe(false);
			expect(view.rowReset).toEqual({ keepShownFocus: true });
			expect(view.rawLink).toEqual(
				expires ? null : { id: e(pending).id, state: "pending" },
			);
			const page = aroundPage();
			raw.resolve(page);
			await opening;
			expect(open.mock.calls).toEqual(expires ? [] : [[page]]);
		},
	);

	it.each([
		{
			ring: "emptied",
			page: eventPage([], { headSeq: 0, retainedFromSeq: 0 }),
			next: 1,
		},
		{
			ring: "cleared and refilled from seq 1 after a restart",
			page: eventPage([e(2), e(1)], { headSeq: 2, retainedFromSeq: 1 }),
			next: 3,
		},
	])(
		"replaces a window the reconnect check finds $ring and retires its pending action",
		async ({ page, next }) => {
			const { view, list, around, push } = await browsing();
			const raw = Promise.withResolvers<LogAroundOutput>();
			around.mockReturnValueOnce(raw.promise);
			const open = vi.fn();
			const opening = view.viewRaw(e(200), open, current);
			push(e(501));
			expect(view.newWhileBrowsing).toBe(1);
			list.mockResolvedValueOnce(page);

			reconnect(view);
			await vi.waitFor(() => expect(view.loading).toBeNull());

			expect(view.events).toEqual(page.events);
			expect(view.nextBeforeSeq).toBeNull();
			expect(view.newWhileBrowsing).toBe(0);
			expect(view.stale).toBe(false);
			expect(view.rowReset).toEqual({ keepShownFocus: true });
			expect(view.rawLink).toBeNull();
			raw.resolve(aroundPage());
			await opening;
			expect(open).not.toHaveBeenCalled();

			push(e(next));
			expect(view.newWhileBrowsing).toBe(1);
			expect(list).toHaveBeenCalledTimes(5);
		},
	);

	it("replaces a window whose reconnect check finds a lower head that still overlaps it, and retires its pending action", async () => {
		const { view, list, around } = await browsing();
		const raw = Promise.withResolvers<LogAroundOutput>();
		around.mockReturnValueOnce(raw.promise);
		const open = vi.fn();
		const opening = view.viewRaw(e(200), open, current);
		// A clear and a restart refilled the ring to 210, reusing seq 200 and its id.
		const page = eventPage(
			Array.from({ length: 100 }, (_, i) => refill(210 - i)),
			{ headSeq: 210, retainedFromSeq: 1, nextBeforeSeq: 111 },
		);
		expect(page.events).toContainEqual(
			expect.objectContaining({ id: e(200).id }),
		);
		list.mockResolvedValueOnce(page);

		reconnect(view);
		await vi.waitFor(() => expect(view.loading).toBeNull());

		expect(view.events).toEqual(page.events);
		expect(view.nextBeforeSeq).toBe(111);
		expect(view.newWhileBrowsing).toBe(0);
		expect(view.stale).toBe(false);
		expect(view.rawLink).toBeNull();
		raw.resolve(aroundPage());
		await opening;
		expect(open).not.toHaveBeenCalled();
	});

	it("recognizes a cleared ring below a head reported only by paging", async () => {
		const { view, list, push } = await browsing();
		list.mockResolvedValueOnce(
			eventPage([e(100)], { headSeq: 503, retainedFromSeq: 1 }),
		);
		await view.loadOlder();

		// The first page in the replacement ring is ahead of the last delivered
		// push cursor (500), but behind the head advertised by Load older (503).
		const replacement = eventPage([refill(502)], {
			epoch: undefined,
			retainedFromSeq: 1,
			nextBeforeSeq: 502,
		});
		list.mockResolvedValueOnce(replacement);
		reconnect(view);
		await vi.waitFor(() => expect(view.loading).toBeNull());

		expect(view.events).toEqual(replacement.events);
		expect(view.nextBeforeSeq).toBe(502);
		expect(view.newWhileBrowsing).toBe(0);
		expect(view.newCountIncomplete).toBe(false);
		push(refill(503));
		expect(view.newWhileBrowsing).toBe(1);
		expect(list).toHaveBeenCalledTimes(6);
	});

	it.each([
		{ form: "below the old head", head: 210 },
		{ form: "at the old head", head: 500 },
		{ form: "past the old head", head: 650 },
	])(
		"treats a reconnect check naming a new ring epoch, refilled $form, as a history clear",
		async ({ head }) => {
			const { view, list, around, push } = await browsing(null, KEPT_RING);
			const raw = Promise.withResolvers<LogAroundOutput>();
			around.mockReturnValueOnce(raw.promise);
			const open = vi.fn();
			const opening = view.viewRaw(e(200), open, current);
			const ring = { headSeq: head, retainedFromSeq: 1, epoch: NEW_RING };
			const newest = eventPage(
				Array.from({ length: 100 }, (_, i) => refill(head - i)),
				{ ...ring, nextBeforeSeq: head - 99 },
			);
			list.mockResolvedValueOnce(eventPage([refill(head)], ring));
			list.mockResolvedValueOnce(newest);

			reconnect(view);
			await vi.waitFor(() => expect(view.loading).toBeNull());

			expect(list).toHaveBeenCalledTimes(6);
			expect(list).toHaveBeenLastCalledWith({ limit: 100 });
			expect(view.events).toEqual(newest.events);
			expect(view.browsingHistory).toBe(false);
			expect(view.nextBeforeSeq).toBe(head - 99);
			expect(view.newWhileBrowsing).toBe(0);
			expect(view.stale).toBe(false);
			expect(view.rowReset).toEqual({ keepShownFocus: false });
			expect(view.rawLink).toBeNull();
			raw.resolve(aroundPage());
			await opening;
			expect(open).not.toHaveBeenCalled();

			push(refill(head + 1));
			expect(view.events[0]).toEqual(refill(head + 1));
			expect(list).toHaveBeenCalledTimes(6);
		},
	);

	it.each([
		{ reply: "the same ring epoch by seq alone", epoch: KEPT_RING },
		{ reply: "no ring epoch", epoch: undefined },
	])("settles a reconnect check that names $reply", async ({ epoch }) => {
		const { view, list, around } = await browsing(null, KEPT_RING);
		const raw = Promise.withResolvers<LogAroundOutput>();
		around.mockReturnValueOnce(raw.promise);
		const open = vi.fn();
		const opening = view.viewRaw(e(250), open, current);
		const page = eventPage([e(501)], {
			headSeq: 501,
			retainedFromSeq: 201,
			epoch,
		});
		list.mockResolvedValue(page);

		reconnect(view);
		await vi.waitFor(() => expect(view.loading).toBeNull());

		const proven = epoch !== undefined;
		expect(list).toHaveBeenCalledTimes(proven ? 5 : 6);
		expect(ids(view)).toEqual(
			proven ? Array.from({ length: 200 }, (_, i) => 400 - i) : [501],
		);
		expect(view.browsingHistory).toBe(proven);
		expect(view.newWhileBrowsing).toBe(proven ? 1 : 0);
		expect(view.rawLink).toEqual(
			proven ? { id: e(250).id, state: "pending" } : null,
		);
		const rawPage = aroundPage();
		raw.resolve(rawPage);
		await opening;
		expect(open.mock.calls).toEqual(proven ? [[rawPage]] : []);
	});

	it("takes no ring epoch from a check that succeeds after the link drops again", async () => {
		const { view, list } = await browsing(null, KEPT_RING);
		const shown = view.events;
		const ring = { retainedFromSeq: 1, epoch: NEW_RING };
		const late = Promise.withResolvers<EventListOutput>();
		list.mockReturnValueOnce(late.promise);
		reconnect(view);
		view.connectionChanged("disconnected");
		late.resolve(eventPage([refill(650)], ring));
		await vi.waitFor(() => expect(view.loading).toBeNull());
		expect(view.events).toBe(shown);

		list.mockResolvedValueOnce(eventPage([refill(651)], ring));
		list.mockResolvedValueOnce(eventPage([refill(651)], ring));
		view.connectionChanged("connected");
		await vi.waitFor(() => expect(view.loading).toBeNull());

		expect(list).toHaveBeenCalledTimes(7);
		expect(view.events).toEqual([refill(651)]);
		expect(view.browsingHistory).toBe(false);
	});

	it.each([500, 650])(
		"refreshes a refilled window at head %i when the reconnect epoch is unavailable",
		async (head) => {
			const { view, list, around } = await browsing(null, KEPT_RING);
			const raw = Promise.withResolvers<LogAroundOutput>();
			around.mockReturnValueOnce(raw.promise);
			const open = vi.fn();
			const opening = view.viewRaw(e(250), open, current);
			const newest = eventPage([refill(head), refill(head - 1)], {
				retainedFromSeq: 1,
				epoch: undefined,
			});
			list.mockResolvedValue(newest);

			reconnect(view);
			await vi.waitFor(() => expect(view.loading).toBeNull());
			raw.resolve(aroundPage());
			await opening;

			expect(view.events).toEqual(newest.events);
			expect(view.browsingHistory).toBe(false);
			expect(view.rowReset).toEqual({ keepShownFocus: false });
			expect(view.rawLink).toBeNull();
			expect(open).not.toHaveBeenCalled();
		},
	);

	it.each([false, true])(
		"replays only the replacement connection's pushes (new push during the read: %s)",
		async (duringRead) => {
			const { view, list, push } = await browsing(null, KEPT_RING);
			list.mockResolvedValueOnce(
				eventPage([e(250), e(249)], { epoch: KEPT_RING }),
			);
			reconnect(view);
			await vi.waitFor(() => expect(view.loading).toBeNull());

			const oldCheck = Promise.withResolvers<EventListOutput>();
			const replacement = Promise.withResolvers<EventListOutput>();
			const newPage = eventPage([refill(250), refill(249)], {
				epoch: NEW_RING,
			});
			list.mockReturnValueOnce(oldCheck.promise);
			const checking = view.checkLiveEdge();
			push(e(251));
			list
				.mockResolvedValueOnce(newPage)
				.mockReturnValueOnce(replacement.promise);

			reconnect(view);
			await vi.waitFor(() => expect(view.browsingHistory).toBe(false));
			if (duringRead) push(refill(251));
			replacement.resolve(newPage);
			oldCheck.resolve(eventPage([e(250)], { epoch: KEPT_RING }));
			await checking;
			await vi.waitFor(() => expect(view.loading).toBeNull());

			expect(view.events).toEqual(
				duringRead ? [refill(251), ...newPage.events] : newPage.events,
			);
			expect(view.stale).toBe(false);
		},
	);

	it("reads the newest page again when an older page comes from a new ring epoch", async () => {
		const { view, list } = await browsing(null, KEPT_RING);
		const ring = { headSeq: 520, retainedFromSeq: 501, epoch: NEW_RING };
		const newest = eventPage(
			Array.from({ length: 20 }, (_, i) => refill(520 - i)),
			ring,
		);
		list.mockResolvedValueOnce(eventPage([], ring));
		list.mockResolvedValueOnce(newest);

		await view.loadOlder();
		await vi.waitFor(() => expect(view.loading).toBeNull());

		expect(list).toHaveBeenCalledTimes(6);
		expect(list).toHaveBeenLastCalledWith({ limit: 100 });
		expect(view.events).toEqual(newest.events);
		expect(view.browsingHistory).toBe(false);
		expect(view.nextBeforeSeq).toBeNull();
	});

	it("follows a new ring epoch's head after a reconnect reload, so a skipped seq still reads the gap", async () => {
		const { view, list, push } = setup();
		list.mockResolvedValueOnce(
			eventPage([e(300), e(299)], { retainedFromSeq: 1, epoch: KEPT_RING }),
		);
		await view.reload();
		list.mockResolvedValueOnce(
			eventPage([refill(2), refill(1)], { epoch: NEW_RING }),
		);

		reconnect(view);
		await vi.waitFor(() => expect(view.loading).toBeNull());
		expect(view.events).toEqual([refill(2), refill(1)]);
		expect(list).toHaveBeenCalledTimes(2);

		list.mockResolvedValueOnce(
			eventPage([refill(4), refill(3), refill(2), refill(1)], {
				epoch: NEW_RING,
			}),
		);
		push(refill(4));
		await vi.waitFor(() => expect(view.loading).toBeNull());
		expect(list).toHaveBeenCalledTimes(3);
		expect(ids(view)).toEqual([4, 3, 2, 1]);
	});

	it("keeps the window and its pending action when a filtered check is empty but the ring still holds the rows", async () => {
		const { view, list, around } = await browsing(BOOT_IDS.current);
		const shown = view.events;
		const reset = view.rowReset;
		const raw = Promise.withResolvers<LogAroundOutput>();
		around.mockReturnValueOnce(raw.promise);
		const open = vi.fn();
		const opening = view.viewRaw(e(150), open, current);
		list.mockResolvedValueOnce(
			eventPage([], { headSeq: 500, retainedFromSeq: 1 }),
		);

		reconnect(view);
		await vi.waitFor(() => expect(view.loading).toBeNull());

		expect(view.stale).toBe(false);
		expect(view.events).toBe(shown);
		expect(view.nextBeforeSeq).toBe(101);
		expect(view.rowReset).toBe(reset);
		const page = aroundPage();
		raw.resolve(page);
		await opening;
		expect(open).toHaveBeenCalledExactlyOnceWith(page);
	});

	it("settles nothing from a check that succeeds after the link drops again, so the next connection checks again", async () => {
		const { view, list, around } = await browsing();
		const shown = view.events;
		const raw = Promise.withResolvers<LogAroundOutput>();
		around.mockReturnValueOnce(raw.promise);
		const open = vi.fn();
		const opening = view.viewRaw(e(150), open, current);
		const late = Promise.withResolvers<EventListOutput>();
		list.mockReturnValueOnce(late.promise);
		reconnect(view);
		view.connectionChanged("disconnected");

		late.resolve(eventPage([e(501)], { headSeq: 501, retainedFromSeq: 201 }));
		await vi.waitFor(() => expect(view.loading).toBeNull());
		expect(view.stale).toBe(true);
		expect(view.events).toBe(shown);
		expect(view.newWhileBrowsing).toBe(0);
		expect(view.rawLink).toEqual({ id: e(150).id, state: "pending" });

		list.mockResolvedValueOnce(
			eventPage([e(502), e(501)], { headSeq: 502, retainedFromSeq: 201 }),
		);
		view.connectionChanged("connected");
		await vi.waitFor(() => expect(view.loading).toBeNull());

		expect(list).toHaveBeenCalledTimes(6);
		expect(view.stale).toBe(false);
		expect(ids(view)).toEqual(Array.from({ length: 200 }, (_, i) => 400 - i));
		expect(view.newWhileBrowsing).toBe(2);
		expect(view.rawLink).toBeNull();
		raw.resolve(aroundPage());
		await opening;
		expect(open).not.toHaveBeenCalled();
	});

	it("keeps every row and the pending action through a failed check, until a successful retry expires them", async () => {
		const { view, list, around } = await browsing();
		quietErrors();
		const shown = view.events;
		const raw = Promise.withResolvers<LogAroundOutput>();
		around.mockReturnValueOnce(raw.promise);
		const open = vi.fn();
		const opening = view.viewRaw(e(150), open, current);
		list.mockRejectedValueOnce(new Error("down"));

		reconnect(view);
		await vi.waitFor(() => expect(view.liveEdgeFailed).toBe(true));
		expect(view.stale).toBe(true);
		expect(view.events).toBe(shown);
		expect(view.rawLink).toEqual({ id: e(150).id, state: "pending" });

		list.mockResolvedValueOnce(
			eventPage([], { headSeq: 0, retainedFromSeq: 0 }),
		);
		await view.checkLiveEdge();

		expect(view.stale).toBe(false);
		expect(view.liveEdgeFailed).toBe(false);
		expect(view.events).toEqual([]);
		expect(view.nextBeforeSeq).toBeNull();
		expect(view.rawLink).toBeNull();
		raw.resolve(aroundPage());
		await opening;
		expect(open).not.toHaveBeenCalled();
	});

	it("keeps the list stale and offers a retry until a reconnect check succeeds", async () => {
		const { view, list } = await browsing();
		const errors = quietErrors();
		const shown = view.events;
		const failure = new Error("Request timeout: events.list");
		list.mockRejectedValueOnce(failure);

		reconnect(view);
		await vi.waitFor(() => expect(view.loading).toBeNull());
		expect(view.stale).toBe(true);
		expect(view.liveEdgeFailed).toBe(true);
		expect(view.events).toBe(shown);
		expect(view.nextBeforeSeq).toBe(101);
		expect(view.failed).toBeNull();
		expect(errors).toHaveBeenCalledExactlyOnceWith(
			expect.stringMatching(/\S/),
			failure,
		);

		const retry = Promise.withResolvers<EventListOutput>();
		list.mockReturnValueOnce(retry.promise);
		const checking = view.checkLiveEdge();
		expect(view.loading).toBe("first");
		expect(view.stale).toBe(true);
		expect(view.liveEdgeFailed).toBe(true);
		retry.resolve(eventPage([e(501)], { headSeq: 501, retainedFromSeq: 1 }));
		await checking;

		expect(view.stale).toBe(false);
		expect(view.liveEdgeFailed).toBe(false);
		expect(view.events).toBe(shown);
		expect(list).toHaveBeenLastCalledWith({ limit: 100 });
	});

	it("offers no retry while disconnected, even for a check that fails after the link drops again", async () => {
		const { view, list } = await browsing();
		quietErrors();
		list.mockRejectedValueOnce(new Error("down"));
		reconnect(view);
		await vi.waitFor(() => expect(view.liveEdgeFailed).toBe(true));

		view.connectionChanged("disconnected");
		expect(view.liveEdgeFailed).toBe(false);
		expect(view.stale).toBe(true);

		const late = Promise.withResolvers<EventListOutput>();
		list.mockReturnValueOnce(late.promise);
		view.connectionChanged("connected");
		view.connectionChanged("disconnected");
		late.reject(new Error("down"));
		await vi.waitFor(() => expect(view.loading).toBeNull());
		expect(view.liveEdgeFailed).toBe(false);
		expect(view.stale).toBe(true);
	});

	it.each([
		{ check: "pending", stale: false },
		{ check: "failed", stale: false },
		{ check: "still disconnected", stale: true },
	])(
		"Start from newest settles the stale state when the reconnect check is $check",
		async ({ check, stale }) => {
			const { view, list } = await browsing();
			quietErrors();
			if (check === "pending") list.mockReturnValueOnce(new Promise(() => {}));
			if (check === "failed") list.mockRejectedValueOnce(new Error("down"));
			view.connectionChanged("disconnected");
			if (check !== "still disconnected") view.connectionChanged("connected");
			if (check === "failed")
				await vi.waitFor(() => expect(view.liveEdgeFailed).toBe(true));
			list.mockResolvedValueOnce(eventPage([e(501)]));

			await view.reload();

			expect(ids(view)).toEqual([501]);
			expect(view.browsingHistory).toBe(false);
			expect(view.liveEdgeFailed).toBe(false);
			expect(view.stale).toBe(stale);
		},
	);
});

describe("EventsView: new events while browsing", () => {
	it("keeps a lower bound when paging reveals unseen events were evicted", async () => {
		const { view, list, push } = await browsing();
		list.mockResolvedValueOnce(
			eventPage([], { headSeq: 502, retainedFromSeq: 502 }),
		);
		await view.loadOlder();

		// The feed arrives late, including an event that is no longer retained.
		push(e(501), e(502), e(503));

		expect(view.newWhileBrowsing).toBe(2);
		expect(view.newCountIncomplete).toBe(true);
		expect(view.events).toEqual([]);
		expect(view.nextBeforeSeq).toBeNull();
	});

	it("counts each new event the filter admits without moving the window, and starts again from newest", async () => {
		const { view, list, push } = await browsing(BOOT_IDS.current);
		const shown = view.events;
		expect(view.newWhileBrowsing).toBe(0);

		push(e(501), e(501));
		push(e(502, { bootId: BOOT_IDS.clean }), e(503));
		push(e(503));

		expect(view.newWhileBrowsing).toBe(2);
		expect(view.events).toBe(shown);
		expect(list).toHaveBeenCalledTimes(4);

		list.mockResolvedValueOnce(eventPage([e(503), e(501)]));
		await view.reload();
		expect(view.newWhileBrowsing).toBe(0);
		expect(ids(view)).toEqual([503, 501]);
	});

	it("keeps the count uncertain after a failed gap read until Retry fills the gap", async () => {
		const { view, list, push } = await browsing();
		view.connectionChanged("connected");
		const shown = view.events;
		quietErrors();
		list.mockRejectedValueOnce(new Error("down"));
		push(e(501), e(503));
		await vi.waitFor(() => expect(view.liveEdgeFailed).toBe(true));
		expect(view.newWhileBrowsing).toBe(1);
		expect(view.newCountIncomplete).toBe(true);

		list.mockResolvedValueOnce(
			eventPage([e(503), e(502), e(501)], { retainedFromSeq: 1 }),
		);
		await view.checkLiveEdge();
		expect(view.newWhileBrowsing).toBe(3);
		expect(view.newCountIncomplete).toBe(false);
		expect(view.events).toBe(shown);
		expect(view.nextBeforeSeq).toBe(101);
	});

	it("tracks the entire skipped batch until delayed pushes cover it", async () => {
		const { view, list, push } = await browsing(BOOT_IDS.current);
		view.connectionChanged("connected");
		quietErrors();
		list.mockRejectedValueOnce(new Error("down"));
		push(e(502), e(503));
		push(e(504));
		await vi.waitFor(() => expect(view.liveEdgeFailed).toBe(true));
		expect(view.newWhileBrowsing).toBe(0);
		expect(view.newCountIncomplete).toBe(true);
		push(e(501, { bootId: BOOT_IDS.clean }), e(502));
		expect(view.newWhileBrowsing).toBe(1);
		expect(view.newCountIncomplete).toBe(true);
		push(e(503));
		expect(view.newWhileBrowsing).toBe(2);
		expect(view.newCountIncomplete).toBe(true);
		push(e(504));
		expect(view.newWhileBrowsing).toBe(3);
		expect(view.newCountIncomplete).toBe(false);
	});

	it("reads the live edge to count what a skipped seq or a reconnect left out", async () => {
		const { view, list, push } = await browsing();
		const shown = view.events;
		list.mockResolvedValueOnce(
			eventPage([e(503), e(502), e(501), e(500)], { retainedFromSeq: 1 }),
		);

		push(e(501), e(503));
		await vi.waitFor(() => expect(view.loading).toBeNull());
		expect(list).toHaveBeenLastCalledWith({ limit: 100 });
		expect(view.newWhileBrowsing).toBe(3);

		const reply = Promise.withResolvers<EventListOutput>();
		list.mockReturnValueOnce(reply.promise);
		reconnect(view);
		push(e(505), e(506));
		reply.resolve(eventPage([e(505), e(504), e(503)], { retainedFromSeq: 1 }));
		await vi.waitFor(() => expect(view.loading).toBeNull());

		expect(view.newWhileBrowsing).toBe(6);
		expect(view.events).toBe(shown);
		expect(view.browsingHistory).toBe(true);
	});
});

describe("EventsView: View raw logs", () => {
	it("asks for the raw entries around the event and opens them", async () => {
		const { view, around } = setup();
		const page = aroundPage(true);
		const reply = Promise.withResolvers<LogAroundOutput>();
		around.mockReturnValue(reply.promise);
		const open = vi.fn();
		const target = e(4, { bootId: BOOT_IDS.clean, at: EVENT_AT + 7 });

		const opening = view.viewRaw(target, open, current);
		expect(view.rawLink).toEqual({ id: target.id, state: "pending" });
		reply.resolve(page);
		await opening;

		expect(around).toHaveBeenCalledExactlyOnceWith({
			bootId: BOOT_IDS.clean,
			at: EVENT_AT + 7,
			eventId: target.id,
		});
		expect(open).toHaveBeenCalledExactlyOnceWith(page);
		expect(view.rawLink).toBeNull();
	});

	it.each([
		["BOOT_UNAVAILABLE", "removed"],
		["BUSY", "busy"],
		["READ_FAILED", "failed"],
		["JOURNAL_UNAVAILABLE", "failed"],
	] as const)("states %s on the row", async (error, state) => {
		const { view, around } = setup();
		around.mockResolvedValue({ ok: false, error });
		const open = vi.fn();

		await view.viewRaw(e(2), open, current);

		expect(view.rawLink).toEqual({ id: e(2).id, state });
		expect(open).not.toHaveBeenCalled();
	});

	it("states a failed request on the row", async () => {
		const { view, around } = setup();
		const errors = quietErrors();
		const failure = new Error("Request timeout: logs.around");
		around.mockRejectedValue(failure);

		await view.viewRaw(e(2), vi.fn(), current);

		expect(view.rawLink).toEqual({ id: e(2).id, state: "failed" });
		expect(errors).toHaveBeenCalledOnce();
		expect(errors).toHaveBeenCalledWith(expect.stringMatching(/\S/), failure);
	});

	it("contains a consumer that throws while opening the raw logs", async () => {
		const { view, around } = setup();
		const errors = quietErrors();
		around.mockResolvedValue(aroundPage());

		await view.viewRaw(
			e(2),
			() => {
				throw new Error("tab switch failed");
			},
			current,
		);

		expect(view.rawLink).toEqual({ id: e(2).id, state: "failed" });
		expect(errors).toHaveBeenCalledOnce();
	});

	it("follows only the newest request", async () => {
		const { view, around } = setup();
		const errors = quietErrors();
		const first = Promise.withResolvers<LogAroundOutput>();
		const second = Promise.withResolvers<LogAroundOutput>();
		around
			.mockReturnValueOnce(first.promise)
			.mockReturnValueOnce(second.promise);
		const open = vi.fn();

		const a = view.viewRaw(e(1), open, current);
		const b = view.viewRaw(e(2), open, current);
		second.resolve({ ok: false, error: "BOOT_UNAVAILABLE" });
		await b;
		first.resolve(aroundPage());
		await a;

		expect(open).not.toHaveBeenCalled();
		expect(view.rawLink).toEqual({ id: e(2).id, state: "removed" });

		const late = Promise.withResolvers<LogAroundOutput>();
		around
			.mockReturnValueOnce(late.promise)
			.mockResolvedValueOnce(aroundPage());
		const c = view.viewRaw(e(3), open, current);
		await view.viewRaw(e(4), open, current);
		late.reject(new Error("late"));
		await c;
		expect(open).toHaveBeenCalledOnce();
		expect(view.rawLink).toBeNull();
		expect(errors).not.toHaveBeenCalled();
	});
});

describe("EventsView: lifetime", () => {
	it("listens for pushed events from construction until it is disposed", () => {
		const { view, setFeedListener } = setup();
		expect(setFeedListener).toHaveBeenCalledOnce();
		expect(setFeedListener.mock.calls[0]?.[0]).toBeTypeOf("function");

		view.dispose();

		expect(setFeedListener).toHaveBeenLastCalledWith(undefined);
	});

	it("stops listening exactly once however often it is disposed", () => {
		const { view, setFeedListener } = setup();

		view.dispose();
		view.dispose();

		expect(setFeedListener.mock.calls).toEqual([
			[expect.any(Function)],
			[undefined],
		]);
	});

	it("starts no read and opens nothing for replies that arrive after it is disposed", async () => {
		const { view, push, list, around } = setup();
		const first = Promise.withResolvers<EventListOutput>();
		const second = Promise.withResolvers<EventListOutput>();
		const raw = Promise.withResolvers<LogAroundOutput>();
		list.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
		around.mockReturnValue(raw.promise);
		const open = vi.fn();
		const reads = [view.reload(), view.reload()];
		push(e(9));
		const opening = view.viewRaw(e(1), open, current);

		view.dispose();
		first.resolve(eventPage([e(1)]));
		second.resolve(eventPage([e(1)]));
		raw.resolve(aroundPage());
		await Promise.all([...reads, opening]);

		expect(list).toHaveBeenCalledTimes(2);
		expect(view.events).toEqual([]);
		expect(open).not.toHaveBeenCalled();
	});
});
