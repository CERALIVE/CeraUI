import type { Page, WebSocketRoute } from "@playwright/test";
import { expect, test } from "./fixtures/index.js";
import { ensureAuthenticated } from "./helpers/index.js";

/**
 * The persistent HUD strip has to keep its four facts readable at every width:
 * the verdict (lifecycle badge + health + reason), the bitrate, the link badges
 * and the temperature. jsdom cannot measure layout, so this drives the real app
 * over its socket and checks the rendered geometry.
 *
 * Each case runs with a long health reason and walks the three bitrate forms
 * the strip can show while live:
 *   - short:     the engine target alone ("12.5 Mbps")
 *   - measured:  measured throughput plus its target ("19.9 Mbps Target 18.5 Mbps")
 *   - throttled: measured, target and the configured limit
 */

type Form = "short" | "measured" | "throttled";
const FORMS: Record<Form, { applied: number; maxBr: number; measuredBps: number | null }> = {
	short: { applied: 12500, maxBr: 12500, measuredBps: null },
	measured: { applied: 18500, maxBr: 18500, measuredBps: 19_900_000 },
	throttled: { applied: 18500, maxBr: 25000, measuredBps: 19_900_000 },
};

const LONG_REASON =
	"Video frames have stopped advancing for a while and the connection is being checked";

type Case = { locale: string; width: number; height: number; touch?: boolean };
const CASES: Case[] = [
	...[320, 360, 390, 430, 768, 1024].map((width) => ({ locale: "en", width, height: 844 })),
	{ locale: "en", width: 1024, height: 600, touch: true },
	{ locale: "de", width: 320, height: 844 },
	{ locale: "de", width: 360, height: 844 },
	{ locale: "de", width: 390, height: 844 },
	{ locale: "es", width: 320, height: 844 },
	{ locale: "es", width: 360, height: 844 },
];

/** Sub-pixel rounding. */
const TOL = 1;

type Box = { left: number; right: number; top: number; bottom: number; width: number };

async function installSocket(
	page: Page,
	current: () => Form,
	netif?: Record<string, { ip: string; tp: number; enabled: boolean }>,
) {
	let route: WebSocketRoute | undefined;
	let lastStatus: Record<string, unknown> | undefined;
	let lastConfig: Record<string, unknown> | undefined;
	let bufferActive = true;
	const status = (frame: Record<string, unknown>) => {
		const form = FORMS[current()];
		return {
			...frame,
			is_streaming: true,
			engine_bitrate: { applied_kbps: form.applied },
			...(netif ? { buffering: { active: bufferActive, spooled_bytes: 12 * 1024 * 1024 } } : {}),
			linkTelemetry:
				form.measuredBps == null ? null : { links: [], measured_bps: form.measuredBps },
		};
	};
	const config = (frame: Record<string, unknown>) => ({ ...frame, max_br: FORMS[current()].maxBr });
	await page.routeWebSocket(/:(3002|31\d\d|6173|8090|8091)\//, (ws) => {
		route = ws;
		const server = ws.connectToServer();
		ws.onMessage((m) => server.send(m));
		server.onMessage((m) => {
			try {
				const frame = JSON.parse(String(m));
				// The test owns the health verdict; drop the backend's own.
				if (frame.health) return;
				if (frame.sensors) {
					frame.sensors = { "SoC temperature": 45, "SoC voltage": 5, "SoC current": 1 };
				}
				if (netif && frame.netif) frame.netif = netif;
				if (frame.status) {
					lastStatus = frame.status;
					frame.status = status(frame.status);
				}
				if (frame.config) {
					lastConfig = frame.config;
					frame.config = config(frame.config);
				}
				ws.send(JSON.stringify(frame));
				return;
			} catch {}
			ws.send(m);
		});
	});
	return {
		setBuffering(active: boolean) {
			if (!route || !lastStatus) throw new Error("no status frame captured yet");
			bufferActive = active;
			route.send(JSON.stringify({ status: status(lastStatus) }));
		},
		sendHealth() {
			route?.send(
				JSON.stringify({
					health: {
						state: "degraded",
						reason: { component: "frames", detail: LONG_REASON },
						process: { alive: true },
						frames: { advancing: false, count: 0 },
						srt: { reconnecting: false, reconnectCount: 0 },
						bond: { linkCount: 2, activeLinks: 1 },
					},
				}),
			);
		},
		resend() {
			if (!lastStatus || !lastConfig) throw new Error("no status/config frame captured yet");
			route?.send(JSON.stringify({ config: config(lastConfig), status: status(lastStatus) }));
		},
	};
}

async function measure(page: Page) {
	return page.locator("[data-hud-region]").first().evaluate((strip) => {
		const box = (el: Element | null): Box | null => {
			if (!el) return null;
			const r = el.getBoundingClientRect();
			return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
		};
		const q = (sel: string) => strip.querySelector(sel);
		const { left, right, top, bottom, width } = strip.getBoundingClientRect();
		const bitrate = q('[data-testid="hud-bitrate"]') as HTMLElement;
		const range = document.createRange();
		range.selectNodeContents(bitrate);
		const text = range.getBoundingClientRect();
		const temperature = strip.querySelectorAll(':scope > [role="img"]');
		const temp = temperature[temperature.length - 1] as HTMLElement;
		const links = q('[data-testid="strip-links"]');
		const more = q('[data-testid="strip-links-more"]');
		const badges = [...(links?.querySelectorAll("[data-link-badge]") ?? [])].map((el) => ({
			box: el.getBoundingClientRect(),
			visible: getComputedStyle(el).visibility !== "hidden",
		}));
		const badgeGap = links ? Number.parseFloat(getComputedStyle(links).columnGap) : 0;
		const warning = [...strip.querySelectorAll<HTMLElement>("[data-health-word]")]
			.find((el) => el.getBoundingClientRect().width > 1);
		return {
			strip: { left, right, top, bottom, width, clientWidth: strip.clientWidth, scrollWidth: strip.scrollWidth },
			lifecycle: box(q('[id$="-lifecycle"]')),
			health: box(q('[data-testid="stream-health"]')),
			verdict: box(q('[data-testid="stream-verdict"]')),
			reason: box(q('[data-testid="stream-health-reason"]')),
			bitrate: { ...box(bitrate), clientWidth: bitrate.clientWidth, scrollWidth: bitrate.scrollWidth },
			bitrateBox: box(bitrate),
			bitrateText: { left: text.left, right: text.right, width: text.width },
			temp: { ...box(temp), text: temp.innerText },
			tempBox: box(temp),
			links: box(links),
			linksArea: box(q('[data-testid="strip-links-area"]')),
			buffering: box(q('[data-testid="buffering-indicator"]')),
			more: box(more),
			moreText: more?.textContent?.trim() ?? null,
			warning: warning ? {
				box: box(warning),
				text: warning.innerText,
				clipped: warning.scrollWidth > warning.clientWidth,
			} : null,
			badges: badges.filter((badge) => badge.visible).map(({ box: r }) => ({
				left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width,
			})),
			badgeWidths: badges.map((badge) => badge.box.width),
			badgeGap,
		};
	});
}

function inside(box: Box | null, area: Box | null): boolean {
	return box !== null && area !== null &&
		box.width > 0 && box.bottom > box.top &&
		box.left >= area.left - TOL && box.right <= area.right + TOL &&
		box.top >= area.top - TOL && box.bottom <= area.bottom + TOL;
}

const OVERFLOW_LOCALES = [
	{ locale: "en", dir: "ltr", network: "Network", status: "Status", warning: "Degraded", buffering: "Buffering", more: "Links not shown" },
	{ locale: "de", dir: "ltr", network: "Netzwerk", status: "Status", warning: "Beeinträchtigt", buffering: "Pufferung", more: "Nicht angezeigte Links" },
	{ locale: "ar", dir: "rtl", network: "الشبكة", status: "الحالة", warning: "متدهور", buffering: "التخزين المؤقت", more: "روابط غير معروضة" },
];

for (const c of OVERFLOW_LOCALES) {
	test(`buffering HUD fits whole links and counts overflow across resize (${c.locale})`, { tag: "@desktop-only" }, async ({ page }) => {
		const names = Array.from({ length: 6 }, (_, i) => `wired-test-${i + 1}`);
		const netif = Object.fromEntries(
			names.map((name, i) => [name, { ip: `192.0.2.${i + 1}`, tp: 0, enabled: true }]),
		);
		const socket = await installSocket(page, () => "measured", netif);
		await page.addInitScript((code: string) => localStorage.setItem("locale", JSON.stringify({ code })), c.locale);
		await page.setViewportSize({ width: 320, height: 844 });
		await page.goto("/");
		await ensureAuthenticated(page);
		await expect(page.locator("html")).toHaveAttribute("dir", c.dir);
		const strip = page.locator("[data-hud-region]").first();
		const trigger = strip.getByRole("button");
		await expect(strip).toBeVisible();
		const triggerId = (await trigger.getAttribute("id")) ?? "";
		if (!triggerId) throw new Error("The Status trigger has no instance ID");
		socket.sendHealth();
		await expect(strip.getByTestId("stream-health")).toHaveAttribute("data-state", "degraded");
		await expect(strip.getByTestId("buffering-indicator")).toBeVisible();
		await expect(strip.locator("[data-link-badge]")).toHaveCount(names.length);

		const links = strip.getByRole("img", { name: new RegExp(`^${c.network} L[1-6]:`) });
		const more = strip.getByTestId("strip-links-more");
		async function checkWidth(width: number, fit: "any" | "overflow" | "all" = "any", bufferingActive = true) {
			await page.setViewportSize({ width, height: 844 });
			await expect(trigger).toHaveAttribute("id", triggerId);
			let visible = 0;
			await expect.poll(async () => {
				const g = await measure(page);
				visible = g.badges.length;
				const hidden = names.length - visible;
				const widthFor = (count: number) =>
					g.badgeWidths.slice(0, count).reduce((sum, w) => sum + w, 0) + Math.max(0, count - 1) * g.badgeGap;
				const chips = [g.lifecycle, g.health, g.bitrateBox, g.linksArea, g.tempBox];
				if (bufferingActive) chips.push(g.buffering);
				const warningBox = g.warning?.box;
				const inline = warningBox != null && g.lifecycle != null &&
					warningBox.top < g.lifecycle.bottom && warningBox.bottom > g.lifecycle.top;
				return {
					fit: fit === "any" || (fit === "all" ? hidden === 0 : hidden > 0),
					count: hidden === 0
						? g.more === null
						: g.moreText === `+${hidden}` && inside(g.more, g.linksArea),
					wholeBadges: g.badges.every((badge) => inside(badge, g.links)),
					maximalFit: hidden === 0 || (
						widthFor(names.length) > (g.linksArea?.width ?? 0) + 0.01 &&
						widthFor(visible + 1) > (g.links?.width ?? 0) + 0.01
					),
					readings: g.warning?.text === c.warning && !g.warning.clipped &&
						inside(g.warning.box, g.verdict) && g.temp.text.includes("45"),
					warningInline: inline,
					chipsStayInStrip: g.strip.scrollWidth <= g.strip.clientWidth &&
						chips.every((chip) => inside(chip, g.strip)),
					chipsDoNotOverlap: chips.every((a, i) =>
						a && chips.slice(i + 1).every((b) =>
							b && (a.right <= b.left + TOL || b.right <= a.left + TOL))),
				};
			}, { message: `Complete badges and accurate count at ${width}px in ${c.locale}` }).toEqual({
				fit: true,
				count: true,
				wholeBadges: true,
				maximalFit: true,
				readings: true,
				warningInline: !bufferingActive || width >= 640,
				chipsStayInStrip: true,
				chipsDoNotOverlap: true,
			});
			await expect(links).toHaveCount(visible);
			if (visible === names.length) {
				await expect(more).toHaveCount(0);
			} else {
				await expect(more).toHaveAccessibleName(`${c.more}: ${names.length - visible}`);
				await expect(more).toHaveAttribute("dir", "ltr");
			}
			return visible;
		}

		const reason = strip.getByTestId("stream-health-reason");
		await checkWidth(320, "overflow");
		await expect(trigger).toHaveAccessibleName(`${c.locale === "ar" ? "مباشر" : "Live"} ${c.warning}`);
		await expect(reason).toHaveText(LONG_REASON);
		await expect(strip.getByTestId("buffering-spooled")).toBeHidden();
		await more.click();
		const details = page.getByRole("dialog", { name: c.status, exact: true });
		await expect(details).toBeVisible();
		for (const name of names) {
			await expect(details.getByText(name, { exact: true })).toBeVisible();
		}
		const buffering = details.getByTestId("buffering-detail");
		await expect(buffering.getByText(c.buffering, { exact: true })).toBeVisible();
		await expect(buffering.getByTestId("buffering-spooled")).toHaveText(`${(12).toLocaleString(c.locale)} MB`);
		await expect(buffering.getByTestId("buffering-spooled")).toBeVisible();
		await details.getByRole("button", { name: "Close", exact: true }).click();
		await expect(details).toBeHidden();

		await checkWidth(360, "overflow");
		await expect(strip.getByTestId("buffering-spooled")).toBeVisible();
		// Check both sides of sm without crossing the breakpoint that replaces the HUD.
		let sawPartial = false;
		for (const width of [430, 530, 630, 680, 780, 880, 980, 1023]) {
			const visible = await checkWidth(width);
			sawPartial ||= visible > 0 && visible < names.length;
			if (width === 630 || width === 680) await expect(reason).toBeVisible();
		}
		expect(sawPartial).toBe(true);
		await checkWidth(320, "overflow");
		socket.setBuffering(false);
		await expect(strip.getByTestId("buffering-indicator")).toHaveCount(0);
		await checkWidth(630, "any", false);
		await expect(reason).toBeVisible();
		await expect(reason).toHaveText(LONG_REASON);

		// With the buffering chip gone, all six can fit on this same HUD.
		await checkWidth(1023, "all", false);
		await expect(more).toHaveCount(0);
	});
}

for (const c of CASES) {
	const name = `${c.locale} ${c.width}x${c.height}${c.touch ? " touch" : ""}`;
	test(`HUD strip keeps its four facts apart at ${name}`, async ({ page }, info) => {
		test.skip(info.project.name !== "desktop");
		let form: Form = "short";
		const socket = await installSocket(page, () => form);
		await page.addInitScript((code: string) => {
			localStorage.setItem("locale", JSON.stringify({ code }));
		}, c.locale);
		await page.setViewportSize({ width: c.width, height: c.height });
		await page.goto(c.touch ? "/?mode=touch" : "/");
		await ensureAuthenticated(page);
		const strip = page.locator("[data-hud-region]").first();
		await expect(strip).toBeVisible({ timeout: 30000 });
		socket.sendHealth();
		await expect(page.getByTestId("stream-health-reason")).toBeVisible();

		const bitrate = page.getByTestId("hud-bitrate");
		for (const next of Object.keys(FORMS) as Form[]) {
			form = next;
			socket.resend();
			if (next === "short") await expect(bitrate).not.toHaveAttribute("data-measured", "true");
			else await expect(bitrate).toHaveAttribute("data-measured", "true");
			if (next === "throttled") await expect(bitrate).toHaveAttribute("data-below-limit", "true");
			else await expect(bitrate).not.toHaveAttribute("data-below-limit", "true");

			const g = await measure(page);
			const at = `${name}, ${next} bitrate`;
			// Nothing in the verdict paints into the bitrate.
			for (const [part, b] of [
				["lifecycle badge", g.lifecycle],
				["health label", g.health],
				["health reason", g.reason],
			] as const) {
				expect(b, `${part} renders (${at})`).not.toBeNull();
				expect(b?.right ?? 0, `${part} ends before the bitrate (${at})`).toBeLessThanOrEqual(
					(g.bitrate.left ?? 0) + TOL,
				);
			}
			// The bitrate shows its whole value.
			expect(g.bitrate.scrollWidth, `bitrate is not clipped (${at})`).toBeLessThanOrEqual(
				g.bitrate.clientWidth + TOL,
			);
			expect(g.bitrateText.right ?? 0, `bitrate text fits its box (${at})`).toBeLessThanOrEqual(
				(g.bitrate.right ?? 0) + TOL,
			);
			// The strip never overflows and the temperature stays on it.
			expect(g.strip.scrollWidth, `strip does not overflow (${at})`).toBeLessThanOrEqual(
				g.strip.clientWidth,
			);
			expect(g.temp.right ?? 0, `temperature stays inside the strip (${at})`).toBeLessThanOrEqual(
				(g.strip.right ?? 0) + TOL,
			);
			expect(g.temp.text, `temperature value is shown (${at})`).toContain("45");
			// From `sm` up there is room for links: a long reason must not push them
			// all out. Fully throttled (three bitrates) they may drop out, but whole.
			if (c.width >= 640 && next !== "throttled") {
				expect(g.badges.length, `at least one link badge shows (${at})`).toBeGreaterThan(0);
			}
			// A link badge is either shown whole or not at all, never a clipped sliver.
			for (const badge of g.badges) {
				expect(
					badge.left >= (g.links?.left ?? 0) - TOL && badge.right <= (g.links?.right ?? 0) + TOL,
					`link badge ${JSON.stringify(badge)} is whole inside ${JSON.stringify(g.links)} (${at})`,
				).toBe(true);
			}
		}
	});
}
