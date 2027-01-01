// Locale store using Svelte 5 runes with persistence
import "svelte-persistent-runes";

import type { existingLocales } from "@ceraui/i18n";

import { savedSetting } from "./saved-setting";

export type LocaleInfo = (typeof existingLocales)[number];

// Unset until the operator chooses a language, so first visits follow the browser.
let locale = $persist<LocaleInfo>(undefined, "locale", savedSetting);

export function getLocale(): LocaleInfo | undefined {
	return locale;
}

export function setLocale(newLocale: LocaleInfo): void {
	locale = newLocale;
}

// Legacy-compatible store-like object for easier migration
export const localeStore = {
	get value() {
		return locale;
	},
	set: setLocale,
};
