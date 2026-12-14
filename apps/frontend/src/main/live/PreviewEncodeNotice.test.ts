// @vitest-environment jsdom
/**
 * The read-only preview encoder notice on Live: the encoder the engine REALIZED,
 * never the request, and on a fallback a warning with the reason in a status
 * region that stays mounted, on a capable board only.
 */
import type {
	CapabilitiesMessage,
	ConfigMessage,
	PreviewEncoderRealized,
} from "@ceraui/rpc/schemas";
import { cleanup, render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let currentConfig: ConfigMessage | undefined;

vi.mock("$lib/rpc/subscriptions.svelte", async () => {
	const harness = await import(
		"../../tests/fixtures/preview-encode-status-harness.svelte"
	);
	return {
		getCapabilities: () => harness.getHarnessCapabilities(),
		getStatus: () => harness.getHarnessStatus(),
		getConfig: () => currentConfig,
	};
});

import {
	setHarnessCapabilities,
	setHarnessRealized,
} from "../../tests/fixtures/preview-encode-status-harness.svelte";

import PreviewEncodeNotice from "./PreviewEncodeNotice.svelte";

const BASE_CAPS: CapabilitiesMessage = {
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "3840x2160",
	},
	encoder: {
		codecs: ["H264"],
		bitrate_range: { min: 500, max: 12000, unit: "kbps" },
	},
	sources: [],
};
const CAPABLE: CapabilitiesMessage = {
	...BASE_CAPS,
	preview: { enabled: true, bound: true, preview_hw_capability: true },
};

const FALLBACK: PreviewEncoderRealized = {
	selected_element: "mpph264enc",
	realized_element: "x264enc",
	mode: "software",
	fallback_reason: { code: "property-failure", property: "bps" },
};

function testid(container: HTMLElement, id: string): HTMLElement | null {
	return container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
}

function note(container: HTMLElement): HTMLElement | null {
	return testid(container, "preview-encode-fallback-region");
}

beforeEach(() => {
	setHarnessCapabilities(CAPABLE);
	setHarnessRealized(undefined);
	currentConfig = { previewEncode: "hardware" } as ConfigMessage;
});
afterEach(() => cleanup());

describe("PreviewEncodeNotice", () => {
	it("keeps an empty status region mounted on a capable board", () => {
		const { container } = render(PreviewEncodeNotice);
		const region = note(container);
		expect(region?.getAttribute("role")).toBe("status");
		expect(region?.textContent?.trim()).toBe("");
	});

	it("says the preview fell back, and why, without opening anything", async () => {
		setHarnessRealized(FALLBACK);
		const { container } = render(PreviewEncodeNotice);
		// Mounted empty, then filled, so a fallback present at mount is announced.
		expect(note(container)?.textContent?.trim()).toBe("");
		await new Promise((resolve) => setTimeout(resolve));
		flushSync();
		const text = note(container)?.textContent ?? "";
		expect(text).toMatch(/fell back to software/i);
		expect(text).toMatch(/rejected a setting/i);
	});

	it("renders nothing on a board without the capability", () => {
		setHarnessCapabilities(BASE_CAPS);
		const { container } = render(PreviewEncodeNotice);
		expect(note(container)).toBeNull();
	});

	it("fills the region that was already mounted when a fallback arrives, and empties it after", async () => {
		const { container } = render(PreviewEncodeNotice);
		await new Promise((resolve) => setTimeout(resolve));
		flushSync();
		const region = note(container);
		expect(region?.textContent?.trim()).toBe("");

		setHarnessRealized(FALLBACK);
		flushSync();
		// The same element, so assistive tech announces the change.
		expect(note(container)).toBe(region);
		expect(region?.textContent ?? "").toMatch(/fell back to software/i);

		setHarnessRealized(null);
		flushSync();
		expect(note(container)).toBe(region);
		expect(region?.textContent?.trim()).toBe("");
	});

	it("announces a fallback already present when the capability arrives late", async () => {
		// Status hydrates before capabilities: the fallback is known first.
		setHarnessCapabilities(undefined);
		setHarnessRealized(FALLBACK);
		const { container } = render(PreviewEncodeNotice);
		await new Promise((resolve) => setTimeout(resolve));
		flushSync();
		expect(note(container)).toBeNull();

		setHarnessCapabilities(CAPABLE);
		flushSync();
		// The region appears empty, then fills, so the change is announced.
		expect(note(container)?.textContent?.trim()).toBe("");
		await new Promise((resolve) => setTimeout(resolve));
		flushSync();
		expect(note(container)?.textContent ?? "").toMatch(
			/fell back to software/i,
		);
	});

	it("draws no encoder line while nothing is realized (a request is not a reading)", () => {
		const { container } = render(PreviewEncodeNotice);
		expect(testid(container, "preview-encode-active")).toBeNull();
		expect(container.textContent?.trim()).toBe("");
	});

	it.each([
		["hardware", "mpph264enc", "Preview encoder: Hardware"],
		["software", "x264enc", "Preview encoder: Software"],
	] as const)(
		"says the running preview encoder is %s, with no switch",
		(mode, element, text) => {
			setHarnessRealized({ realized_element: element, mode });
			const { container } = render(PreviewEncodeNotice);
			const active = testid(container, "preview-encode-active");
			expect(active?.getAttribute("data-mode")).toBe(mode);
			expect(active?.textContent?.trim()).toBe(text);
			expect(container.querySelector('button, [role="switch"]')).toBeNull();
			expect(testid(container, "preview-encode-fallback")).toBeNull();
		},
	);

	it("reports the running encoder, not a request changed mid-stream", () => {
		currentConfig = { previewEncode: "software" } as ConfigMessage;
		setHarnessRealized({ realized_element: "mpph264enc", mode: "hardware" });
		const { container } = render(PreviewEncodeNotice);
		expect(
			testid(container, "preview-encode-active")?.getAttribute("data-mode"),
		).toBe("hardware");
	});

	it("draws no encoder line on a board without the capability", () => {
		setHarnessCapabilities(BASE_CAPS);
		setHarnessRealized({ realized_element: "x264enc", mode: "software" });
		const { container } = render(PreviewEncodeNotice);
		expect(testid(container, "preview-encode-active")).toBeNull();
	});

	it("names the exact refused property, and replaces the plain line", async () => {
		setHarnessRealized(FALLBACK);
		const { container } = render(PreviewEncodeNotice);
		await new Promise((resolve) => setTimeout(resolve));
		flushSync();
		expect(
			testid(container, "preview-encode-fallback")?.getAttribute("data-code"),
		).toBe("property-failure");
		expect(
			testid(container, "preview-encode-fallback-property")?.textContent,
		).toBe("bps");
		expect(testid(container, "preview-encode-active")).toBeNull();
	});

	it("factory-missing has its own message and no slot for a property", async () => {
		setHarnessRealized({
			...FALLBACK,
			fallback_reason: { code: "factory-missing" },
		});
		const { container } = render(PreviewEncodeNotice);
		await new Promise((resolve) => setTimeout(resolve));
		flushSync();
		expect(
			testid(container, "preview-encode-fallback")?.getAttribute("data-code"),
		).toBe("factory-missing");
		expect(
			testid(container, "preview-encode-fallback-message")?.textContent ?? "",
		).toMatch(/isn't installed/i);
		expect(testid(container, "preview-encode-fallback-property")).toBeNull();
	});
});
