import type { DeviceEvent, EventListOutput } from "@ceraui/rpc/schemas";
import { expect, it, vi } from "vitest";

import { BOOT_IDS } from "./__fixtures__/boots";
import { event, eventPage } from "./__fixtures__/events";
import { EventsView, type EventsViewDeps } from "./events-view.svelte";

const lost = (seq: number) => event(seq, "internet_lost");

async function pagedView(bootId: string | null = null) {
	const newest = Array.from({ length: 100 }, (_, index) => lost(114 - index));
	const older = Array.from({ length: 14 }, (_, index) => lost(14 - index));
	const head = eventPage(newest, { retainedFromSeq: 1, nextBeforeSeq: 15 });
	const list = vi
		.fn<EventsViewDeps["list"]>()
		.mockResolvedValueOnce(head)
		.mockResolvedValueOnce(eventPage(older, { headSeq: 114 }));
	let feed: ((events: DeviceEvent[]) => void) | undefined;
	const view = new EventsView(
		{
			list,
			around: vi.fn(),
			setFeedListener: (listener) => {
				feed = listener;
			},
		},
		bootId,
	);
	await view.reload();
	await view.loadOlder();
	return {
		head,
		list,
		rows: [...newest, ...older],
		view,
		push: (...events: DeviceEvent[]) => feed?.(events),
	};
}

it("keeps all 114 loaded rows and the exhausted older cursor on an unchanged reconnect", async () => {
	const { head, list, rows, view } = await pagedView();
	expect(view.events).toEqual(rows);
	expect(view.nextBeforeSeq).toBeNull();
	const reply = Promise.withResolvers<EventListOutput>();
	list.mockReturnValueOnce(reply.promise);

	view.connectionChanged("disconnected");
	view.connectionChanged("connected");
	reply.resolve(head);
	await vi.waitFor(() => expect(view.loading).toBeNull());

	expect(view.events).toHaveLength(114);
	expect(view.events).toEqual(rows);
	expect(view.nextBeforeSeq).toBeNull();
	expect(view.stale).toBe(false);
	expect(view.newWhileBrowsing).toBe(0);
	expect(view.newCountIncomplete).toBe(false);
});

it("offers a filtered gap larger than one page as a lower bound without moving the loaded window or counting replays", async () => {
	const { list, push, rows, view } = await pagedView(BOOT_IDS.current);
	const newest = Array.from({ length: 100 }, (_, index) => lost(216 - index));
	const head = eventPage(newest, { retainedFromSeq: 1, nextBeforeSeq: 117 });
	const reply = Promise.withResolvers<EventListOutput>();
	list.mockReturnValueOnce(reply.promise);

	view.connectionChanged("disconnected");
	view.connectionChanged("connected");
	const newMatch = lost(218);
	push(
		lost(216),
		event(217, "internet_lost", {}, { bootId: BOOT_IDS.clean }),
		newMatch,
		newMatch,
	);
	reply.resolve(head);
	await vi.waitFor(() => expect(view.loading).toBeNull());

	expect(view.events).toEqual(rows);
	expect(view.nextBeforeSeq).toBeNull();
	expect(view.newWhileBrowsing).toBe(101);
	expect(view.newCountIncomplete).toBe(true);
	expect(list).toHaveBeenLastCalledWith({
		bootId: BOOT_IDS.current,
		limit: 100,
	});
});

it("leaves a paged window untouched by pushes until a failed reconnect check is retried", async () => {
	const { head, list, push, rows, view } = await pagedView();
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		list.mockRejectedValueOnce(new Error("Connection lost"));
		view.connectionChanged("disconnected");
		view.connectionChanged("connected");
		await vi.waitFor(() => expect(view.liveEdgeFailed).toBe(true));

		push(lost(115));
		expect(view.events).toEqual(rows);
		list.mockResolvedValueOnce(
			eventPage([lost(115), ...head.events.slice(0, 99)], {
				retainedFromSeq: 1,
				nextBeforeSeq: 16,
			}),
		);
		await view.checkLiveEdge();

		expect(view.events).toEqual(rows);
		expect(view.newWhileBrowsing).toBe(1);
		expect(view.stale).toBe(false);
	} finally {
		errors.mockRestore();
	}
});

it.each([
	{ change: "a clear while offline", page: eventPage([]), next: 1 },
	{
		change: "a replacement epoch with a reused ID and a higher head",
		page: eventPage(
			Array.from({ length: 100 }, (_, index) =>
				event(115 - index, "internet_restored"),
			),
			{
				epoch: "6a1b9c3d-2e4f-4a5b-8c6d-7e8f9a0b1c2d",
				retainedFromSeq: 1,
				nextBeforeSeq: 16,
			},
		),
		next: 116,
	},
])("replaces an under-cap window after $change", async ({ page, next }) => {
	const { list, push, view } = await pagedView();
	const revision = view.historyRevision;
	list.mockResolvedValue(page);

	view.connectionChanged("disconnected");
	view.connectionChanged("connected");
	await vi.waitFor(() => expect(view.loading).toBeNull());
	push(lost(next));

	expect(view.events).toEqual([lost(next), ...page.events]);
	expect(view.nextBeforeSeq).toBe(page.nextBeforeSeq);
	expect(view.historyRevision).not.toBe(revision);
	expect(view.stale).toBe(false);
});
