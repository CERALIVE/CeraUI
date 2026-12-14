import type { Page } from '@playwright/test';

import { expect, test } from './fixtures/index.js';
import { measureHitAreas } from './helpers/hit-area.js';
import { navigateTo } from './helpers/index.js';
import {
	bootstrapPreviewEncode,
	openPreviewDisclosure,
	openPreviewEncodeSetting,
} from './preview-encode-fixture.js';

/**
 * T15 (i) — a board that publishes `preview_hw_capability: true`.
 *
 * The control is offered, starts OFF, and switching it on dispatches T18's
 * `streaming.setConfig({ previewEncode: "hardware" })` — the persisted request,
 * which is the only channel where "hardware" is ever a REQUEST rather than a
 * report. The switch is a setting, so it is offered in Settings; Live only says
 * which encoder the engine REALIZED, never the request.
 *
 * PLAYBOOK.md:39-51 — functional spec, no screenshots, no fixed delays.
 */

const pageOverflow = (page: Page) =>
	page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test.describe('preview hardware encode — capable board', () => {
	test('Settings offers the control, OFF, and says when the choice lands; Live has no switch', async ({ page }) => {
		await bootstrapPreviewEncode(page, { capability: true });
		await expect(page.getByTestId('preview-encode-switch')).toHaveCount(0);
		await openPreviewEncodeSetting(page);

		const control = page.getByTestId('preview-encode-control');
		await expect(control).toBeVisible();

		const toggle = page.getByTestId('preview-encode-switch');
		await expect(toggle).toBeVisible();
		await expect(toggle).toHaveAttribute('aria-checked', 'false');

		// The engine fixes the preview encoder when it builds the session graph, so
		// the choice cannot take effect on a running stream and must not pretend to.
		await expect(control.getByTestId('preview-encode-helper')).toContainText('next stream');
	});

	test('switching it on dispatches setConfig({previewEncode:"hardware"})', async ({ page }) => {
		const harness = await bootstrapPreviewEncode(page, { capability: true });
		await openPreviewEncodeSetting(page);

		const toggle = page.getByTestId('preview-encode-switch');
		await toggle.click();
		await expect(toggle).toHaveAttribute('aria-checked', 'true');

		expect(harness.setConfigCalls).toHaveLength(1);
		expect(harness.setConfigCalls[0]?.path).toEqual(['streaming', 'setConfig']);
		expect(harness.setConfigCalls[0]?.input).toMatchObject({ previewEncode: 'hardware' });
	});

	test('a persisted request is never rendered as an active encoder', async ({ page }) => {
		await bootstrapPreviewEncode(page, { capability: true });
		const active = page.getByTestId('preview-encode-active');

		// Nothing realized → no encoder line at all. Absent is NOT "software".
		await expect(active).toHaveCount(0);

		await openPreviewEncodeSetting(page);
		await page.getByTestId('preview-encode-switch').click();
		await expect(page.getByTestId('preview-encode-switch')).toHaveAttribute('aria-checked', 'true');

		await navigateTo(page, 'live');
		await openPreviewDisclosure(page);
		await expect(active).toHaveCount(0);
		await expect(page.getByTestId('preview-encode-fallback')).toHaveCount(0);
	});

	test('a delivered hardware session says so on Live', async ({ page }) => {
		await bootstrapPreviewEncode(page, {
			capability: true,
			persistedRequest: 'hardware',
			realized: {
				selected_element: 'mpph264enc',
				realized_element: 'mpph264enc',
				mode: 'hardware',
			},
		});

		const active = page.getByTestId('preview-encode-active');
		await expect(active).toHaveAttribute('data-mode', 'hardware');
		await expect(active).toHaveText('Preview encoder: Hardware');
		await expect(page.getByTestId('preview-encode-fallback')).toHaveCount(0);
		await openPreviewEncodeSetting(page);
		await expect(page.getByTestId('preview-encode-switch')).toHaveAttribute('aria-checked', 'true');
	});

	test('on a phone the notice fits and the Settings switch is a 44 px target', async ({ page }) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await bootstrapPreviewEncode(page, {
			capability: true,
			realized: { realized_element: 'x264enc', mode: 'software' },
		});
		await expect(page.getByTestId('preview-encode-active')).toHaveText('Preview encoder: Software');
		expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
		const summary = page.getByTestId('preview-disclosure').locator('summary');
		await summary.click();
		await expect(page.getByTestId('preview-encode-active')).toBeHidden();
		await expect(summary).toHaveAccessibleName('Preview');
		await expect(summary.getByTestId('preview-encode-warning')).toHaveCount(0);

		await openPreviewEncodeSetting(page);
		const [target] = await measureHitAreas(page, '[data-testid="preview-encode-switch"]');
		// The track's height is fractional, so the overlay lands a sub-pixel off 44.
		expect(Math.min(target?.hitWidth ?? 0, target?.hitHeight ?? 0)).toBeGreaterThanOrEqual(44 - 0.5);
		expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
	});
});
