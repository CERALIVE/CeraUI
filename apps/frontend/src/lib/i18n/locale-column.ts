import { BASE_LOCALE, isSupportedLocale, type LocaleCode } from "@ceraui/i18n";
import type { MessageFn } from "@ceraui/i18n/svelte";
import { lazyModule } from "../lazy-module";

interface Column {
	readonly schema: string;
	readonly messages: readonly MessageFn[];
}

const columns = new Map<LocaleCode, Column>();

export function registerColumn(
	code: LocaleCode,
	schema: string,
	messages: readonly MessageFn[],
): void {
	columns.set(code, { schema, messages });
}

export function createLoader(
	urls: Readonly<Record<LocaleCode, string>>,
	schema: string,
	length: number,
) {
	const loaders = new Map<LocaleCode, () => Promise<unknown>>();
	return async (code: LocaleCode): Promise<void> => {
		const load = loaders.get(code) ?? lazyModule(urls[code]);
		loaders.set(code, load);
		await load();
		const column = columns.get(code);
		if (column?.schema !== schema || column.messages.length !== length) {
			throw new Error(`Incompatible language file for ${code}`);
		}
	};
}

export function messageColumn(
	locale: string,
	schema: string,
	index: number,
): MessageFn {
	const code = isSupportedLocale(locale) ? locale : BASE_LOCALE;
	const column = columns.get(code);
	const message = column?.messages[index];
	if (!message || column?.schema !== schema) {
		throw new Error(`Missing or incompatible ${code} translation at ${index}`);
	}
	return message;
}
