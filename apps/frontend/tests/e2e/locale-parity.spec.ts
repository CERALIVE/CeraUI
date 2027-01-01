import type { WebSocketRoute } from "@playwright/test";

import { expect, test } from "./fixtures/index.js";
import { ensureAuthenticated, navigateTo } from "./helpers/index.js";
// Direct import of the ar CATALOG — the ORACLE this spec proves the rendered DOM
// matches byte-for-byte (todo 18, capability-first-live-experience). Repointed
// from the legacy `src/ar/index.ts` dictionary onto `messages/ar.json` by plan
// todo 23: same strings, but the file the app actually compiles and serves.
import ar from "../../../../packages/i18n/messages/ar.json" with { type: "json" };

/**
 * Locale-parity regression gate (todo 18, capability-first-live-experience).
 *
 * Proves two things end-to-end, against the REAL locale-selector control (not a
 * localStorage shortcut):
 *   1. Selecting Arabic flips `<html dir>` to "rtl" — the RTL contract every
 *      locale-dependent layout in the app relies on.
 *   2. The embedded-audio read-only state (`data-testid="audio-source-embedded"`,
 *      shipped by todo 13) renders the EXACT Arabic string from the imported
 *      `ar/index.ts` dictionary — not an English placeholder, not a paraphrase.
 *
 * Mechanism: the page socket is proxied (routeWebSocket, the established
 * source-overhaul/truthfulness pattern) so this spec injects a deterministic
 * config + sources + capabilities snapshot that satisfies the embedded-audio gate.
 * Since the experience-simplification restructure (T13), SourceSection resolves the
 * active source from the unified `sources` broadcast, not `pipelines`: the gate is
 * `activeSource.audioKind === 'embedded' && capabilities.network_embedded_audio ===
 * true`, where `activeSource = sources.find(s => s.id === config.source)`.
 */

const EMBEDDED_SOURCES = {
	sources: {
		hardware: "generic",
		sources: [
			{
				origin: "network",
				id: "srt",
				pipelineId: "srt",
				labelKey: "settings.sources.srt",
				requiresGateway: "srt",
				url: "srt://192.168.1.100:4001",
				modes: [],
				supportsAudio: true,
				supportsResolutionOverride: false,
				supportsFramerateOverride: false,
				audioKind: "embedded",
				available: true,
			},
		],
	},
};

const EMBEDDED_CAPABILITIES = {
	capabilities: {
		platform: {
			supports_h265: true,
			hardware_accelerated: true,
			max_resolution: "2160p",
		},
		encoder: {
			codecs: ["video/x-h264", "video/x-h265"],
			bitrate_range: { min: 2000, max: 12000, unit: "kbps" },
		},
		sources: [],
		transports: ["srtla"],
		network_embedded_audio: true,
	},
};

test.describe("Locale parity — Arabic RTL + embedded-audio exact-match (todo 18)", () => {
	let pageWs: WebSocketRoute | null;

	test.beforeEach(async ({ page }, testInfo) => {
		test.skip(
			testInfo.project.name !== "desktop",
			"locale/RTL behaviour is layout-independent; one project is sufficient",
		);
		pageWs = null;

		// Same proxy shape as source-overhaul/truthfulness: drop the backend's own
		// `devices`/`capabilities`/`pipelines`/`sources` echoes so the injected
		// snapshot below is authoritative regardless of the worker's mock scenario.
		// `sources` MUST be dropped (T22 pattern): SourceSection reads the folded
		// `sources` broadcast, so the backend's own echo would override our fixture.
		await page.routeWebSocket(/:(3002|31\d\d|6173|8090|8091)\//, (ws) => {
			pageWs = ws;
			const server = ws.connectToServer();
			ws.onMessage((m) => server.send(m));
			server.onMessage((m) => {
				const text = typeof m === "string" ? m : m.toString();
				try {
					const frame = JSON.parse(text) as Record<string, unknown>;
					if (
						frame &&
						typeof frame === "object" &&
						("devices" in frame ||
							"capabilities" in frame ||
							"pipelines" in frame ||
							"sources" in frame)
					) {
						return;
					}
				} catch {
					/* non-JSON / binary frame */
				}
				ws.send(m);
			});
		});

		await page.goto("/");
		await ensureAuthenticated(page);
	});

	test("setLocale('ar') via the locale-selector flips <html dir> to rtl", async ({ page }) => {
		await page.getByTestId("locale-selector").click();
		await page.getByTestId("locale-option-ar").click();

		await expect
			.poll(() => page.evaluate(() => document.documentElement.dir), {
				timeout: 8000,
				message: "document.documentElement.dir should flip to rtl for Arabic",
			})
			.toBe("rtl");
		await expect
			.poll(() => page.evaluate(() => document.documentElement.lang))
			.toBe("ar");
	});

	test("embedded-audio state renders the exact ar dictionary string", async ({ page }) => {
		await page.getByTestId("locale-selector").click();
		await page.getByTestId("locale-option-ar").click();
		await expect
			.poll(() => page.evaluate(() => document.documentElement.dir))
			.toBe("rtl");

		await navigateTo(page, "live");

		pageWs?.send(
			JSON.stringify({
				config: {
					srtla_addr: "127.0.0.1",
					srtla_port: 5000,
					srt_streamid: "e2e",
					max_br: 6000,
					pipeline: "srt",
					source: "srt",
				},
			}),
		);
		pageWs?.send(JSON.stringify(EMBEDDED_SOURCES));
		pageWs?.send(JSON.stringify(EMBEDDED_CAPABILITIES));

		const embedded = page.getByTestId("audio-source-embedded");
		await expect(embedded).toBeVisible({ timeout: 20_000 });

		// Exact-match against the IMPORTED ar catalog — the strongest possible proof
		// this is a real translation, not an English placeholder or a paraphrase
		// drifted from the source file. Param-free key, so the raw catalog value IS
		// the rendered text.
		await expect(embedded).toHaveText(ar["live.source.audioEmbedded"], {
			useInnerText: true,
		});

		// No literal interpolation residue (`{...}`/`{{...}}`) ever reaches the DOM.
		const text = await embedded.innerText();
		expect(text).not.toMatch(/\{\{?[^}]*\}\}?/);
	});
});

for (const [width, height, languages, tag] of [
	[800, 480, ["de", "en"], "@desktop-only"],
	[320, 640, ["ar"], "@mobile-only"],
] as const) {
	for (const theme of ["light", "dark"] as const) {
		test(`Settings language menu keeps ${languages.join(" then ")} clickable at ${width}x${height} ${theme} ${tag}`, async ({ page }) => {
			await page.setViewportSize({ width, height });
			await page.addInitScript((mode) => {
				localStorage.setItem("theme", JSON.stringify(mode));
				localStorage.setItem("mode-watcher-mode", mode);
			}, theme);
			await page.goto(width === 800 ? "/?mode=touch" : "/");
			await ensureAuthenticated(page);
			await navigateTo(page, "settings");
			// The first reading takes a second line at 320 px, which moves an open menu down.
			await expect(page.getByTestId("device-stat-network-value")).toBeVisible({ timeout: 10_000 });
			const root = page.locator("html");
			await expect(root).toHaveAttribute("lang", "en");
			if (width === 800) await expect(root).toHaveAttribute("data-layout-mode", "touch");
			await expect.poll(() => root.evaluate((el) => el.classList.contains("dark"))).toBe(theme === "dark");

			const picker = page.getByTestId("settings-locale-selector").getByTestId("locale-selector");
			const menu = page.locator('[data-slot="dropdown-menu-content"]').filter({
				has: page.getByTestId("locale-option-en"),
			});
			const heading = menu.getByRole("heading");
			const list = menu.getByTestId("locale-option-en").locator("xpath=..");
			const geometry = async () => {
				const state = await menu.evaluate(async (el) => {
					await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
					const title = el.querySelector("h4");
					if (!title) throw new Error("Missing language heading");
					const popup = el.getBoundingClientRect();
					const label = title.getBoundingClientRect();
					const inside = (box: DOMRect) =>
						box.width > 0 && box.height > 0 && box.left >= 0 && box.top >= 0 &&
						box.right <= innerWidth && box.bottom <= innerHeight;
					return {
						menuInside: inside(popup),
						headingInside: inside(label),
						scroll: el.scrollTop,
						offset: [label.left - popup.left, label.top - popup.top],
					};
				});
				// Report both clipped edges immediately, without delaying the English return.
				expect.soft(state.menuInside, "popup fits viewport").toBe(true);
				expect.soft(state.headingInside, "heading fits viewport").toBe(true);
				expect(state.scroll).toBe(0);
				return state.offset;
			};
			const wheelList = async (offset: number[]) => {
				const { x, y, limit, start } = await list.evaluate((el) => {
					const box = el.getBoundingClientRect();
					return {
						x: box.left + box.width / 2,
						y: box.top + box.height / 2,
						limit: el.scrollHeight - el.clientHeight,
						start: el.scrollTop,
					};
				});
				expect(limit).toBeGreaterThan(0);
				expect(start).toBe(0);
				await page.mouse.move(x, y);
				await page.mouse.wheel(0, limit);
				await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(limit);
				expect(await geometry()).toEqual(offset);
				// Restore the opening position before reproducing the pointer selection.
				await page.mouse.wheel(0, -limit);
				await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(start);
				expect(await geometry()).toEqual(offset);
			};
			const centerPicker = async () => {
				await picker.evaluate((el) =>
					el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }),
				);
				await expect(picker).toBeInViewport({ ratio: 1 });
			};
			const opened = async () => {
				await expect(picker).toHaveAttribute("aria-expanded", "true");
				await expect(menu).toHaveAttribute("data-state", "open");
				await expect(heading).toBeVisible();
				await menu.evaluate(async () => {
					await document.fonts.ready;
					await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
				});
				// A placement change can replace an animation. Reduced motion may start none.
				await expect.poll(() => menu.evaluate((el) =>
					el.getAnimations().some((a) => a.playState === "running"),
				)).toBe(false);
				return geometry();
			};
			const reachable = async (language: string) => {
				const option = menu.getByTestId(`locale-option-${language}`);
				await expect(option).toBeVisible();
				await expect(option).toBeEnabled();
				await expect(option).toBeInViewport({ ratio: 1 });
				await expect.poll(() => option.evaluate((el) => {
					const { left, top, width, height } = el.getBoundingClientRect();
					return el.contains(document.elementFromPoint(left + width / 2, top + height / 2));
				})).toBe(true);
				return option;
			};
			for (const language of languages) {
				await centerPicker();
				await picker.click();
				const before = await opened();
				if (language === languages[0]) await wheelList(before);
				await menu.getByTestId(`locale-option-${language}`).scrollIntoViewIfNeeded();
				expect(await geometry()).toEqual(before);
				const option = await reachable(language);
				await option.click();
				await expect(picker).toHaveAttribute("aria-expanded", "false");
				await expect(menu).toHaveCount(0);
				await expect(root).toHaveAttribute("lang", language);
				await expect(root).toHaveAttribute("dir", language === "ar" ? "rtl" : "ltr");
			}

			await centerPicker();
			await picker.press("Enter");
			const before = await opened();
			await expect(menu.getByTestId("locale-option-en")).toBeFocused();
			for (const [key, language] of [["End", "hi"], ["Home", "en"]] as const) {
				await page.keyboard.press(key);
				await expect(menu.getByTestId(`locale-option-${language}`)).toBeFocused();
				// No scripted scrolling here: keyboard focus must reveal the entire row.
				await reachable(language);
				expect(await geometry()).toEqual(before);
			}
			await page.keyboard.press("Escape");
			await expect(menu).toHaveCount(0);
			await expect(picker).toBeFocused();
		});
	}
}
