import type { Page } from "@playwright/test";

import en from "../../../../packages/i18n/messages/en.json" with { type: "json" };
import { expect, test } from "./fixtures/index.js";
import { endStream, ensureAuthenticated, navigateTo } from "./helpers/index.js";

/**
 * Picture shape on an engine that advertises `picture-shape` (caps-full). The
 * control is read through the accessibility tree and driven by keyboard only:
 * pick vertical, save, start, and the Live summary names the running size by
 * its tier and shape. A two-camera layout keeps every other shape visible but
 * unavailable, announced with the reason.
 */

const TITLE = en["live.encoder.pictureShape.title"];
const WIDESCREEN = en["live.encoder.pictureShape.widescreen"];
const VERTICAL = en["live.encoder.pictureShape.vertical"];
const MATCH_FEED = en["live.encoder.pictureShape.match-feed"];

test.use({ backendScenario: "caps-full" });

async function openLive(page: Page): Promise<void> {
	await page.goto("/");
	await ensureAuthenticated(page);
	await navigateTo(page, "live");
}

async function openEncoder(page: Page) {
	const trigger = page.getByTestId("open-encoder-dialog");
	await trigger.focus();
	await page.keyboard.press("Enter");
	const dialog = page.getByRole("dialog");
	await expect(dialog).toBeVisible();
	return dialog;
}

test.describe("picture shape", () => {
	test.beforeEach(async ({ page, backendRpc }) => {
		await backendRpc.call(["streaming", "setConfig"], {
			source: "usb",
			srtla_addr: "127.0.0.1",
			srtla_port: 5000,
			composition: null,
		});
		await openLive(page);
	});

	test("keyboard only: pick vertical, start, and Live reads 1080p vertical; the saved choice comes back", async ({
		page,
		backendRpc,
	}) => {
		const dialog = await openEncoder(page);
		const group = dialog.getByRole("radiogroup", { name: TITLE });
		await expect(group).toMatchAriaSnapshot(`
			- radiogroup "${TITLE}":
			  - radio "${WIDESCREEN}" [checked]
			  - radio "${VERTICAL}"
			  - radio "${MATCH_FEED}"
		`);

		await group.getByRole("radio", { name: VERTICAL }).focus();
		await page.keyboard.press("Enter");
		await expect(group.getByRole("radio", { name: VERTICAL })).toBeChecked();
		await expect(group.getByRole("radio", { name: WIDESCREEN })).not.toBeChecked();

		await dialog.getByRole("button", { name: en["dialogs.save"] }).focus();
		await page.keyboard.press("Enter");
		await expect(dialog).toHaveCount(0);
		await expect
			.poll(async () =>
				(await backendRpc.call<{ picture_shape?: string }>(["streaming", "getConfig"])).picture_shape,
			)
			.toBe("vertical");

		const start = page.getByTestId("live-bar").getByRole("button", { name: en["live.startStream"] });
		await start.focus();
		await page.keyboard.press("Enter");
		await expect(page.getByTestId("live-summary-strip")).toBeVisible({ timeout: 15_000 });
		// The Start nudge carries only `is_streaming`; a full status snapshot, as a
		// page load builds it, carries the engine's active encode.
		await openLive(page);
		const strip = page.getByTestId("live-summary-strip");
		await expect(strip.locator('[data-live-value="resolution"]')).toHaveText(
			en["live.summary.verticalResolution"].replace("{resolution}", "1080p"),
		);

		await endStream(page);
		const done = page.getByRole("button", { name: en["live.ingest.done"] });
		await done.focus();
		await page.keyboard.press("Enter");
		const reopened = await openEncoder(page);
		await expect(
			reopened.getByRole("radiogroup", { name: TITLE }).getByRole("radio", { name: VERTICAL }),
		).toBeChecked();
	});

	test("with two cameras, every shape but widescreen is announced as unavailable together with its reason", async ({
		page,
		backendRpc,
	}) => {
		await backendRpc.call(["streaming", "setConfig"], {
			composition: { layout: "pip-top-right", secondary_input_id: "hdmi" },
		});
		const dialog = await openEncoder(page);
		for (const name of [VERTICAL, MATCH_FEED]) {
			const option = dialog.getByRole("radiogroup", { name: TITLE }).getByRole("radio", { name });
			await expect(option).toHaveAttribute("aria-disabled", "true");
			await expect(option).toHaveAccessibleDescription(
				en["live.encoder.pictureShape.needsOneCamera"],
			);
			await option.focus();
			await page.keyboard.press("Enter");
			await expect(option).not.toBeChecked();
		}
	});

	// A network input is re-encoded to the shape like any camera, so Live names it
	// the same way.
	for (const source of ["rtmp", "srt"] as const) {
		test(`a ${source} source started vertical reads 1080p vertical on Live`, async ({
			page,
			backendRpc,
		}) => {
			await backendRpc.call(["network", "setIngestEnabled"], {
				protocol: source,
				enabled: true,
			});
			await backendRpc.call(["streaming", "setConfig"], {
				source,
				picture_shape: "widescreen",
			});
			await openLive(page);

			const dialog = await openEncoder(page);
			await dialog
				.getByRole("radiogroup", { name: TITLE })
				.getByRole("radio", { name: VERTICAL })
				.focus();
			await page.keyboard.press("Enter");
			await dialog.getByRole("button", { name: en["dialogs.save"] }).focus();
			await page.keyboard.press("Enter");
			await expect(dialog).toHaveCount(0);
			await expect
				.poll(async () =>
					backendRpc.call<{ source?: string; picture_shape?: string }>([
						"streaming",
						"getConfig",
					]),
				)
				.toMatchObject({ source, picture_shape: "vertical" });

			const start = page
				.getByTestId("live-bar")
				.getByRole("button", { name: en["live.startStream"] });
			await start.focus();
			await page.keyboard.press("Enter");
			await expect(page.getByTestId("live-summary-strip")).toBeVisible({ timeout: 15_000 });
			// The Start nudge carries only `is_streaming`; a page load reads the full
			// status snapshot with the engine's active encode.
			await openLive(page);
			await expect(
				page.getByTestId("live-summary-strip").locator('[data-live-value="resolution"]'),
			).toHaveText(en["live.summary.verticalResolution"].replace("{resolution}", "1080p"));

			await endStream(page);
		});
	}
});
