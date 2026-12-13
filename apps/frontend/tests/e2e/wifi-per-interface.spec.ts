/**
 * wifi-per-interface.spec.ts — per-interface WiFi Connect + icon-only hotspot trigger.
 *
 * Proves the Todo-1/Todo-2 WifiSection redesign at the rendered-DOM level:
 *   (a) every station-mode radio row carries its OWN Connect button
 *       (`data-testid="open-wifi-selector-dialog"`, one per station row, each
 *       bound to its own radio via a distinct `data-device`) and the section
 *       header carries NONE (the former header-level Connect is gone);
 *   (b) clicking a row's Connect opens the WiFi selector scoped to THAT radio's
 *       device (dialog visible + scanned network list renders);
 *   (c) every hotspot-capable station row carries its own Hotspot mode rung.
 *       Todo 14 replaced the icon-only "Switch to Hotspot" trigger with ONE
 *       Station/Hotspot/Hybrid selector (`WifiModeSelector.svelte`), so the
 *       trigger is now a `role="radio"` rung whose accessible name IS the mode's
 *       own word — the deliberate inversion of the old icon-only rule, because
 *       the shared mode vocabulary is the point. It still keeps the 44px
 *       touch-target sizing token. Same guarantee as before (one per radio, each
 *       bound to its own device), restated against the control that replaced it.
 *
 *       WHERE that rung lives moved again in todo 32 (`cc23830`): the selector is
 *       no longer under the row, it is behind the row's own "Mode" affordance
 *       (`open-wifi-mode`, one per radio) in a bits-ui popover — which renders
 *       NOTHING while closed and is PORTALLED to `<body>` while open. So the
 *       guarantee is now proven per row rather than by one section-wide count:
 *       the section is asked for the affordances (which ARE in the row, one per
 *       radio), and each one's popover is asked for its single Hotspot rung. A
 *       section-scoped `getByRole('radio')` cannot see a portalled rung at all,
 *       which is exactly how this read 0 after that move.
 *
 * Functional spec (NO screenshots — see PLAYBOOK.md). Default worker scenario is
 * `multi-modem-wifi`, which seeds two station radios (both hotspot-capable) — a
 * deterministic two-row WiFi section. The single-modem (no-WiFi) negative control
 * lives in a SIBLING file (`wifi-per-interface-empty.spec.ts`) because
 * `backendScenario` is a worker-scoped option and a file hosts exactly one
 * scenario (PLAYBOOK).
 */
import type { WifiStatus } from '@ceraui/rpc/schemas';

import ar from '../../../../packages/i18n/messages/ar.json' with { type: 'json' };
import de from '../../../../packages/i18n/messages/de.json' with { type: 'json' };
import { expect, type Page, type PageRpc, test } from './fixtures/index.js';
import { isBackendSocket } from './helpers/backend-socket.js';
import { ensureAuthenticated, navigateTo, setLocale } from './helpers/index.js';
import { settleDestination } from './helpers/modem-containment.js';
import { expectTextFits, probeTextFit } from './helpers/text-fit.js';

// The deterministic multi-modem-wifi fixture seeds exactly two station radios
// (apps/backend/src/mocks/mock-config.ts `mockWifiRadios`). The DOM `data-device`
// key is a runtime WifiInterfaceId, not the ifname, so it is read from the DOM
// rather than hardcoded.
const STATION_RADIO_COUNT = 2;

/** The WiFi <section> located by its level-2 heading. */
function wifiSection(page: Page) {
	return page
		.getByRole('heading', { name: 'Wi-Fi', level: 2 })
		.locator('xpath=ancestor::section[1]');
}

test.describe('Per-interface WiFi connect', () => {
	test('every station row has its own Connect button; the header has none', async ({
		authedPage: page,
	}) => {
		await navigateTo(page, 'network');

		const section = wifiSection(page);
		await expect(section).toBeVisible();

		const connectButtons = section.getByTestId('open-wifi-selector-dialog');

		// (a) one Connect per station row — count matches the seeded station radios.
		await expect(connectButtons).toHaveCount(STATION_RADIO_COUNT);

		// Each button is bound to its OWN radio via a distinct, non-empty
		// data-device (proves per-row, not a single shared trigger).
		const devices = await connectButtons.evaluateAll((els) =>
			els.map((el) => el.getAttribute('data-device')),
		);
		expect(devices.every((d) => typeof d === 'string' && d.length > 0)).toBe(true);
		expect(new Set(devices).size).toBe(devices.length);

		// The section HEADER (the div wrapping the WiFi heading) contains NO
		// Connect button — the former header-level Connect was removed.
		const header = page
			.getByRole('heading', { name: 'Wi-Fi', level: 2 })
			.locator('xpath=parent::div');
		await expect(header.getByTestId('open-wifi-selector-dialog')).toHaveCount(0);
	});

	test("a row's Connect opens the WiFi selector scoped to that radio", async ({
		authedPage: page,
	}) => {
		await navigateTo(page, 'network');

		const section = wifiSection(page);
		const connectButtons = section.getByTestId('open-wifi-selector-dialog');
		await expect(connectButtons).toHaveCount(STATION_RADIO_COUNT);

		const dialog = page.getByRole('dialog', { name: 'Available Networks' });

		// (b) Each radio's own Connect opens the selector; a scanned network row
		// (`wifi-network-row`) proves the device-scoped list renders.
		for (let i = 0; i < STATION_RADIO_COUNT; i++) {
			await connectButtons.nth(i).click();
			await expect(dialog).toBeVisible();
			await expect(dialog.getByTestId('wifi-network-row').first()).toBeVisible({ timeout: 15_000 });

			// Close before opening the next radio's selector.
			await page.keyboard.press('Escape');
			await expect(dialog).toBeHidden();
		}
	});

	test('the Switch to Hotspot trigger is a Hotspot mode rung carrying its own word', async ({
		authedPage: page,
	}) => {
		await navigateTo(page, 'network');

		const section = wifiSection(page);

		// (c) One "Mode" affordance per station row, each bound to its OWN radio
		// via a distinct, non-empty data-device — the per-row guarantee, now
		// carried by the control that reveals the rungs.
		const modeTriggers = section.getByTestId('open-wifi-mode');
		await expect(modeTriggers).toHaveCount(STATION_RADIO_COUNT);

		const devices = await modeTriggers.evaluateAll((els) =>
			els.map((el) => el.getAttribute('data-device')),
		);
		expect(devices.every((d) => typeof d === 'string' && d.length > 0)).toBe(true);
		expect(new Set(devices).size).toBe(devices.length);

		// At rest the rungs are not merely unopened — a closed bits-ui popover
		// renders no content at all, so nothing anywhere on the page claims a mode
		// the operator has not asked to see.
		await expect(page.getByRole('radio', { name: 'Hotspot', exact: true })).toHaveCount(0);

		const testIds: string[] = [];

		for (const device of devices) {
			await section
				.locator(`[data-testid="open-wifi-mode"][data-device="${device}"]`)
				.click();

			// The popover is portalled to <body>, so it is reached from the page.
			const popover = page.getByTestId(`wifi-mode-popover-${device}`);
			await expect(popover).toBeVisible();

			// Exactly ONE hotspot rung behind this radio's affordance, exposing its
			// accessible name through the mode's own word (getByRole matches it) …
			const hotspotRung = popover.getByRole('radio', { name: 'Hotspot', exact: true });
			await expect(hotspotRung).toHaveCount(1);
			await expect(hotspotRung).toBeVisible();

			// … rendering the VISIBLE word rather than an icon alone (Todo 14's
			// deliberate inversion — a mode rung's whole job is to carry its word) …
			await expect(hotspotRung).toHaveText('Hotspot');

			// … and keeping the 44px touch-target sizing token.
			await expect(hotspotRung).toHaveClass(/min-h-\[var\(--touch-target-min\)\]/);

			testIds.push((await hotspotRung.getAttribute('data-testid')) ?? '');

			// Close before opening the next radio's popover — one at a time, so a
			// rung can never be attributed to the wrong row.
			await page.keyboard.press('Escape');
			await expect(popover).toBeHidden();
		}

		// One rung per radio, each bound to its OWN device (distinct testids).
		expect(testIds).toHaveLength(STATION_RADIO_COUNT);
		expect(testIds.every((id) => id.length > 0)).toBe(true);
		expect(new Set(testIds).size).toBe(testIds.length);
	});
});

async function watchWifiMutation(
	page: Page,
	rpc: PageRpc,
	method: 'wifi.connect' | 'wifi.forget',
	projectWifi: (wifi: WifiStatus) => void,
) {
	const attempts: unknown[] = [];
	await page.routeWebSocket(
		(url) => isBackendSocket(url) && url.pathname === '/ws',
		(socket) => {
			const server = socket.connectToServer();
			rpc.bindConnectionLifecycle(socket, server);
			server.onMessage((message) => {
				if (typeof message === 'string' && message.startsWith('{')) {
					const frame = JSON.parse(message) as { status?: { wifi?: WifiStatus } };
					if (frame.status?.wifi) {
						projectWifi(frame.status.wifi);
						socket.send(JSON.stringify(frame));
						rpc.acceptServerMessage(message);
						return;
					}
				}
				socket.send(message);
				rpc.acceptServerMessage(message);
			});
			socket.onMessage((message) => {
				if (typeof message === 'string' && message.startsWith('{')) {
					const request = JSON.parse(message) as { path?: string[]; input?: unknown };
					if (request.path?.join('.') === method) {
						attempts.push(request.input);
						return;
					}
				}
				server.send(message);
			});
		},
	);
	return attempts;
}

test('releasing Manage after a live update does not join the saved network', async ({ page, pageRpc }) => {
	let station: { device: string; uuid: string; active: boolean } | undefined;
	const attempts = await watchWifiMutation(page, pageRpc, 'wifi.connect', (wifi) => {
		if (!station) return;
		const { device, uuid, active } = station;
		const radio = wifi[device];
		if (!radio) return;
		// An automatic scan republishes the mock connection; keep this test's
		// chosen state across all broadcasts, not just the injected one.
		radio.conn = active ? uuid : '';
		radio.available = radio.available
			?.filter((row) => row.ssid === 'HomeNetwork')
			.map((row) => ({ ...row, active }));
	});
	await page.goto('/');
	await ensureAuthenticated(page);
	await navigateTo(page, 'network');
	const trigger = wifiSection(page).getByTestId('open-wifi-selector-dialog').first();
	const device = await trigger.getAttribute('data-device');
	if (!device) throw new Error('No mock Wi-Fi adapter');
	const wifi = await pageRpc.call<WifiStatus>(['wifi', 'getStatus']);
	const radio = wifi[device];
	const network = radio?.available?.find((row) => row.ssid === 'HomeNetwork');
	const uuid = radio?.saved.HomeNetwork;
	if (!network || !uuid) throw new Error('No saved mock HomeNetwork');
	const broadcastWifi = () => pageRpc.call(['dev', 'emit'], { type: 'status', payload: { wifi } });
	station = { device, uuid, active: true };
	await trigger.click();
	await broadcastWifi();
	const row = page.getByTestId('wifi-network-row').filter({ hasText: 'HomeNetwork' });
	await expect(row).toHaveAccessibleName('Manage HomeNetwork');
	await row.scrollIntoViewIfNeeded();
	const target = await row.boundingBox();
	if (!target) throw new Error('No Manage hit area');
	// Use the leading side of the row so the appearance of the secondary Manage
	// button can't move the intended release outside the primary control.
	const point = { x: target.x + target.width / 4, y: target.y + target.height / 2 };
	await page.mouse.move(point.x, point.y);
	await page.mouse.down();
	station.active = false;
	await broadcastWifi();
	await expect(row).toHaveAccessibleName('Connect HomeNetwork');
	await expect(row).toBeEnabled();
	const next = await row.boundingBox();
	if (!next) throw new Error('No Connect hit area');
	await page.mouse.move(next.x + next.width / 4, next.y + next.height / 2);
	await page.mouse.up();
	await pageRpc.call<WifiStatus>(['wifi', 'getStatus']);
	expect(attempts).toEqual([]);
	// Replay the mock's original snapshot, as a scan can do before the fresh click.
	await broadcastWifi();
	await row.and(page.getByRole('button', { name: 'Connect HomeNetwork', exact: true })).click();
	await expect.poll(() => attempts).toEqual([{ uuid }]);
});

test.describe('Forget on a 320 px phone', { tag: '@mobile-only' }, () => {
	test.use({ viewport: { width: 320, height: 720 }, hasTouch: true });

	test('repeating an edge tap cancels Forget without sending a request', async ({ page, pageRpc }) => {
		const attempts = await watchWifiMutation(page, pageRpc, 'wifi.forget', (wifi) => {
			for (const radio of Object.values(wifi)) {
				radio.available = radio.available?.filter((row) => row.ssid === 'Office_Secure');
			}
		});
		await page.goto('/');
		await setLocale(page, 'de');
		await page.reload();
		await ensureAuthenticated(page);
		await navigateTo(page, 'network');
		await page.evaluate(() => document.fonts.ready);
		const trigger = page.getByTestId('open-wifi-selector-dialog').first();
		const device = await trigger.getAttribute('data-device');
		if (!device) throw new Error('No mock Wi-Fi adapter');
		const wifi = await pageRpc.call<WifiStatus>(['wifi', 'getStatus']);
		const radio = wifi[device];
		if (!radio?.saved.Office_Secure) throw new Error('No saved mock Office_Secure');
		await trigger.click();
		const dialog = page.getByRole('dialog');
		await expect(dialog.getByTestId('wifi-network-row')).toHaveCount(1);
		await dialog.getByRole('button', { name: `${de['wifiSelector.button.manage']} Office_Secure` }).click();
		const ask = dialog.getByRole('button', { name: `${de['wifiSelector.button.forget']} Office_Secure` });
		await ask.scrollIntoViewIfNeeded();
		const before = await ask.boundingBox();
		if (!before) throw new Error('No initiating Forget target');
		const x = before.x + before.width * 0.92;
		const y = before.y + before.height / 2;
		await page.touchscreen.tap(x, y);
		const confirm = dialog.getByTestId('wifi-forget-confirm');
		await expect(confirm).toBeVisible();
		const closeBox = await dialog.getByTestId('wifi-forget-cancel').boundingBox();
		await page.touchscreen.tap(x, y);
		await pageRpc.call<WifiStatus>(['wifi', 'getStatus']);
		expect(attempts).toEqual([]);
		expect(closeBox).toEqual(before);
		await expect(confirm).toBeHidden();
		await expect(ask).toBeVisible();
		await ask.tap();
		await confirm.tap();
		await expect.poll(() => attempts).toEqual([{ uuid: radio.saved.Office_Secure }]);
	});
});

// A radio the device cannot use says why in one sentence, and on the narrowest
// phone every painted copy of it must read whole beside what the row still
// offers. The reason is patched onto the device's own roster at the socket, so
// a later broadcast cannot take it away mid-measurement.
const DEGRADED_REASONS = ['operational-mac-missing', 'permanent-mac-unresolved'] as const;

for (const { code, messages } of [
	{ code: 'de', messages: de },
	{ code: 'ar', messages: ar },
] as const) {
	test.describe(`A degraded radio on a 320 px phone in ${code}`, { tag: '@mobile-only' }, () => {
		test.use({ viewport: { width: 320, height: 720 } });

		for (const reason of DEGRADED_REASONS) {
			test(`states its ${reason} reason whole`, async ({ authedPage: page }) => {
				await page.routeWebSocket(
					(url) => isBackendSocket(url) && url.pathname === '/ws',
					(socket) => {
						const server = socket.connectToServer();
						server.onMessage((message) => {
							if (typeof message !== 'string') {
								socket.send(message);
								return;
							}
							const frame = JSON.parse(message) as { status?: { wifi?: WifiStatus } };
							for (const radio of Object.values(frame.status?.wifi ?? {})) radio.degraded_reason = reason;
							socket.send(JSON.stringify(frame));
						});
					},
				);
				await setLocale(page, code);
				await page.goto('/');
				await ensureAuthenticated(page);
				await expect(page.locator('html')).toHaveAttribute('dir', code === 'ar' ? 'rtl' : 'ltr');
				await navigateTo(page, 'network');
				await settleDestination(page);
				await page.evaluate(() => document.fonts.ready);

				const rows = page.getByTestId('wifi-row');
				await expect(rows).toHaveCount(STATION_RADIO_COUNT);
				for (let i = 0; i < STATION_RADIO_COUNT; i++) {
					const row = rows.nth(i);
					await row.scrollIntoViewIfNeeded();
					await expect(row.getByTestId('wifi-adapter-degraded')).toHaveAttribute('data-reason', reason);
					// One sentence, one place: the band states the reason and nothing
					// repeats it, readable or not.
					const warning = row.getByText(messages[`network.wifiDegraded.${reason}`], { exact: true });
					await expect(warning).toHaveCount(1);
					expectTextFits(await probeTextFit(warning, row), `${code} ${reason} row ${i}`);
					// Its connection state is not known while it is degraded, so its status
					// line claims none.
					for (const state of ['network.view.connected', 'network.view.disconnected'] as const) {
						await expect(row.getByText(messages[state], { exact: true })).toHaveCount(0);
					}
				}
			});
		}
	});
}
