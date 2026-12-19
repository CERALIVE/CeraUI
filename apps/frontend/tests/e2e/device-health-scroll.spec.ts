import type { DeviceStats } from "@ceraui/rpc/schemas";
import { expect, type Locator, type Page, test } from "./fixtures/index.js";
import { isBackendSocket } from "./helpers/backend-socket.js";
import { ensureAuthenticated, navigateTo } from "./helpers/index.js";

async function sampleTrace(page: Page, trace: Locator, duration: number) {
	const samples = await trace.evaluateHandle((field, duration) => {
		const frames: { time: number; x: number; offset: number; length: number }[] = [];
		const started = performance.now();

		function measure(time: number) {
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
				frames.push({ time, x, offset: x - point.x, length });
			}
			if (time - started < duration) requestAnimationFrame(measure);
		}

		requestAnimationFrame(measure);
		return frames;
	}, duration);
	try {
		// Finish the last scheduled frame before reading the snapshot.
		await page.clock.runFor(duration + 16);
		return await samples.jsonValue();
	} finally {
		await samples.dispose();
	}
}

test("Device Health advances smoothly across clock ticks and incoming readings", async ({ page }, testInfo) => {
	await page.clock.install();
	let sendLoad: ((value: number) => void) | undefined;
	await page.routeWebSocket((url) => isBackendSocket(url) && url.pathname === "/ws", (ws) => {
		const server = ws.connectToServer();
		ws.onMessage((message) => server.send(message));
		server.onMessage((message) => {
			const frame: unknown = JSON.parse(String(message));
			if (typeof frame === "object" && frame !== null && "device-stats" in frame) return;
			ws.send(message);
		});
		sendLoad = (cpuLoad1) => {
			const reading = { cpuLoad1, disk: null, socTemp: null, ifaceRxTx: null, raucSlot: "A" } satisfies DeviceStats;
			ws.send(JSON.stringify({ "device-stats": reading }));
		};
	});

	await page.emulateMedia({ reducedMotion: "no-preference" });
	await page.goto("/");
	await ensureAuthenticated(page);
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
	await page.clock.pauseAt(new Date(Date.now() + 5000));
	if (!sendLoad) throw new Error("The Device Health socket did not connect.");
	const loadValue = page.getByTestId("health-fact-load-value");

	sendLoad(0.35);
	await expect(loadValue).toHaveText("0.35");
	await page.clock.runFor(1264);
	const before = await sampleTrace(page, trace, 1120);
	sendLoad(0.78);
	await expect(loadValue).toHaveText("0.78");
	const after = await sampleTrace(page, trace, 1600);
	const frames = [...before, ...after];
	await testInfo.attach("live-trace-frames", {
		body: JSON.stringify(frames),
		contentType: "application/json",
	});
	const first = frames[0];
	const last = frames.at(-1);
	if (!first || !last) throw new Error("The load trace did not render.");
	expect(first.length).toBe(1);
	expect(last.length).toBe(2);
	expect(last.time - first.time).toBeGreaterThan(2000);
	// Convert the visible ruler's five minutes to the chart's 600 SVG units.
	// Allow sub-pixel rounding and frame callback scheduling, not a one-second snap.
	const worstDrift = Math.max(
		...frames.map(({ time, x }) => Math.abs(x - first.x + (time - first.time) / 500)),
	);
	expect(worstDrift, "retained point drifted from the scrolling time axis").toBeLessThan(0.25);
	for (let i = 1; i < frames.length; i++) {
		const previous = frames[i - 1];
		const current = frames[i];
		if (previous && current) expect(current.x - previous.x).toBeLessThanOrEqual(0.01);
	}

	await page.emulateMedia({ reducedMotion: "reduce" });
	await expect(trace).toHaveAttribute("data-animated", "false");
	// Reduced motion shortens CSS transitions to 0.01ms, it does not remove them: the chart
	// keeps its old offset until the browser draws a frame, which the paused clock never waits for.
	await trace.evaluate((field) => Promise.allSettled(
		field.getAnimations({ subtree: true }).map((animation) => animation.finished),
	));
	const staticFrames = await sampleTrace(page, trace, 2200);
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
		"Last 5 minutes. Gaps mean the chart recorded no reading.",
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
