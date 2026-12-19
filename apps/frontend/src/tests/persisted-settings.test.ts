// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The settings CeraUI keeps in localStorage, as released versions wrote them.
 * Each store reads its key while its module loads, so every case seeds storage
 * and then imports the store fresh.
 */
async function loadTheme(stored?: string) {
	if (stored !== undefined) localStorage.setItem("theme", stored);
	vi.resetModules();
	const store = await import("$lib/stores/theme.svelte");
	// The reset gives the store its own Svelte instance; flush that one.
	const { flushSync } = await import("svelte");
	flushSync();
	return { ...store, flushSync };
}

beforeEach(() => {
	vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("settings saved by earlier versions", () => {
	it("restores every saved setting from its existing JSON", async () => {
		localStorage.setItem("theme", '"light"');
		localStorage.setItem("locale", '{"code":"es","name":"Español"}');
		localStorage.setItem("layout-mode", '"touch"');
		localStorage.setItem("display-profile", '"eink"');
		localStorage.setItem("live-onboarding-dismissed", "true");
		localStorage.setItem("ceraui_version", '"2026.12.1"');
		const before = { ...localStorage };
		vi.resetModules();
		const [theme, locale, layout, display, onboarding, version] =
			await Promise.all([
				import("$lib/stores/theme.svelte"),
				import("$lib/stores/locale.svelte"),
				import("$lib/stores/layout-mode.svelte"),
				import("$lib/stores/display-profile.svelte"),
				import("$lib/stores/onboarding.svelte"),
				import("$lib/stores/version.svelte"),
			]);
		(await import("svelte")).flushSync();

		expect(theme.getTheme()).toBe("light");
		expect(locale.getLocale()).toEqual({ code: "es", name: "Español" });
		expect(layout.getLayoutMode()).toBe("touch");
		expect(display.getDisplayProfile()).toBe("eink");
		expect(onboarding.isOnboardingDismissed()).toBe(true);
		expect(version.getStoredVersion()).toBe("2026.12.1");
		expect({ ...localStorage }).toEqual(before);
	});

	it("uses the default when nothing is saved, and saves changes as JSON", async () => {
		const { getTheme, setTheme, flushSync } = await loadTheme();
		expect(getTheme()).toBe("dark");
		setTheme("light");
		flushSync();
		expect(localStorage.getItem("theme")).toBe('"light"');
	});
});

describe("a saved setting that cannot be read", () => {
	it.each(["null", " null\n"])(
		"treats a saved %j as no setting, for every setting",
		async (saved) => {
			for (const key of [
				"theme",
				"locale",
				"layout-mode",
				"display-profile",
				"live-onboarding-dismissed",
				"ceraui_version",
			])
				localStorage.setItem(key, saved);
			const { getTheme } = await loadTheme();
			const [locale, layout, display, onboarding, version] = await Promise.all([
				import("$lib/stores/locale.svelte"),
				import("$lib/stores/layout-mode.svelte"),
				import("$lib/stores/display-profile.svelte"),
				import("$lib/stores/onboarding.svelte"),
				import("$lib/stores/version.svelte"),
			]);
			expect(getTheme()).toBe("dark");
			expect(locale.getLocale().code).toBe("en");
			expect(layout.getLayoutMode()).toBe("default");
			expect(display.getDisplayProfile()).toBe("lcd");
			expect(onboarding.isOnboardingDismissed()).toBe(false);
			expect(version.getStoredVersion()).toBe("");
		},
	);

	it("falls back to the default and leaves the saved text alone until the next change", async () => {
		const { getTheme, setTheme, flushSync } = await loadTheme("{broken");
		expect(getTheme()).toBe("dark");
		expect(localStorage.getItem("theme")).toBe("{broken");

		setTheme("light");
		flushSync();
		expect(getTheme()).toBe("light");
		expect(localStorage.getItem("theme")).toBe('"light"');
	});
});
