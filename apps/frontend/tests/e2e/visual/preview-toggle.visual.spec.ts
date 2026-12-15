import { expect, test } from '../fixtures/index.js';
import { bootstrapPreviewEncode, openPreviewEncodeSetting } from '../preview-encode-fixture.js';

/**
 * preview-toggle.visual.spec.ts — @visual regression for the capability-gated
 * hardware-preview control (T15).
 *
 * Two states are worth pixels, and they are the two the functional specs can
 * only assert structurally:
 *
 *   1. capable: the switch at rest in Settings, OFF, with the "applies to the
 *      next stream" helper. This is what an operator sees before touching it.
 *   2. fallback: the notice on Live when hardware was requested and software was
 *      realized, with the code-specific message and the refused property. The
 *      whole value of this state is that it READS as a warning rather than as
 *      ordinary chrome, and a DOM assertion cannot see that.
 *
 * Desktop only: each is a stacked block with no responsive branch, so a
 * second viewport would buy a second baseline and no additional coverage.
 * PLAYBOOK.md: screenshots live only in `tests/e2e/visual/*.visual.spec.ts`
 * tagged @visual.
 */

const REALIZED_PROPERTY_FAILURE = {
	selected_element: 'mpph264enc',
	realized_element: 'x264enc',
	mode: 'software',
	fallback_reason: { code: 'property-failure', property: 'bps' },
} as const;

test.describe('@visual preview hardware-encode control', () => {
	test(
		'@visual capable board — the control at rest',
		{ tag: '@visual' },
		async ({ page }, testInfo) => {
			test.skip(testInfo.project.name !== 'desktop', 'one baseline; no responsive branch');

			await bootstrapPreviewEncode(page, { capability: true });
			await openPreviewEncodeSetting(page);

			const control = page.getByTestId('preview-encode-control');
			await expect(control).toBeVisible();
			await expect(page.getByTestId('preview-encode-switch')).toHaveAttribute(
				'aria-checked',
				'false',
			);

			await expect(control).toHaveScreenshot('preview-encode-capable.png', {
				maxDiffPixels: 50,
			});
		},
	);

	test(
		'@visual fallback — hardware requested, software realized',
		{ tag: '@visual' },
		async ({ page }, testInfo) => {
			test.skip(testInfo.project.name !== 'desktop', 'one baseline; no responsive branch');

			await bootstrapPreviewEncode(page, {
				capability: true,
				persistedRequest: 'hardware',
				realized: { ...REALIZED_PROPERTY_FAILURE },
			});

			const notice = page.getByTestId('preview-encode-fallback');
			await expect(notice).toBeVisible();
			await expect(notice).toHaveAttribute(
				'data-code',
				'property-failure',
			);
			await expect(page.getByTestId('preview-encode-fallback-property')).toHaveText('bps');

			await expect(notice).toHaveScreenshot('preview-encode-fallback.png', {
				maxDiffPixels: 50,
			});
		},
	);
});
