import { readFileSync } from "node:fs";
import path from "node:path";
import type { Response, Route } from "@playwright/test";

import ar from "../../../../packages/i18n/messages/ar.json" with { type: "json" };
import en from "../../../../packages/i18n/messages/en.json" with { type: "json" };
import es from "../../../../packages/i18n/messages/es.json" with { type: "json" };
import ja from "../../../../packages/i18n/messages/ja.json" with { type: "json" };
import ptBR from "../../../../packages/i18n/messages/pt-BR.json" with { type: "json" };
import { LOCALES } from "../../../../packages/i18n/src/locale-lifecycle.js";
import { expect, type Page, test } from "./fixtures/index.js";
import { ensureAuthenticated, navigateTo } from "./helpers/index.js";

test.use({ serviceWorkers: "block", backendScenario: "caps-full" });

const repo = path.resolve(import.meta.dirname, "../../../..");
const catalogs = { ar, en, es, ja, "pt-BR": ptBR };
type Code = keyof typeof catalogs;
const languageFile = new RegExp(`^/assets/locale-(${LOCALES.map(({ code }) => code).join("|")})-[\\w-]+\\.js$`);

function descriptor(code: Code) {
	const locale = LOCALES.find((entry) => entry.code === code);
	if (!locale) throw new Error(`Missing locale: ${code}`);
	return locale;
}

// CI's preview proxies the production socket. Locally leave Vite alone and
// serve the same trusted dist at the test backend's own origin (prod uses /ws).
test.beforeEach(async ({ page, workerBackend }) => {
	if (process.env.CI === "true") return;
	const dist = path.join(repo, "dist/public");
	await page.route(`http://127.0.0.1:${workerBackend.port}/**`, async (route) => {
		const pathname = new URL(route.request().url()).pathname;
		const file = path.join(dist, pathname === "/" ? "index.html" : pathname);
		if (!file.startsWith(dist + path.sep)) return route.abort();
		await route.fulfill({ path: file });
	});
});

async function boot(page: Page, port: number, code: Code) {
	await page.addInitScript((locale) => {
		if (!localStorage.getItem("locale")) localStorage.setItem("locale", JSON.stringify(locale));
	}, descriptor(code));
	await page.goto(process.env.CI === "true" ? "/" : `http://127.0.0.1:${port}/`);
	await expectSignIn(page, code);
}

async function choose(page: Page, code: Code) {
	await page.getByTestId("locale-selector").click();
	await page.getByTestId(`locale-option-${code}`).click();
}

async function expectLocale(page: Page, code: Code, saved = true) {
	await expect(page.locator("html")).toHaveAttribute("lang", code);
	await expect(page.locator("html")).toHaveAttribute("dir", code === "ar" ? "rtl" : "ltr");
	await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("locale") ?? "null")))
		.toEqual(saved ? descriptor(code) : null);
}

async function expectSignIn(page: Page, code: Code, saved = true) {
	await expect(page.locator("#password")).toBeVisible({ timeout: 15_000 });
	await expect(page.locator('label[for="password"]')).toHaveText(catalogs[code]["auth.password"]);
	await expect(page.getByTestId("locale-selector")).toContainText(descriptor(code).name);
	await expectLocale(page, code, saved);
}

async function expectCatalogs(scripts: Response[], expected: Code[]) {
	// A renamed all-language namespace would pass a filename-only check.
	const source = (await Promise.all(scripts.map((response) => response.text()))).join("\n");
	const delivered = LOCALES.filter(({ code }) => {
		const file = path.join(repo, "packages/i18n/messages", `${code}.json`);
		const sample = JSON.parse(readFileSync(file, "utf8"))["network.bluetooth.refusal.adapterBusy"];
		return source.includes(sample);
	});
	expect(delivered.map(({ code }) => code).sort()).toEqual([...expected].sort());
}

test("a slow language download does not delay fetching the shell keys", async ({
	page, workerBackend,
}) => {
	const release = Promise.withResolvers<void>();
	await page.route(/\/assets\/locale-en-[\w-]+\.js$/, async (route) => {
		await release.promise;
		await route.fallback();
	});
	try {
		const language = page.waitForRequest(/\/assets\/locale-en-[\w-]+\.js$/);
		const keys = page.waitForResponse(/\/assets\/navigation-[\w-]+\.js$/, { timeout: 10_000 });
		const url = process.env.CI === "true" ? "/" : `http://127.0.0.1:${workerBackend.port}/`;
		const [, navigation] = await Promise.all([language, keys, page.goto(url, { waitUntil: "commit" })]);
		expect(navigation.ok()).toBe(true);
		expect(await page.evaluate(() => "__ceraAppMounted" in window && window.__ceraAppMounted === true)).toBe(false);
	} finally {
		release.resolve();
	}
	await expectSignIn(page, "en", false);
});

test.describe("browser language on first visit", () => {
	test.use({ locale: "ar-SA" });

	test("uses the browser language on a first visit and still starts with a damaged saved code", async ({
		page, workerBackend,
	}) => {
		const url = process.env.CI === "true" ? "/" : `http://127.0.0.1:${workerBackend.port}/`;
		await page.goto(url);
		await expectSignIn(page, "ar", false);

		await page.evaluate(() => localStorage.setItem("locale", JSON.stringify({ code: null })));
		await page.reload();
		await expect(page.locator("#password")).toBeVisible({ timeout: 15_000 });
		await expect(page.locator("html")).toHaveAttribute("lang", "ar");
		await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
		await expect(page.getByTestId("locale-selector")).toContainText(descriptor("ar").name);
	});
});

test.describe("Portuguese browser outside Brazil", () => {
	test.use({ locale: "pt-PT" });

	test("uses Brazilian Portuguese until the operator saves English", async ({ page, workerBackend }) => {
		await page.goto(process.env.CI === "true" ? "/" : `http://127.0.0.1:${workerBackend.port}/`);
		await expectSignIn(page, "pt-BR", false);
		await choose(page, "en");
		await expectSignIn(page, "en");
		await page.reload();
		await expectSignIn(page, "en");
	});
});

test("cold Spanish Live and switching to Arabic transfer only the selected catalogs", async ({
	page, workerBackend,
}) => {
	const files: string[] = [];
	const scripts: Response[] = [];
	page.on("request", (request) => {
		const file = new URL(request.url()).pathname;
		if (languageFile.test(file)) files.push(file);
	});
	page.on("response", (response) => {
		if (response.request().resourceType() === "script") scripts.push(response);
	});

	await boot(page, workerBackend.port, "es");
	await ensureAuthenticated(page);
	await navigateTo(page, "live");
	await expect(page.getByRole("button", { name: es["live.startStream"], exact: true })).toBeVisible();
	await expectCatalogs(scripts, ["es"]);
	const spanish = expect.stringMatching(/^\/assets\/locale-es-[\w-]+\.js$/);
	expect(files).toEqual([spanish]);

	await navigateTo(page, "settings");
	expect(files).toEqual([spanish]);
	await page.getByTestId(/^(settings|header)-locale-selector$/)
		.getByTestId("locale-selector").filter({ visible: true }).first().click();
	await page.getByTestId("locale-option-ar").click();
	await expectLocale(page, "ar");
	await expect(page.getByRole("heading", { name: ar["settings.index.title"], exact: true })).toBeVisible();
	await navigateTo(page, "live");
	await expect(page.getByRole("button", { name: ar["live.startStream"], exact: true })).toBeVisible();
	await expectCatalogs(scripts, ["es", "ar"]);
	expect(files).toEqual([spanish, expect.stringMatching(/^\/assets\/locale-ar-[\w-]+\.js$/)]);
});

test("pending and failed English preserve Arabic until Retry succeeds", async ({
	page, workerBackend,
}) => {
	await boot(page, workerBackend.port, "ar");
	const english = /\/assets\/locale-en-[\w-]+\.js(?:\?.*)?$/;
	const release = Promise.withResolvers<void>();
	await page.route(english, async (route) => {
		await release.promise;
		await route.abort("failed");
	}, { times: 1 });

	try {
		await Promise.all([page.waitForRequest(english, { timeout: 5_000 }), choose(page, "en")]);
		await expectSignIn(page, "ar");
	} finally {
		release.resolve();
	}
	const retry = page.getByRole("button", { name: ar["errorBoundary.retry"], exact: true });
	await expect(retry).toBeVisible();
	await expectSignIn(page, "ar");
	await retry.click();
	await expectSignIn(page, "en");
});

test("Spanish wins even when a previous Arabic selection finishes last", async ({
	page, workerBackend,
}) => {
	await boot(page, workerBackend.port, "en");
	const arabic = /\/assets\/locale-ar-[\w-]+\.js(?:\?.*)?$/;
	const release = Promise.withResolvers<void>();
	await page.route(arabic, async (route) => {
		await release.promise;
		await route.fallback();
	});

	const pending = page.waitForRequest(arabic, { timeout: 5_000 });
	try {
		await Promise.all([pending, choose(page, "ar")]);
		await expectSignIn(page, "en");
		await choose(page, "es");
		await expectSignIn(page, "es");
	} finally {
		release.resolve();
	}
	// Wait for module evaluation, not just the arrival of the response headers.
	const response = await (await pending).response();
	if (!response) throw new Error("Arabic request failed instead of completing late");
	expect(response.ok()).toBe(true);
	await page.evaluate(async (url) => {
		await import(url);
	}, response.url());
	await expectSignIn(page, "es");
});

test("a Japanese session can switch to Spanish with just the Spanish file", async ({
	page, workerBackend,
}) => {
	await boot(page, workerBackend.port, "ja");
	const blocked: string[] = [];
	await page.route(/\/assets\/.*\.js$/, async (route) => {
		const path = new URL(route.request().url()).pathname;
		if (path.startsWith("/assets/locale-es-")) return route.fallback();
		blocked.push(path);
		await route.abort("failed");
	});
	await choose(page, "es");
	await expectSignIn(page, "es");
	expect(blocked).toEqual([]);
});

for (const asset of ["NetworkView", "advanced", "WifiModeSelector", "NetworkView.css"]) {
	test(`Network opens on retry after an interrupted ${asset} download`, async ({
		page, workerBackend,
	}) => {
		await boot(page, workerBackend.port, "en");
		await ensureAuthenticated(page);
		await navigateTo(page, "live");
		const script = asset.endsWith(".css")
			? /\/assets\/NetworkView-[\w-]+\.css$/
			: new RegExp(`/assets/${asset}-[\\w-]+\\.js$`);
		// A rejected module preload can be followed by a fresh import.
		// Keep both unavailable until the operator sees the failure.
		const interrupt = (route: Route) => route.abort("failed");
		await page.route(script, interrupt);
		await page.evaluate(() => { location.hash = "network"; });
		const retry = page.getByRole("button", { name: en["navigation.tryAgain"], exact: true });
		await expect(retry).toBeVisible();
		const refresh = page.getByRole("alert").getByRole("button", { name: en["hud.refresh"], exact: true });
		await expect(refresh).toBeVisible();
		await page.unroute(script, interrupt);
		if (asset === "WifiModeSelector") {
			// Retrying the parent cannot unpoison a cached child module.
			const address = page.url();
			expect(new URL(address).hash).toBe("#network");
			await Promise.all([page.waitForEvent("domcontentloaded"), refresh.click()]);
			await ensureAuthenticated(page);
			expect(page.url()).toBe(address);
		} else {
			await retry.click();
		}
		await expect(page.locator('[data-testid="destination-content"][data-destination="network"]')).toBeVisible();
		if (asset.endsWith(".css")) {
			await expect.poll(() => page.evaluate(() => [...document.styleSheets]
				.some(sheet => sheet.href?.includes("/assets/NetworkView-") && sheet.cssRules.length > 0))).toBe(true);
		}
	});
}

test("a cold secondary screen cannot scroll the document sideways during entry", async ({
	page, workerBackend,
}) => {
	await boot(page, workerBackend.port, "ja");
	await ensureAuthenticated(page);
	await navigateTo(page, "live");
	for (const destination of ["network", "settings"] as const) {
		await navigateTo(page, destination);
		const view = page.locator(`[data-testid="destination-content"][data-destination="${destination}"]`);
		const overflow = await view.evaluate(async element => {
			const root = document.documentElement;
			let widest = 0;
			const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
			await frame();
			do {
				widest = Math.max(widest, root.scrollWidth - root.clientWidth);
				await frame();
			} while (element.getAnimations().some(animation => animation.playState === "running"));
			return widest;
		});
		expect(overflow, destination).toBe(0);
	}
});
