// @vitest-environment jsdom
import { getLocale, setLocale } from "@ceraui/i18n/svelte";
import type { UsbEventsWire } from "@ceraui/rpc/schemas";
import { fireEvent, render } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";
import * as clipboard from "$lib/helpers/clipboard";
import DevicesPage from "./DevicesPage.svelte";

const wire = { status: "ok", board: null, nodes: [] } as const;
const row = {
	socketKey: "left",
	basicName: "USB 0-1 (aaaa0000.usb)",
	nameKey: null,
	side: "usb3",
	kind: "modem",
	at: 1700000000000,
	count: 10,
} as const;
const events: UsbEventsWire = {
	live: true,
	rows: [
		{ ...row, reason: "add", speeds: [480, 5000], at: row.at + 500 },
		{ ...row, reason: "remove", speeds: [5000] },
		{
			...row,
			reason: "add",
			speeds: [],
			kind: "capture",
			count: 1,
			at: row.at - 500,
		},
	],
};

it("distinguishes missing history, empty history and an inactive monitor", async () => {
	const view = render(DevicesPage, {
		props: { wire: { ...wire, nodes: [] }, events: undefined },
	});
	expect(view.queryByText("Recent changes")).toBeNull();
	await view.rerender({ events: { live: false, rows: [] } });
	expect(view.getByRole("heading", { name: "Recent changes" })).toBeTruthy();
	expect(view.getByText("Since CeraUI started")).toBeTruthy();
	expect(view.getByText("No USB changes recorded.")).toBeTruthy();
	expect(
		view.getByText("This device cannot record brief USB dropouts right now."),
	).toBeTruthy();
	expect(view.queryByRole("button", { name: "Copy history" })).toBeNull();
	await view.rerender({ events });
	expect(view.queryByText("No USB changes recorded.")).toBeNull();
	expect(view.queryByText(/cannot record/)).toBeNull();
	await view.rerender({ events: undefined });
	expect(view.queryByText("Recent changes")).toBeNull();
});

it("keeps grouped rows in arrival order when the tree fails and translates port evidence", async () => {
	const view = render(DevicesPage, { props: { wire: undefined, events } });
	expect(view.getAllByTestId("device-event")).toHaveLength(3);
	await view.rerender({
		wire: { status: "unavailable", board: null, nodes: [] },
		events: { ...events, live: false },
	});
	expect(view.getByTestId("devices-unavailable")).toBeTruthy();
	expect(view.getByText(/cannot record/)).toBeTruthy();
	const rows = view.getAllByTestId("device-event");
	expect(rows).toHaveLength(3);
	expect(rows[0]?.textContent).toContain("Plugged in");
	expect(rows[0]?.querySelector("time")?.dateTime).toBe(
		new Date(row.at + 500).toISOString(),
	);
	for (const text of ["Unplugged", "Modem", "×10", row.basicName, "USB 3 side"])
		expect(rows[1]?.textContent).toContain(text);
	expect(rows[0]?.textContent).toContain("480 Mb/s");
	expect(rows[0]?.textContent).toContain("Earlier: 5000 Mb/s");
	expect(rows[1]?.textContent).toContain("5000 Mb/s");
	expect(rows[2]?.textContent).not.toContain("Mb/s");
	expect(view.queryByText("Speed changed")).toBeNull();
	const locale = getLocale();
	try {
		setLocale("es");
		expect(await view.findByText("Cambios recientes")).toBeTruthy();
		expect(view.getAllByTestId("device-event")[1]?.textContent).toContain(
			"Lado USB 3",
		);
	} finally {
		setLocale(locale);
	}
});

it.each([true, false])(
	"copies only the displayed changes and reports clipboard result %s",
	async (ok) => {
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(ok);
		try {
			const view = render(DevicesPage, { props: { wire: undefined, events } });
			await fireEvent.click(view.getByRole("button", { name: "Copy history" }));
			expect(
				await view.findByText(ok ? "History copied" : "Nothing was copied."),
			).toBeTruthy();
			const text = copy.mock.calls[0]?.[0] ?? "";
			expect(text).toContain("Since CeraUI started");
			expect(text).toContain(row.basicName);
			expect(text).toMatch(
				/Plugged in.*×10.*480 Mb\/s.*Earlier: 5000 Mb\/s[\s\S]*Unplugged.*×10.*5000 Mb\/s/,
			);
			expect(text).not.toContain(row.socketKey);
			await view.rerender({
				events: { live: true, rows: events.rows.slice(1) },
			});
			expect(
				view.queryByText(ok ? "History copied" : "Nothing was copied."),
			).toBeNull();
		} finally {
			copy.mockRestore();
		}
	},
);
