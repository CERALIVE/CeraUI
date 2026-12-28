import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

import ar from "../../../../packages/i18n/messages/ar.json" with { type: "json" };
import { expect, type Page, test } from "./fixtures/index.js";
import { setLocale } from "./helpers/index.js";

const dist = path.resolve(import.meta.dirname, "../../../../dist/public");
const types: Record<string, string> = {
	".html": "text/html",
	".js": "text/javascript",
	".css": "text/css",
	".woff2": "font/woff2",
	".svg": "image/svg+xml",
	".webmanifest": "application/manifest+json",
};

// Give just Arabic a previous Workbox cache revision in memory. The upgrade
// then runs the unmodified dist worker and must fetch that entry again.
async function hostDist(initial: "previous" | "current") {
	const worker = readFileSync(path.join(dist, "sw.js"), "utf8");
	const entry = /url:"(assets\/locale-ar-[\w-]+\.js)",revision:null/;
	const arabic = entry.exec(worker)?.[1];
	if (!arabic) throw new Error("Arabic payload missing from the production precache");
	const previous = worker.replace(entry, 'url:"$1",revision:"previous"');
	let phase: "previous" | "interrupted" | "current" = initial;
	const transfers: string[] = [];
	const server = createServer((request, response) => {
		const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
		response.setHeader("Cache-Control", "no-store");
		if (pathname === "/api/probe") {
			response.writeHead(200, { "Content-Type": "text/html" }).end("<title>Probe</title>");
			return;
		}
		const file = path.join(dist, pathname === "/" ? "index.html" : pathname);
		if (!file.startsWith(dist + path.sep) || !statSync(file, { throwIfNoEntry: false })?.isFile()) {
			response.writeHead(404).end();
			return;
		}
		if (pathname === `/${arabic}`) {
			transfers.push(phase);
			if (phase === "interrupted") {
				response.writeHead(503).end();
				return;
			}
			response.setHeader("X-Locale-Revision", phase);
		}
		response.setHeader("Content-Type", types[path.extname(file)] ?? "application/octet-stream");
		response.end(pathname === "/sw.js" && phase === "previous" ? previous : readFileSync(file));
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing loopback address");
	return {
		origin: `http://127.0.0.1:${address.port}`,
		arabic,
		transfers,
		upgrade(next: "interrupted" | "current") {
			phase = next;
		},
		async close() {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			});
		},
	};
}

async function updateWorker(page: Page) {
	return page.evaluate(async () => {
		const registration = await navigator.serviceWorker.ready;
		const settled = new Promise<ServiceWorkerState>((resolve) => {
			registration.addEventListener("updatefound", () => {
				const candidate = registration.installing;
				candidate?.addEventListener("statechange", () => {
					if (candidate.state === "activated" || candidate.state === "redundant") {
						resolve(candidate.state);
					}
				});
			}, { once: true });
		});
		await registration.update();
		return settled;
	});
}

for (const upgrade of ["fresh install", "interrupted update", "successful update"] as const) {
	test(`installed app reloads offline in saved Arabic after ${upgrade}`, async ({ page }) => {
		test.setTimeout(60_000);
		const host = await hostDist(upgrade === "fresh install" ? "current" : "previous");
		try {
			await page.goto(host.origin);
			await page.waitForFunction(() => navigator.serviceWorker.controller?.state === "activated");
			await expect(page.locator("html")).toHaveAttribute("lang", "en");
			// Outside the SPA navigation fallback, so auto-update cannot reload
			// the observer. Arabic has not been opened by the page online.
			await page.goto(`${host.origin}/api/probe`);
			await setLocale(page, "ar");
			if (upgrade === "fresh install") {
				expect(host.transfers).toEqual(["current"]);
			} else {
				const next = upgrade === "successful update" ? "current" : "interrupted";
				host.upgrade(next);
				expect(await updateWorker(page)).toBe(next === "current" ? "activated" : "redundant");
				expect(host.transfers).toEqual(["previous", next]);
			}

			await page.context().setOffline(true);
			expect(await page.evaluate(() =>
				fetch("/api/probe", { cache: "no-store" }).then(() => true, () => false),
			)).toBe(false);
			await page.evaluate(() => history.replaceState(null, "", "/"));
			const [arabic, shell] = await Promise.all([
				page.waitForResponse(`${host.origin}/${host.arabic}`),
				page.reload(),
			]);
			expect(shell?.fromServiceWorker()).toBe(true);
			expect(arabic.fromServiceWorker()).toBe(true);
			expect(await arabic.headerValue("x-locale-revision")).toBe(
				upgrade === "interrupted update" ? "previous" : "current",
			);
			await expect(page.locator("html")).toHaveAttribute("lang", "ar");
			await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
			await expect(page.getByTestId("offline-page")).toContainText(ar["offline.checkTitle"]);
			expect(await page.evaluate(() => JSON.parse(localStorage.getItem("locale") ?? "null")))
				.toMatchObject({ code: "ar" });
		} finally {
			await host.close();
		}
	});
}
