// @vitest-environment jsdom
/**
 * The hardware-preview fallback stays in view with the settings popover closed:
 * a status region under the preview row, on a capable board only, carrying the
 * fallback title and reason, and empty while there is no fallback.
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

import PreviewEncodeFallbackNote from "./PreviewEncodeFallbackNote.svelte";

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

function note(container: HTMLElement): HTMLElement | null {
	return container.querySelector<HTMLElement>(
		'[data-testid="preview-encode-fallback-note"]',
	);
}

beforeEach(() => {
	setHarnessCapabilities(CAPABLE);
	setHarnessRealized(undefined);
	currentConfig = { previewEncode: "hardware" } as ConfigMessage;
});
afterEach(() => cleanup());

describe("PreviewEncodeFallbackNote", () => {
	it("keeps an empty status region mounted on a capable board", () => {
		const { container } = render(PreviewEncodeFallbackNote);
		const region = note(container);
		expect(region?.getAttribute("role")).toBe("status");
		expect(region?.textContent?.trim()).toBe("");
	});

	it("says the preview fell back, and why, without opening anything", async () => {
		setHarnessRealized(FALLBACK);
		const { container } = render(PreviewEncodeFallbackNote);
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
		const { container } = render(PreviewEncodeFallbackNote);
		expect(note(container)).toBeNull();
	});

	it("fills the region that was already mounted when a fallback arrives, and empties it after", async () => {
		const { container } = render(PreviewEncodeFallbackNote);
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
		const { container } = render(PreviewEncodeFallbackNote);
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
});
