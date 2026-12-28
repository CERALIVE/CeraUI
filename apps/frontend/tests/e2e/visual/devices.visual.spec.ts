import { expect, test } from "../fixtures/index.js";
import {
	ensureAuthenticated,
	evidencePath,
	navigateTo,
} from "../helpers/index.js";

/**
 * Phone and desk captures of Settings › Devices. Evidence only: the functional
 * spec owns the assertions. The mock backend publishes a fixture tree, so
 * these shots are not the developer machine's USB bus.
 */
test("@visual Devices dialog and USB-C port", { tag: "@visual" }, async ({ page }, testInfo) => {
	const project = testInfo.project.name;
	await page.goto("/");
	await ensureAuthenticated(page);
	await navigateTo(page, "settings");
	await page.getByTestId("settings-entry-devices").click();
	const dialog = page.getByRole("dialog", { name: "Devices", exact: true });
	const ports = dialog.getByTestId("devices-ports");
	const upper = ports.getByRole("heading", { name: "Upper blue port" });
	const usbC = ports.getByRole("heading", { name: "USB-C data port" });
	await expect(upper).toBeVisible();
	await expect(ports.getByTestId("device-empty")).toBeVisible();
	await dialog.evaluate(async (element) => {
		await document.fonts.ready;
		await Promise.all(element.getAnimations({ subtree: true }).filter((animation) => animation.effect?.getTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => undefined)));
	});
	await expect(upper).toBeInViewport();
	await page.screenshot({ path: evidencePath(`devices-${project}-top.png`) });
	await usbC.evaluate((el) => el.scrollIntoView({ block: "center" }));
	await expect(usbC).toBeInViewport();
	await expect(ports.getByTestId("device-empty")).toBeInViewport();
	await page.screenshot({ path: evidencePath(`devices-${project}-usbc.png`) });
});
