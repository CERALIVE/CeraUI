// @vitest-environment jsdom
import { setLocale } from "@ceraui/i18n/svelte";
import { render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, expect, it, vi } from "vitest";

import LocaleSelector from "$lib/components/custom/locale-selector.svelte";
import { initializeLocale } from "$lib/i18n/locale-coordinator";

afterEach(() => {
	vi.restoreAllMocks();
	setLocale("en");
});

it("keeps mounted selectors in sync with other controls", () => {
	render(LocaleSelector);
	render(LocaleSelector);
	setLocale("ar");
	flushSync();
	expect(
		screen
			.getAllByTestId("locale-selector")
			.map((button) => button.textContent?.trim()),
	).toEqual(["🇸🇦 العربية", "🇸🇦 العربية"]);
});

it("shows the browser language on a first visit", async () => {
	vi.spyOn(navigator, "language", "get").mockReturnValue("ar-SA");
	await initializeLocale();
	render(LocaleSelector);
	flushSync();
	expect(screen.getByTestId("locale-selector").textContent?.trim()).toBe(
		"🇸🇦 العربية",
	);
});
