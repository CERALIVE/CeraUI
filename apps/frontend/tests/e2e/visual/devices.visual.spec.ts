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
test("@visual Devices dialog and last detected port", { tag: "@visual" }, async ({ page }, testInfo) => {
	const project = testInfo.project.name;
	await page.goto("/");
	await ensureAuthenticated(page);
	await navigateTo(page, "settings");
	await page.getByTestId("settings-entry-devices").click();
	const dialog = page.getByRole("dialog", { name: "USB devices", exact: true });
	const ports = dialog.getByTestId("devices-ports");
	const firstPort = ports.getByRole("heading", { name: "USB 0-1 (fc400000.usb)" });
	const lastPort = ports.getByRole("heading", { name: "USB 0-1 (fcd00000.usb)" });
	await expect(firstPort).toBeVisible();
	await expect(ports.getByTestId("device-empty")).toHaveCount(0);
	await dialog.evaluate(async (element) => {
		await document.fonts.ready;
		await Promise.all(element.getAnimations({ subtree: true }).filter((animation) => animation.effect?.getTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => undefined)));
	});
	await expect(firstPort).toBeInViewport();
	await page.screenshot({ path: evidencePath(`devices-${project}-top.png`) });
	await lastPort.evaluate((el) => el.scrollIntoView({ block: "center" }));
	await expect(lastPort).toBeInViewport();
	await expect(ports.getByText("USB capture", { exact: true })).toBeInViewport();
	await page.screenshot({ path: evidencePath(`devices-${project}-last.png`) });
});
