import fs from "node:fs";

import { expect, test } from "./fixtures/index.js";

import { ensureAuthenticated, evidencePath, navigateTo } from "./helpers";
import { assertHelpFits, openCopiedProfile } from "./modem-apn-help-fixture";
import {
	armFake,
	availableOperatorCount,
	installWsHarness,
	openTargetModemDialog,
	patchModem,
	targetModemKey,
} from "./modem-config-surface-fixture";

/**
 * T13 — Modem config surface clobber regressions (ceraui-os-interaction-ux), @functional.
 *
 * Drives the REAL ModemConfigDialog against the dev backend with DOM/ARIA-only
 * assertions (no screenshots). Three regressions are pinned:
 *
 *   1. scan false-confirm: NO operator-list re-broadcast confirms an in-flight
 *      scan (the spinner holds) — not a re-sent list, and not a genuinely
 *      changed one. Only a terminal `network_scan` lifecycle frame does.
 *      This assertion used to turn on the retired `modemScanSignature`
 *      predicate, which settled the scan on list-content CHANGE; that module
 *      and its unit test were deleted together when scans gained a bounded
 *      generation/phase lifecycle, and this spec is pinned to the replacement
 *      contract (see `ModemConfigDialog.scan-lifecycle.test.ts`).
 *   2. configure clobber: a Save in flight stays pending while a non-matching
 *      `modems` re-broadcast ticks — only an echo that proves the device stored
 *      what we sent closes the dialog.
 *   3. configure DEVICE_BUSY: a busy result raises a calm busy toast and re-opens
 *      the form for retry.
 *
 * Determinism comes from the WS harness shared by the modem-scan,
 * sim-pin-unlock, and field-lock specs: modem state is injected via `dev.emit` and
 * the scan/configure RPCs are dropped + faked so their pending window is owned by
 * the test, never released by a real backend confirm. No fixed-delay waits.
 *
 * Topology: local Vite dev :6173 uses `__ceraSocketPort` to select this worker's
 * 31xx backend; CI production preview :6173 uses cookie-based admission to the
 * same worker backend. Both run NODE_ENV=development and
 * MOCK_SCENARIO=multi-modem-wifi for the backend.
 */

const TYPED_APN = "internet.e2e.test";
const EXPECTED_NETWORK_TYPE = "4g";

// Drive a non-first modem so the regression also proves lookup and mutation are
// not implicitly tied to the first modem in the fixture.
const MODEM_INDEX = 1;

test.describe("Mobile data settings", () => {
	test.use({ hasTouch: true });
	for (const locale of ["en", "es", "ar", "de", "fr", "pt-BR"]) {
		test(`APN Help keeps copied fields intact in ${locale} @functional`, async ({
			page,
		}, info) => {
			const { dialog, calls, catalogRequests } = await openCopiedProfile(page, locale, MODEM_INDEX);
			const note = dialog.getByTestId("modem-apn-copied");
			await expect(note).toBeVisible();
			expect(await calls("modems.getApnHelp")).toBe(0);
			const toggle = dialog.getByTestId("modem-apn-help-toggle");
			if (info.project.name === "mobile") await toggle.tap();
			else await toggle.press("Enter");
			await expect(dialog.getByTestId("modem-apn-help-apn")).toHaveText("btmobile.bt.com");
			await expect(dialog.getByTestId("modem-apn-help-password")).toHaveText("bt");
			await expect(dialog.locator("#modem-apn")).toHaveValue("saved.example");
			const password = dialog.locator("fieldset input[type=password]");
			await expect(password).toHaveValue("saved-password");
			await assertHelpFits(page);
			await password.fill("changed");
			await expect(note).toHaveCount(0);
			expect(await calls("modems.getApnHelp")).toBe(1);
			expect(await calls("modems.configure")).toBe(0);
			expect(catalogRequests).toEqual([]);
		});
	}
});

test.describe(
	"modem config surface — scan false-confirm + configure clobber regressions",
	{ tag: "@functional" },
	() => {
		test.skip(
			({ browserName }) => browserName !== "chromium",
			"single-browser integration proof",
		);

		const evidence: string[] = [];
		const record = (line: string) => evidence.push(line);

		test.beforeEach(async ({ page }, testInfo) => {
			test.skip(
				testInfo.project.name !== "desktop",
				"desktop layout drives the modem config dialog",
			);
			await page.addInitScript(installWsHarness);
			await page.goto("/");
			await ensureAuthenticated(page);
			await navigateTo(page, "network");
			await expect
				.poll(
					() =>
						page.evaluate(() => {
							const m = window.__ceraModemConfigSurface?.lastModems;
							return m ? Object.keys(m).length : 0;
						}),
					{ timeout: 15000, message: "modem snapshot should arrive" },
				)
				.toBeGreaterThan(0);
		});

		test.afterAll(async () => {
			fs.writeFileSync(
				evidencePath("task-13-modem-config-surface.txt"),
				[
					"T13 — Modem config surface clobber regressions: functional E2E evidence",
					"Driver: real ModemConfigDialog (async-operation store + the network_scan",
					"        lifecycle / modemConfigEchoMatches predicates) vs. real dev backend;",
					"        modem state injected via dev.emit, scan/configure pinned via drop+fake.",
					`Generated: ${new Date().toISOString()}`,
					"",
					...evidence,
					"",
				].join("\n"),
				"utf8",
			);
		});

		test("a modem scan holds pending across operator-list re-broadcasts and only a terminal lifecycle frame confirms it", async ({
			page,
		}) => {
			record("── modem scan: false-confirm + clobber resistance ──");
			const key = await targetModemKey(page, MODEM_INDEX);

			// Roaming on (so the scan UI shows) + a baseline operator set, and a
			// settled lifecycle generation the dispatched scan supersedes.
			await patchModem(page, key, {
				config: { roaming: true },
				available_networks: {
					"310260": { name: "T-Mobile", availability: "available" },
				},
				network_scan: { generation: 1, phase: "completed" },
			});

			await openTargetModemDialog(page, MODEM_INDEX, key);
			const dialog = page.getByRole("dialog");
			await expect(dialog).toBeVisible();

			const scan = dialog.getByTestId("modem-scan-button");
			await expect(scan).toBeEnabled();

			// Drop+fake the scan so the backend never broadcasts a real operator set.
			await armFake(page, "modems.scan", {
				success: true,
				scanGeneration: 2,
			});
			await scan.click();
			await expect(scan).toBeDisabled();
			record("clicked Scan → op pending (scan button disabled)");

			// Same-list re-broadcasts (the periodic full-state tick) carry no
			// terminal lifecycle frame, so the scan must NOT confirm.
			for (let i = 0; i < 3; i++) {
				await patchModem(page, key, {
					available_networks: {
						"310260": { name: "T-Mobile", availability: "available" },
					},
				});
			}
			await expect(scan).toBeDisabled();
			expect(await availableOperatorCount(page)).toBe(1);
			record(
				"injected 3 same-list re-broadcasts → scan STILL pending (no false-confirm) ✓",
			);

			// Nor does a genuinely CHANGED operator set: list content is not the
			// confirmation under the lifecycle contract, so this holds too.
			await patchModem(page, key, {
				available_networks: {
					"310260": { name: "T-Mobile", availability: "available" },
					"310410": { name: "AT&T", availability: "available" },
				},
			});
			await expect(scan).toBeDisabled();
			expect(await availableOperatorCount(page)).toBe(2);
			record(
				"injected a CHANGED operator set (added 310410) → scan STILL pending (list content never confirms) ✓",
			);

			// Only the dispatched generation reaching a terminal phase confirms it:
			// the spinner clears and the button re-enables.
			await patchModem(page, key, {
				network_scan: { generation: 2, phase: "completed" },
			});
			await expect(scan).toBeEnabled();
			await expect(dialog).toBeVisible();
			record(
				"injected network_scan{generation:2, phase:completed} → scan confirmed, button re-enabled ✓",
			);
		});

		test("a configure Save in flight survives a non-matching modem re-broadcast and only the echo confirm closes it", async ({
			page,
		}) => {
			record("── modem configure: clobber resistance + echo confirm ──");
			const key = await targetModemKey(page, MODEM_INDEX);

			// Known manual baseline (empty APN) so the dialog seeds a deterministic
			// form and the echo predicate has clear sent-vs-stored fields.
			await patchModem(page, key, {
				network_type: { active: EXPECTED_NETWORK_TYPE },
				config: {
					autoconfig: false,
					apn: "",
					username: "",
					password: "",
					roaming: false,
					network: "",
				},
			});

			await openTargetModemDialog(page, MODEM_INDEX, key);
			const dialog = page.getByRole("dialog");
			await expect(dialog).toBeVisible();

			const apn = dialog.locator("#modem-apn");
			await expect(apn).toBeVisible();
			await apn.fill(TYPED_APN);
			await expect(apn).toHaveValue(TYPED_APN);

			const save = dialog.getByRole("button", { name: "Save" });
			await expect(save).toBeEnabled();

			// Drop+fake the configure so the op stays pending with no backend echo.
			await armFake(page, "modems.configure", { success: true });
			await save.click();
			await expect(save).toBeDisabled();
			await expect(dialog).toBeVisible();
			record("clicked Save → op pending (Save shows loading, dialog open)");

			// Non-matching re-broadcasts (stored APN still empty ≠ what we sent) must
			// NOT confirm: the configure stays pending and the dialog stays open.
			for (let i = 0; i < 3; i++) {
				await patchModem(page, key, {
					network_type: { active: EXPECTED_NETWORK_TYPE },
					config: {
						autoconfig: false,
						apn: "",
						username: "",
						password: "",
						roaming: false,
						network: "",
					},
				});
			}
			await expect(dialog).toBeVisible();
			await expect(save).toBeDisabled();
			record(
				"injected 3 non-matching modem re-broadcasts → Save STILL pending, dialog OPEN (no clobber) ✓",
			);

			// The echo that proves the device stored what we sent confirms + closes.
			await patchModem(page, key, {
				network_type: { active: EXPECTED_NETWORK_TYPE },
				config: {
					autoconfig: false,
					apn: TYPED_APN,
					username: "",
					password: "",
					roaming: false,
					network: "",
				},
			});
			await expect(dialog).toBeHidden();
			record(
				`injected a matching echo (stored apn="${TYPED_APN}") → configure confirmed, dialog closed ✓`,
			);
		});

		test("a configure device_busy result raises a persistent refusal band and re-enables the modem Save button", async ({
			page,
		}) => {
			record("── modem configure: DEVICE_BUSY ──");
			const key = await targetModemKey(page, MODEM_INDEX);

			await patchModem(page, key, {
				config: {
					autoconfig: false,
					apn: "",
					username: "",
					password: "",
					roaming: false,
					network: "",
				},
			});

			await openTargetModemDialog(page, MODEM_INDEX, key);
			const dialog = page.getByRole("dialog");
			await expect(dialog).toBeVisible();

			const apn = dialog.locator("#modem-apn");
			await apn.fill(TYPED_APN);
			await expect(apn).toHaveValue(TYPED_APN);

			const save = dialog.getByRole("button", { name: "Save" });
			await expect(save).toBeEnabled();

			await armFake(page, "modems.configure", {
				success: false,
				error: "device_busy",
			});
			await save.click();

			const refusal = dialog.getByTestId("modem-save-refused");
			await expect(refusal).toBeVisible();
			await expect(refusal).toHaveAttribute("data-refusal", "device_busy");
			await expect(refusal.locator("p").nth(1)).not.toBeEmpty();
			await expect(refusal).not.toContainText("network.modem.saveRefused");
			record("Save → DEVICE_BUSY → persistent refusal band ✓");

			await expect(save).toBeEnabled();
			await expect(dialog).toBeVisible();
			record("op failed out of pending → Save re-enabled, dialog stays open ✓");
		});
	},
);
