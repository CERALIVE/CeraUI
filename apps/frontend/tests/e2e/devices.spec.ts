import { expect, type Locator, type Page, test } from "./fixtures/index.js";
import { ensureAuthenticated, navigateTo } from "./helpers/index.js";

const modulePath = /\/(?:src\/main\/dialogs\/DevicesDialog\.svelte|assets\/DevicesDialog-[^/]+\.js)$/;

async function tabTo(page: Page, target: Locator) {
	for (let i = 0; i < 120; i++) {
		if (await target.evaluate((el) => el === document.activeElement)) break;
		await page.keyboard.press("Tab");
	}
	await expect(target).toBeFocused();
}

async function openByKeyboard(page: Page) {
	await navigateTo(page, "settings");
	const entry = page.getByTestId("settings-entry-devices");
	await expect(entry).toContainText("USB devices");
	await tabTo(page, entry);
	await page.keyboard.press("Enter");
	return entry;
}

async function useDetails(page: Page, dialog: Locator) {
	await expect(dialog).toBeVisible();
	await expect(dialog.getByTestId("devices-ports")).toBeVisible();
	await expect.poll(() => dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
	await page.keyboard.press("Shift+Tab");
	await expect.poll(() => dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
	const row = dialog.getByTestId("device-row").filter({ hasText: "RM520N-GL" });
	const toggle = row.getByRole("button", { name: "Details for \u2068RM520N-GL\u2069", exact: true });
	const panel = row.getByTestId("device-details");
	await tabTo(page, toggle);
	await expect(toggle).toBeInViewport();
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await expect(panel).toBeHidden();
	await page.keyboard.press("Space");
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
	await expect(panel).toBeVisible();
	await expect(panel).toHaveAttribute("id", (await toggle.getAttribute("aria-controls")) ?? "");
	await expect(panel).toContainText("2c7c:0801");
	await expect(panel).toContainText("USB 0-1.1");
	await expect(panel).not.toContainText("modem mode");
	await page.keyboard.press("Enter");
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await expect(panel).toBeHidden();
}

async function escapeToEntry(page: Page, entry: Locator) {
	await page.keyboard.press("Escape");
	await expect(page.getByRole("dialog")).toBeHidden();
	await expect(entry).toBeFocused();
	await expect(entry).toBeInViewport();
}

test.describe("Settings devices dialog", () => {
	test("translates a temporary port on first Settings open before Network", async ({ pageRpc, authedPage: page }) => {
		await pageRpc.waitForPushedEvent("status");
		await pageRpc.call(["dev", "emit"], {
			type: "status",
			payload: {
				usb_devices: {
					status: "ok",
					board: null,
					nodes: [{
						key: "1-1", parentKey: null, controller: null, portPath: "1", socketKey: "bus1:1",
						speedClass: "usb2", rootSpeedClass: "usb2", side: null, path: null, scope: "generic",
						nameKey: "network.devices.temporaryPort", basicName: "USB 0-1 (bus1)",
						kind: "other", product: "USB disk", vendorId: null, productId: null,
						presence: "present", superspeedCapable: false,
					}],
				},
			},
		});
		const entry = await openByKeyboard(page);
		const dialog = page.getByRole("dialog", { name: "USB devices", exact: true });
		const heading = dialog.getByRole("heading", { level: 3 });
		await expect(heading).toBeVisible();
		await expect(dialog).not.toContainText("network.devices.");
		await expect(heading).toHaveText("Label may change after reboot: USB 0-1 (bus1)");
		await expect(heading.locator("bdi")).toHaveText("USB 0-1 (bus1)");
		await expect.poll(() => dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
		await escapeToEntry(page, entry);
	});

	test("only Settings offers the tree and it shows real ports and speed evidence", async ({ authedPage: page }) => {
		await navigateTo(page, "network");
		await expect(page.getByTestId("open-hotspot-dialog")).toBeVisible();
		await expect(page.getByTestId("open-devices")).toHaveCount(0);
		await navigateTo(page, "settings");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		const entry = page.getByTestId("settings-entry-devices");
		await expect(entry).toContainText("USB devices your CeraLive device detects");
		await entry.click();
		const dialog = page.getByRole("dialog", { name: "USB devices", exact: true });
		const ports = dialog.getByTestId("devices-ports");
		await expect(dialog.getByRole("heading", { name: "USB devices", exact: true })).toBeVisible();
		await expect(dialog.getByTestId("devices-summary")).toHaveText("5 devices detected. 2 hubs detected.");
		await expect(dialog.getByText("Updates every 30 seconds")).toBeVisible();
		await expect(ports.getByRole("heading", { name: "USB 0-1 (fc400000.usb)", exact: true })).toBeVisible();
		await expect(ports.getByRole("heading", { name: "USB 0-1 (fcd00000.usb)", exact: true })).toBeVisible();
		await expect(dialog.getByText("The ports on this board are not mapped yet. Built-in devices may also appear here.")).toBeVisible();
		await expect(ports.getByTestId("device-empty")).toHaveCount(0);
		await expect(ports).not.toContainText("Empty.");
		await expect(ports).not.toContainText("Nothing detected");
		await expect(ports).not.toContainText("Plugged in.");
		await expect(ports).not.toContainText("Unknown");
		const modem = ports.getByTestId("device-row").filter({ hasText: "RM520N-GL" });
		await expect(modem).toBeVisible();
		await expect(modem.getByTestId("device-title").getByText("USB 0-1.1", { exact: true })).toBeVisible();
		await expect(modem.getByText("Connected at USB 2", { exact: true })).toBeVisible();
		await expect(ports.getByText("Camera or capture card", { exact: true })).toHaveCount(2);
		await expect(modem.getByTestId("device-hint")).toHaveCount(0);
		await expect(ports.getByTestId("device-hint")).toContainText("This capture card can use USB 3");
		await expect(dialog.getByText("No serial numbers or addresses.")).toHaveCount(0);
	});

	test.describe("with service workers blocked", () => {
		test.use({ serviceWorkers: "block" });

		test("recovers a failed Devices import through Try again without reloading", async ({ page }) => {
			const documents: string[] = [];
			const chunks: string[] = [];
			page.on("request", (request) => {
				if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents.push(request.url());
				if (request.resourceType() === "script" && modulePath.test(new URL(request.url()).pathname)) chunks.push(request.url());
			});
			await page.goto("/");
			await ensureAuthenticated(page);
			const missing = (url: URL) => modulePath.test(url.pathname);
			let aborted = 0;
			await page.route(missing, async (route) => {
				aborted++;
				await route.abort("failed");
			});
			const entry = await openByKeyboard(page);
			const failure = page.getByRole("dialog", { name: "Something went wrong" });
			await expect(failure).toBeVisible();
			await expect(failure).toContainText("Your device and stream are unaffected");
			await expect(page.getByTestId("devices-ports")).toHaveCount(0);
			expect(aborted).toBe(1);
			expect(chunks).toHaveLength(1);
			await page.unroute(missing);
			await tabTo(page, failure.getByRole("button", { name: "Try again" }));
			await page.keyboard.press("Enter");
			await expect.poll(() => chunks.length).toBe(2);
			await expect(failure).toBeHidden();
			await useDetails(page, page.getByRole("dialog", { name: "USB devices", exact: true }));
			await escapeToEntry(page, entry);
			expect(documents).toHaveLength(1);
		});

		test("fetches only on first open and returns keyboard focus to the Device group", async ({ authedPage: page }) => {
			let fetches = 0;
			page.on("request", (request) => {
				if (request.resourceType() === "script" && modulePath.test(new URL(request.url()).pathname)) fetches++;
			});
			await navigateTo(page, "settings");
			await expect(page.getByTestId("settings-entry-devices")).toBeVisible();
			expect(fetches).toBe(0);
			const entry = await openByKeyboard(page);
			const dialog = page.getByRole("dialog", { name: "USB devices", exact: true });
			await useDetails(page, dialog);
			expect(fetches).toBe(1);
			await escapeToEntry(page, entry);
			await page.keyboard.press("Space");
			await expect(dialog.getByTestId("devices-ports")).toBeVisible();
			expect(fetches).toBe(1);
			const close = dialog.getByTestId("app-dialog-close");
			await expect(close).toBeInViewport();
			await close.click();
			await expect(dialog).toBeHidden();
			await expect(entry).toBeFocused();
		});
	});

	test("offers no demo or power action from a detected device", async ({ authedPage: page }) => {
		await navigateTo(page, "settings");
		await page.getByTestId("settings-entry-devices").click();
		const dialog = page.getByRole("dialog", { name: "USB devices", exact: true });
		const ports = dialog.getByTestId("devices-ports");
		await expect(ports.getByText("DW5821e")).toBeVisible();
		const modem = ports.getByTestId("device-row").filter({ hasText: "DW5821e" });
		await modem.getByRole("button", { name: "Details for \u2068DW5821e\u2069", exact: true }).click();
		await expect(modem.locator("dt")).toHaveText(["Port", "Linux path", "Link speed"]);
		await expect(modem.locator("dd")).toHaveText(["USB 0-1.4", "fc800000.usb · 1.4", "USB 2 speed"]);
		await expect(dialog.getByTestId("device-open-network")).toHaveCount(0);
		await expect(dialog.getByTestId("devices-where")).toHaveCount(0);
		await expect(dialog.getByTestId("device-events")).toHaveCount(0);
		await expect(ports.getByRole("button")).toHaveCount(await ports.getByTestId("device-row").count());
	});

	test("indents one step per level and keeps wrapped lines at their start", async ({ authedPage: page }) => {
		await navigateTo(page, "settings");
		await page.getByTestId("settings-entry-devices").click();
		const dialog = page.getByRole("dialog", { name: "USB devices", exact: true });
		await expect(dialog.getByTestId("devices-ports")).toBeVisible();
		await page.evaluate(() => document.fonts.ready.then(() => undefined));
		const scroll = await page.evaluate(() => window.scrollY);
		const hub = dialog.locator(
			'[data-testid="device-port"][data-socket="fc400000.usb:1"]',
		);
		await expect(hub.getByTestId("device-row").first()).toBeVisible();
		const layout = await hub.evaluate((group) => {
			const left = (element: Element | null | undefined) =>
				element?.getBoundingClientRect().left ?? Number.NaN;
			const heading = group.querySelector("h3");
			const rows = [...group.querySelectorAll('[data-testid="device-row"]')];
			const titleAt = (depth: string) =>
				left(
					rows
						.find((row) => (row as HTMLElement).dataset.depth === depth)
						?.querySelector('[data-testid="device-title"]'),
				);
			// Every text line of every caption under a title starts where that title starts.
			const drift: number[] = [];
			for (const row of rows) {
				const title = left(row.querySelector('[data-testid="device-title"]'));
				for (const caption of row.querySelectorAll(
					':scope > p:not([data-testid="device-title"])',
				)) {
					const range = document.createRange();
					range.selectNodeContents(caption);
					const lines = [...range.getClientRects()].filter((r) => r.width > 0);
					const first = Math.min(...lines.map((r) => r.left));
					drift.push(Math.abs(first - title));
				}
			}
			return {
				port: left(heading),
				device: titleAt("0"),
				child: titleAt("1"),
				drift,
			};
		});
		const step = layout.device - layout.port;
		expect(step).toBeGreaterThan(8);
		expect(Math.abs(layout.child - layout.device - step)).toBeLessThanOrEqual(1);
		expect(layout.drift.length).toBeGreaterThan(0);
		for (const value of layout.drift) expect(value).toBeLessThanOrEqual(1);

		// Each Details target keeps its own 44 px band; neighbours never overlap.
		const bands = await hub
			.getByTestId("device-details-toggle")
			.evaluateAll((buttons) =>
				buttons
					.map((button) => button.getBoundingClientRect())
					.map((rect) => ({ top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height }))
					.sort((a, b) => a.top - b.top),
			);
		expect(bands.length).toBeGreaterThan(1);
		for (const band of bands) {
			expect(band.width).toBeGreaterThanOrEqual(44);
			expect(band.height).toBeGreaterThanOrEqual(44);
		}
		for (let index = 1; index < bands.length; index += 1) {
			expect(bands[index]?.top ?? 0).toBeGreaterThanOrEqual(
				(bands[index - 1]?.bottom ?? 0) - 0.5,
			);
		}

		// Nothing paints over a target: a tap near its lower edge still lands on it.
		const covered = await hub
			.getByTestId("device-details-toggle")
			.evaluateAll((buttons) =>
				buttons.filter((button) => {
					const rect = button.getBoundingClientRect();
					button.scrollIntoView({ block: "center" });
					const box = button.getBoundingClientRect();
					const hit = document.elementFromPoint(
						box.left + box.width / 2,
						box.top + rect.height - 2,
					);
					return hit === null || !button.contains(hit);
				}).length,
			);
		expect(covered).toBe(0);

		const child = hub.locator('[data-testid="device-row"][data-depth="1"]').first();
		const toggle = child.getByRole("button", { name: "Details" });
		const box = await toggle.boundingBox();
		expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
		expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
		const details = child.getByTestId("device-details");
		await expect(toggle).toHaveAttribute("aria-expanded", "false");
		await expect(details).toBeHidden();
		await toggle.click();
		await expect(toggle).toHaveAttribute("aria-expanded", "true");
		await expect(details).toBeVisible();
		const [panelLeft, titleLeft] = await child.evaluate((row) => [
			row.querySelector('[data-testid="device-details"]')?.getBoundingClientRect().left ?? Number.NaN,
			row.querySelector('[data-testid="device-title"]')?.getBoundingClientRect().left ?? Number.NaN,
		]);
		expect(Math.abs(panelLeft - titleLeft)).toBeLessThanOrEqual(1);
		await expect(dialog.getByTestId("app-dialog-close")).toBeInViewport();
		expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
		expect(await page.evaluate(() => window.scrollY)).toBe(scroll);
		if (test.info().project.name === "mobile") {
			// The second stats sample adds the interface above the open sheet.
			// Fast runs can finish the Details checks before that first rate arrives.
			await expect(page.getByTestId("device-stat-network")).toContainText("eth0", { timeout: 10_000 });
			expect(await page.evaluate(() => window.scrollY)).toBe(scroll);
		}
	});
});
