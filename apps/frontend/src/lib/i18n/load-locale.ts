import type { LocaleCode } from "@ceraui/i18n";

// Development and unit tests use Paraglide's multilingual namespace modules.
// The production plugin supplies an independent import for each language.
export function loadLocale(_code: LocaleCode): Promise<void> {
	return Promise.resolve();
}

export function viewImport<T>(_name: string, load: () => Promise<T>) {
	return load;
}
