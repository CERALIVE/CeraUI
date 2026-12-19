import fs from "node:fs";

import { expect, type Page } from "@playwright/test";

import { test, type PageRpc } from "./fixtures/index.js";
import { settleBackendHealthBroadcast } from "./helpers/backend-health.js";
import { ensureAuthenticated, evidencePath, navigateTo, setLocale } from "./helpers/index.js";

/**
 * Task 15 — Stream-health ROLLUP surfacing in the HUD, end-to-end.
 *
 * Builds on Task 14 (the tri-state dot). Proves the per-subsystem breakdown
 * (process / frames / SRT / bond) the backend already rolls up is surfaced in
 * the expandable HUD sheet with an info popover explaining each state, that the dead
 * state carries a non-color cue (icon SHAPE + text, legible in mono), and that
 * under the e-ink profile the rollup is FROZEN until a manual display refresh.
 *
 * Driver: real frontend (stream-health store → HudBar rollup) against the real
 * dev backend; `health` broadcasts injected via the dev-only `dev.emit` (Task 5),
 * exactly as a Task-13 heartbeat broadcast would arrive. PLAYBOOK.md: functional
 * spec — no screenshots, no fixed delays; every wait is a web-first assertion.
 */

const HEALTH_INDICATOR = "[data-testid='stream-health']";

type HealthState = "healthy" | "degraded" | "dead";

/** Inject a `health` broadcast (Task 13 shape) via the dev-only `dev.emit`. */
async function emitHealth(pageRpc: PageRpc, state: HealthState): Promise<void> {
	await pageRpc.call(["dev", "emit"], {
		type: "health",
		payload: {
			state,
			process: { alive: state !== "dead" },
			frames: { advancing: state === "healthy", count: state === "dead" ? 0 : 120 },
			srt: {
				reconnecting: state === "degraded",
				reconnectCount: state === "degraded" ? 1 : 0,
			},
			bond: {
				linkCount: 2,
				activeLinks: state === "healthy" ? 2 : state === "degraded" ? 1 : 0,
			},
		},
	});
}

/** Re-emit until the (always-live) HUD dot settles, confirming the broadcast landed. */
async function driveHealth(page: Page, pageRpc: PageRpc, state: HealthState): Promise<void> {
	await expect
		.poll(
			async () => {
				await emitHealth(pageRpc, state);
				return page.locator(HEALTH_INDICATOR).first().getAttribute("data-state");
			},
			{ timeout: 10_000, message: `health dot should settle on ${state}` },
		)
		.toBe(state);
}

/** Invoke the canonical manual display refresh (the exact call the e-ink button fires). */
async function manualRefresh(page: Page): Promise<void> {
	await page.getByTestId("display-refresh").click();
}

async function openHud(page: Page): Promise<void> {
	await page.locator("[data-hud-region]").first().click();
	await expect(page.getByRole("dialog", { name: "Status" })).toBeVisible();
}

async function closeHud(page: Page): Promise<void> {
	const statusDialog = page.getByRole("dialog", { name: "Status" });
	await statusDialog.getByRole("button", { name: "Close" }).click();
	await expect(statusDialog).toBeHidden();
}

const evidence: string[] = [];
function record(line: string): void {
	evidence.push(line);
}


test.describe("stream-health rollup + info popover (dev.emit driven)", () => {
	test.skip(({ browserName }) => browserName !== "chromium", "single-browser integration proof");

	test.beforeEach(async ({}, testInfo) => {
		test.skip(testInfo.project.name !== "desktop", "desktop layout exposes the persistent HUD bar");
	});

	test.afterAll(() => {
		fs.writeFileSync(
			evidencePath("task-15-health.txt"),
			[
				"Task 15: Stream-health rollup + info popover + e-ink freeze in the HUD",
				"Driver: real frontend (stream-health store + HudBar rollup) vs. real dev backend;",
				"        `health` broadcasts injected via dev.emit (Task 5).",
				`Generated: ${new Date().toISOString()}`,
				"",
				...evidence,
				"",
			].join("\n"),
			"utf8",
		);
	});

	test("degraded health → rollup shows process/frames/SRT/bond + info popover explains each state", async ({
		page,
		pageRpc,
	}) => {
		await page.goto("/");
		await ensureAuthenticated(page);
		await navigateTo(page, "live");
		await expect(page.locator(HEALTH_INDICATOR).first()).toBeVisible({ timeout: 15_000 });
		await settleBackendHealthBroadcast(pageRpc);

		await driveHealth(page, pageRpc, "degraded");
		await openHud(page);

		const detail = page.getByTestId("stream-health-detail");
		await expect(detail).toHaveAttribute("data-state", "degraded");
		await expect(page.getByTestId("stream-health-state")).toContainText("Degraded");
		record("rollup header reflects degraded (data-state=degraded, label 'Degraded') ✓");

		// Per-subsystem breakdown — process/frames/SRT/bond all surfaced.
		const rollup = page.getByTestId("stream-health-rollup");
		await expect(rollup).toBeVisible();
		await expect(page.getByTestId("health-process")).toContainText("Running");
		await expect(page.getByTestId("health-frames")).toContainText("Stalled");
		await expect(page.getByTestId("health-srt")).toContainText("Reconnecting");
		await expect(page.getByTestId("health-bond")).toContainText("1/2");
		record("breakdown: Process=Running · Frames=Stalled · SRT=Reconnecting · Bond=1/2 ✓");

		// The info popover explains each state: open it, assert the copy.
		await page.getByTestId("stream-health-info").click();
		await expect(page.getByText("frames stalled or some bonded links")).toBeVisible();
		await expect(page.getByText("Process running, frames advancing")).toBeVisible();
		await expect(page.getByText("Encoder process not running")).toBeVisible();
		record("info popover explains healthy / degraded / dead on click of the info control ✓");
	});

	test("opening the sheet leaves the info popover closed; Enter opens it", async ({ page }) => {
		await page.goto("/");
		await ensureAuthenticated(page);
		await navigateTo(page, "live");
		await openHud(page);

		// The sheet moves focus to its first control, which is the info button.
		const info = page.getByTestId("stream-health-info");
		const explainer = page.getByText("Encoder process not running");
		await expect(info).toBeFocused();
		await expect(explainer).toHaveCount(0);
		await page.keyboard.press("Tab");
		await page.keyboard.press("Shift+Tab");
		await expect(info).toBeFocused();
		await expect(info).toHaveAttribute("aria-expanded", "false");
		await expect(explainer).toHaveCount(0);

		// Enter opens it; Escape closes only the popover, not the sheet.
		await page.keyboard.press("Enter");
		await expect(explainer).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(explainer).toHaveCount(0);
		await expect(page.getByRole("dialog", { name: "Status" })).toBeVisible();

		// A tap low in the 44px hit area opens it, and the same tap closes it: the
		// open panel must not cover its own button. Raw mouse clicks, because
		// locator.click() scrolls and retries around whatever covers its target.
		const icon = await info.boundingBox();
		if (!icon) throw new Error("the info button has no box");
		const tapBelowIcon = () => page.mouse.click(icon.x + 10, icon.y + 25);
		await tapBelowIcon();
		await expect(explainer).toBeVisible();
		await tapBelowIcon();
		await expect(explainer).toHaveCount(0);
		record("sheet opens with the info popover closed; Enter opens it, Escape closes it ✓");
	});

	test("the info popover stays on a short landscape screen and scrolls", async ({ page }) => {
		await page.setViewportSize({ width: 568, height: 320 });
		await page.goto("/");
		await ensureAuthenticated(page);
		// Spanish copy is long enough to outgrow the space around the icon.
		await setLocale(page, "es");
		await page.goto("/");
		await ensureAuthenticated(page);
		await page.locator("[data-hud-region]").first().click();

		await page.getByTestId("stream-health-info").click();
		const lastRow = page.getByText("El dispositivo está inactivo y listo");
		await lastRow.scrollIntoViewIfNeeded();
		await expect(lastRow).toBeInViewport({ ratio: 1 });
		record("at 568x320 the last row of the Spanish explainer can be scrolled into view ✓");
	});

	test("e-ink profile freezes the rollup until a manual refresh", async ({ page, pageRpc }) => {
		await page.goto("/?display=eink");
		await ensureAuthenticated(page);
		await navigateTo(page, "live");
		await expect(page.locator(HEALTH_INDICATOR).first()).toBeVisible({ timeout: 15_000 });
		await settleBackendHealthBroadcast(pageRpc);

		// Seed healthy and pull it into the frozen snapshot via a manual refresh.
		await driveHealth(page, pageRpc, "healthy");
		await manualRefresh(page);
		await openHud(page);
		await expect(page.getByTestId("stream-health-detail")).toHaveAttribute("data-state", "healthy");
		record("eink: after refresh the frozen rollup shows healthy ✓");

		// New broadcast arrives: the live dot flips, but the FROZEN rollup must not.
		await driveHealth(page, pageRpc, "degraded");
		await expect(page.locator(HEALTH_INDICATOR).first()).toHaveAttribute("data-state", "degraded");
		await expect(page.getByTestId("stream-health-detail")).toHaveAttribute("data-state", "healthy");
		await expect(page.getByTestId("health-bond")).toContainText("2/2");
		record("eink: live dot=degraded but frozen rollup HELD at healthy (Bond 2/2) — no auto-repaint ✓");

		// Manual refresh is the single release path: now the rollup catches up.
		await closeHud(page);
		await manualRefresh(page);
		await openHud(page);
		await expect(page.getByTestId("stream-health-detail")).toHaveAttribute("data-state", "degraded");
		await expect(page.getByTestId("health-bond")).toContainText("1/2");
		record("eink: manual refresh releases the freeze → rollup updates to degraded (Bond 1/2) ✓");
	});
});

test.describe("stream-health dead-state cue (non-color, mono-legible)", () => {
	test.skip(({ browserName }) => browserName !== "chromium", "single-browser integration proof");

	test("dead state carries an icon + text cue, not color alone", async ({ page, pageRpc }, testInfo) => {
		test.skip(testInfo.project.name !== "desktop", "desktop layout exposes the persistent HUD bar");

		// `mono` profile drops color to a single ink — the cue must survive it.
		await page.goto("/?display=mono");
		await ensureAuthenticated(page);
		await navigateTo(page, "live");
		await expect(page.locator(HEALTH_INDICATOR).first()).toBeVisible({ timeout: 15_000 });
		await settleBackendHealthBroadcast(pageRpc);

		await driveHealth(page, pageRpc, "dead");
		await manualRefresh(page);
		await openHud(page);

		const stateCell = page.getByTestId("stream-health-state");
		await expect(page.getByTestId("stream-health-detail")).toHaveAttribute("data-state", "dead");
		// Text cue: the literal word, not just a red swatch.
		await expect(stateCell).toContainText("Dead");
		// Icon cue: a rendered glyph (shape), independent of color.
		await expect(stateCell.locator("svg")).toBeVisible();
		// The process row reinforces it with its own icon + words.
		const processCell = page.getByTestId("health-process");
		await expect(processCell).toContainText("Not running");
		await expect(processCell.locator("svg")).toBeVisible();

		const hasIcon = (await stateCell.locator("svg").count()) > 0;
		const hasText = (await stateCell.textContent())?.includes("Dead") ?? false;
		const pass = hasIcon && hasText;

		fs.writeFileSync(
			evidencePath("task-15-health-dead.txt"),
			[
				"Task 15 — Dead stream-health cue: icon SHAPE + text, not color alone",
				"Driver: real frontend (stream-health store + HudBar rollup) vs. real dev backend;",
				"        health=dead injected via dev.emit (Task 5); profile = mono.",
				`Generated: ${new Date().toISOString()}`,
				"",
				"Scenario: ?display=mono (single-ink), emit health=dead, open HUD sheet.",
				`  rollup data-state            = dead`,
				`  state cell renders an <svg>  = ${hasIcon} (icon SHAPE cue)`,
				`  state cell contains 'Dead'   = ${hasText} (text cue)`,
				`  process row                  = 'Not running' + <svg>`,
				"",
				"  → The dead state is legible without color: a cross glyph plus the word",
				"    'Dead' (and 'Not running' on the process row) carry the meaning, so it",
				"    survives the mono / e-ink palette where red collapses to ink.",
				"",
				`RESULT: ${pass ? "PASS" : "FAIL"}`,
				"",
			].join("\n"),
			"utf8",
		);

		expect(pass).toBe(true);
	});
});
