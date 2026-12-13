import type { Locator } from '@playwright/test';
import { expect, test } from './fixtures/index.js';
import { navigateTo } from './helpers/index.js';

async function readGeometry(switchTrack: Locator, toward: 'left' | 'right') {
	return switchTrack.evaluate((track, edge) => {
		const thumb = track.querySelector('[data-slot="switch-thumb"]');
		if (!thumb) throw new Error('Switch thumb is missing');
		const trackBox = track.getBoundingClientRect();
		const thumbBox = thumb.getBoundingClientRect();
		const left = thumbBox.left - trackBox.left;
		const right = trackBox.right - thumbBox.right;
		return {
			contained: left >= -0.5 && right >= -0.5,
			inset: edge === 'left' ? left : right,
			trackWidth: trackBox.width,
			thumbWidth: thumbBox.width,
		};
	}, toward);
}

for (const [locale, direction, checkedEdge, uncheckedEdge] of [
	['ar', 'rtl', 'left', 'right'],
	['en', 'ltr', 'right', 'left'],
] as const) {
	for (const size of ['default', 'sm'] as const) {
		test(`a ${size} Sources switch thumb stays inside the ${direction} track`, async ({
			authedPage: page,
		}) => {
			await page.addInitScript((code) => localStorage.setItem('locale', JSON.stringify({ code })), locale);
			await page.reload();
			await expect(page.locator('html')).toHaveAttribute('dir', direction);
			await navigateTo(page, 'settings');
			await page.getByTestId('settings-entry-networkIngest').click();
			const toggle = page.getByTestId('sources-test-pattern-toggle');
			await expect(toggle).toBeEnabled();
			await expect(toggle).toHaveAttribute('data-size', 'default');
			if (size === 'sm') {
				// No shipped caller requests sm yet. Exercise the real primitive's
				// compact CSS variant without changing the dialog or its RPC.
				const original = await readGeometry(toggle, uncheckedEdge);
				await toggle.evaluate((track) => track.setAttribute('data-size', 'sm'));
				await expect
					.poll(async () => {
						const compact = await readGeometry(toggle, uncheckedEdge);
						return compact.trackWidth < original.trackWidth && compact.thumbWidth < original.thumbWidth;
					})
					.toBe(true);
			}
			if (await toggle.isChecked()) await toggle.press('Space');
			await expect(toggle).not.toBeChecked();
			await expect.poll(async () => {
				const { contained, inset } = await readGeometry(toggle, uncheckedEdge);
				return contained && inset <= 3;
			}, { message: `the unchecked thumb belongs inside the track at its ${uncheckedEdge} end` }).toBe(true);
			await toggle.press('Space');
			await expect(toggle).toBeChecked();
			await expect(toggle).toHaveAttribute('data-size', size);
			await expect.poll(async () => {
				const { contained, inset } = await readGeometry(toggle, checkedEdge);
				return { contained, atCheckedEdge: inset <= 3 };
			}, { message: `the checked thumb belongs inside the track at its ${checkedEdge} end` }).toEqual({
				contained: true,
				atCheckedEdge: true,
			});
		});
	}
}
