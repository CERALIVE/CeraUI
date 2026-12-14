/// <reference types="node" />

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";

const source = (file: string) =>
	readFileSync(resolve(import.meta.dirname, "../..", file), "utf8");
const html = source("index.html");
// Exercise the real post-mount handoff without starting the device client.
const handoff = source("src/main.ts").match(
	/window\.__ceraAppMounted = true;[\s\S]*?(?=export default app;)/,
)?.[0];

afterEach(() => {
	vi.useRealTimers();
});

function launch(standalone: boolean, onLine: boolean) {
	vi.useFakeTimers();
	const document = new DOMParser().parseFromString(html, "text/html");
	const navigator = { standalone, onLine };
	const window = Object.assign(new EventTarget(), {
		navigator,
		matchMedia: () => ({ matches: false }),
	});
	const context = { document, window, navigator, setTimeout };
	for (const script of document.querySelectorAll("script:not([src])")) {
		runInNewContext(script.textContent, context);
	}
	return {
		navigator,
		visible: () =>
			["pwa-preloader", "offline-fallback", "js-failed"].filter(
				(id) => document.getElementById(id)?.style.display === "flex",
			),
		mount() {
			if (!handoff) throw new Error("Missing main.ts mount handoff");
			runInNewContext(handoff, context);
		},
		scriptError() {
			window.dispatchEvent(
				new ErrorEvent("error", { filename: "/assets/index-test.js" }),
			);
		},
	};
}

it.each([false, true])(
	"keeps offline retry past 5 s (online: %s)",
	(online) => {
		const boot = launch(true, false);
		vi.advanceTimersByTime(499);
		expect(boot.visible()).toEqual(["pwa-preloader"]);
		vi.advanceTimersByTime(1);
		expect(boot.visible()).toEqual(["offline-fallback"]);
		boot.navigator.onLine = online;
		vi.advanceTimersByTime(5000);
		expect(boot.visible()).toEqual(["offline-fallback"]);
	},
);

it("keeps the online standalone timeout when the bundle stalls", () => {
	const boot = launch(true, true);
	vi.advanceTimersByTime(1949);
	expect(boot.visible()).toEqual(["pwa-preloader"]);
	vi.advanceTimersByTime(1);
	expect(boot.visible()).toEqual(["offline-fallback"]);
});

it.each([100, 700, 6000])("retires offline startup on mount at %i ms", (ms) => {
	const boot = launch(true, false);
	vi.advanceTimersByTime(ms);
	expect(boot.visible()).toEqual([
		ms < 500 ? "pwa-preloader" : "offline-fallback",
	]);
	boot.mount();
	expect(boot.visible()).toEqual([]);
	vi.advanceTimersByTime(6000);
	boot.scriptError();
	expect(boot.visible()).toEqual([]);
});

it("keeps online standalone error recovery until a late mount", () => {
	const boot = launch(true, true);
	vi.advanceTimersByTime(500);
	expect(boot.visible()).toEqual(["pwa-preloader"]);
	boot.scriptError();
	expect(boot.visible()).toEqual(["offline-fallback"]);
	vi.advanceTimersByTime(4500);
	expect(boot.visible()).toContain("js-failed");
	boot.mount();
	expect(boot.visible()).toEqual([]);
});

it("leaves an offline browser tab on the regular watchdog", () => {
	const boot = launch(false, false);
	vi.advanceTimersByTime(4999);
	expect(boot.visible()).toEqual([]);
	vi.advanceTimersByTime(1);
	expect(boot.visible()).toEqual(["js-failed"]);
	boot.mount();
	expect(boot.visible()).toEqual([]);
});
