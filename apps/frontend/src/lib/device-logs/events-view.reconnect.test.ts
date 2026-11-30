import type { DeviceEvent, EventListOutput } from "@ceraui/rpc/schemas";
import { expect, it, vi } from "vitest";

import { BOOT_IDS } from "./__fixtures__/boots";
import { EVENT_RING_EPOCH, event, eventPage } from "./__fixtures__/events";
import { EventsView, type EventsViewDeps } from "./events-view.svelte";

const lost = (seq: number) => event(seq, "internet_lost");

async function pagedView(bootId: string | null = null, newestSeq = 114) {
	const rows = Array.from({ length: newestSeq }, (_, index) =>
		lost(newestSeq - index),
	);
	const newest = rows.slice(0, 100);
	const older = rows.slice(100, 200);
	const head = eventPage(newest, {
		retainedFromSeq: 1,
		nextBeforeSeq: newestSeq - 99,
	});
	const list = vi
		.fn<EventsViewDeps["list"]>()
		.mockResolvedValueOnce(head)
		.mockResolvedValueOnce(
			eventPage(older, {
				headSeq: newestSeq,
				retainedFromSeq: 1,
				nextBeforeSeq: newestSeq > 200 ? newestSeq - 199 : null,
			}),
		);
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

it("continues paging from the loaded boundary after an under-cap reconnect", async () => {
	const { head, list, rows, view } = await pagedView(null, 220);
	list.mockResolvedValueOnce(head);
	view.connectionChanged("disconnected");
	view.connectionChanged("connected");
	await vi.waitFor(() => expect(view.loading).toBeNull());
	expect(view.events).toEqual(rows);
	expect(view.nextBeforeSeq).toBe(21);

	const oldest = Array.from({ length: 20 }, (_, index) => lost(20 - index));
	list.mockImplementationOnce(({ beforeSeq }) =>
		Promise.resolve(
			eventPage(
				oldest.filter(({ seq }) => seq < (beforeSeq ?? 0)),
				{
					headSeq: 220,
					retainedFromSeq: 1,
				},
			),
		),
	);
	await view.loadOlder();

	expect(list).toHaveBeenLastCalledWith(
		expect.objectContaining({ beforeSeq: 21 }),
	);
	expect(view.events).toEqual([...rows, ...oldest]);
	expect(view.nextBeforeSeq).toBeNull();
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
	{ identity: "a matching epoch", epoch: EVENT_RING_EPOCH },
	{ identity: "no epoch", epoch: undefined },
	{ identity: "a new epoch", epoch: "6a1b9c3d-2e4f-4a5b-8c6d-7e8f9a0b1c2d" },
])(
	"shows the first live event after a clear on the second reconnect with $identity",
	async ({ epoch }) => {
		const { head, list, push, rows, view } = await pagedView();
		list.mockResolvedValueOnce(head);
		view.connectionChanged("disconnected");
		view.connectionChanged("connected");
		await vi.waitFor(() => expect(view.loading).toBeNull());
		expect(view.events).toEqual(rows);

		list.mockResolvedValue(eventPage([], { epoch }));
		view.connectionChanged("disconnected");
		view.connectionChanged("connected");
		await vi.waitFor(() => expect(view.loading).toBeNull());
		expect(view.events).toEqual([]);

		push(lost(1));

		expect(view.events.map((row: DeviceEvent) => row.seq)).toEqual([1]);
		expect(view.newWhileBrowsing).toBe(0);
		expect(view.nextBeforeSeq).toBeNull();
	},
);

it.each([
	{
		action: "an explicit reload",
		reset: (view: EventsView) => void view.reload(),
	},
	{
		action: "a boot filter change",
		reset: (view: EventsView) => view.setBoot(BOOT_IDS.current),
	},
])(
	"returns to live delivery after $action on a preserved window",
	async ({ reset }) => {
		const { head, list, push, rows, view } = await pagedView();
		list.mockResolvedValueOnce(head);
		view.connectionChanged("disconnected");
		view.connectionChanged("connected");
		await vi.waitFor(() => expect(view.loading).toBeNull());
		expect(view.events).toEqual(rows);

		list.mockResolvedValueOnce(eventPage([lost(115)]));
		reset(view);
		await vi.waitFor(() => expect(view.loading).toBeNull());
		push(lost(116));

		expect(view.events).toEqual([lost(116), lost(115)]);
		expect(view.nextBeforeSeq).toBeNull();
	},
);

it("forgets the old paging position when a live gap refills the first page", async () => {
	const { list, push, view } = await pagedView();
	list.mockResolvedValueOnce(eventPage([lost(116)]));
	push(lost(116));
	await vi.waitFor(() => expect(view.loading).toBeNull());

	const newer = eventPage([lost(117), lost(116)]);
	list.mockResolvedValueOnce(newer);
	view.connectionChanged("disconnected");
	view.connectionChanged("connected");
	await vi.waitFor(() => expect(view.loading).toBeNull());

	expect(view.events).toEqual(newer.events);
	expect(view.nextBeforeSeq).toBeNull();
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
