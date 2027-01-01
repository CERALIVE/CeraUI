import { LOCALES, type LocaleCode, resolveInitialLocale } from "@ceraui/i18n";
import { getLocale, initLocale, m, setLocale } from "@ceraui/i18n/svelte";
import { toast } from "svelte-sonner";

import {
	getLocale as getPreference,
	setLocale as setPreference,
} from "$lib/stores/locale.svelte";
import { recoverBootNamespace } from "./boot-namespace-recovery";
import { loadLocale } from "./load-locale";

export async function initializeLocale(): Promise<void> {
	// Snapshot both inputs so initLocale warns on the original saved code
	// and activates exactly the language we staged.
	const rawSaved = getPreference()?.code;
	const saved = typeof rawSaved === "string" ? rawSaved : undefined;
	const navigatorLanguage = navigator.language;
	const { locale } = resolveInitialLocale(saved, navigatorLanguage);
	try {
		await loadLocale(locale);
	} catch (error) {
		recoverBootNamespace(error);
		throw error;
	}
	initLocale({ saved, navigatorLanguage });
}

let latestChoice = 0;
const retryToast = "locale-switch";

export async function switchLocale(code: LocaleCode): Promise<void> {
	// Even reselecting the active language supersedes an outstanding import.
	const choice = ++latestChoice;
	toast.dismiss(retryToast);
	const preference = LOCALES.find((entry) => entry.code === code);
	if (!preference) return;
	if (code !== getLocale()) {
		try {
			await loadLocale(code);
		} catch {
			if (choice !== latestChoice) return;
			toast.error(`${m["errorBoundary.title"]()}: ${preference.name}`, {
				id: retryToast,
				action: {
					label: m["errorBoundary.retry"](),
					onClick: () => {
						if (choice === latestChoice) void switchLocale(code);
					},
				},
			});
			return;
		}
		if (choice !== latestChoice) return;
		setLocale(code);
	}
	setPreference(preference);
}
