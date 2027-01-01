import { isBackendSocket } from "../helpers/backend-socket.js";

import path from "node:path";

import type { Page, WebSocketRoute } from "@playwright/test";

import { mockIslandLoadAt } from "../../../src/lib/streaming/encoder-load-island-mock";
import { expect, test } from "../fixtures/index.js";
import { EVIDENCE_DIR, ensureAuthenticated, navigateTo, openLiveDetails } from "../helpers/index.js";

/**
 * @visual evidence + the C5 density gate for device-telemetry-v2.
 *
 * Three surfaces changed, and all three are captured at BOTH the 1024x600 kiosk
 * touchscreen and 375px: the unified encoder widget (Settings -> Device Health),
 * the retiered Device Stats section, and the Live cockpit's new ENCODER cell.
 *
 * The gate is not the pixels — it is the assertions beside them. The Device
 * Health panel has a documented history of overflowing the kiosk viewport
 * (HEALTH_COMPACT_QUERY is a three-way coordination point), and this redesign
 * claims to be height-NEGATIVE while adding a signal. That claim is checked
 * here against the real rendered box rather than trusted: the dialog body must
 * not scroll, and neither telemetry surface may clip horizontally.
 *
 * The fan's four states are driven through the WS proxy because the collector is
 * `isRealDevice()`-gated and publishes nothing on a dev host — which is itself
 * the `unknown` case, captured first.
 */

const KIOSK = { width: 1024, height: 600 };
const MOBILE = { width: 375, height: 812 };

type FanFrame =
	| { state: "running"; dutyPercent: number }
	| { state: "off"; dutyPercent: 0 }
	| { state: "absent" }
	| { state: "unknown" };

/** The honest floor: neither kernel interface answered. */
const ENCODER_UNREPORTED = {
	source: null,
	cores: [],
	updatedAt: null,
	simulated: false,
};

const ENCODER_PERCENT = {
	source: "mpp-service",
	cores: [
		{ core: "rkvenc0", kind: "percent", percent: 45.53 },
		{ core: "rkvenc1", kind: "percent", percent: 0 },
	],
	updatedAt: Date.now(),
	simulated: false,
};

const ENCODER_BINARY = {
	source: "clk-enable-count",
	cores: [
		{ core: "rkvenc0", kind: "active", active: true },
		{ core: "rkvenc1", kind: "active", active: false },
	],
	updatedAt: Date.now(),
	simulated: false,
};

/** Captured beside the busy states on purpose: a colour treatment evidenced only
 *  in the state the board happened to be in is not evidence. */
const ENCODER_IDLE = {
	source: "mpp-service",
	cores: [
		{ core: "rkvenc0", kind: "percent", percent: 0 },
		{ core: "rkvenc1", kind: "percent", percent: 0 },
	],
	updatedAt: Date.now(),
	simulated: false,
};

/** The media-island shape — the arm that selects `MediaLoadHint` over the legacy renderer. */
const ENCODER_BLOCKS = mockIslandLoadAt(Date.now());

const ENCODER_BINARY_IDLE = {
	source: "clk-enable-count",
	cores: [
		{ core: "rkvenc0", kind: "active", active: false },
		{ core: "rkvenc1", kind: "active", active: false },
	],
	updatedAt: Date.now(),
	simulated: false,
};

test.describe("@visual device telemetry v2", () => {
	let pageWs: WebSocketRoute | null;
	let streaming = false;

	test.beforeEach(async ({ page }, testInfo) => {
		test.skip(testInfo.project.name !== "desktop", "this spec sets its own viewports");
		pageWs = null;
		streaming = false;

		await page.routeWebSocket((url) => isBackendSocket(url) && url.pathname === "/ws", (ws) => {
			pageWs = ws;
			const server = ws.connectToServer();
			ws.onMessage((m) => server.send(m));
			server.onMessage((m) => {
				const text = typeof m === "string" ? m : m.toString();
				try {
					const frame = JSON.parse(text) as { status?: Record<string, unknown> };
					if (frame?.status && streaming) {
						frame.status.is_streaming = true;
						frame.status.stream_lifecycle = "streaming";
						ws.send(JSON.stringify(frame));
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

	async function push(page: Page, frame: Record<string, unknown>): Promise<void> {
		pageWs?.send(JSON.stringify(frame));
		await page.evaluate(() => new Promise((r) => setTimeout(r, 40)));
	}

	async function shot(page: Page, testId: string, name: string): Promise<void> {
		await page.getByTestId(testId).screenshot({ path: path.join(EVIDENCE_DIR, name) });
	}

	/**
	 * The two encoder cores are a LIST, and a list reads DOWN. Side by side they
	 * were flung to opposite ends of their frame with their bars starting at
	 * different x positions, so the one comparison the widget exists to support —
	 * core 0 against core 1 — was the one it made hardest; inline they collapsed
	 * into a flat `rkvenc0 45.53% rkvenc1 0.00%` string on one line.
	 *
	 * Asserted on the REAL rendered boxes rather than on a class name: the
	 * regression this guards against is a CSS one (a flex-direction or grid-cols
	 * change), and a class assertion would pass right through it.
	 */
	async function expectCoresStackVertically(page: Page, scope: string): Promise<void> {
		const box = async (core: string) =>
			page
				.getByTestId(scope)
				.getByTestId(`encoder-core-${core}`)
				.evaluate((el) => {
					const r = el.getBoundingClientRect();
					return { top: r.top, bottom: r.bottom, left: r.left };
				});
		const first = await box("rkvenc0");
		const second = await box("rkvenc1");
		expect(
			second.top,
			`${scope}: rkvenc1 must sit BELOW rkvenc0, not beside it`,
		).toBeGreaterThanOrEqual(first.bottom - 1);
		// Stacked rows share a left edge — that shared edge is what makes the two
		// readings comparable at a glance.
		expect(second.left, `${scope}: stacked cores must share a left edge`).toBeCloseTo(
			first.left,
			0,
		);
	}

	/**
	 * A RAIL IS A MAGNITUDE; A LEADER IS NOT. Only a `percent` core published a
	 * denominator, so only it may draw a filled track — mainline reports a clock
	 * enable-bit, and a full or empty track there would read as 100 % / 0 %.
	 */
	async function expectRailOnlyWhereMeasured(
		page: Page,
		scope: string,
		expected: "rail" | "leader",
	): Promise<void> {
		for (const core of ["rkvenc0", "rkvenc1"]) {
			const row = page.getByTestId(scope).getByTestId(`encoder-core-${core}`);
			await expect(
				row.locator(`[data-marker="${expected}"]`),
				`${scope} ${core}: expected a ${expected}`,
			).toHaveCount(1);
			await expect(
				row.locator(`[data-marker="${expected === "rail" ? "leader" : "rail"}"]`),
				`${scope} ${core}: must not carry the other marker`,
			).toHaveCount(0);
		}
	}

	/** No horizontal clip: the box must not be wider than the space it has. */
	async function expectNoHorizontalOverflow(page: Page, testId: string): Promise<void> {
		const overflow = await page.getByTestId(testId).evaluate((el) => ({
			scrollWidth: el.scrollWidth,
			clientWidth: el.clientWidth,
		}));
		expect(overflow.scrollWidth, `${testId} clips horizontally`).toBeLessThanOrEqual(
			overflow.clientWidth + 1,
		);
	}

	async function openDeviceHealth(page: Page): Promise<void> {
		await navigateTo(page, "settings");
		await page.getByRole("button", { name: /Device Health/i }).first().click();
		await expect(page.getByTestId("device-health")).toBeVisible({ timeout: 15_000 });
	}

	test("device health — unified encoder widget", { tag: "@visual" }, async ({ page }) => {
		for (const [label, viewport] of [
			["kiosk-1024x600", KIOSK],
			["mobile-375", MOBILE],
		] as const) {
			await page.setViewportSize(viewport);
			await openDeviceHealth(page);

			// Every state is DRIVEN, never inherited: the page persists across the
			// viewport loop, so an unpushed first capture would read the previous
			// iteration's last frame.
			// Scoped to the DIALOG: the Settings page behind it now carries its own
			// encoder widget (that is the point of the follow-up), so an unscoped
			// testid legitimately matches two nodes.
			const panel = page.getByTestId("device-health");

			// The engine revision is the card header's trailing chip. Pushed rather
			// than assumed: with no `revisions` frame it renders nothing at all, and
			// an absent chip would silently pass for a well-placed one.
			await push(page, { revisions: { cerastream: "2026.7.2" } });
			await expect(panel.getByTestId("device-health-engine-revision")).toContainText(
				"2026.7.2",
			);

			await push(page, { "encoder-load": ENCODER_UNREPORTED });
			await expect(panel.getByTestId("encoder-status-headline")).toHaveAttribute(
				"data-activity",
				"unreported",
			);
			await shot(page, "device-health", `telemetry-v2-health-unreported-${label}.png`);

			await push(page, { "encoder-load": ENCODER_PERCENT });
			await expect(panel.getByTestId("encoder-status-headline")).toHaveAttribute(
				"data-activity",
				"encoding",
			);
			await expect(panel.getByTestId("encoder-cores")).toHaveAttribute(
				"data-precision",
				"percent",
			);
			// Both densities stack, so the widget reads as ONE element across the
			// two surfaces rather than two components that share a file.
			await expectCoresStackVertically(page, "device-health");
			await expectRailOnlyWhereMeasured(page, "device-health", "rail");
			await shot(page, "device-health", `telemetry-v2-health-percent-${label}.png`);

			await push(page, { "encoder-load": ENCODER_IDLE });
			await expect(panel.getByTestId("encoder-status-headline")).toHaveAttribute(
				"data-activity",
				"idle",
			);
			await expect(panel.getByTestId("encoder-status-headline")).toHaveAttribute(
				"data-tone",
				"quiet",
			);
			await shot(page, "device-health", `telemetry-v2-health-idle-${label}.png`);

			await push(page, { "encoder-load": ENCODER_BINARY });
			await expect(panel.getByTestId("encoder-cores")).toHaveAttribute(
				"data-precision",
				"binary",
			);
			await expect(panel.getByTestId("encoder-core-rkvenc0")).toHaveAttribute(
				"data-core-tone",
				"live",
			);
			await expect(panel.getByTestId("encoder-core-rkvenc1")).toHaveAttribute(
				"data-core-tone",
				"quiet",
			);
			await expectRailOnlyWhereMeasured(page, "device-health", "leader");
			await shot(page, "device-health", `telemetry-v2-health-binary-${label}.png`);

			await push(page, { "encoder-load": ENCODER_BINARY_IDLE });
			await shot(page, "device-health", `telemetry-v2-health-binary-idle-${label}.png`);

			// C5 — the panel must not scroll on the kiosk touchscreen. This is the
			// documented three-way pivot, re-checked rather than assumed.
			const body = await page.getByTestId("device-health").evaluate((el) => {
				const scroller = el.closest<HTMLElement>(".overflow-y-auto");
				if (!scroller) throw new Error("device-health has no scroll container");
				return {
					scrollHeight: scroller.scrollHeight,
					clientHeight: scroller.clientHeight,
				};
			});
			const band = await page
				.getByTestId("device-health-encoder")
				.evaluate((el) => Math.round(el.getBoundingClientRect().height));
			// eslint-disable-next-line no-console -- evidence for the density budget
			console.log(
				`[density] device-health ${label}: content ${body.scrollHeight}px / box ${body.clientHeight}px · encoder band ${band}px`,
			);
			if (viewport === KIOSK) {
				expect(
					body.scrollHeight,
					"Device Health panel scrolls on the 1024x600 kiosk viewport",
				).toBeLessThanOrEqual(body.clientHeight + 1);
			}
			await expectNoHorizontalOverflow(page, "device-health");

			await page.keyboard.press("Escape");
		}
	});

	test("device stats — tiered grid and the fan's four states", { tag: "@visual" }, async ({
		page,
	}) => {
		// Every state is driven explicitly — the page persists across the viewport
		// loop, so an unpushed capture would read the previous iteration's frame.
		const fanStates: [string, FanFrame][] = [
			["running", { state: "running", dutyPercent: 47.1 }],
			["off", { state: "off", dutyPercent: 0 }],
			["absent", { state: "absent" }],
			["unknown", { state: "unknown" }],
		];

		for (const [label, viewport] of [
			["kiosk-1024x600", KIOSK],
			["mobile-375", MOBILE],
		] as const) {
			await page.setViewportSize(viewport);
			await navigateTo(page, "settings");
			await expect(page.getByTestId("device-stats")).toBeVisible({ timeout: 15_000 });

			// NOTHING is behind a click. The secondary tier used to be a collapsed
			// <details>; operator feedback on the deployed board rejected hiding
			// telemetry behind an expander, so these must be readable on arrival.
			await expect(page.getByTestId("device-stats-details")).toHaveCount(0);
			await expect(page.getByTestId("device-stat-network")).toBeVisible();
			await expect(page.getByTestId("device-stat-bootSlot")).toBeVisible();

			// The encoder is a FIRST-CLASS glance signal here, not something the
			// operator has to open the Device Health dialog to see.
			await push(page, { "encoder-load": ENCODER_PERCENT });
			const encoderTile = page.getByTestId("device-stat-encoder");
			await expect(encoderTile).toBeVisible();
			await expect(encoderTile).toHaveAttribute("data-tier", "primary");
			await expect(encoderTile.getByTestId("encoder-status-headline")).toHaveAttribute(
				"data-activity",
				"encoding",
			);
			await expect(encoderTile.getByTestId("encoder-core-rkvenc0")).toBeVisible();
			await expect(encoderTile.getByTestId("encoder-core-rkvenc1")).toBeVisible();
			// The operator's complaint, pinned: the cores stack, at BOTH viewports.
			await expectCoresStackVertically(page, "device-stat-encoder");
			await expectRailOnlyWhereMeasured(page, "device-stat-encoder", "rail");
			await encoderTile.screenshot({
				path: path.join(EVIDENCE_DIR, `telemetry-v2-stats-encoder-encoding-${label}.png`),
			});

			// Mainline's clock enable-bit publishes no denominator, so the rail slot
			// carries a leader instead — never a track that would read as 0/100 %.
			await push(page, { "encoder-load": ENCODER_BINARY });
			await expectCoresStackVertically(page, "device-stat-encoder");
			await expectRailOnlyWhereMeasured(page, "device-stat-encoder", "leader");
			await encoderTile.screenshot({
				path: path.join(EVIDENCE_DIR, `telemetry-v2-stats-encoder-binary-${label}.png`),
			});

			await push(page, { "encoder-load": ENCODER_IDLE });
			await expect(encoderTile.getByTestId("encoder-status-headline")).toHaveAttribute(
				"data-activity",
				"idle",
			);
			await encoderTile.screenshot({
				path: path.join(EVIDENCE_DIR, `telemetry-v2-stats-encoder-idle-${label}.png`),
			});

			for (const [state, frame] of fanStates) {
				await push(page, { fan: frame });
				await expect(page.getByTestId("device-stat-fan")).toHaveAttribute(
					"data-fan-state",
					state,
				);
				await shot(page, "device-stats", `telemetry-v2-stats-fan-${state}-${label}.png`);
			}

			const box = await page.getByTestId("device-stats").evaluate((el) => ({
				height: el.getBoundingClientRect().height,
			}));
			// eslint-disable-next-line no-console -- evidence for the density budget
			console.log(
				`[density] device-stats ${label} (7 signals, nothing hidden): ${Math.round(box.height)}px`,
			);
			await expectNoHorizontalOverflow(page, "device-stats");
		}
	});

	test("live cockpit — the fourth ENCODER cell", { tag: "@visual" }, async ({ page }) => {
		streaming = true;
		expect(pageWs, "authenticated RPC socket").not.toBeNull();
		await push(page, { status: { is_streaming: true, stream_lifecycle: "streaming" } });

		for (const [label, viewport] of [
			["kiosk-1024x600", KIOSK],
			["mobile-375", MOBILE],
		] as const) {
			await page.setViewportSize(viewport);
			await navigateTo(page, "live");
			await push(page, { "encoder-load": ENCODER_PERCENT });

			const details = page.getByTestId("telemetry-card").locator("[data-live-details]");
			const summary = details.locator(":scope > summary");
			const cell = details.getByTestId("telemetry-encoder");
			await expect(page.getByTestId("telemetry-encoder")).toHaveCount(1);
			await expect(cell.getByTestId("encoder-cores")).toHaveAttribute("data-precision", "percent");
			// Wait for the media query to settle before deciding whether to click.
			if (viewport.width === MOBILE.width) {
				await expect(summary).toBeVisible();
				await expect(details).toHaveJSProperty("open", false);
				await expect(cell).toBeAttached();
				await expect(cell).toBeHidden();
				await openLiveDetails(page);
			} else {
				await expect(summary).toBeHidden();
			}
			await expect(details).toHaveJSProperty("open", true);
			await expect(cell).toBeVisible({ timeout: 15_000 });
			await expect(cell.getByTestId("encoder-cores")).toHaveAttribute(
				"data-density",
				"inline",
			);
			// Both cores are always printed, always separately — never averaged.
			await expect(cell.getByTestId("encoder-core-rkvenc0")).toBeVisible();
			await expect(cell.getByTestId("encoder-core-rkvenc1")).toBeVisible();
			// The narrowest of the three mount sites, and it stacks like the others.
			await expectCoresStackVertically(page, "telemetry-encoder");

			// The strip sits inside the telemetry card's own section; scope to the card so
			// `section:has` resolves to the strip alone.
			const strip = page
				.getByTestId("telemetry-card")
				.locator('section:has([data-testid="telemetry-encoder"])');
			await strip.screenshot({
				path: path.join(EVIDENCE_DIR, `telemetry-v2-live-strip-${label}.png`),
			});

			const overflow = await strip.evaluate((el) => ({
				scrollWidth: el.scrollWidth,
				clientWidth: el.clientWidth,
			}));
			expect(
				overflow.scrollWidth,
				"telemetry strip clips horizontally — it must WRAP",
			).toBeLessThanOrEqual(overflow.clientWidth + 1);

			// The cell must NOT have leaked into the persistent HUD strip (C1).
			await expect(page.locator('[data-hud-region] [data-testid="encoder-cores"]')).toHaveCount(
				0,
			);

			// An `active` core prints a word and never a digit — the inline density
			// drops the bar, so the string shape is the only carrier left.
			await push(page, { "encoder-load": ENCODER_BINARY });
			await expect(cell.getByTestId("encoder-cores")).toHaveAttribute(
				"data-precision",
				"binary",
			);
			for (const core of ["rkvenc0", "rkvenc1"]) {
				const text = (await cell.getByTestId(`encoder-core-value-${core}`).textContent()) ?? "";
				expect(text, `inline ${core} rendered a digit`).not.toMatch(/\d/);
			}
			await strip.screenshot({
				path: path.join(EVIDENCE_DIR, `telemetry-v2-live-strip-binary-${label}.png`),
			});

			await push(page, { "encoder-load": ENCODER_IDLE });
			await expect(cell.getByTestId("encoder-status-headline")).toHaveAttribute(
				"data-activity",
				"idle",
			);
			await strip.screenshot({
				path: path.join(EVIDENCE_DIR, `telemetry-v2-live-strip-idle-${label}.png`),
			});

			/**
			 * The media-island BLOCKS reading, in the same cell. This leg exists
			 * because its absence is what let PR #328 ship broken: every reading
			 * pushed above is LEGACY-shaped, so `EncoderStatus` took its
			 * `LegacyEncoderStatus` arm and `MediaLoadHint` — the only renderer
			 * that carries a container query — never rendered at this mount at all.
			 *
			 * `container-type: inline-size` applies inline-size CONTAINMENT, so a
			 * contained element reports ZERO intrinsic width. With the query on the
			 * widget root, this flex cell sized itself from its own "ENCODER"
			 * caption alone (58px measured), the query then read that 58px, and the
			 * resulting 19px columns bled `Utilization` across `Load` and split
			 * `87.75%` into `87`/`.7`/`5%` down four lines.
			 */
			await push(page, { "encoder-load": ENCODER_BLOCKS });
			const hint = cell.getByTestId("media-load-hint");
			await expect(hint).toBeVisible();

			const geometry = await hint.evaluate((root) => ({
				width: root.getBoundingClientRect().width,
				stripWidth:
					root.closest("section")?.getBoundingClientRect().width ?? 0,
				heads: [...root.querySelectorAll("thead th")].map((th) => ({
					text: th.textContent?.trim() ?? "",
					box: th.clientWidth,
					ink: th.scrollWidth,
				})),
				readings: [...root.querySelectorAll("td[data-metric]")].map((td) => {
					const lineHeight =
						Number.parseFloat(getComputedStyle(td).lineHeight) || 16;
					return {
						text: td.textContent?.trim() ?? "",
						lines: Math.max(
							1,
							Math.round(td.getBoundingClientRect().height / lineHeight),
						),
					};
				}),
			}));

			expect(
				geometry.readings.length,
				"no readings rendered — the blocks arm did not mount",
			).toBeGreaterThan(0);
			expect(
				geometry.width,
				`${label}: the widget was starved by the strip — inline-size containment must not sit on its root`,
			).toBeGreaterThan(geometry.stripWidth * 0.5);
			for (const head of geometry.heads) {
				expect(
					head.ink,
					`${label}: header ${JSON.stringify(head.text)} overflows its cell and overlaps its neighbour`,
				).toBeLessThanOrEqual(head.box + 1);
			}
			for (const reading of geometry.readings) {
				expect(
					reading.lines,
					`${label}: reading ${JSON.stringify(reading.text)} wrapped across ${reading.lines} lines`,
				).toBe(1);
			}
			await strip.screenshot({
				path: path.join(EVIDENCE_DIR, `telemetry-v2-live-strip-blocks-${label}.png`),
			});
		}
	});

	/**
	 * Dark graphite is the HERO theme (`.impeccable.md` → Dark-First Hero), and
	 * the encoder widget's activity state is now carried partly by colour — so
	 * evidence captured only in light mode photographs the register the operator
	 * is least likely to be looking at. Scoped deliberately to the two encoder
	 * surfaces: the thermal trace and the fan tile did not change, and paying for
	 * a full second pass of them buys nothing.
	 */
	test("encoder colour — the dark hero theme, idle and encoding", { tag: "@visual" }, async ({
		page,
	}) => {
		await page.emulateMedia({ colorScheme: "dark" });
		await page.reload();
		await ensureAuthenticated(page);

		for (const [label, viewport] of [
			["kiosk-1024x600", KIOSK],
			["mobile-375", MOBILE],
		] as const) {
			await page.setViewportSize(viewport);
			await openDeviceHealth(page);
			const panel = page.getByTestId("device-health");
			await push(page, { revisions: { cerastream: "2026.7.2" } });

			for (const [state, frame] of [
				["idle", ENCODER_IDLE],
				["encoding", ENCODER_PERCENT],
				["binary", ENCODER_BINARY],
				["unreported", ENCODER_UNREPORTED],
			] as const) {
				await push(page, { "encoder-load": frame });
				await expect(panel.getByTestId("encoder-status-headline")).toBeVisible();
				await shot(page, "device-health", `telemetry-v2-dark-health-${state}-${label}.png`);
			}
			await expectNoHorizontalOverflow(page, "device-health");
			await page.keyboard.press("Escape");

			// The Device Stats tile is the SAME widget at `inline compact`. Both are
			// captured so the two densities can be compared side by side — reading
			// as one element across them is the whole point of the treatment.
			await navigateTo(page, "settings");
			const tile = page.getByTestId("device-stat-encoder");
			await expect(tile).toBeVisible({ timeout: 15_000 });
			for (const [state, frame] of [
				["idle", ENCODER_IDLE],
				["encoding", ENCODER_PERCENT],
				["binary", ENCODER_BINARY],
			] as const) {
				await push(page, { "encoder-load": frame });
				await tile.screenshot({
					path: path.join(EVIDENCE_DIR, `telemetry-v2-dark-stats-encoder-${state}-${label}.png`),
				});
			}
		}
	});
});
