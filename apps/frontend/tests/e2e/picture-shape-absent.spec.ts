import en from "../../../../packages/i18n/messages/en.json" with { type: "json" };
import { expect, test } from "./fixtures/index.js";
import { ensureAuthenticated, navigateTo } from "./helpers/index.js";

/**
 * An engine that does not advertise `picture-shape` (the default scenario) gets
 * no Picture shape control at all, even with a vertical choice saved: nothing
 * there would apply it. The saved choice stays saved.
 */

test("without the engine's picture-shape token the control has zero nodes and a saved vertical stays saved", async ({
	page,
	backendRpc,
}) => {
	await backendRpc.call(["streaming", "setConfig"], {
		source: "usb",
		srtla_addr: "127.0.0.1",
		srtla_port: 5000,
		picture_shape: "vertical",
	});
	await page.goto("/");
	await ensureAuthenticated(page);
	await navigateTo(page, "live");

	await page.getByTestId("open-encoder-dialog").click();
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByTestId("axis-summary")).toBeVisible();
	await expect(dialog.getByTestId("encoder-picture-shape")).toHaveCount(0);
	await expect(
		dialog.getByRole("radio", { name: en["live.encoder.pictureShape.vertical"] }),
	).toHaveCount(0);
	expect(
		(await backendRpc.call<{ picture_shape?: string }>(["streaming", "getConfig"])).picture_shape,
	).toBe("vertical");
});
