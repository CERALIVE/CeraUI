/**
 * @vitest-environment jsdom
 *
 * Mounts the BUILT federation bundles — the exact bytes `sign:federation` signs
 * and `publish-federation` uploads to R2 — against the host contract
 * `ceralive-platform` implements.
 *
 * It runs against `dist/federation/<version>/`, so it is NOT part of the default
 * `bun run --filter frontend test` (that suite has no build step and lives under
 * `src/`). Its own entry point is `bun run test:federation-abi`, which builds
 * first. A unit test of the entry SOURCE would prove nothing this proves: the
 * regressions it exists to catch — a bundle whose message catalog got
 * tree-shaken away, or one whose chunk graph no longer resolves standalone —
 * only exist after bundling.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fireEvent, screen } from "@testing-library/svelte";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ALL_LOCALES, readRenderedOracle } from "../../../../packages/i18n/tests/helpers/catalog";

import { FEDERATION_ABI_VERSION } from "../../src/lib/federation/host-contract";
import type {
	FederationHostAdapter,
	FederationMountHandle,
	FederationMountOptions,
} from "../../src/lib/federation/host-contract";

const ROOT = resolve(import.meta.dirname, "../../../..");
const VERSION = (
	JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
		version: string;
	}
).version;
const OUTPUT = join(ROOT, "dist", "federation", VERSION);

const ENTRIES = ["encoder", "audio", "server"] as const;
const BASE_CAPABILITIES: NonNullable<FederationMountOptions["capabilities"]> = {
	platform: { supports_h265: false, hardware_accelerated: false, max_resolution: "1920x1080" },
	encoder: { codecs: ["h264"], bitrate_range: { min: 500, max: 6000, unit: "kbps" } },
	sources: [],
};

interface FederationModule {
	readonly federationAbiVersion: number;
	mountDialog(
		target: Element,
		options: FederationMountOptions,
	): FederationMountHandle;
}

function hostAdapter(
	overrides: Partial<FederationHostAdapter> = {},
): FederationHostAdapter {
	return {
		setConfig: async () => ({ success: true }),
		validateRelay: async () => ({ ok: true, stages: [] }) as never,
		...overrides,
	} as FederationHostAdapter;
}

async function loadEntry(name: string): Promise<FederationModule> {
	return (await import(
		/* @vite-ignore */ pathToFileURL(join(OUTPUT, `${name}.js`)).href
	)) as FederationModule;
}

/** Svelte flushes mount effects on a microtask, and bits-ui portals its surface. */
async function settle(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Resolves once nothing in the document matches `selector`. Call it before the
 * action that removes the node; the test timeout bounds the wait.
 */
function removal(selector: string): Promise<void> {
	return new Promise((resolve) => {
		const observer = new MutationObserver(() => {
			if (document.querySelector(selector) !== null) return;
			observer.disconnect();
			resolve();
		});
		observer.observe(document.body, { childList: true, subtree: true });
	});
}

/**
 * Resolves once the document's text contains `text`. Call it before the action
 * that renders it; the test timeout bounds the wait.
 */
function appearance(text: string): Promise<void> {
	return new Promise((resolve) => {
		const observer = new MutationObserver(() => {
			if (!document.body.textContent?.includes(text)) return;
			observer.disconnect();
			resolve();
		});
		observer.observe(document.body, { childList: true, subtree: true, characterData: true });
	});
}

async function mountInto(
	module: FederationModule,
	options: FederationMountOptions,
): Promise<{ target: HTMLElement; handle: FederationMountHandle }> {
	const target = document.createElement("div");
	document.body.append(target);
	const handle = module.mountDialog(target, options);
	await settle();
	return { target, handle };
}

/** A dotted key that leaked into the DOM instead of rendering as copy. */
const RAW_KEY = /^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_]+){2,}$/;

function renderedText(root: ParentNode): string[] {
	return [...root.querySelectorAll("*")]
		.flatMap((element) => [...element.childNodes])
		.filter((node) => node.nodeType === node.TEXT_NODE)
		.map((node) => node.textContent?.trim() ?? "")
		.filter((text) => text.length > 0);
}

beforeAll(() => {
	// jsdom implements neither matchMedia (AppDialog's desktop/mobile split
	// constructs a svelte/reactivity MediaQuery at mount) nor ResizeObserver
	// (bits-ui measures its floating surfaces). Both are environment gaps, not
	// product behaviour — a real browser supplies them.
	globalThis.ResizeObserver = class {
		observe(): void {}
		unobserve(): void {}
		disconnect(): void {}
	} as unknown as typeof ResizeObserver;
	window.matchMedia = ((query: string) => ({
		matches: false,
		media: query,
		onchange: null,
		addEventListener: () => {},
		removeEventListener: () => {},
		addListener: () => {},
		removeListener: () => {},
		dispatchEvent: () => false,
	})) as unknown as typeof window.matchMedia;

	expect(
		readdirSync(OUTPUT),
		`no federation output at ${OUTPUT} — run \`bun run build:federation\` first`,
	).toContain("encoder.js");
});

// bits-ui portals dialog content to <body>, outside the host-owned target, so a
// leftover surface from a previous mount would be indistinguishable from the one
// under test.
afterEach(() => {
	document.body.replaceChildren();
});

describe.each(ENTRIES)("federation bundle %s.js", (name) => {
	it("pins the ABI version the host compiled against", async () => {
		const module = await loadEntry(name);
		expect(module.federationAbiVersion).toBe(1);
		expect(module.federationAbiVersion).toBe(FEDERATION_ABI_VERSION);
	});

	it("mounts into a host-owned element and unmounts cleanly", async () => {
		const module = await loadEntry(name);
		const { target, handle } = await mountInto(module, { host: hostAdapter() });

		expect(target.childElementCount).toBeGreaterThan(0);

		await handle.destroy();
		expect(target.childElementCount).toBe(0);
	});

	it("renders translated copy, never a raw dotted key", async () => {
		const module = await loadEntry(name);
		const { target, handle } = await mountInto(module, { host: hostAdapter() });

		const texts = renderedText(document.body);
		expect(texts.length).toBeGreaterThan(0);
		expect(texts.filter((text) => RAW_KEY.test(text))).toEqual([]);

		await handle.destroy();
	});

	it("renders the host's requested locale", async () => {
		const module = await loadEntry(name);
		const { target, handle } = await mountInto(module, {
			host: hostAdapter(),
			locale: "ar",
		});

		// Arabic script anywhere in the dialog proves the bundle carries the
		// non-base locales AND that the host's `locale` reached its own runtime.
		expect(renderedText(document.body).join(" ")).toMatch(/[\u0600-\u06FF]/);

		await handle.destroy();
	});
});

describe("federation additive options — the BUILT audio bundle", () => {
	it.each(ALL_LOCALES)("renders the frozen audio title after switching to %s", async (locale) => {
		const expected = readRenderedOracle(locale)["general.audioSettings"];
		const module = await loadEntry("audio");
		const { handle } = await mountInto(module, { host: hostAdapter(), locale });
		expect(typeof expected).toBe("string");
		expect(renderedText(document.body)).toContain(expected);
		await handle.destroy();
	});

	// The ABI's additive-only promise is only worth something if the built bytes
	// actually honour it, and the audio bundle is where Todo 20 exercises it: the
	// selector must be invisible to a host that passes nothing new, and truthful
	// to one that passes the snapshot it already holds.
	it("renders NO backend selector for a legacy host that passes no capabilities", async () => {
		const module = await loadEntry("audio");
		const { handle } = await mountInto(module, {
			locale: "en",
			host: hostAdapter(),
		});

		expect(document.querySelectorAll('[data-testid="audio-backend"]')).toHaveLength(0);

		await handle.destroy();
	});

	it("offers exactly the host's advertised backends when the snapshot is passed", async () => {
		const module = await loadEntry("audio");
		const { handle } = await mountInto(module, {
			locale: "en",
			host: hostAdapter(),
			capabilities: {
				...BASE_CAPABILITIES,
				audio_backends: { supported: ["alsa", "pipewire"], active: "pipewire" },
			},
		});

		expect(
			document.querySelectorAll('[data-testid="audio-backend"]').length,
		).toBeGreaterThan(0);
		expect(
			document.querySelector('[data-testid="audio-backend-pipewire"]'),
		).not.toBeNull();
		// ABSENT IS NOT `alsa`: with no stated selection the resting value is the
		// engine's own running arm.
		expect(
			document
				.querySelector('[data-testid="audio-backend-pipewire"]')
				?.getAttribute("aria-checked"),
		).toBe("true");

		await handle.destroy();
	});

	it("never offers a backend the host's snapshot does not list", async () => {
		const module = await loadEntry("audio");
		const { handle } = await mountInto(module, {
			locale: "en",
			host: hostAdapter(),
			capabilities: { ...BASE_CAPABILITIES, audio_backends: { supported: ["alsa"], active: "alsa" } },
		});

		expect(document.querySelector('[data-testid="audio-backend-alsa"]')).not.toBeNull();
		expect(document.querySelector('[data-testid="audio-backend-pipewire"]')).toBeNull();

		await handle.destroy();
	});
});

describe("federation encoder bundle — the host's saved format settings", () => {
	it("keeps hosted edits settings-only even when live program output is advertised", async () => {
		const module = await loadEntry("encoder");
		const writes: unknown[] = [];
		const { handle } = await mountInto(module, {
			locale: "en",
			config: { resolution: "1080p", framerate: 30, balancer: "adaptive" },
			capabilities: { ...BASE_CAPABILITIES, features: ["live-program-output"] },
			host: hostAdapter({
				setConfig: async (input) => {
					writes.push(input);
					return { success: true };
				},
			}),
		});
		try {
			const resolution = screen.getByRole("combobox", { name: /resolution/i });
			await fireEvent.keyDown(resolution, { key: "ArrowDown" });
			const lower = await screen.findByRole("option", { name: /720p/ });
			await fireEvent.pointerUp(lower);
			await fireEvent.click(lower);
			expect(resolution.textContent).toContain("720p");
			expect(screen.queryByTestId("encoder-apply-choice")).toBeNull();

			// Without a pipeline override grant the host gets only the changed setting.
			await fireEvent.click(screen.getByTestId("encoder-adaptive"));
			await fireEvent.click(screen.getByRole("button", { name: "Save" }));
			expect(writes).toEqual([{ balancer: "fixed" }]);
		} finally {
			await handle.destroy();
		}
	});

	it("sends only the completed bitrate to the host on Save", async () => {
		const module = await loadEntry("encoder");
		const writes: unknown[] = [];
		const { handle } = await mountInto(module, {
			locale: "en",
			capabilities: BASE_CAPABILITIES,
			host: hostAdapter({
				setConfig: async (input) => {
					writes.push(input);
					return { success: true };
				},
			}),
		});
		try {
			const input = document.querySelector<HTMLInputElement>("#encoder-bitrate");
			if (!input) throw new Error("missing bitrate input");
			input.value = "";
			for (const digit of "4250") {
				input.value += digit;
				input.dispatchEvent(new Event("input", { bubbles: true }));
				await settle();
			}
			expect(writes).toEqual([]);
			const save = [...document.querySelectorAll("button")].find(
				(button) => button.textContent?.trim() === "Save",
			);
			if (!save) throw new Error("missing Save button");
			save.click();
			expect(writes).toEqual([{ max_br: 4250 }]);
		} finally {
			await handle.destroy();
		}
	});

	it("reads the host's balancer and passthrough, and resets passthrough through the host", async () => {
		const module = await loadEntry("encoder");
		const writes: unknown[] = [];
		const { handle } = await mountInto(module, {
			locale: "en",
			config: {
				video_codec: "h264",
				balancer: "fixed",
				video_passthrough: "force",
			} as NonNullable<FederationMountOptions["config"]>,
			capabilities: BASE_CAPABILITIES,
			host: hostAdapter({
				setConfig: async (input) => {
					writes.push(input);
					return { success: true };
				},
			}),
		});
		const byId = (id: string) => document.querySelector(`[data-testid="${id}"]`);

		expect(byId("encoder-format-manual")?.getAttribute("aria-checked")).toBe("true");
		expect(byId("encoder-adaptive")?.getAttribute("aria-checked")).toBe("false");
		expect(byId("encoder-legacy-passthrough")?.getAttribute("data-setting")).toBe("force");

		const reset = removal('[data-testid="encoder-legacy-passthrough"]');
		(byId("encoder-legacy-passthrough-reset") as HTMLButtonElement | null)?.click();
		await reset;

		expect(writes).toEqual([{ video_passthrough: "auto" }]);
		expect(byId("encoder-legacy-passthrough")).toBeNull();

		await handle.destroy();
	});

	it("keeps Vertical unavailable, with its reason, beside the host's two-camera layout", async () => {
		const module = await loadEntry("encoder");
		const writes: unknown[] = [];
		const { handle } = await mountInto(module, {
			locale: "en",
			config: {
				composition: { layout: "pip-top-right", secondary_input_id: "hdmi" },
				picture_shape: "widescreen",
				resolution: "1080p",
				framerate: 30,
				max_br: 5000,
			} as NonNullable<FederationMountOptions["config"]>,
			capabilities: { ...BASE_CAPABILITIES, features: ["composition", "picture-shape"] },
			host: hostAdapter({
				setConfig: async (input) => {
					writes.push(input);
					return { success: true };
				},
			}),
		});
		const catalog = JSON.parse(
			readFileSync(join(ROOT, "packages", "i18n", "messages", "en.json"), "utf8"),
		) as Record<string, string>;
		const vertical = document.querySelector<HTMLElement>('[data-testid="picture-shape-vertical"]');
		const reason = document.querySelector('[data-testid="picture-shape-reason"]');

		expect(vertical?.getAttribute("aria-disabled")).toBe("true");
		expect(reason?.textContent?.trim()).toBe(
			catalog["live.encoder.pictureShape.needsOneCamera"],
		);
		expect(vertical?.getAttribute("aria-describedby")).toBe(reason?.id);

		vertical?.click();
		await settle();
		expect(vertical?.getAttribute("aria-checked")).toBe("false");
		const save = [...document.querySelectorAll("button")].find((button) =>
			/save|حفظ/i.test(button.textContent ?? ""),
		);
		expect(save, "the encoder dialog renders no save control").toBeDefined();
		// The save handler calls the host synchronously, so nothing can arrive later.
		save?.click();
		expect(writes).toEqual([]);

		await handle.destroy();
	});

	it("shows the host's saved vertical beside two cameras as the widescreen it runs, and keeps it", async () => {
		const module = await loadEntry("encoder");
		const writes: unknown[] = [];
		const { handle } = await mountInto(module, {
			locale: "en",
			config: {
				composition: { layout: "pip-top-right", secondary_input_id: "hdmi" },
				picture_shape: "vertical",
				resolution: "1080p",
				framerate: 30,
				max_br: 5000,
			} as NonNullable<FederationMountOptions["config"]>,
			capabilities: { ...BASE_CAPABILITIES, features: ["composition", "picture-shape"] },
			host: hostAdapter({
				setConfig: async (input) => {
					writes.push(input);
					return { success: true };
				},
			}),
		});
		const byId = (id: string) => document.querySelector(`[data-testid="${id}"]`);

		expect(byId("picture-shape-widescreen")?.getAttribute("aria-checked")).toBe("true");
		expect(byId("picture-shape-vertical")?.getAttribute("aria-checked")).toBe("false");
		expect(byId("picture-shape-vertical")?.getAttribute("aria-disabled")).toBe("true");
		const save = [...document.querySelectorAll("button")].find((button) =>
			/save|حفظ/i.test(button.textContent ?? ""),
		);
		expect(save, "the encoder dialog renders no save control").toBeDefined();
		// The save handler calls the host synchronously, so nothing can arrive later.
		save?.click();
		expect(writes).toEqual([]);

		await handle.destroy();
	});
});

describe("federation save-failure surface", () => {
	it("writes nothing through the host when Save is pressed with no change", async () => {
		const module = await loadEntry("encoder");
		const writes: unknown[] = [];
		const { handle } = await mountInto(module, {
			locale: "en",
			host: hostAdapter({
				setConfig: async (input) => {
					writes.push(input);
					return { success: true };
				},
			}),
		});

		const save = [...document.querySelectorAll("button")].find((button) =>
			/save|حفظ/i.test(button.textContent ?? ""),
		);
		expect(save, "the encoder dialog renders no save control").toBeDefined();
		// The save handler calls the host synchronously, so nothing can arrive later.
		save?.click();
		expect(writes).toEqual([]);

		await handle.destroy();
	});

	it("surfaces a resolved {success:false} write instead of reporting success", async () => {
		const module = await loadEntry("encoder");
		const failures: unknown[] = [];
		const { handle } = await mountInto(module, {
			// Explicit: the bundle's locale is module state that survives unmount, so
			// an earlier mount's `ar` would otherwise decide what this asserts.
			locale: "en",
			host: hostAdapter({
				setConfig: async (input) => {
					failures.push(input);
					return { success: false, error: "device_mode_unsupported" };
				},
			}),
		});

		const catalog = JSON.parse(
			readFileSync(
				join(ROOT, "packages", "i18n", "messages", "en.json"),
				"utf8",
			),
		) as Record<string, string>;
		const expected = catalog["live.encoder.deviceModeUnsupported"];
		expect(expected).toBeTypeOf("string");

		// A Save only writes what changed, so change one setting first.
		(document.querySelector('[data-testid="encoder-adaptive"]') as HTMLElement | null)?.click();
		const save = [...document.querySelectorAll("button")].find((button) =>
			/save|حفظ/i.test(button.textContent ?? ""),
		);
		expect(save, "the encoder dialog renders no save control").toBeDefined();
		const surfaced = appearance(expected);
		save?.click();
		await surfaced;

		expect(failures).toEqual([{ balancer: "fixed" }]);
		expect(document.body.textContent ?? "").toContain(expected);

		await handle.destroy();
	});
});
