import { expect, type Locator, test } from "./fixtures/index.js";
import { isBackendSocket } from "./helpers/backend-socket.js";
import { ensureAuthenticated, navigateTo } from "./helpers/index.js";

function sampleTrace(trace: Locator, waitForGrowth: boolean) {
	return trace.evaluate(async (field, waitForGrowth) => {
		const frames = [];
		const started = performance.now();
		let initialLength = 0;

		while (true) {
			const time = await new Promise<number>(requestAnimationFrame);
			// Track the oldest load vertex even if a new reading starts another
			// stroke after a gap. Load is between the first two lane baselines.
			const [temp, load] = field.querySelectorAll<SVGLineElement>("svg > line");
			const strokes = [...field.querySelectorAll<SVGPolylineElement>("svg g > polyline")].filter((line) => {
				const y = line.points[0]?.y;
				return y !== undefined && temp && load && y > temp.y1.baseVal.value && y <= load.y1.baseVal.value;
			});
			const line = strokes[0];
			const point = line?.points[0];
			const matrix = line?.getCTM();
			const svgMatrix = line?.ownerSVGElement?.getCTM();
			if (line && point && matrix && svgMatrix) {
				const x = (point.matrixTransform(matrix).x - svgMatrix.e) / svgMatrix.a;
				const length = strokes.reduce((total, stroke) => total + stroke.points.length, 0);
				if (initialLength === 0) initialLength = length;
				frames.push({ time, x, offset: x - point.x, length });
				if (time - (frames[0]?.time ?? time) >= 2200 && (!waitForGrowth || length > initialLength)) break;
			}
			if (time - started > 8000) break;
		}

		return frames;
	}, waitForGrowth);
}

test("Device Health advances smoothly across clock ticks and incoming readings", async ({
	authedPage: page,
}, testInfo) => {
	await page.emulateMedia({ reducedMotion: "no-preference" });
	await navigateTo(page, "settings");
	// Model a late health-clock tick without slowing down animation frames.
	await page.evaluate(() => {
		window.setInterval = new Proxy(window.setInterval, {
			apply(target, receiver, [handler, timeout, ...args]) {
				return Reflect.apply(target, receiver, [handler, timeout === 1000 ? 1250 : timeout, ...args]);
			},
		});
	});
	await page.getByRole("button", { name: /Device Health/i }).first().click();

	const trace = page.getByTestId("health-trace-field");
	await expect(trace.getByTestId("health-lane-label-load")).toBeVisible();

	const frames = await sampleTrace(trace, true);
	await testInfo.attach("live-trace-frames", {
		body: JSON.stringify(frames),
		contentType: "application/json",
	});
	const first = frames[0];
	const last = frames.at(-1);
	if (!first || !last) throw new Error("The load trace did not render.");
	expect(last.length).toBeGreaterThan(first.length);
	expect(last.time - first.time).toBeGreaterThan(2000);
	// Convert the visible ruler's five minutes to the chart's 600 SVG units.
	// Allow sub-pixel rounding and frame callback scheduling, not a one-second snap.
	const worstDrift = Math.max(
		...frames.map(({ time, x }) => Math.abs(x - first.x + (time - first.time) / 500)),
	);
	expect(worstDrift, "retained point drifted from the scrolling time axis").toBeLessThan(0.25);

	await page.emulateMedia({ reducedMotion: "reduce" });
	await expect(trace).toHaveAttribute("data-animated", "false");
	const staticFrames = await sampleTrace(trace, false);
	await testInfo.attach("reduced-motion-trace-frames", {
		body: JSON.stringify(staticFrames),
		contentType: "application/json",
	});
	expect(staticFrames.length).toBeGreaterThan(1);
	expect(new Set(staticFrames.map(({ x }) => x)).size).toBeGreaterThan(1);
	expect(Math.max(...staticFrames.map(({ offset }) => Math.abs(offset)))).toBeLessThan(0.01);
});

test("Device Health explains a temperature feed that stops and leaves a gap", async ({ page }) => {
	let dropSensors = false;
	await page.routeWebSocket(isBackendSocket, (ws) => {
		const server = ws.connectToServer();
		ws.onMessage((message) => server.send(message));
		server.onMessage((message) => {
			const frame: unknown = JSON.parse(String(message));
			if (dropSensors && typeof frame === "object" && frame !== null && "sensors" in frame) return;
			ws.send(message);
		});
	});
	await page.goto("/");
	await ensureAuthenticated(page);
	await navigateTo(page, "settings");
	await page.getByRole("button", { name: /Device Health/i }).first().click();

	await expect(page.getByRole("dialog")).toHaveAccessibleDescription(
		"Last 5 minutes. Gaps in the chart mean no readings.",
	);
	const temperature = page.getByTestId("health-fact-temp");
	await expect(temperature).toHaveAttribute("data-state", "live");
	dropSensors = true;
	const delayed = temperature.getByText(/Not updating/);
	await expect(delayed).toBeVisible({ timeout: 8000 });
	await expect(temperature.getByTestId("health-fact-temp-value")).toContainText("°C");
	dropSensors = false;
	await expect(delayed).toBeHidden();
	const gap = page.getByTestId("health-trace-field").locator("svg g > line[stroke-dasharray]");
	await expect(gap.first()).toBeAttached();
});
