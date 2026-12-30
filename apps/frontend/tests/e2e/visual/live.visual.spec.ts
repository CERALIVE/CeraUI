import fs from 'node:fs';
import path from 'node:path';

import type { Locator } from '@playwright/test';

import { expect, test } from '../fixtures/index.js';
import { runAxe } from '../helpers/axe.js';
import { isBackendSocket } from '../helpers/backend-socket.js';
import { ensureAuthenticated, navigateTo, setLocale, setTheme } from '../helpers/index.js';
import { probeContainment } from '../helpers/modem-containment.js';
import { LivePage } from '../pages/live.js';

test.describe('@visual Live destination snapshots', () => {
	test('@visual live destination baseline', { tag: '@visual' }, async ({ authedPage: page }) => {
		const live = new LivePage(page);
		await live.open();
		await expect(page).toHaveScreenshot('live-desktop.png', {
			stylePath: new URL('./mask.css', import.meta.url).pathname,
			maxDiffPixels: 100,
		});
	});

	test('@visual live destination, the whole page', { tag: '@visual' }, async ({ authedPage: page }) => {
		const live = new LivePage(page);
		await live.open();
		// The whole page, beside the first screen above: the source options sit one per
		// line and run past the first screen, so this picture keeps every option the
		// first-screen picture shows and the rest. A window as tall as the page leaves the
		// Live bar over the page's own end; every option must sit whole between the header
		// and the bar.
		const viewport = page.viewportSize();
		if (viewport === null) throw new Error('the project sets a viewport');
		const pageHeight = await page.evaluate(() => document.documentElement.scrollHeight);
		await page.setViewportSize({ width: viewport.width, height: Math.max(viewport.height, pageHeight) });
		const hidden = await page.evaluate(() => {
			const header = document.querySelector('header')?.getBoundingClientRect().bottom ?? 0;
			const bar = document.querySelector('[data-testid="live-bar"]')?.getBoundingClientRect().top ?? innerHeight;
			return [...document.querySelectorAll('li[data-testid^="source-row-"]')]
				.filter((row) => {
					const box = row.getBoundingClientRect();
					return box.top < header - 0.5 || box.bottom > bar + 0.5;
				})
				.map((row) => row.getAttribute('data-testid'));
		});
		expect(hidden, 'every source option is in the picture, clear of the header and the Live bar').toEqual([]);
		await expect(page.locator('li[data-testid^="source-row-"]')).not.toHaveCount(0);
		await expect(page).toHaveScreenshot('live-desktop-full.png', {
			stylePath: new URL('./mask.css', import.meta.url).pathname,
			maxDiffPixels: 100,
		});
	});
});

/**
 * design-pass-24 — the Live IDLE path after the quieter-header / one-rhythm pass.
 *
 * The critique scored the idle Live destination 25/40 on DENSITY and competing
 * layers: `SourceSection`'s header row carried a section title on the left and a
 * six-element capability cluster on the right, with a second full-width bordered
 * box directly beneath it — two horizontal layers competing before the operator
 * reached the source list at all.
 *
 * The refinement is REFINE/DISTILL only: the header keeps ONE state signal, the
 * selected-source line moves under it, and the capability cluster is DEMOTED
 * into the panel it describes. Nothing is deleted — every state word and every
 * `data-testid` survives the move, which is exactly what this spec measures.
 *
 * Three viewports, matching the C4 capture convention: 1280×900 desktop,
 * 1024×600 in `?mode=touch` applied at NAVIGATION (the modem-ux precedent — a
 * `data-layout-mode` set after load measures the pre-lift geometry), and 375×812
 * mobile. Evidence PNGs land in the gitignored `test-results/design-pass/24/`
 * (Rule D: repo-local, never above the checkout root); they are evidence, never
 * the check — every criterion below is asserted.
 */

const DESIGN_PASS_DIR = path.resolve(
	import.meta.dirname,
	'../../../test-results/design-pass/24',
);

/**
 * Every `data-testid` on the idle Live path that an existing spec asserts.
 *
 * Measured from the pre-change tree (the `before` run of this same spec, whose
 * inventory dump is the evidence), so this list is an OBSERVED inventory rather
 * than a hand-typed wish list. A refinement that moves a badge must not cost one
 * of these — "demote into the row it describes, never delete" is the whole rule,
 * and this is its mechanism.
 */
const REQUIRED_TESTIDS: readonly string[] = [
	// IdleCockpit composition (the four blocks, in order) and the regions of the
	// Live screen contract they host
	'idle-cockpit',
	'program-desk',
	'preview-disclosure',
	'source-section',
	'audio-card',
	'stream-setup-chain',
	'output-card',
	'connections-card',
	'live-bar',
	'live-roadmap',
	// SourceSection — header, selected-source line, capability cluster
	'source-capabilities',
	'cap-device-max',
	'source-active-config',
	'active-config-value',
	'source-list',
	'source-audio',
	// The two edit affordances the idle path owns
	'open-encoder-dialog',
	'open-audio-dialog',
];

type Condition = {
	readonly name: string;
	readonly project: 'desktop' | 'mobile';
	readonly viewport: { width: number; height: number };
	readonly touch: boolean;
};

// Desktop project owns the 1280×900 and the 1024×600 touch/kiosk cases; the
// mobile project owns 375×812. Each condition self-skips in the other project so
// every PNG is produced exactly once (the source-overhaul precedent).
const CONDITIONS: readonly Condition[] = [
	{
		name: 'desktop-1280x900',
		project: 'desktop',
		viewport: { width: 1280, height: 900 },
		touch: false,
	},
	{
		name: 'touch-1024x600',
		project: 'desktop',
		viewport: { width: 1024, height: 600 },
		touch: true,
	},
	{
		name: 'mobile-375x812',
		project: 'mobile',
		viewport: { width: 375, height: 812 },
		touch: false,
	},
];

type IdleGeometry = {
	readonly blocks: readonly string[];
	readonly lefts: Readonly<Record<string, number>>;
	readonly gaps: readonly number[];
	readonly openDetails: readonly string[];
	readonly headerBottom: number;
	readonly barTop: number;
	readonly note: { readonly top: number; readonly bottom: number } | null;
	readonly testIds: readonly string[];
};

for (const condition of CONDITIONS) {
	test.describe(`@visual design-pass-24 — Live idle path (${condition.name})`, () => {
		test.beforeEach(async ({ page }, testInfo) => {
			test.skip(
				testInfo.project.name !== condition.project,
				`${condition.name} renders in the ${condition.project} project`,
			);

			await page.setViewportSize(condition.viewport);
			// Touch layout is applied at NAVIGATION, never afterwards: `app.css`'s
			// `[data-layout-mode='touch']` lift changes hit areas and paddings, so a
			// flag flipped after load measures the pre-lift geometry.
			await page.goto(condition.touch ? '/?mode=touch' : '/');
			await ensureAuthenticated(page);
			await navigateTo(page, 'live');
			await expect(page.getByTestId('idle-cockpit')).toBeVisible({ timeout: 20_000 });
			// The default scenario seeds two captures and no `config.source`, and the
			// audio card and the active-config line render only once an effective
			// source exists (C1). Pick one, as an operator does before going live and
			// as live.spec.ts does, so the inventory measures the whole idle path.
			await new LivePage(page).selectSource();
		});

		test(
			'the idle header is quiet, the cockpit keeps one rhythm, and nothing was deleted',
			{ tag: '@visual' },
			async ({ page }) => {
				fs.mkdirSync(DESIGN_PASS_DIR, { recursive: true });

				const cockpit = page.getByTestId('idle-cockpit');
				await cockpit.scrollIntoViewIfNeeded();

				// Capture BEFORE asserting: the PNG is evidence for whichever tree this
				// runs against, including the pre-change one where the assertions below
				// are RED. A screenshot taken after a failed assertion never exists.
				await cockpit.screenshot({
					path: path.join(DESIGN_PASS_DIR, `live-idle-${condition.name}.png`),
				});

				const geometry = await page.evaluate<IdleGeometry>(() => {
					const root = document.querySelector('[data-testid="idle-cockpit"]');
					if (root === null) throw new Error('idle-cockpit is not mounted');

					// The four blocks in DOCUMENT order (querySelectorAll walks the
					// tree), so a reordered cockpit reports its real order. From 1024 px
					// the desk and the cards stand in two column wrappers, so they are
					// no longer all direct children of the root.
					const blockSelector = ['program-desk', 'source-section', 'stream-setup-chain', 'live-roadmap']
						.map((id) => `[data-testid="${id}"]`)
						.join(', ');
					const laidOut = [...root.querySelectorAll(blockSelector)].filter(
						(el) => el.getBoundingClientRect().height > 0,
					);
					const describe = (el: Element): string =>
						el.getAttribute('data-testid') ?? el.tagName.toLowerCase();

					// A gap is a vertical step between two blocks of the SAME column.
					const gaps: number[] = [];
					for (let i = 1; i < laidOut.length; i += 1) {
						const previous = laidOut[i - 1]?.getBoundingClientRect();
						const current = laidOut[i]?.getBoundingClientRect();
						if (previous === undefined || current === undefined) continue;
						if (Math.round(previous.left) !== Math.round(current.left)) continue;
						gaps.push(Math.round(current.top - previous.bottom));
					}

					return {
						blocks: laidOut.map(describe),
						lefts: Object.fromEntries(
							laidOut.map((el) => [describe(el), Math.round(el.getBoundingClientRect().left)]),
						),
						gaps,
						openDetails: [...document.querySelectorAll('details[open]')].map(describe),
						headerBottom: document.querySelector('header')?.getBoundingClientRect().bottom ?? 0,
						barTop: document.querySelector('[data-testid="live-bar"]')?.getBoundingClientRect().top ?? 0,
						// The RØDE camera's capture-format note, the paragraph under its choices.
						note: (() => {
							const box = document.querySelector('[data-testid="source-modes-usb"] > p')?.getBoundingClientRect();
							return box ? { top: box.top, bottom: box.bottom } : null;
						})(),
						testIds: [
							...new Set(
								[...document.querySelectorAll('[data-testid]')].map(
									(el) => el.getAttribute('data-testid') ?? '',
								),
							),
						].sort(),
					};
				});

				fs.writeFileSync(
					path.join(DESIGN_PASS_DIR, `inventory-${condition.name}.json`),
					`${JSON.stringify(geometry, null, 2)}\n`,
					'utf8',
				);

				// ── 1. Every previously asserted testid still exists ─────────────────
				const missing = REQUIRED_TESTIDS.filter((id) => !geometry.testIds.includes(id));
				expect(
					missing,
					`${condition.name}: the refinement deleted testid(s) instead of demoting them: ${missing.join(', ')}`,
				).toEqual([]);

				// ── 2. No horizontal overflow at this viewport (BP-1) ────────────────
				// `documentOverflowPx` is the contract, exactly as `expectContained`
				// applies it; `overflowSources` is the diagnostic that names the
				// culprit and is deliberately NOT asserted on its own. It reports any
				// box wider than the viewport even when a `overflow-hidden` ancestor
				// clips it — at 375px the HUD dock's bond-constellation chips do
				// exactly that, which is a clipping question owned by `HudBar`, not a
				// horizontal-scroll defect on the idle path.
				const containment = await probeContainment(page);
				expect(
					containment.documentOverflowPx,
					`${condition.name}: the document overflows horizontally by ${containment.documentOverflowPx}px. Widest offenders:\n${containment.overflowSources.join('\n')}`,
				).toBeLessThanOrEqual(1);

				// ── 3. The header's badge budget (the CellularSection precedent) ─────
				// A header is undone by ten good commits, each adding the one pill its
				// own feature obviously needed — which is how the cluster this pass
				// removed was built. Two is the ceiling.
				const header = page.getByTestId('source-header');
				await expect(
					header,
					`${condition.name}: the source header must be identifiable for the badge budget`,
				).toHaveCount(1);
				expect(
					await header.locator('[data-status-badge]').count(),
					`${condition.name}: the source header exceeded its two-badge budget`,
				).toBeLessThanOrEqual(2);

				// ── 4. …and the capability cluster is DEMOTED out of it, not deleted ─
				expect(
					await header.getByTestId('source-capabilities').count(),
					`${condition.name}: the capability cluster is back in the header — it belongs in the selected-source panel it describes`,
				).toBe(0);
				await expect(
					page.getByTestId('source-active-config').getByTestId('source-capabilities'),
					`${condition.name}: the capability cluster must live in the panel it describes`,
				).toHaveCount(1);
				// The state WORD moved with it, and "SOURCE MAX" is still readable.
				await expect(page.getByTestId('cap-device-max')).toBeVisible();

				// ── 5. One vertical rhythm across the four IdleCockpit blocks ────────
				expect(
					geometry.blocks,
					`${condition.name}: the idle cockpit must lay out its four blocks`,
				).toEqual([
					'program-desk',
					'source-section',
					'stream-setup-chain',
					'live-roadmap',
				]);
				expect(
					[...new Set(geometry.gaps)],
					`${condition.name}: the four blocks must share ONE gap rhythm, measured ${geometry.gaps.join(' / ')}px`,
				).toHaveLength(1);

				// ── 6. Two balanced columns from 1024 px ────────────────────────────────────
				// The stream setup fills the space under the picture instead of
				// stacking below the source card and leaving the picture's column empty.
				const { lefts } = geometry;
				if (condition.viewport.width >= 1024) {
					expect(lefts['stream-setup-chain'], `${condition.name}: stream setup under the picture`).toBe(
						lefts['program-desk'],
					);
					expect(lefts['source-section'], `${condition.name}: source in its own column`).toBeGreaterThan(
						lefts['program-desk'] ?? 0,
					);
				} else {
					expect(new Set(Object.values(lefts)).size, `${condition.name}: one column`).toBe(1);
				}

				// ── 7. Only the preview opens by default, and only from 768 px ───────
				expect(
					geometry.openDetails,
					`${condition.name}: a disclosure opened itself: ${geometry.openDetails.join(', ')}`,
				).toEqual(condition.viewport.width >= 768 ? ['preview-disclosure'] : []);

				// ── 8. The capture-format note sits whole between the header and the Live bar ──
				// Main shows the whole note in this very state on a phone and at the kiosk;
				// the redesign must not push it under the bar. Whether every card's last
				// control can be scrolled clear of the bar is its own test in
				// live-design-a11y.spec.ts.
				expect(geometry.note, `${condition.name}: the RØDE capture-format note is rendered`).not.toBeNull();
				expect(
					geometry.note?.top ?? Number.NEGATIVE_INFINITY,
					`${condition.name}: the capture-format note starts under the header`,
				).toBeGreaterThanOrEqual(geometry.headerBottom);
				expect(
					geometry.note?.bottom ?? Number.POSITIVE_INFINITY,
					`${condition.name}: the capture-format note ends under the Live bar`,
				).toBeLessThanOrEqual(geometry.barTop);
			},
		);
	});
}

/**
 * A layout waits for its main camera and the second one covers for it. That camera is
 * Active and has the same Switch as the other rows: it swaps the two and keeps the
 * layout. The pictures land in the gitignored `test-results/layout-swap/`; what must
 * hold is asserted. Each is taken before the first assertion about the button, so a run
 * without it shows the screen as it was.
 */
const SWAP_DIR = path.resolve(import.meta.dirname, '../../../test-results/layout-swap');
const waitingCamera = (id: string, displayName: string) => ({
	origin: 'capture',
	id,
	pipelineId: 'libuvch264',
	kind: 'uvc_h264',
	displayName,
	devicePath: `/dev/${id}`,
	modes: [{ width: 1920, height: 1080, framerates: [30, 60] }],
	supportsAudio: false,
	supportsResolutionOverride: true,
	supportsFramerateOverride: true,
	audioKind: 'none',
	available: true,
});
const layoutPicks = (source: string, secondary_input_id: string) => ({
	config: {
		srtla_addr: '127.0.0.1',
		srtla_port: 5000,
		srt_streamid: 'e2e',
		max_br: 6000,
		pipeline: 'libuvch264',
		source,
		resolution: '1080p',
		framerate: 30,
		composition: { secondary_input_id, layout: 'pip-bottom-right' },
	},
});
const coveringStatus = (waits: boolean, isKnown = true) => ({
	is_streaming: true,
	stream_lifecycle: 'streaming',
	layout_switch: waits ? { video1: isKnown, a: true } : null,
	active_encode: {
		active_input: 'video1',
		resolution: '1920x1080',
		framerate: 30,
		codec: 'h265',
		switch_targets: [
			{ input_id: 'video1', kind: 'capture', source_width: 1920, source_height: 1080, source_framerate: 30 },
			{ input_id: 'a', kind: 'synthetic' },
		],
		capture: {
			state: 'degraded',
			live_inputs: ['video1'],
			degraded_inputs: [{ input_id: 'video0', cause: 'no_signal' }],
			failover_rate_policy: 'retime',
			...(waits && { suspension: { kind: 'composition_primary_absent', since_ms: 1, resume_attempts: 0 } }),
		},
	},
});

/** The parts of a camera's row that cover each other or leave the row. */
const overlapsIn = (row: Locator) =>
	row.evaluate((element) => {
		const frame = element.getBoundingClientRect();
		const parts = [...element.querySelectorAll('[title], [data-source-kind], [data-testid], button')]
			.filter((part) => part.querySelector('[data-testid], button') === null)
			.map((part) => ({ text: part.textContent?.trim(), box: part.getBoundingClientRect() }));
		const apart = (a: DOMRect, b: DOMRect) =>
			a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5;
		return parts.flatMap(({ text, box }, index) => [
			...(box.left < frame.left - 0.5 || box.right > frame.right + 0.5 ? [`${text} leaves the row`] : []),
			...parts.slice(index + 1).flatMap((other) => (apart(box, other.box) ? [] : [`${text} covers ${other.text}`])),
		]);
	});

for (const condition of [
	{ name: 'desktop', project: 'desktop', viewport: { width: 1280, height: 900 }, locale: 'en', label: 'Switch', checking: 'Checking…' },
	{ name: 'desktop-es', project: 'desktop', viewport: { width: 1280, height: 900 }, locale: 'es', label: 'Cambiar', checking: 'Comprobando…' },
	{ name: 'phone', project: 'mobile', viewport: { width: 375, height: 812 }, locale: 'en', label: 'Switch', checking: 'Checking…' },
	{ name: 'phone-es', project: 'mobile', viewport: { width: 375, height: 812 }, locale: 'es', label: 'Cambiar', checking: 'Comprobando…' },
]) {
	test(
		`@visual a waiting layout: the covering camera has Switch (${condition.name})`,
		{ tag: '@visual' },
		async ({ page }, testInfo) => {
			test.skip(
				testInfo.project.name !== condition.project,
				`${condition.name} renders in the ${condition.project} project`,
			);
			let status = coveringStatus(true, false);
			const pressed: unknown[] = [];
			let inject: (frame: object) => void = () => {
				throw new Error('the page has no socket yet');
			};
			await page.routeWebSocket(isBackendSocket, (ws) => {
				const server = ws.connectToServer();
				inject = (frame) => ws.send(JSON.stringify(frame));
				ws.onMessage((message) => {
					if (typeof message !== 'string') return server.send(message);
					const frame = JSON.parse(message) as { id?: unknown; path?: string[]; input?: unknown };
					if (frame.path?.join('.') !== 'streaming.switchInput') return server.send(message);
					pressed.push(frame.input);
					inject({ id: frame.id, result: { success: true, active_input: 'video1', gap_ms: 12 } });
				});
				server.onMessage((message) => {
					if (typeof message !== 'string') return ws.send(message);
					const frame = JSON.parse(message) as { status?: object };
					if ('devices' in frame || 'sources' in frame) return;
					if (frame.status) Object.assign(frame.status, status);
					ws.send(JSON.stringify(frame));
				});
			});

			await page.setViewportSize(condition.viewport);
			await page.goto('/');
			await setLocale(page, condition.locale);
			await page.reload();
			await ensureAuthenticated(page);
			await navigateTo(page, 'live');
			inject(layoutPicks('video0', 'video1'));
			inject({
				sources: {
					hardware: 'rk3588',
					sources: [
						{ ...waitingCamera('video0', 'DJI Osmo Pocket 3'), lost: true, available: false },
						waitingCamera('video1', 'Elgato Cam Link 4K'),
					],
				},
			});
			inject({ status });

			const row = page.locator('[data-source-switch-row="video1"]');
			const button = row.getByRole('button', {
				name: `${condition.label} \u2013 Elgato Cam Link 4K`,
				exact: true,
			});
			const picture = async (state: string) => {
				await row.evaluate((element) => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
				await page.screenshot({ path: path.join(SWAP_DIR, `${state}-${condition.name}.png`) });
			};
			await expect(row).toBeVisible({ timeout: 20_000 });
			await expect(page.getByTestId('composition-suspended-banner')).toBeVisible();
			await picture('checking');
			// The device does not know yet which camera it is.
			await expect(button).toHaveAttribute('aria-disabled', 'true');
			await expect(button).toHaveAccessibleDescription(condition.checking);
			const place = await button.boundingBox();
			await button.focus();
			await page.keyboard.press('Enter');
			expect(pressed).toEqual([]);

			status = coveringStatus(true);
			inject({ status });
			await expect(button).not.toHaveAttribute('aria-disabled', 'true');
			await expect(button).toHaveCSS('opacity', '1');
			await expect(button).toBeFocused();
			expect(await button.boundingBox(), 'nothing moves').toEqual(place);
			await picture('waiting');
			await expect(row.getByTestId('source-selected-video1')).toBeVisible();
			expect(await overlapsIn(row), 'every part of the row stands on its own').toEqual([]);
			const nameWidth = () => row.locator('[title]').evaluate((name) => name.getBoundingClientRect().width);
			expect(await nameWidth(), 'the camera name can be read').toBeGreaterThan(64);
			expect(await runAxe(page, { include: ['[data-testid="live-source-switch"]'] })).toEqual([]);

			await button.focus();
			await expect(button).toBeFocused();
			await page.keyboard.press('Enter');
			await expect.poll(() => pressed).toEqual([{ input_id: 'video1' }]);
			status = coveringStatus(false);
			inject(layoutPicks('video1', 'video0'));
			inject({ status });
			await expect(row.getByTestId('source-selected-video1')).toBeVisible();
			await expect(button).toHaveCount(0);
			await expect(page.getByTestId('composition-suspended-banner')).toHaveCount(0);
			expect(await nameWidth(), 'and after the swap').toBeGreaterThan(64);
			await picture('swapped');
		},
	);
}

/** Switch source on a phone, with the longest names and labels that cameras have. */
const PHONE_CAMERAS = [
	{ id: 'video1', displayName: 'Elgato Cam Link 4K', kind: 'uvc_h264', size: [1920, 1080, 30] },
	{ id: 'video2', displayName: 'RØDE HDMI to USB-C: RØDE HDMI', kind: 'uvc_h264', size: [3840, 2160, 59.94] },
	{ id: 'video3', displayName: 'DJI Osmo Pocket 3', kind: 'mjpeg', size: [3840, 2160, 59.94] },
	{ id: 'video4', displayName: 'HDMI', kind: 'hdmi', size: [1280, 720, 60] },
] as const;

for (const { locale, label } of [
	{ locale: 'en', label: 'Switch' },
	{ locale: 'es', label: 'Cambiar' },
]) {
	for (const theme of ['light', 'dark'] as const) {
		test(
			`@visual a camera that is not on air keeps its name on a phone (${locale}, ${theme})`,
			{ tag: ['@visual', '@mobile-only'] },
			async ({ page }) => {
				let inject: (frame: object) => void = () => {
					throw new Error('the page has no socket yet');
				};
				const status = {
					is_streaming: true,
					stream_lifecycle: 'streaming',
					active_encode: {
						active_input: 'video1',
						resolution: '1920x1080',
						framerate: 30,
						codec: 'h265',
						switch_targets: PHONE_CAMERAS.map(({ id, size: [source_width, source_height, source_framerate] }) => ({
							input_id: id,
							kind: 'capture',
							source_width,
							source_height,
							source_framerate,
						})),
					},
				};
				await page.routeWebSocket(isBackendSocket, (ws) => {
					const server = ws.connectToServer();
					inject = (frame) => ws.send(JSON.stringify(frame));
					server.onMessage((message) => {
						if (typeof message !== 'string') return ws.send(message);
						const frame = JSON.parse(message) as { status?: object };
						if ('devices' in frame || 'sources' in frame) return;
						if (frame.status) Object.assign(frame.status, status);
						ws.send(JSON.stringify(frame));
					});
				});
				await page.setViewportSize({ width: 375, height: 812 });
				await page.goto('/');
				await setLocale(page, locale);
				await setTheme(page, theme);
				await page.reload();
				await ensureAuthenticated(page);
				await navigateTo(page, 'live');
				inject({
					sources: {
						hardware: 'rk3588',
						sources: PHONE_CAMERAS.map(({ id, displayName, kind }) => ({ ...waitingCamera(id, displayName), kind })),
					},
				});
				inject({ status });

				const card = page.getByTestId('live-source-switch');
				const rowOf = (id: string) => card.locator(`[data-source-switch-row="${id}"]`);
				await expect(rowOf('video4').getByRole('button', { name: `${label} \u2013 HDMI`, exact: true })).toBeVisible({
					timeout: 20_000,
				});
				await card.evaluate((element) => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
				await page.screenshot({ path: path.join(SWAP_DIR, `names-${locale}-${theme}.png`) });

				const names = await Promise.all(
					PHONE_CAMERAS.slice(1).map(({ id }) =>
						rowOf(id)
							.locator('[title]')
							.evaluate((name) => ({ shown: name.clientWidth, whole: name.scrollWidth })),
					),
				);
				const [longest, long, short] = names;
				// Room for some 17 letters: "RØDE HDMI to USB-C".
				expect(longest.shown, 'the longest name can be told').toBeGreaterThan(120);
				expect(long.shown, 'a usual name is whole').toBe(long.whole);
				expect(short.shown, 'and a short one').toBe(short.whole);
				for (const { id } of PHONE_CAMERAS)
					expect(await overlapsIn(rowOf(id)), `every part of ${id} stands on its own`).toEqual([]);
				// The kind and the mode go below the name together.
				const middles = await rowOf('video4')
					.locator('[data-source-kind], [data-testid]')
					.evaluateAll((parts) =>
						parts.map((part) => {
							const { top, bottom } = part.getBoundingClientRect();
							return Math.round((top + bottom) / 2);
						}),
					);
				expect(Math.max(...middles) - Math.min(...middles)).toBeLessThanOrEqual(1);
				expect(await runAxe(page, { include: ['[data-testid="live-source-switch"]'] })).toEqual([]);
			},
		);
	}
}
