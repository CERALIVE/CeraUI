// @vitest-environment jsdom
import { setLocale } from "@ceraui/i18n/svelte";
import { render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, expect, it } from "vitest";

import LocaleSelector from "$lib/components/custom/locale-selector.svelte";

afterEach(() => {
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
