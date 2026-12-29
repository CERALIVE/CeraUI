import type { Locator, Page } from '@playwright/test';

import type { UpdateCapabilities, UpdateCredentials, UpdateSettings } from '@ceraui/rpc/schemas';

import { type BackendRpc, expect, test } from './fixtures/index.js';
import { ensureAuthenticated, navigateTo } from './helpers/index.js';
import {
	CAPABLE_CAPABILITIES,
	CELLULAR_IMAGE_ID,
	LEGACY_CAPABILITIES,
	capableDetails,
	installUpdateWire,
	orchestratorState,
} from './helpers/update-wire.js';

/**
 * Todo 41 — the device update surfaces, @functional.
 *
 * Driven against the REAL worker backend (auth, settings persistence, the
 * status stream) with the orchestrator state and the dialog's capability /
 * detail reads supplied by `helpers/update-wire.ts`, because a dev worker's
 * orchestrator never leaves `idle`. Every assertion is on roles, accessible
 * names or test ids — no screenshots (those live in
 * `visual/update-system.visual.spec.ts`).
 */

const UPDATES_DIALOG = 'Software Updates';

async function boot(page: Page): Promise<void> {
	await page.goto('/');
	await ensureAuthenticated(page);
}

async function openUpdatesDialog(page: Page) {
	await navigateTo(page, 'settings');
	await page.getByTestId('settings-entry-updates').click();
	const dialog = page.getByRole('dialog', { name: UPDATES_DIALOG });
	await expect(dialog).toBeVisible();
	// The reads land before any section renders; the skeleton says so.
	await expect(dialog.getByTestId('update-details-loading')).toHaveCount(0);
	return dialog;
}

test.describe('device update surfaces (Todo 41)', { tag: '@functional' }, () => {
	test.beforeEach(({ browserName }, testInfo) => {
		test.skip(browserName !== 'chromium', 'single-browser integration proof');
		test.skip(testInfo.project.name !== 'desktop', 'desktop layout drives the settings dialog');
	});

	test('the Go-Live band and Start agree on current update refusals', async ({
		page,
	}) => {
		const wire = await installUpdateWire(page, {
			orchestrator: orchestratorState('committing', { percent: 64, etaSeconds: 150 }),
			startable: true,
		});
		await boot(page);
		await navigateTo(page, 'live');
		wire.pushStartable();

		const band = page.getByTestId('update-refusal-band');
		await expect(band).toBeVisible();
		await expect(band).toHaveAttribute('data-source', 'live');
		await expect(band.getByTestId('update-refusal-phase')).toHaveText('Installing packages');
		await expect(band.getByTestId('update-refusal-percent')).toHaveText('64%');
		await expect(band.getByTestId('update-refusal-eta')).toHaveText('About 3 min left');
		await expect(band.getByRole('progressbar')).toBeVisible();

		const start = page.getByRole('button', { name: 'Start Stream' });
		await expect(start).toBeDisabled();
		await start.evaluate((button: HTMLButtonElement) => button.click());
		expect(wire.calls('streaming.start')).toHaveLength(0);

		// Restarting services refuses a start too, and says so by name.
		wire.setOrchestrator(orchestratorState('restarting-services'));
		await expect(band.getByTestId('update-refusal-phase')).toHaveText('Restarting services');
		await expect(band.getByTestId('update-refusal-percent')).toHaveCount(0);
		await expect(start).toBeDisabled();

		// The moment the phase moves on, the band goes away by itself.
		wire.setOrchestrator(orchestratorState('settled'));
		await expect(page.getByTestId('update-refusal-band')).toHaveCount(0);
		await expect(start).toBeEnabled();
	});

	test('a typed update_in_progress refusal renders the band when the backend publishes no state', async ({
		page,
	}) => {
		const wire = await installUpdateWire(page, {
			orchestrator: null,
			startable: true,
			fakes: {
				'streaming.start': {
					success: false,
					is_streaming: false,
					result: 'failed',
					attemptId: 'e2e-update-attempt',
					error: 'update_in_progress',
					failure: {
						attemptId: 'e2e-update-attempt',
						phase: 'params',
						class: 'update_in_progress',
						updatePhase: 'committing',
						updatePercent: 41.6,
						updateEtaSeconds: 90,
						retriable: false,
					},
				},
			},
		});
		await boot(page);
		await navigateTo(page, 'live');
		wire.pushStartable();

		await expect(page.getByTestId('update-refusal-band')).toHaveCount(0);
		const start = page.getByRole('button', { name: 'Start Stream' });
		await expect(start).toBeEnabled();
		await start.click();

		const band = page.getByTestId('update-refusal-band');
		await expect(band).toBeVisible();
		await expect(band).toHaveAttribute('data-source', 'refusal');
		await expect(band).toContainText('An update was being installed.');
		await expect(band.getByTestId('update-refusal-phase')).toHaveText('Installing packages');
		await expect(band.getByTestId('update-refusal-percent')).toHaveText('42%');
		await expect(band.getByTestId('update-refusal-eta')).toHaveCount(0);
		expect(wire.calls('streaming.start')).toHaveLength(1);
		await expect(start).toBeEnabled();
		await start.click();
		await expect.poll(() => wire.calls('streaming.start').length).toBe(2);
	});

	test('the global badge shows a busy phase anywhere, opens the dialog, and retracts', async ({
		page,
	}) => {
		const wire = await installUpdateWire(page, {
			orchestrator: orchestratorState('downloading', { percent: 42, etaSeconds: 300 }),
			fakes: {
				'system.getUpdateCapabilities': LEGACY_CAPABILITIES,
			},
		});
		await boot(page);
		await navigateTo(page, 'network');

		const badge = page.getByTestId('update-orchestrator-badge');
		await expect(badge).toBeVisible();
		await expect(badge).toHaveAttribute('data-phase', 'downloading');
		await expect(badge.getByTestId('update-orchestrator-badge-phase')).toHaveText(
			'Downloading packages',
		);
		await expect(badge.getByTestId('update-orchestrator-badge-percent')).toHaveText('42%');

		// The visible phase and progress stay in the button's accessible name.
		const button = badge.getByRole('button', { name: /Downloading packages/ });
		await expect(button).toHaveAccessibleName(/42%/);
		await button.click();
		const dialog = page.getByRole('dialog', { name: UPDATES_DIALOG });
		await expect(dialog).toBeVisible();
		await expect(dialog.getByTestId('update-activity')).toHaveAttribute('data-phase', 'downloading');
		await page.keyboard.press('Escape');
		await expect(dialog).toBeHidden();

		// An install with verified steps can report a percentage; unknown
		// progress drops the number without losing the active phase.
		wire.setOrchestrator(orchestratorState('committing', { percent: 66, etaSeconds: 0 }));
		await expect(badge.getByTestId('update-orchestrator-badge-percent')).toHaveText('66%');
		wire.setOrchestrator(orchestratorState('committing'));
		await expect(badge.getByTestId('update-orchestrator-badge-phase')).toHaveText('Installing packages');
		await expect(badge.getByTestId('update-orchestrator-badge-percent')).toHaveCount(0);

		// A resting phase is nothing to announce app-wide.
		wire.setOrchestrator(orchestratorState('idle'));
		await expect(page.getByTestId('update-orchestrator-badge')).toHaveCount(0);
	});

	test('an automation toggle persists on the device across a reload', async ({ page, backendRpc }) => {
		await installUpdateWire(page);
		await boot(page);

		const before = await backendRpc.call<UpdateSettings>(['system', 'getUpdateSettings']);
		expect(before.packagesAuto).toBe(true);

		let dialog = await openUpdatesDialog(page);
		await dialog.getByTestId('update-automation-toggle').click();
		const toggle = dialog.getByRole('switch', { name: 'Install package updates automatically' });
		await expect(toggle).toHaveAttribute('aria-checked', 'true');
		await toggle.click();
		// Pessimistic: it moves only to what the device echoed back.
		await expect(toggle).toHaveAttribute('aria-checked', 'false');

		const after = await backendRpc.call<UpdateSettings>(['system', 'getUpdateSettings']);
		expect(after.packagesAuto).toBe(false);

		await page.reload();
		await ensureAuthenticated(page);
		dialog = await openUpdatesDialog(page);
		await dialog.getByTestId('update-automation-toggle').click();
		await expect(
			dialog.getByRole('switch', { name: 'Install package updates automatically' }),
		).toHaveAttribute('aria-checked', 'false');
	});

	test('a schedule window is validated before it can be saved, then persisted', async ({
		page,
		backendRpc,
	}) => {
		await installUpdateWire(page);
		await boot(page);
		const dialog = await openUpdatesDialog(page);

		await dialog.getByTestId('update-automation-toggle').click();
		await dialog.getByTestId('update-schedule-mode-window').click();
		await dialog.getByTestId('update-schedule-start').fill('05:00');
		await dialog.getByTestId('update-schedule-end').fill('03:00');

		const error = dialog.getByTestId('update-schedule-error');
		await expect(error).toBeVisible();
		await expect(error).toHaveAttribute('data-error', 'end-before-start');
		await expect(error).toHaveAttribute('role', 'alert');
		const save = dialog.getByTestId('update-schedule-save');
		await expect(save).toBeDisabled();

		// Saying the window runs past midnight is what makes the times coherent.
		await dialog.getByTestId('update-schedule-midnight').click();
		await expect(error).toHaveCount(0);
		await expect(save).toBeEnabled();
		await save.click();

		await expect
			.poll(async () =>
				(await backendRpc.call<UpdateSettings>(['system', 'getUpdateSettings'])).schedule,
			)
			.toEqual({ mode: 'window', start: '05:00', end: '03:00' });
		// Saved = no longer dirty, so the save control retires.
		await expect(dialog.getByTestId('update-schedule-save')).toHaveCount(0);
	});

	test('a held system image names its real size and is approved for exactly that candidate', async ({
		page,
	}) => {
		const wire = await installUpdateWire(page, {
			fakes: {
				'system.getUpdateCapabilities': CAPABLE_CAPABILITIES,
				'system.getUpdateDetails': capableDetails(),
				'system.allowCellularOnce': { success: true },
				'system.installUpdatesNow': { success: true },
			},
		});
		await boot(page);
		const dialog = await openUpdatesDialog(page);

		const pending = dialog.getByTestId('update-cellular-pending');
		await expect(pending).toBeVisible();
		await expect(pending).toHaveAttribute('data-pending-id', CELLULAR_IMAGE_ID);
		await expect(dialog.getByTestId('update-cellular-pending-body')).toContainText('700 MB');
		await expect(dialog.getByTestId('update-cellular-pending-body')).toContainText(CELLULAR_IMAGE_ID);

		await dialog.getByTestId('update-cellular-approve').click();
		await expect.poll(() => wire.calls('system.allowCellularOnce')).toEqual([{ id: CELLULAR_IMAGE_ID }]);
		await expect.poll(() => wire.calls('system.installUpdatesNow').length).toBe(1);
		await expect(dialog.getByTestId('update-action-refused')).toHaveCount(0);
	});

	test('a legacy image says what it cannot do and hides the system-image surfaces', async ({
		page,
	}) => {
		await installUpdateWire(page, {
			fakes: { 'system.getUpdateCapabilities': LEGACY_CAPABILITIES },
		});
		await boot(page);
		const dialog = await openUpdatesDialog(page);

		await expect(dialog.getByTestId('update-legacy-notice')).toBeVisible();
		await expect(dialog.getByTestId('updates-system')).toHaveCount(0);
		await expect(dialog.getByTestId('updates-slots')).toHaveCount(0);
		await expect(dialog.getByTestId('update-channel')).toHaveCount(0);
		await expect(dialog.getByTestId('update-cellular-system')).toHaveCount(0);
		// Package automation works on every image.
		await dialog.getByTestId('update-automation-toggle').click();
		await expect(dialog.getByTestId('updates-automation')).toBeVisible();
		await expect(dialog.getByTestId('updates-packages')).toBeVisible();
	});

	test('the schedule and channel choices are keyboard radio groups with touch-sized targets', async ({
		page, backendRpc,
	}) => {
		await seedStableChannel(backendRpc);
		await installUpdateWire(page, { fakes: {
			'system.getUpdateCapabilities': CAPABLE_CAPABILITIES,
			'system.getUpdateDetails': capableDetails({ pendingCellular: null }),
		} });
		// Touch mode must be on before first paint, or the pre-lift geometry is measured.
		await page.goto('/?mode=touch');
		await ensureAuthenticated(page);
		await expect(page.locator('html')).toHaveAttribute('data-layout-mode', 'touch');
		const dialog = await openUpdatesDialog(page);

		// One tab stop per group; an arrow key moves focus AND selects (WAI-ARIA radio).
		const automation = dialog.getByTestId('update-automation-toggle');
		await automation.click();
		await expect(automation).toHaveAttribute('aria-expanded', 'true');
		const anyIdle = dialog.getByTestId('update-schedule-mode-any-idle');
		const windowMode = dialog.getByTestId('update-schedule-mode-window');
		await expect(anyIdle).toHaveAttribute('aria-checked', 'true');
		await expect(anyIdle).toHaveAttribute('tabindex', '0');
		await expect(windowMode).toHaveAttribute('tabindex', '-1');
		await focusAutomationRadio(anyIdle);
		await page.keyboard.press('ArrowDown');
		await expect(windowMode).toBeFocused();
		await expect(windowMode).toHaveAttribute('aria-checked', 'true');
		await expect(dialog.getByTestId('update-schedule-start')).toBeVisible();

		// The channel is a device write: the selection follows the device's echo.
		const stable = dialog.getByTestId('update-channel-stable');
		const beta = dialog.getByTestId('update-channel-beta');
		await expect(stable).toHaveAttribute('aria-checked', 'true');
		await expect(beta).toHaveAttribute('aria-checked', 'false');
		await focusAutomationRadio(stable);
		await page.keyboard.press('ArrowDown');
		await expect(beta).toBeFocused();
		await expect(beta).toHaveAttribute('aria-checked', 'true');
		await expect.poll(async () => (await readUpdateSettings(backendRpc)).channel).toBe('beta');

		// Touch targets: the time inputs reach 44 px; the midnight checkbox reaches
		// it through its hit area while its painted box stays small.
		for (const id of ['update-schedule-start', 'update-schedule-end']) {
			const box = await dialog.getByTestId(id).boundingBox();
			expect(box?.height ?? 0, `${id} is shorter than the touch target`).toBeGreaterThanOrEqual(43.5);
		}
		const midnight = await dialog.getByTestId('update-schedule-midnight').evaluate((node) => {
			const rect = node.getBoundingClientRect();
			const after = getComputedStyle(node, '::after');
			const inset = (value: string) => Number.parseFloat(value) || 0;
			return {
				box: Math.max(rect.width, rect.height),
				hitWidth: rect.width - inset(after.insetInlineStart) - inset(after.insetInlineEnd),
				hitHeight: rect.height - inset(after.insetBlockStart) - inset(after.insetBlockEnd),
			};
		});
		expect(midnight.hitWidth).toBeGreaterThanOrEqual(43.5);
		expect(midnight.hitHeight).toBeGreaterThanOrEqual(43.5);
		expect(midnight.box).toBeLessThan(43.5);
	});

	test('the update-credentials row states each device verdict and is absent on an older backend', async ({
		page,
	}) => {
		const day = 86_400_000;
		const wire = await installUpdateWire(page, {
			fakes: {
				'system.getUpdateCapabilities': CAPABLE_CAPABILITIES,
				'system.getUpdateDetails': capableDetails({ pendingCellular: null }),
			},
		});
		await boot(page);

		// An older backend sends no credentials block: no row, no placeholder.
		let dialog = await openUpdatesDialog(page);
		await dialog.getByTestId('update-diagnostics-toggle').click();
		await expect(dialog.getByTestId('updates-connection')).toBeVisible();
		await expect(dialog.getByTestId('update-credentials')).toHaveCount(0);
		await page.keyboard.press('Escape');
		await expect(dialog).toBeHidden();

		const cases: ReadonlyArray<{
			credentials: UpdateCredentials;
			state: string;
			badge: string;
			tone: string;
			text: RegExp;
			remaining: string | null;
		}> = [
			{
				credentials: { expiresAt: Date.now() + 400 * day, state: 'valid' },
				state: 'valid',
				badge: 'Valid',
				tone: 'success',
				text: /^Expires /,
				remaining: null,
			},
			{
				credentials: { expiresAt: Date.now() + 30 * day + 3_600_000, state: 'expiring' },
				state: 'expiring',
				badge: 'Expiring soon',
				tone: 'warning',
				text: /^Expires /,
				remaining: 'in about 30 days',
			},
			{
				credentials: { expiresAt: Date.now() - 3 * day, state: 'expired' },
				state: 'expired',
				badge: 'Expired',
				tone: 'error',
				text: /^Expired /,
				remaining: null,
			},
			{
				credentials: { expiresAt: null, state: 'unavailable' },
				state: 'unavailable',
				badge: 'Unknown',
				tone: 'neutral',
				text: /^The expiry date could not be read\.$/,
				remaining: null,
			},
		];

		for (const expected of cases) {
			wire.fake('system.getUpdateDetails', capableDetails({ pendingCellular: null, credentials: expected.credentials }));
			// Every open re-reads the details, so the row follows the device's answer.
			dialog = await openUpdatesDialog(page);
			if (expected.state === 'valid') await dialog.getByTestId('update-diagnostics-toggle').click();
			const row = dialog.getByRole('group', { name: 'Update credentials' });
			await expect(row).toHaveAttribute('data-state', expected.state);
			const badge = row.getByTestId('update-credentials-state');
			await expect(badge).toHaveText(expected.badge);
			await expect(badge).toHaveAttribute('data-status-badge', expected.tone);
			const detail = row.getByTestId(
				expected.state === 'unavailable' ? 'update-credentials-unreadable' : 'update-credentials-date',
			);
			await expect(detail).toHaveText(expected.text);
			if (expected.remaining === null) {
				await expect(row.getByTestId('update-credentials-remaining')).toHaveCount(0);
			} else {
				await expect(row.getByTestId('update-credentials-remaining')).toHaveText(expected.remaining);
			}
			await expect(row).not.toContainText(/-\s?\d+ day/);
			await page.keyboard.press('Escape');
			await expect(dialog).toBeHidden();
		}
	});

	test('a capable image renders every section and no legacy notice', async ({ page }) => {
		await installUpdateWire(page, {
			fakes: {
				'system.getUpdateCapabilities': CAPABLE_CAPABILITIES,
				'system.getUpdateDetails': capableDetails({ pendingCellular: null }),
			},
		});
		await boot(page);
		const dialog = await openUpdatesDialog(page);

		await expect(dialog.getByTestId('update-legacy-notice')).toHaveCount(0);
		await expect(dialog.getByTestId('updates-system')).toBeVisible();
		await expect(dialog.getByTestId('update-system-check')).toBeInViewport({ ratio: 1 });
		await expect(dialog.getByTestId('updates-slots')).toBeHidden();
		await expect(dialog.getByTestId('update-channel')).toBeHidden();
		await expect(dialog.getByTestId('update-cellular-system')).toBeHidden();
		await dialog.getByTestId('update-cellular-toggle').click();
		await expect(dialog.getByTestId('update-cellular-system')).toBeVisible();
		await dialog.getByTestId('update-automation-toggle').click();
		await dialog.getByTestId('update-diagnostics-toggle').click();
		await expect(dialog.getByTestId('updates-slots')).toBeVisible();
		await expect(dialog.getByTestId('update-slot-A')).toHaveAttribute('data-slot-state', 'booted');
		await expect(dialog.getByTestId('update-slot-B')).toBeVisible();
		await expect(dialog.getByTestId('update-channel')).toBeVisible();
		await expect(dialog.getByTestId('updates-connection')).toBeVisible();
		await expect(dialog.getByTestId('update-cellular-pending')).toHaveCount(0);
	});

	test('package failure evidence survives a later OS transport selection', async ({ page }, testInfo) => {
		const failedFinding = {
			ifname: 'wwan0', kind: 'cellular' as const, family: 4 as const, metered: true,
			healthy: false, captive: false, states: ['blocked' as const],
			hosts: [{ host: 'deb.debian.org', state: 'blocked' as const }],
		};
		const aptTransport = {
			profile: 'apt' as const, checkedAt: 1_000, status: 'none' as const, selected: null,
			findings: [failedFinding],
		};
		await installUpdateWire(page, {
			packages: { kind: 'check_failed', reason: 'repos_unreachable', checked_at: 1_000 },
			fakes: {
				'system.getUpdateCapabilities': CAPABLE_CAPABILITIES,
				'system.getUpdateDetails': capableDetails({
					pendingCellular: null, aptTransport,
					transport: {
						profile: 'os', checkedAt: 2_000, status: 'selected',
						selected: { ifname: 'wwan1', kind: 'cellular', family: 4, metered: true },
						findings: [
							{
								...failedFinding,
								hosts: [{ host: 'images.ceralive.tv', state: 'blocked' }],
							},
							{
								ifname: 'wwan1', kind: 'cellular', family: 4, metered: true,
								healthy: true, captive: false, states: [],
							},
						],
					},
				}),
			},
		});
		await boot(page);
		const dialog = await openUpdatesDialog(page);
		await expect(dialog.getByTestId('updates-packages').getByTestId('update-check-what-failed')).toHaveText(
			'wwan0 IPv4: deb.debian.org, No answer (timed out or blocked)',
		);
		await dialog.getByTestId('updates-packages').screenshot({ path: testInfo.outputPath('packages.png') });
		await dialog.getByTestId('update-diagnostics-toggle').click();
		const connection = dialog.getByTestId('updates-connection');
		await expect(connection.getByTestId('update-connection-host')).toHaveText(
			'images.ceralive.tv: No answer (timed out or blocked)',
		);
		await connection.screenshot({ path: testInfo.outputPath('connection.png') });
	});

	test('running and standby slots show their version and mirror evidence', async ({ page }, testInfo) => {
		await installUpdateWire(page, { fakes: {
			'system.getUpdateCapabilities': CAPABLE_CAPABILITIES,
			'system.getUpdateDetails': capableDetails({
				pendingCellular: null,
				slots: [
					{ name: 'rootfs.0', bootname: 'A', state: 'booted', bootStatus: 'good', version: '2026.10.100', lastSyncedAt: null },
					{ name: 'rootfs.1', bootname: 'B', state: 'inactive', bootStatus: 'good', version: '2026.10.100', lastSyncedAt: '2026-11-08T00:00:00Z' },
				],
			}),
		} });
		await boot(page);
		const dialog = await openUpdatesDialog(page);
		await dialog.getByTestId('update-diagnostics-toggle').click();
		await expect(dialog.getByTestId('update-slot-A')).toContainText('2026.10.100');
		await expect(dialog.getByTestId('update-slot-A')).not.toContainText('No completed mirror on record');
		const mirrorTime = await page.evaluate(() => new Intl.DateTimeFormat('en', {
			dateStyle: 'medium', timeStyle: 'short',
		}).format(new Date('2026-11-08T00:00:00Z')));
		await expect(dialog.getByTestId('update-slot-B')).toContainText(`Mirrored ${mirrorTime}`);
		await dialog.getByTestId('updates-slots').screenshot({ path: testInfo.outputPath('slots.png') });
	});

	test('overdue OS checks and deferred package checks explain their schedule', async ({ page }, testInfo) => {
		const wire = await installUpdateWire(page);
		wire.fake('system.getUpdateCapabilities', CAPABLE_CAPABILITIES);
		wire.fake('system.getUpdateDetails', capableDetails({
			pendingCellular: null,
			checks: {
				os: { lastAttemptAt: 1_000, lastSuccessAt: null, nextAttemptAt: 2_000, consecutiveFailures: 1, deferred: null },
				packages: { lastAttemptAt: null, lastSuccessAt: null, nextAttemptAt: 2_000, consecutiveFailures: 0, deferred: { reason: 'metered_only' } },
			},
		}));
		await boot(page);
		const dialog = await openUpdatesDialog(page);
		await expect(dialog.getByTestId('updates-system')).toContainText('Next automatic check: as soon as possible');
		await expect(dialog.getByTestId('updates-system').getByTestId('update-system-schedule').first()).toContainText("didn't finish.");
		await expect(dialog.getByTestId('updates-packages')).toContainText("Waiting for a connection that isn't cellular, because package updates over cellular are off.");
		await dialog.getByTestId('updates-system').screenshot({ path: testInfo.outputPath('schedule.png') });
		await page.keyboard.press('Escape');
		await expect(dialog).toBeHidden();
		wire.fake('system.getUpdateSettings', {
			packagesAuto: false, systemAuto: false, channel: 'beta',
			schedule: { mode: 'any-idle', start: '03:00', end: '05:00' },
			allowPackagesOverCellular: false, allowSystemOverCellular: false,
		});
		await openUpdatesDialog(page);
		await expect(dialog.getByTestId('updates-system')).not.toContainText('Next automatic check:');
		await expect(dialog.getByTestId('updates-system').getByTestId('update-system-schedule')).toContainText("didn't finish.");
		await expect(dialog.getByTestId('updates-packages').getByTestId('update-next-check')).toHaveCount(0);
	});

	test('an unpublished stable channel says it has no system image yet', async ({ page }, testInfo) => {
		const wire = await installUpdateWire(page);
		wire.fake('system.getUpdateCapabilities', CAPABLE_CAPABILITIES);
		wire.fake('system.getUpdateSettings', {
			packagesAuto: true, systemAuto: true, channel: 'stable',
			schedule: { mode: 'any-idle', start: '03:00', end: '05:00' },
			allowPackagesOverCellular: false, allowSystemOverCellular: false,
		});
		wire.fake('system.getUpdateDetails', capableDetails({
			pendingCellular: null,
			os: { bootedVersion: '2026.10.100', candidate: null, staged: null, channelUnpublished: true },
		}));
		await boot(page);
		const dialog = await openUpdatesDialog(page);
		await expect(dialog.getByTestId('update-system-channel-empty')).toHaveText('This channel has no system image yet.');
		await expect(dialog.getByTestId('update-system-channel')).toContainText('Stable');
		await dialog.getByTestId('updates-system').screenshot({ path: testInfo.outputPath('unpublished.png') });
	});

	test('the channel radio group names the system image choice', async ({ page }, testInfo) => {
		await installUpdateWire(page, { fakes: {
			'system.getUpdateCapabilities': CAPABLE_CAPABILITIES,
			'system.getUpdateDetails': capableDetails({ pendingCellular: null }),
		} });
		await boot(page);
		const dialog = await openUpdatesDialog(page);
		await dialog.getByTestId('update-automation-toggle').click();
		await expect(dialog.getByRole('radiogroup', { name: 'System image channel', exact: true })).toBeVisible();
		await dialog.getByTestId('update-channel').screenshot({ path: testInfo.outputPath('channel.png') });
	});

	test('package and system sections fit a 390 by 844 viewport', async ({ page }) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await installUpdateWire(page, { fakes: {
			'system.getUpdateCapabilities': CAPABLE_CAPABILITIES,
			'system.getUpdateDetails': capableDetails({ pendingCellular: null }),
		} });
		await boot(page);
		const dialog = await openUpdatesDialog(page);
		for (const section of ['updates-packages', 'updates-system']) {
			await dialog.getByTestId(section).scrollIntoViewIfNeeded();
			await expect(dialog.getByTestId(section)).toBeVisible();
			expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
		}
	});
});

// The disclosure keeps its radios mounted even while hidden and inert.
async function focusAutomationRadio(radio: Locator): Promise<void> {
	await expect(radio).toBeVisible();
	await expect.poll(() => radio.evaluate((node) => node.closest('[inert]') === null)).toBe(true);
	await radio.focus();
	await expect(radio).toBeFocused();
}

function readUpdateSettings(backendRpc: BackendRpc): Promise<UpdateSettings> {
	return backendRpc.call<UpdateSettings>(['system', 'getUpdateSettings']);
}

async function seedStableChannel(backendRpc: BackendRpc): Promise<void> {
	// Only the page fakes a capable image. The isolated worker must not reconcile APT.
	const capabilities = await backendRpc.call<UpdateCapabilities>(['system', 'getUpdateCapabilities']);
	expect(capabilities.mode).toBe('legacy');
	const current = await readUpdateSettings(backendRpc);
	const stable: UpdateSettings = { ...current, channel: 'stable' };
	const saved = await backendRpc.call<UpdateSettings>(['system', 'setUpdateSettings'], stable);
	expect(saved).toEqual(stable);
	expect(await readUpdateSettings(backendRpc)).toEqual(stable);
}
