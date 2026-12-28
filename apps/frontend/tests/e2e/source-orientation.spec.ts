import type { Page } from "@playwright/test";

import en from "../../../../packages/i18n/messages/en.json" with { type: "json" };
import type { BackendRpc } from "./fixtures/backend-rpc.js";
import { expect, test } from "./fixtures/index.js";
import { endStream, ensureAuthenticated, navigateTo } from "./helpers/index.js";

/**
 * Landscape or Portrait for a USB camera whose format offers both (the pocket3
 * scenario: a DJI Osmo Pocket 3 beside the HDMI input and the RØDE dongle). The
 * choice is saved at once, reaches the idle preview and the next Start, never
 * changes the saved output, and is locked while streaming. Read through the
 * accessibility tree; what the device sent is read from the mock engine.
 */

const LABEL = en["live.source.orientation.label"];
const LANDSCAPE = en["live.source.orientation.landscape"];
const PORTRAIT = en["live.source.orientation.portrait"];
const camera = (resolution: string, framerate: number) =>
	en["live.summary.cameraCapture"]
		.replace("{resolution}", resolution)
		.replace("{framerate}", String(framerate));

test.use({ backendScenario: "pocket3" });

type Config = {
	source?: string;
	source_orientation?: string;
	resolution?: string;
	framerate?: number;
};

async function select(backendRpc: BackendRpc, fields: Record<string, unknown>): Promise<void> {
	// The worker's device list can arrive after its first request; the save is
	// refused for an unknown source until it has.
	await expect
		.poll(
			async () =>
				(
					await backendRpc.call<{ success?: boolean }>(["streaming", "setConfig"], {
						srtla_addr: "127.0.0.1",
						srtla_port: 5000,
						composition: null,
						...fields,
					})
				).success,
			{ timeout: 30_000 },
		)
		.toBe(true);
}

async function openLive(page: Page): Promise<void> {
	await page.goto("/");
	await ensureAuthenticated(page);
	await navigateTo(page, "live");
}

const saved = (backendRpc: BackendRpc) =>
	backendRpc.call<Config>(["streaming", "getConfig"]);

function orientation(page: Page) {
	return page.getByTestId("source-row-pocket3").getByRole("radiogroup", { name: LABEL });
}

async function start(page: Page): Promise<void> {
	const button = page.getByTestId("live-bar").getByRole("button", { name: en["live.startStream"] });
	await button.focus();
	await page.keyboard.press("Enter");
	await expect(page.getByTestId("live-summary-strip")).toBeVisible({ timeout: 15_000 });
	// The Start nudge carries only `is_streaming`; a page load reads the full
	// status snapshot with the engine's active encode.
	await openLive(page);
}

async function stop(page: Page): Promise<void> {
	await endStream(page);
	const done = page.getByRole("button", { name: en["live.ingest.done"] });
	await done.focus();
	await page.keyboard.press("Enter");
}

test.describe("camera orientation", () => {
	test.beforeEach(async ({ backendRpc }) => {
		await select(backendRpc, {
			source: "pocket3",
			source_orientation: null,
			picture_shape: "widescreen",
			resolution: "2160p",
			framerate: 30,
		});
	});

	test("Portrait at 2160p30: saved at once, in the idle preview and the next Start; output stays 2160p and Live shows the 1080x1920 capture; locked while live", async ({
		page,
		backendRpc,
		workerBackend,
	}) => {
		await openLive(page);
		const group = orientation(page);
		await expect(group).toMatchAriaSnapshot(`
			- radiogroup "${LABEL}":
			  - radio "${LANDSCAPE}"
			  - radio "${PORTRAIT}"
		`);

		await group.getByRole("radio", { name: PORTRAIT }).focus();
		await page.keyboard.press("Enter");
		await expect(group.getByRole("radio", { name: PORTRAIT })).toBeChecked();
		await expect.poll(async () => (await saved(backendRpc)).source_orientation).toBe("portrait");

		await page.reload();
		await ensureAuthenticated(page);
		await navigateTo(page, "live");
		await expect(orientation(page).getByRole("radio", { name: PORTRAIT })).toBeChecked();

		// The Preview disclosure is open from 768 px and closed below it.
		const disclosure = page.getByTestId("preview-disclosure");
		if (!(await disclosure.evaluate((el) => (el as HTMLDetailsElement).open)))
			await disclosure.locator("summary").click();
		await page.getByTestId("preview-toggle").click();
		await expect
			.poll(async () => (await workerBackend.mockEngine()).lastPreviewStart, { timeout: 20_000 })
			.toMatchObject({
				action: "start",
				input_id: "pocket3",
				source_orientation: "portrait",
				input_mode: "uvc_h264",
				resolution: "3840x2160",
				framerate: 30,
			});
		// The open preview follows a new choice by itself.
		for (const [name, value] of [[LANDSCAPE, "landscape"], [PORTRAIT, "portrait"]] as const) {
			await orientation(page).getByRole("radio", { name }).focus();
			await page.keyboard.press("Enter");
			await expect
				.poll(async () => (await workerBackend.mockEngine()).lastPreviewStart?.source_orientation, { timeout: 20_000 })
				.toBe(value);
		}

		await start(page);
		expect((await workerBackend.mockEngine()).lastStartParams).toMatchObject({
			input_id: "pocket3",
			source_orientation: "portrait",
			resolution: "3840x2160",
			framerate: 30,
		});
		const strip = page.getByTestId("live-summary-strip");
		await expect(strip.locator('[data-live-value="resolution"]')).toHaveText("2160p");
		await expect(strip.locator('[data-live-value="capture"]')).toHaveText(camera("1080x1920", 30));
		await expect(page.getByRole("radiogroup", { name: LABEL })).toHaveCount(0);
		expect(
			await backendRpc.call(["streaming", "setConfig"], { source_orientation: "landscape" }),
		).toMatchObject({ success: false, error: "source_orientation_streaming" });
		expect(await saved(backendRpc)).toMatchObject({
			source_orientation: "portrait",
			resolution: "2160p",
			framerate: 30,
		});

		await stop(page);
		await expect(orientation(page).getByRole("radio", { name: LANDSCAPE })).toBeEnabled();
	});

	test("a 60 fps request: the camera captures at 30, the stream and the saved rate stay at 60", async ({
		page,
		backendRpc,
		workerBackend,
	}) => {
		await select(backendRpc, { resolution: "1080p", framerate: 60, source_orientation: "portrait" });
		await openLive(page);
		await start(page);

		expect((await workerBackend.mockEngine()).lastStartParams).toMatchObject({
			source_orientation: "portrait",
			resolution: "1920x1080",
			framerate: 60,
		});
		const strip = page.getByTestId("live-summary-strip");
		await expect(strip.locator('[data-live-value="framerate"]')).toHaveText("60fps");
		await expect(strip.locator('[data-live-value="capture"]')).toHaveText(camera("1080x1920", 30));
		expect((await saved(backendRpc)).framerate).toBe(60);
		await stop(page);
	});

	for (const [shape, choice, captured] of [
		["widescreen", "landscape", undefined],
		["vertical", "landscape", "1920x1080"],
		["vertical", "portrait", undefined],
	] as const) {
		test(`${choice} under ${shape} is independent of the picture shape`, async ({
			page,
			backendRpc,
			workerBackend,
		}) => {
			await select(backendRpc, {
				resolution: "1080p",
				framerate: 30,
				picture_shape: shape,
				source_orientation: choice,
			});
			await openLive(page);
			await start(page);

			expect((await workerBackend.mockEngine()).lastStartParams?.source_orientation).toBe(choice);
			const strip = page.getByTestId("live-summary-strip");
			await expect(strip.locator('[data-live-value="resolution"]')).toHaveText(
				shape === "vertical"
					? en["live.summary.verticalResolution"].replace("{resolution}", "1080p")
					: "1080p",
			);
			if (captured === undefined) await expect(strip.locator('[data-live-value="capture"]')).toHaveCount(0);
			else await expect(strip.locator('[data-live-value="capture"]')).toHaveText(camera(captured, 30));
			expect(await saved(backendRpc)).toMatchObject({ picture_shape: shape, source_orientation: choice });
			await stop(page);
		});
	}

	test("a replug of the same camera keeps Portrait; choosing another source clears it", async ({
		page,
		backendRpc,
	}) => {
		await select(backendRpc, { source_orientation: "portrait" });
		await openLive(page);
		// Observe both edges so the original checked radio cannot satisfy the replug check.
		await expect(orientation(page).getByRole("radio", { name: PORTRAIT })).toBeChecked();
		await backendRpc.call(["streaming", "setMockDeviceAttached"], { input_id: "pocket3", attached: false });
		await expect(orientation(page)).toHaveCount(0);
		await backendRpc.call(["streaming", "setMockDeviceAttached"], { input_id: "pocket3", attached: true });
		await expect(orientation(page).getByRole("radio", { name: PORTRAIT })).toBeChecked();
		expect((await saved(backendRpc)).source_orientation).toBe("portrait");

		await page.getByTestId("source-select-hdmi").click();
		await expect.poll(async () => (await saved(backendRpc)).source).toBe("hdmi");
		expect((await saved(backendRpc)).source_orientation).toBeUndefined();
		await expect(page.getByRole("radiogroup", { name: LABEL })).toHaveCount(0);
	});

	for (const source of ["hdmi", "rtmp", "srt"] as const) {
		test(`no orientation choice on ${source}, and none is sent`, async ({
			page,
			backendRpc,
			workerBackend,
		}) => {
			if (source !== "hdmi")
				await backendRpc.call(["network", "setIngestEnabled"], { protocol: source, enabled: true });
			await select(backendRpc, { source });
			await openLive(page);
			await expect(page.getByTestId(`source-row-${source === "hdmi" ? "hdmi" : source}`).first()).toBeVisible();
			await expect(page.getByRole("radiogroup", { name: LABEL })).toHaveCount(0);

			await start(page);
			expect((await workerBackend.mockEngine()).lastStartParams).not.toHaveProperty("source_orientation");
			await stop(page);
		});
	}
});
