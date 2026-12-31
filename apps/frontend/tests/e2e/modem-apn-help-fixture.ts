import { expect, type Page } from "./fixtures/index.js";
import { ensureAuthenticated, navigateTo } from "./helpers";
import {
	armFake,
	installWsHarness,
	patchModem,
	targetModemKey,
} from "./modem-config-surface-fixture";

export async function openCopiedProfile(page: Page, locale: string, index: number) {
	if (locale !== "en") await page.setViewportSize({ width: 320, height: 844 });
	const catalogRequests: string[] = [];
	page.on("request", (request) => {
		const path = new URL(request.url()).pathname;
		if (/carriers|v1\.json/.test(path)) catalogRequests.push(path);
	});
	await page.addInitScript(installWsHarness);
	await page.addInitScript((code) => {
		localStorage.setItem("locale", JSON.stringify({ code }));
	}, locale);
	await page.goto("/");
	await ensureAuthenticated(page);
	await navigateTo(page, "network");
	await expect(page.locator("html")).toHaveAttribute("lang", locale);
	await expect(page.getByTestId("open-modem-config-dialog").nth(index)).toBeVisible();
	const key = await targetModemKey(page, index);
	await patchModem(page, key, {
		sim_presence: "present",
		iccid: "8901000000000000001",
		config: {
			apn_copied: true,
			autoconfig: false,
			apn: "saved.example",
			username: "saved-user",
			password: "saved-password",
		},
	});
	const calls = (path: string) =>
		page.evaluate(
			(name) => window.__ceraModemConfigSurface?.calls[name] ?? 0,
			path,
		);
	await armFake(page, "modems.getApnHelp", {
		kind: "example",
		apn: "btmobile.bt.com",
		providerUsername: "bt",
		providerPassword: "bt",
		plan: "postpaid",
	});
	await page.locator(`[data-modem-id="${key}"]`).getByTestId("open-modem-config-dialog").click();
	return { dialog: page.getByRole("dialog").first(), calls, catalogRequests };
}

export async function assertHelpFits(page: Page) {
	await page.evaluate(() => document.fonts.ready.then(() => true));
	const toggle = page.getByTestId("modem-apn-help-toggle");
	await expect.poll(() => toggle.evaluate((button) => {
		const title = button.querySelector("span.block");
		if (!title) throw new Error("Missing Help title");
		for (let el = button.parentElement; el; el = el.parentElement) {
			if (/auto|scroll/.test(getComputedStyle(el).overflowY)) {
				return {
					title: title.scrollWidth - title.clientWidth,
					body: el.scrollWidth - el.clientWidth,
				};
			}
		}
		throw new Error("Missing scrollable dialog body");
	})).toEqual({ title: 0, body: 0 });
}
