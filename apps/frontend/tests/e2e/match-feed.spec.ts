import type { Page } from "@playwright/test";

import en from "../../../../packages/i18n/messages/en.json" with { type: "json" };
import { expect, test } from "./fixtures/index.js";
import { endStream, ensureAuthenticated, navigateTo } from "./helpers/index.js";
import { status } from "./helpers/start-boundaries.js";

/**
 * Match the feed (the feed-4x3 scenario: caps-full whose USB camera captures 4:3
 * only). Keyboard and the accessibility tree only: with a picture, the stream
 * takes its shape and Live names the size; without one, the explanation is
 * announced, nothing starts, and the choice is kept.
 */

const TITLE = en["live.encoder.pictureShape.title"];
const WIDESCREEN = en["live.encoder.pictureShape.widescreen"];
const VERTICAL = en["live.encoder.pictureShape.vertical"];
const MATCH_FEED = en["live.encoder.pictureShape.match-feed"];

test.use({ backendScenario: "feed-4x3" });

async function openLive(page: Page): Promise<void> {
	await page.goto("/");
	await ensureAuthenticated(page);
	await navigateTo(page, "live");
}

async function pickShape(page: Page, shape: string): Promise<void> {
	await page.getByTestId("open-encoder-dialog").focus();
	await page.keyboard.press("Enter");
	const dialog = page.getByRole("dialog");
	const option = dialog
		.getByRole("radiogroup", { name: TITLE })
		.getByRole("radio", { name: shape });
	await option.focus();
	await page.keyboard.press("Enter");
	await expect(option).toBeChecked();
	await dialog.getByRole("button", { name: en["dialogs.save"] }).focus();
	await page.keyboard.press("Enter");
	await expect(dialog).toHaveCount(0);
}

async function pressStart(page: Page): Promise<void> {
	const start = page
		.getByTestId("live-bar")
		.getByRole("button", { name: en["live.startStream"] });
	await start.focus();
	await page.keyboard.press("Enter");
}

test.beforeEach(async ({ backendRpc }) => {
	await backendRpc.call(["streaming", "setConfig"], {
		source: "usb",
		picture_shape: "widescreen",
		srtla_addr: "127.0.0.1",
		srtla_port: 5000,
		composition: null,
	});
});

test("a 4:3 camera: all three shapes are announced, and Live names 1440x1080", async ({
	page,
	backendRpc,
	workerBackend,
}) => {
	await openLive(page);
	await page.getByTestId("open-encoder-dialog").click();
	const group = page.getByRole("dialog").getByRole("radiogroup", { name: TITLE });
	await expect(group).toMatchAriaSnapshot(`
		- radiogroup "${TITLE}":
		  - radio "${WIDESCREEN}" [checked]
		  - radio "${VERTICAL}"
		  - radio "${MATCH_FEED}"
	`);
	await page.keyboard.press("Escape");
	await expect(page.getByRole("dialog")).toHaveCount(0);

	await pickShape(page, MATCH_FEED);
	await expect
		.poll(async () =>
			backendRpc.call<{ picture_shape?: string }>(["streaming", "getConfig"]),
		)
		.toMatchObject({ picture_shape: "match-feed" });
	await pressStart(page);
	await expect(page.getByTestId("live-summary-strip")).toBeVisible({ timeout: 15_000 });
	const { lastStartParams } = await workerBackend.mockEngine();
	expect(lastStartParams).toMatchObject({ picture_shape: "match-feed" });
	expect(lastStartParams).not.toHaveProperty("locked_size");

	// The Start nudge carries only `is_streaming`; a page load reads the full
	// status snapshot with the engine's active encode.
	await openLive(page);
	await expect(
		page.getByTestId("live-summary-strip").locator('[data-live-value="resolution"]'),
	).toHaveText("1440x1080");
	await endStream(page);
});

test("no video yet: the explanation is announced, nothing starts, and the choice is kept", async ({
	page,
	backendRpc,
}) => {
	// Nobody publishes to the mock's network inputs.
	await backendRpc.call(["network", "setIngestEnabled"], { protocol: "rtmp", enabled: true });
	await backendRpc.call(["streaming", "setConfig"], {
		source: "rtmp",
		picture_shape: "match-feed",
	});
	await openLive(page);
	await pressStart(page);

	const explanation = en["notifications.streamStartNoPictureToMatchFailed"];
	const announced = page
		.locator('[aria-live="polite"], [aria-live="assertive"], [role="alert"], [role="status"]')
		.getByText(explanation, { exact: true });
	await expect(announced).toBeVisible();
	await expect(page.getByTestId("live-summary-strip")).toHaveCount(0);
	await expect
		.poll(() => status(backendRpc))
		.toMatchObject({ is_streaming: false, stream_lifecycle: "idle" });
	expect(
		await backendRpc.call<{ picture_shape?: string }>(["streaming", "getConfig"]),
	).toMatchObject({ picture_shape: "match-feed" });

	// The other way forward: a shape that needs no picture.
	await pickShape(page, VERTICAL);
	await pressStart(page);
	await expect(page.getByTestId("live-summary-strip")).toBeVisible({ timeout: 15_000 });
	await endStream(page);
});
