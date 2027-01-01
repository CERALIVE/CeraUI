import type { UsbEventsWire } from "@ceraui/rpc/schemas";
import { expect, test } from "../fixtures/index.js";
import { evidencePath, navigateTo } from "../helpers/index.js";

// Equal labels, kinds and timestamps on separate sockets must not collide.
const unplug = {
	at: 1_700_000_000_000,
	reason: "remove",
	kind: "modem",
	socketKey: "first",
	basicName: "USB 0-1 (fc400000.usb)",
	nameKey: null,
	side: "usb2",
	count: 10,
	speeds: [480],
} satisfies UsbEventsWire["rows"][number];

test("@visual USB history survives an unavailable tree and a monitor outage", { tag: "@visual" }, async ({ pageRpc, authedPage: page }, testInfo) => {
	await pageRpc.waitForPushedEvent("status");
	await navigateTo(page, "settings");
	await page.getByTestId("settings-entry-devices").click();
	const dialog = page.getByRole("dialog", { name: "USB devices", exact: true });
	const panel = dialog.getByRole("region", { name: "Recent changes" });
	const warning = panel.getByText("This device cannot record brief USB dropouts right now.");
	await expect(panel.getByText("No USB changes recorded.")).toBeVisible();
	await expect(warning).toBeVisible();
	await panel.scrollIntoViewIfNeeded();
	await page.screenshot({path:evidencePath(`devices-events-empty-${testInfo.project.name}.png`)});

	const emit = (usb_events: UsbEventsWire) => pageRpc.call(["dev", "emit"], {
		type: "status",
		payload: {usb_events,usb_devices:{status:"unavailable",board:null,nodes:[]}},
	});
	const earlier = [unplug, { ...unplug, socketKey: "second", count: 1, speeds: [] }];
	const rows: UsbEventsWire["rows"] = [
		{ ...unplug, reason: "add", speeds: [12, 480], at: unplug.at + 500 },
		...earlier,
	];
	await emit({live:true,rows:earlier});
	await emit({live:true,rows});
	await expect(dialog.getByTestId("devices-unavailable")).toBeVisible();
	await expect(warning).toHaveCount(0);
	const changes=panel.getByTestId("device-event");
	await expect(changes).toHaveCount(3);
	await expect(changes.nth(0)).toContainText("Plugged in");
	await expect(changes.nth(1)).toContainText("Unplugged");
	await expect(changes.nth(1)).toContainText("×10");
	await expect(changes.nth(0)).toContainText("12 Mb/s");
	await expect(changes.nth(0)).toContainText("Earlier: 480 Mb/s");
	await expect(changes.nth(1)).toContainText("480 Mb/s");
	await expect(changes.nth(2)).not.toContainText("Mb/s");
	for (const index of [1,2]) await expect(changes.nth(index)).toContainText(unplug.basicName);
	await emit({live:false,rows});
	await expect(warning).toBeVisible();
	await expect(changes).toHaveCount(3);
	await page.evaluate(()=>{
		Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async()=>{throw new Error("Denied");}}});
		Object.defineProperty(document,"execCommand",{configurable:true,value:()=>false});
	});
	await panel.getByRole("button",{name:"Copy history"}).click();
	await expect(panel.getByRole("status")).toHaveText("Nothing was copied.");
	await expect(changes.first()).toBeInViewport();
	await page.screenshot({path:evidencePath(`devices-events-${testInfo.project.name}.png`)});
});
