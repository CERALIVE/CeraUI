/**
 * T16 — specific stream-start failure reason in the LiveView toast, @functional.
 *
 * When a stream start is refused, the backend returns a structured
 * `{ success: false, error }` carrying a cerastream Tier-2 code. The LiveView
 * toast must surface the SPECIFIC per-code message — not the generic
 * "Failed to start stream" — and fall back to the generic copy when the reason
 * is absent or unrecognised.
 *
 * State is injected per-page with a `routeWebSocket` proxy (same pattern as
 * disabled-reasons.spec.ts): real auth + hydration flow through to the live mock
 * backend, and only the `streaming.start` RPC reply is rewritten (plus a known
 * recognised pipeline injected so the Start control is enabled), so the forced
 * state remains page-local and cannot persist into this worker's later tests.
 */
import type { Locator, Page, WebSocketRoute } from '@playwright/test';

import en from '../../../../packages/i18n/messages/en.json' with { type: 'json' };
import { expect, test } from './fixtures/index.js';
import { ensureAuthenticated, navigateTo } from './helpers/index.js';
import { holdAutomatic, openLive, status } from './helpers/start-boundaries.js';

test.describe('Start boundaries', () => {
	test.use({ launchBoundary: true });

	test('a blocking modem change refuses Start and a second attempt without launching', async ({
		page, backendRpc, workerBackend,
	}) => {
		const live = await openLive(page);
		await workerBackend.boundary('block');
		await live.start.click();
		const refusal = page.locator('.start-refusal-toast');
		await expect(refusal.getByRole('region')).toHaveText(en['live.startFailure.class.mutation_blocked']);
		await expect(refusal.getByRole('button', { name: 'Open Network', exact: true })).toBeVisible();
		const blocked = {
			result: 'failed', success: false, is_streaming: false,
			failure: { class: 'mutation_blocked', phase: 'params', retriable: false },
		};
		expect(live.replies).toMatchObject([blocked]);
		expect(await backendRpc.call(['streaming', 'start'], {})).toMatchObject(blocked);
		expect(await status(backendRpc)).toMatchObject({
			stream_lifecycle: 'idle', is_streaming: false, automatic_start_pending: false,
		});
		await expect(live.stop).toHaveCount(0);
		expect(live.calls).toEqual(['streaming.start']);
		expect((await workerBackend.mockEngine()).lastStartParams).toBeNull();
		expect(await workerBackend.boundary('read')).toMatchObject({
			generation: 0, marker: false, events: [], effects: [],
		});
	});

	test('lost Prepare keeps Stop reachable and never reports a stopped or second stream', async ({
		page, backendRpc, workerBackend,
	}) => {
		const live = await openLive(page);
		await holdAutomatic(workerBackend, backendRpc, 'lose-prepare');
		await expect(page.getByTestId('automatic-start-stop')).toBeVisible();
		await workerBackend.boundary('clear');
		const held = {
			recovery: false, settled: true, automatic: false, generation: 1,
			state: 'reconciling', liveness: 'unknown', marker: true, held: true,
			stage: 'prepare', disposition: 'abandoned',
			effects: ['sender', 'prepare-start', 'retire'],
			events: ['stream_start_failed'],
		};
		await expect.poll(() => workerBackend.boundary('read')).toMatchObject(held);
		const band = page.getByTestId('unconfirmed-stream-band');
		await expect(band.getByText(en['live.unconfirmedStream.body'], { exact: true })).toBeVisible();
		await expect(page.getByTestId('automatic-start-band')).toHaveCount(0);
		await expect(live.stop).toHaveCount(1);
		await expect(live.stop.and(band.getByRole('button'))).toBeEnabled();
		const message = en['notifications.streamStartEngineUnavailableFailed']
			.replace('{attempt}', '1').replace('{maxAttempts}', '5');
		const mobile = test.info().project.name === 'mobile';
		const floating = page.locator('[data-sonner-toast]:not([data-testid="inline-start-failure"] *)')
			.filter({ hasText: message });
		const inline = page.locator('[data-testid="unconfirmed-stream-band"] + [data-testid="inline-start-failure"]');
		const warning = mobile ? inline.locator('[data-sonner-toast]').filter({ hasText: message }) : floating;
		await expect(warning.getByText(message, { exact: true })).toBeVisible();
		await expect(mobile ? floating : inline).toHaveCount(0);
		const logs = warning.getByRole('button', { name: en['notifications.viewLogs'], exact: true });
		await expect(logs).toBeEnabled();
		const checkStop = async () => {
			await expect(live.stop).toBeInViewport({ ratio: 1 });
			expect((await live.stop.boundingBox())?.height).toBeGreaterThanOrEqual(44);
			expect(await centerHits(live.stop)).toBe(true);
		};
		// Check the first offered Stop before scrolling to the notice can move it.
		await checkStop();
		await expect.poll(() => warning.evaluate((node) => getComputedStyle(node).opacity)).toBe('1');
		if (mobile) await warning.evaluate((node) => node.scrollIntoView({ block: 'center' }));
		await expect.poll(() => centerHits(logs)).toBe(true);
		await expect(logs).toBeInViewport({ ratio: 1 });
		if (mobile) await live.stop.evaluate((node) => node.scrollIntoView({ block: 'center' }));
		await checkStop();
		await expect(warning).toBeVisible();
		if (mobile) await expect(floating).toHaveCount(0);
		const beforePress = performance.now();
		await live.stop.click();
		await expect.poll(() => live.replies).toEqual([{ success: true, result: 'stopping' }]);
		await expect(band).toBeVisible();
		await expect(band).toHaveAttribute('data-phase', 'pending');
		const stopping = band.getByRole('button', { name: en['live.stopping'], exact: true });
		await expect(stopping).toBeVisible();
		await expect(stopping).toHaveAttribute('aria-busy', 'true');
		await expect(stopping).toBeDisabled();
		await expect(live.stop).toHaveCount(0);
		expect(live.calls).toEqual(['streaming.stop']);

		// Keep the socket heartbeat on real time. The 1s sweep expires only ages > 15s.
		await expect(band).toHaveAttribute('data-phase', 'timed_out', { timeout: 20_000 });
		expect(performance.now() - beforePress).toBeGreaterThan(15_000);
		const timeout = band.getByTestId('unconfirmed-stream-timed-out');
		await expect(timeout).toBeVisible();
		await expect(timeout).toHaveText(en['live.unconfirmedStream.stopNotConfirmed']);
		await expect(live.stop.and(band.getByRole('button'))).toBeVisible();
		await expect(live.stop).toBeEnabled();
		expect(await backendRpc.call(['streaming', 'start'], {})).toMatchObject({
			success: false, result: 'busy', error: 'START_IN_PROGRESS',
		});
		expect(await status(backendRpc)).toMatchObject({
			is_streaming: false, stream_lifecycle: 'reconciling', automatic_start_pending: false,
		});
		expect((await workerBackend.mockEngine()).lastStartParams).toBeNull();
		expect(await workerBackend.boundary('read')).toMatchObject(held);
		expect(live.calls).toEqual(['streaming.stop']);

		await timeout.evaluate((node) => node.scrollIntoView({ block: 'center' }));
		await expect(timeout).toBeInViewport({ ratio: 1 });
		expect(await centerHits(timeout)).toBe(true);
		await checkStop();
		await live.stop.click();
		await expect.poll(() => live.replies).toEqual([
			{ success: true, result: 'stopping' },
			{ success: true, result: 'stopping' },
		]);
		await expect(band).toHaveAttribute('data-phase', 'pending');
		await expect(stopping).toBeDisabled();
		await expect(stopping).toHaveAttribute('aria-busy', 'true');
		expect(await status(backendRpc)).toMatchObject({
			is_streaming: false, stream_lifecycle: 'reconciling', automatic_start_pending: false,
		});
		expect((await workerBackend.mockEngine()).lastStartParams).toBeNull();
		expect(await workerBackend.boundary('read')).toMatchObject(held);
		expect(live.calls).toEqual(['streaming.stop', 'streaming.stop']);
	});
});

type Frame = Record<string, unknown>;

interface WsHooks {
	mutateInbound?: (frame: Frame) => boolean;
	interceptOutbound?: (frame: Frame, replyToClient: (response: unknown) => void) => boolean;
}

interface WsHandle {
	push: (frame: Frame) => void;
	/** Takes every network link away, and keeps them away. */
	holdLinksOff: () => void;
	/** How many of the device's own link lists arrived since, each held off. */
	heldTicks: () => number;
}

const LINKS_OFF: Frame = { eth0: { enabled: false } };

async function attachWs(page: Page, hooks: WsHooks): Promise<WsHandle> {
	let route: WebSocketRoute | null = null;
	// Each netif frame lists every link, and the mock republishes its enabled ones every
	// five seconds: one pushed frame alone is undone by the next tick.
	let linksOff = false;
	let heldTicks = 0;
	await page.routeWebSocket((url) => url.pathname === '/ws', (ws) => {
		route = ws;
		const server = ws.connectToServer();
		ws.onMessage((message) => {
			if (hooks.interceptOutbound) {
				const text = typeof message === 'string' ? message : message.toString();
				try {
					const frame = JSON.parse(text) as Frame;
					const handled = hooks.interceptOutbound(frame, (response) =>
						ws.send(JSON.stringify(response)),
					);
					if (handled) return;
				} catch {
					/* non-JSON / keepalive frame — pass through */
				}
			}
			server.send(message);
		});
		server.onMessage((message) => {
			if (hooks.mutateInbound) {
				const text = typeof message === 'string' ? message : message.toString();
				try {
					const frame = JSON.parse(text) as Frame;
					if (linksOff && frame.netif) {
						frame.netif = LINKS_OFF;
						heldTicks++;
					}
					const keep = hooks.mutateInbound(frame);
					if (!keep) return;
					ws.send(JSON.stringify(frame));
					return;
				} catch {
					/* non-JSON / binary frame — pass through */
				}
			}
			ws.send(message);
		});
	});
	const push = (frame: Frame) => route?.send(JSON.stringify(frame));
	return {
		push,
		holdLinksOff: () => {
			linksOff = true;
			push({ netif: LINKS_OFF });
		},
		heldTicks: () => heldTicks,
	};
}

/** RPC path of a parsed outbound frame, or '' when it is not an RPC frame. */
function rpcPath(frame: Frame): string {
	return Array.isArray(frame.path) ? (frame.path as string[]).join('.') : '';
}

const GENERIC_TEXT = 'Failed to start stream';
const SRT_CONNECT_TEXT = /Couldn.t reach the SRT server/;
const KNOWN_PIPELINE = 'e2e-start-pipeline';
const KNOWN_SOURCE = 'e2e-start-source';

// A schema-valid capture StreamSource for the unified device-first list. The
// GoLiveCard source gate resolves `config.source` against this list (T13); a
// single available capture source with a matching id makes that gate pass.
const START_SOURCE = {
	origin: 'capture',
	id: KNOWN_SOURCE,
	pipelineId: KNOWN_PIPELINE,
	kind: 'hdmi',
	displayName: 'E2E Start Camera',
	devicePath: '/dev/video0',
	modes: [{ width: 1920, height: 1080, framerates: [30, 60] }],
	supportsAudio: false,
	supportsResolutionOverride: false,
	supportsFramerateOverride: false,
	audioKind: 'none',
	available: true,
};

/**
 * Drive the Live "Start Stream" control into a failed start whose RPC reply is
 * `result`, then return so the caller can assert the resulting toast. Pins the
 * config to a recognised pipeline + source AND a server target (the default dev
 * backend ships without one, so all four StreamSetupChain gates — source /
 * destination / network / engine — resolve green and Start is enabled), and
 * replies to the streaming.start RPC with the supplied structured result.
 */
async function startWithReply(
	page: Page,
	result: Frame | (() => Frame),
	onPowerCall?: (path: string) => void,
	installBannerYields?: boolean,
	projectInbound?: (frame: Frame) => void,
	answer?: (path: string) => unknown,
): Promise<WsHandle> {
	const ws = await attachWs(page, {
		mutateInbound: (frame) => {
			const status = frame.status as Frame | undefined;
			if (status && 'is_streaming' in status) status.is_streaming = false;
			const config = frame.config as Frame | undefined;
			if (config) {
				config.pipeline = KNOWN_PIPELINE;
				config.source = KNOWN_SOURCE;
				if (!config.srtla_addr && !config.relay_server) config.srtla_addr = '127.0.0.1';
			}
			projectInbound?.(frame);
			// Drop the real pipelines + sources registries; we push authoritative ones.
			return !('pipelines' in frame) && !('sources' in frame);
		},
		interceptOutbound: (frame, reply) => {
			const path = rpcPath(frame);
			if (path === 'streaming.start') {
				reply({ id: frame.id, result: typeof result === 'function' ? result() : result });
				return true;
			}
			const answered = answer?.(path);
			if (answered !== undefined) {
				reply({ id: frame.id, result: answered });
				return true;
			}
			if (onPowerCall && (path === 'system.reboot' || path === 'system.poweroff')) {
				onPowerCall(path);
				reply({ id: frame.id, result: { success: false } });
				return true;
			}
			return false;
		},
	});
	await page.goto('/');
	await ensureAuthenticated(page);
	await navigateTo(page, 'live');
	ws.push({
		pipelines: {
			hardware: 'generic',
			pipelines: {
				[KNOWN_PIPELINE]: {
					name: 'E2E Start Pipeline',
					supportsAudio: false,
					supportsResolutionOverride: false,
					supportsFramerateOverride: false,
				},
			},
		},
	});
	ws.push({ sources: { hardware: 'generic', sources: [START_SOURCE] } });
	ws.push({ config: { pipeline: KNOWN_PIPELINE, source: KNOWN_SOURCE, srtla_addr: '127.0.0.1' } });

	const start = page.getByTestId('live-bar').getByRole('button');
	await expect(start).toBeVisible();
	await expect(start).toBeEnabled();
	if (installBannerYields) {
		// On a phone this short the install banner steps aside on its own, so Start
		// is reached without dismissing it first.
		await expect(page.getByTestId('pwa-install-banner')).toBeAttached();
		await expect(page.getByTestId('pwa-install-banner')).toBeHidden();
	}
	await start.click();
	return ws;
}

test('Restart box opens Power and waits for the nested reboot confirmation', async ({ page }) => {
	let attempt = 0;
	const powerCalls: string[] = [];
	await startWithReply(page, () => {
		const attemptId = `power-${++attempt}`;
		return {
			result: 'failed', success: false, attemptId,
			failure: { attemptId, phase: 'connect', class: 'engine_unavailable', retriable: true },
		};
	}, (path) => powerCalls.push(path));
	await page.getByRole('button', { name: 'Try again', exact: true }).click();
	await page.getByRole('button', { name: 'Restart box', exact: true }).click();
	const power = page.getByRole('dialog', { name: 'Reboot / Power' });
	await expect(power).toBeVisible();
	expect(powerCalls).toEqual([]);
	await power.getByRole('button', { name: 'Reboot', exact: true }).click();
	const confirmation = page.getByRole('dialog', { name: 'Are you sure?' });
	await expect(confirmation).toBeVisible();
	expect(powerCalls).toEqual([]);
	await confirmation.getByRole('button', { name: 'Reboot', exact: true }).click();
	await expect.poll(() => powerCalls).toEqual(['system.reboot']);
});

test('Open stream setup focuses the shipped card heading', async ({ page }) => {
	const attemptId = 'invalid-setup';
	await startWithReply(page, {
		result: 'failed', success: false, attemptId,
		failure: { attemptId, phase: 'params', class: 'start_invalid', retriable: false },
	});
	await page.getByRole('button', { name: 'Open stream setup', exact: true }).press('Enter');
	const heading = page.getByTestId('stream-setup-chain').getByRole('heading', { name: 'Stream setup' });
	await expect(heading).toBeFocused();
});

for (const viewport of [{ width: 800, height: 480 }, { width: 844, height: 390 }]) {
	for (const locale of ['en', 'ar'] as const) {
		test(`refusal and open checklist are reachable together at ${viewport.width}×${viewport.height} (${locale})`, async ({ page }) => {
			await page.setViewportSize(viewport);
			await page.emulateMedia({ reducedMotion: 'reduce' });
			await page.addInitScript((code) => localStorage.setItem('locale', JSON.stringify({ code })), locale);
			const attemptId = `checklist-refusal-${viewport.width}-${locale}`;
			const noDestination = { srtla_addr: '', relay_server: '', selected_ingest_endpoint: '' };
			let blocked = false;
			const ws = await startWithReply(page, {
				result: 'failed', success: false, attemptId,
				failure: { attemptId, phase: 'connect', class: 'engine_unavailable', retriable: true },
			}, undefined, undefined, (frame) => {
				// Keep the simulated device observations true across periodic pushes.
				if (!blocked) return;
				if ('netif' in frame) frame.netif = {};
				if (frame.config) Object.assign(frame.config, noDestination);
			});
			const arabic = locale === 'ar';
			await expect(page.locator('html')).toHaveAttribute('dir', arabic ? 'rtl' : 'ltr');
			const toast = page.locator('.start-refusal-toast');
			const retry = toast.getByRole('button', { name: arabic ? 'حاول مرة أخرى' : 'Try again', exact: true });
			const logs = toast.getByRole('button', { name: arabic ? 'عرض السجلات' : 'View logs', exact: true });
			const close = toast.getByRole('button', { name: arabic ? 'إغلاق' : 'Close', exact: true });
			await expect(retry).toBeVisible();
			blocked = true;
			ws.push({ config: noDestination, netif: {} });
			const bar = page.getByTestId('live-bar');
			const show = bar.getByRole('button', { name: arabic ? 'عرض الكل' : 'Show all', exact: true });
			await show.press('Enter');
			const panel = bar.getByRole('region', { name: arabic ? 'قبل بدء البث' : 'Before you go live', exact: true });
			const heading = panel.getByRole('heading');
			const networkName = arabic ? 'إعداد الشبكة' : 'Set up network';
			const network = panel.getByRole('button', { name: networkName, exact: true });
			const destination = panel.getByRole('button', { name: arabic ? 'اختر وجهة' : 'Choose destination', exact: true });
			const assertReachable = async (action: Locator) => {
				await expect.poll(() => centerHits(action)).toBe(true);
				await expect(action).toBeInViewport({ ratio: 1 });
			};
			await expect(panel.getByRole('button')).toHaveCount(2);
			await expect(heading).toBeFocused();
			await page.keyboard.press('Tab');
			await expect(network).toBeFocused();
			await assertReachable(network);
			await page.keyboard.press('Tab');
			await expect(destination).toBeFocused();
			await assertReachable(destination);
			for (const action of [retry, logs, close, bar.getByRole('button', { name: arabic ? 'إغلاق' : 'Close', exact: true })]) {
				await assertReachable(action);
			}
			await retry.focus();
			await page.keyboard.press('Tab');
			await expect(logs).toBeFocused();
			await page.keyboard.press('Tab');
			await expect(close).toBeFocused();
			// The toast must also clear the checklist copy, not just its buttons.
			const [toastBox, panelBox] = await Promise.all([toast.boundingBox(), panel.boundingBox()]);
			if (!toastBox || !panelBox) throw new Error('Expected both recovery surfaces');
			expect(toastBox.y + toastBox.height).toBeLessThanOrEqual(panelBox.y);
		});
	}
}

test.describe('stream-start failure reason in the toast (T16)', () => {
	test.beforeEach(({ browserName }, testInfo) => {
		test.skip(browserName !== 'chromium', 'single-browser toast-copy lock');
		test.skip(testInfo.project.name !== 'desktop', 'desktop layout drives the Live controls');
	});

	test('a structured reason renders the SPECIFIC per-code message, not the generic copy', async ({
		page,
	}) => {
		await startWithReply(page, {
			success: false,
			is_streaming: false,
			error: 'srt_connect_failed',
		});

		// The concrete per-code message is shown…
		await expect(page.getByText(SRT_CONNECT_TEXT)).toBeVisible();
		// …and the generic fallback copy is NOT.
		await expect(page.getByText(GENERIC_TEXT, { exact: true })).toHaveCount(0);
	});

	test('an unknown reason falls back to the generic message', async ({ page }) => {
		await startWithReply(page, {
			success: false,
			is_streaming: false,
			error: 'totally_unknown_reason',
		});

		await expect(page.getByText(GENERIC_TEXT, { exact: true })).toBeVisible();
		await expect(page.getByText(SRT_CONNECT_TEXT)).toHaveCount(0);
	});
});

for (const [locale, theme] of [['en', 'light'], ['ar', 'dark']] as const) {
	test(`refusal actions fit at 390×390 and follow reading order in ${locale} ${theme}`, async ({ page }) => {
		await page.setViewportSize({ width: 390, height: 390 });
		await page.emulateMedia({ reducedMotion: 'reduce' });
		await page.addInitScript(({ locale, theme }) => {
			localStorage.setItem('locale', JSON.stringify({ code: locale }));
			localStorage.setItem('theme', JSON.stringify(theme));
			localStorage.setItem('mode-watcher-mode', theme);
		}, { locale, theme });
		const attemptId = `phone-${locale}`;
		const ws = await startWithReply(page, {
			result: 'failed', success: false, attemptId,
			failure: { attemptId, phase: 'connect', class: 'engine_unavailable', retriable: true },
		});
		const toast = page.locator('[data-sonner-toast]').filter({ hasText: locale === 'ar' ? 'حاول مرة أخرى' : 'Try again' });
		const primary = toast.getByRole('button', { name: locale === 'ar' ? 'حاول مرة أخرى' : 'Try again', exact: true });
		const logs = toast.getByRole('button', { name: locale === 'ar' ? 'عرض السجلات' : 'View logs', exact: true });
		await expect(primary).toBeVisible();
		await expect(logs).toBeVisible();
		await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
		await expect(page.locator('[data-sonner-toaster]').first()).toHaveAttribute('data-sonner-theme', theme);
		await expect(page.locator('section[aria-live="polite"]').filter({ has: toast })).toHaveCount(1);
		const [p, l] = await Promise.all([primary.boundingBox(), logs.boundingBox()]);
		const bar = await page.getByTestId('live-bar').boundingBox();
		if (!p || !l || !bar) throw new Error('missing refusal action or Live bar bounds');
		for (const box of [p, l]) {
			expect(box.height).toBeGreaterThanOrEqual(44);
			expect(box.x).toBeGreaterThanOrEqual(0);
			expect(box.x + box.width).toBeLessThanOrEqual(390);
			expect(box.y).toBeGreaterThanOrEqual(0);
			expect(box.y + box.height).toBeLessThanOrEqual(bar.y);
		}
		expect(p.y < l.y || (p.y === l.y && (locale === 'ar' ? p.x > l.x : p.x < l.x))).toBe(true);
		await primary.focus();
		await page.keyboard.press('Tab');
		await expect(logs).toBeFocused();
		ws.holdLinksOff();
		await expect(page.getByTestId('live-bar').getByRole('button', {
			name: locale === 'ar' ? 'بدء البث' : 'Start Stream', exact: true,
		})).toBeDisabled();
		await primary.press('Enter');
		await expect(logs).toBeVisible();
	});
}

async function expectAboveChrome(page: Page, actions: readonly Locator[]) {
	const bar = await page.getByTestId('live-bar').boundingBox();
	const dock = await page.getByTestId('dock-nav').boundingBox();
	if (!bar || !dock) throw new Error('missing fixed Live chrome');
	for (const action of actions) {
		await expect(action).toBeInViewport({ ratio: 1 });
		const box = await action.boundingBox();
		if (!box) throw new Error('missing action bounds');
		expect(box.height).toBeGreaterThanOrEqual(44);
		const layout = await action.evaluate((node) => {
			const ancestors = [];
			for (let n: Element | null = node; n && ancestors.length < 5; n = n.parentElement) {
				const s = getComputedStyle(n);
				const r = n.getBoundingClientRect();
				ancestors.push([n.tagName, r.top, r.bottom, s.maxHeight, s.padding, s.alignItems, s.display, s.minHeight]);
			}
			return JSON.stringify(ancestors);
		});
		expect(box.y + box.height, layout).toBeLessThanOrEqual(Math.min(bar.y, dock.y));
		expect(await action.evaluate((node) => {
			const r = node.getBoundingClientRect();
			return node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
		})).toBe(true);
	}
}

async function centerHits(control: Locator): Promise<boolean> {
	return control.evaluate((element) => {
		const { x, y, width, height } = element.getBoundingClientRect();
		return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
	});
}

test.describe('short-phone refusal recovery', () => {
	test.use({ hasTouch: true });
	for (const [width, height] of [[390, 260], [360, 240]] as const) {
		for (const locale of ['en', 'ar'] as const) {
			test(`both ${locale} actions are tappable at ${width}×${height}`, async ({ page }) => {
				await page.setViewportSize({ width, height });
				await page.emulateMedia({ reducedMotion: 'reduce' });
				await page.addInitScript((code) => localStorage.setItem('locale', JSON.stringify({ code })), locale);
				const attemptId = `small-${locale}-${width}`;
				const ws = await startWithReply(page, {
					result: 'failed', success: false, attemptId,
					failure: { attemptId, phase: 'connect', class: 'engine_unavailable', retriable: true },
				});
				const retry = page.getByRole('button', { name: locale === 'ar' ? 'حاول مرة أخرى' : 'Try again', exact: true });
				const logs = page.getByRole('button', { name: locale === 'ar' ? 'عرض السجلات' : 'View logs', exact: true });
				await expectAboveChrome(page, [retry, logs]);
				ws.holdLinksOff();
				await expect(page.getByTestId('live-bar').getByRole('button', {
					name: locale === 'ar' ? 'بدء البث' : 'Start Stream', exact: true,
				})).toBeDisabled();
				await retry.tap();
				await expectAboveChrome(page, [retry, logs]);
				await logs.tap();
				await expect(page.getByRole('dialog')).toBeVisible();
			});
		}
	}

	for (const [width, height] of [[390, 260], [360, 240]] as const) {
		for (const locale of ['de', 'en'] as const) {
			test(`${locale} ${width}×${height}: competing notices leave the refusal and Start usable`, async ({ page }) => {
				await page.setViewportSize({ width, height });
				await page.emulateMedia({ reducedMotion: 'reduce' });
				await page.addInitScript((code) => localStorage.setItem('locale', JSON.stringify({ code })), locale);
				const attemptId = `network-${locale}-${width}`;
				const ws = await startWithReply(page, {
					result: 'failed', success: false, attemptId,
					failure: { attemptId, phase: 'params', class: 'mutation_blocked', retriable: false },
				}, undefined, true);
				const toast = page.locator('.start-refusal-toast');
				const reason = toast.getByRole('region');
				const buttons = toast.getByRole('button');
				await expect(buttons).toHaveCount(3);
				const actions = await buttons.all();
				const start = page.getByTestId('live-bar').getByRole('button', {
					name: locale === 'de' ? 'Stream starten' : 'Start Stream', exact: true,
				});
				const assertUsable = async () => {
					await expect(start).toBeEnabled();
					await expect.poll(() => centerHits(start)).toBe(true);
					await expectAboveChrome(page, actions);
					await expect(reason).toBeInViewport({ ratio: 1 });
					expect(await reason.evaluate((node) => node.clientHeight >= Math.floor(
						Number.parseFloat(getComputedStyle(node).lineHeight),
					))).toBe(true);
				};
				await assertUsable();
				ws.push({ notification: { show: Array.from({ length: 3 }, (_, i) => ({
					name: 'stream_start_failed', type: 'error', msg: `Independent start failed ${i}`,
					params: { attemptId: `background-${i}` },
					is_dismissable: true, is_persistent: false, duration: 120,
				})) } });
				await expect(page.getByText('Independent start failed 2')).toBeVisible();
				await assertUsable();
			});
		}
	}
});

test('German Network refusal keeps its explanation reachable at 390×390', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 390 });
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await page.addInitScript(() => localStorage.setItem('locale', JSON.stringify({ code: 'de' })));
	const attemptId = 'german-network-refusal';
	await startWithReply(page, {
		result: 'failed', success: false, attemptId,
		failure: { attemptId, phase: 'params', class: 'mutation_blocked', retriable: false },
	});
	const network = page.getByRole('button', { name: 'Netzwerk öffnen', exact: true });
	const toast = page.locator('[data-sonner-toast]').filter({ has: network });
	await expect(toast).toBeInViewport({ ratio: 1 });
	await expectAboveChrome(page, [network, toast.getByRole('button', { name: 'Protokolle anzeigen', exact: true })]);
	const reason = toast.getByRole('region', { name: 'Benachrichtigungen' });
	await expect(reason).toContainText('Eine Modem-Änderung konnte nicht bestätigt werden');
	if (await reason.evaluate((element) => element.scrollHeight > element.clientHeight)) {
		await reason.focus();
		await expect(reason).toBeFocused();
		await reason.press('End');
	}
	await expect.poll(() => reason.evaluate((element) =>
		element.scrollHeight - element.clientHeight - element.scrollTop,
	)).toBeCloseTo(0, 0);
});

test('Open Network lands on the modem change that refused the start', async ({ page }) => {
	const attemptId = 'open-the-block';
	await startWithReply(page, {
		result: 'failed', success: false, attemptId,
		failure: { attemptId, phase: 'params', class: 'mutation_blocked', retriable: false },
	}, undefined, undefined, undefined, (path) => path === 'modems.listMutationBlocks'
		? {
				replayComplete: true,
				blocks: [{
					stableKey: 'e2e-port-unlisted', kind: 'router-subnet', state: 'failed',
					updatedAt: 0, devicePresent: true, blocksStreaming: true,
				}],
			}
		: undefined);
	await page.getByRole('button', { name: 'Open Network', exact: true }).press('Enter');
	const block = page.getByTestId('mutation-block');
	await expect(block).toBeFocused();
	await expect(block).toBeInViewport({ ratio: 1 });
});

test('delayed keyboard entry still reaches recovery and can dismiss it', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.clock.install();
	const attemptId = 'late-keyboard-entry';
	await startWithReply(page, {
		result: 'failed', success: false, attemptId,
		failure: { attemptId, phase: 'connect', class: 'engine_unavailable', retriable: true },
	});
	const retry = page.getByRole('button', { name: 'Try again', exact: true });
	await expect(retry).toBeVisible();
	await page.clock.fastForward(14_000);
	await retry.focus();
	await page.keyboard.press('Tab');
	await expect(page.getByRole('button', { name: 'View logs', exact: true })).toBeFocused();
	await page.keyboard.press('Tab');
	const close = page.locator('[data-sonner-toast]').getByRole('button', { name: 'Close', exact: true });
	await expect(close).toBeFocused();
	await close.press('Enter');
	await expect(retry).toBeHidden();
});

test('Spanish retry feedback names the Live tab verbatim', async ({ page }) => {
	await page.addInitScript(() => localStorage.setItem('locale', JSON.stringify({ code: 'es' })));
	const attemptId = 'es-retry-feedback';
	const ws = await startWithReply(page, {
		result: 'failed', success: false, attemptId,
		failure: { attemptId, phase: 'connect', class: 'engine_unavailable', retriable: true },
	});
	ws.holdLinksOff();
	await expect(page.getByTestId('live-bar').getByRole('button', {
		name: 'Iniciar transmisión', exact: true,
	})).toBeDisabled();
	// Retry only after one such tick has arrived, so the hold is what keeps Start blocked.
	await expect.poll(ws.heldTicks, { timeout: 12_000 }).toBeGreaterThan(0);
	await page.getByRole('button', { name: 'Intentar de nuevo', exact: true }).press('Enter');
	await expect(page.getByText('Esta acción ya no está disponible. Revisa el estado de la transmisión en Live.', { exact: true })).toBeVisible();
});

test('all desktop recovery actions have 44 px hit targets @desktop-only', async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.emulateMedia({ reducedMotion: 'reduce' });
	const attemptId = 'desktop-touch-targets';
	await startWithReply(page, {
		result: 'failed', success: false, attemptId,
		failure: { attemptId, phase: 'params', class: 'mutation_blocked', retriable: false },
	});
	const buttons = page.locator('.start-refusal-toast').getByRole('button');
	await expect(buttons).toHaveCount(3);
	for (const action of await buttons.all()) {
		await expect(action).toBeInViewport({ ratio: 1 });
		expect((await action.boundingBox())?.height).toBeGreaterThanOrEqual(44);
		expect(await centerHits(action)).toBe(true);
	}
});
