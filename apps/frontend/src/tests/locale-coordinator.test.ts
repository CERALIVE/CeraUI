// @vitest-environment jsdom
import type { LocaleCode } from "@ceraui/i18n";
import { afterEach, expect, it, vi } from "vitest";

const savedEnglish = '{"name":"English","code":"en","flag":"🇺🇸"}';

const { loadLocale, error } = vi.hoisted(() => ({
	loadLocale: vi.fn<(code: LocaleCode) => Promise<void>>(),
	error: vi.fn(),
}));
vi.mock("../lib/i18n/load-locale", () => ({ loadLocale }));
vi.mock("svelte-sonner", () => ({ toast: { error, dismiss: vi.fn() } }));

async function openApp(saved?: string) {
	if (saved) localStorage.setItem("locale", saved);
	vi.resetModules();
	const coordinator = await import("../lib/i18n/locale-coordinator");
	const runtime = await import("@ceraui/i18n/svelte");
	const { flushSync } = await import("svelte");
	loadLocale.mockReset();
	loadLocale.mockResolvedValue(undefined);
	return { ...coordinator, runtime, flushSync };
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

it.each([
	[undefined, "ar", 0],
	['{"code":null}', "ar", 0],
	['{"code":42}', "ar", 0],
	[savedEnglish, "en", 0],
	['{"code":"en"}', "en", 0],
	['{"code":"pt-BR"}', "pt-BR", 0],
	['{"code":"xx"}', "ar", 1],
] as const)("stages %s before activation", async (saved, code, warnings) => {
	vi.spyOn(navigator, "language", "get").mockReturnValue("ar-SA");
	const { initializeLocale, runtime, flushSync } = await openApp(saved);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const pending = Promise.withResolvers<void>();
	loadLocale.mockReturnValueOnce(pending.promise);
	runtime.setLocale("ja");
	const boot = initializeLocale();
	expect(loadLocale.mock.calls).toEqual([[code]]);
	expect(runtime.getLocale()).toBe("ja");
	pending.resolve();
	await boot;
	flushSync();
	expect(runtime.getLocale()).toBe(code);
	expect(document.documentElement.lang).toBe(code);
	expect(document.documentElement.dir).toBe(code === "ar" ? "rtl" : "ltr");
	expect(warn).toHaveBeenCalledTimes(warnings);
	expect(localStorage.getItem("locale")).toBe(saved ?? null);
});

it("falls back to English on a first visit with an unsupported browser language", async () => {
	vi.spyOn(navigator, "language", "get").mockReturnValue("sv-SE");
	const { initializeLocale, runtime, flushSync } = await openApp();
	await initializeLocale();
	flushSync();
	expect(runtime.getLocale()).toBe("en");
	expect(document.documentElement.lang).toBe("en");
	expect(localStorage.getItem("locale")).toBeNull();
});

it("reserves boot recovery and propagates a failed import", async () => {
	const saved = '{"code":"es"}';
	const { initializeLocale } = await openApp(saved);
	const failure = new TypeError("Failed to fetch dynamically imported module");
	loadLocale.mockRejectedValueOnce(failure);
	vi.useFakeTimers();
	try {
		await expect(initializeLocale()).rejects.toBe(failure);
		expect(sessionStorage.getItem("ceraui:boot-namespace-reload")).toBe("1");
		expect(localStorage.getItem("locale")).toBe(saved);
	} finally {
		vi.useRealTimers();
	}
});

it.each([
	["es", "resolve"],
	["es", "reject"],
	["en", "resolve"],
] as const)("keeps %s after late Arabic %s", async (next, outcome) => {
	const { initializeLocale, switchLocale, runtime, flushSync } =
		await openApp();
	await initializeLocale();
	const pending = Promise.withResolvers<void>();
	loadLocale.mockReturnValueOnce(pending.promise);
	const first = switchLocale("ar");
	flushSync();
	expect(runtime.getLocale()).toBe("en");
	expect(localStorage.getItem("locale")).toBeNull();
	await switchLocale(next);
	pending[outcome]();
	await first;
	flushSync();
	expect(runtime.getRuntimeLocale()).toBe(next);
	expect(document.documentElement.lang).toBe(next);
	expect(document.documentElement.dir).toBe("ltr");
	expect(JSON.parse(localStorage.getItem("locale") ?? "null").code).toBe(next);
	expect(error).not.toHaveBeenCalled();
});

it("keeps the saved language on failure and offers retry", async () => {
	const saved = '{"code":"es","name":"Español"}';
	const { initializeLocale, switchLocale, runtime, flushSync } =
		await openApp(saved);
	await initializeLocale();
	loadLocale.mockRejectedValueOnce(new TypeError("offline"));
	await switchLocale("ar");
	flushSync();
	expect(runtime.getLocale()).toBe("es");
	expect(document.documentElement.dir).toBe("ltr");
	expect(localStorage.getItem("locale")).toBe(saved);
	expect(error).toHaveBeenCalledTimes(1);
	error.mock.calls[0]?.[1].action.onClick();
	await Promise.resolve();
	flushSync();
	expect(runtime.getLocale()).toBe("ar");
	expect(document.documentElement.dir).toBe("rtl");
	expect(JSON.parse(localStorage.getItem("locale") ?? "null")).toEqual({
		code: "ar",
		name: "العربية",
		flag: "🇸🇦",
	});
});
