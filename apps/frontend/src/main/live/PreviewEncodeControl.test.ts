// @vitest-environment jsdom
/**
 * T15 — the capability-gated hardware-preview toggle.
 *
 * The rendering contract, in three claims:
 *
 *  1. The control is ABSENT from the DOM unless the board explicitly published
 *     `preview_hw_capability === true`. Not disabled, not greyed — absent. A
 *     greyed switch invites an operator to hunt for the thing that would enable
 *     it; on a board with no hardware preview encoder there is nothing to hunt.
 *  2. The toggle is OFF until the persisted config says otherwise, and flipping
 *     it dispatches exactly `streaming.setConfig({ previewEncode })`.
 *  3. A fallen-back session shows WHY, keyed on the tagged union's `code`, and
 *     `property-failure` prints the property name the encoder actually refused.
 *     A schema test cannot catch this layer dropping `property`; this can.
 *
 * The control lives in a settings popover on the preview row, so most tests
 * open it first; its content is portalled to the document body.
 */
import type {
	CapabilitiesMessage,
	ConfigMessage,
	PreviewEncoderRealized,
} from "@ceraui/rpc/schemas";
import { cleanup, render, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let currentCaps: CapabilitiesMessage | undefined;
let currentStatus:
	| { preview_encoder_realized?: PreviewEncoderRealized | null }
	| undefined;
let currentConfig: ConfigMessage | undefined;

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getCapabilities: () => currentCaps,
	getStatus: () => currentStatus,
	getConfig: () => currentConfig,
}));

const setConfig = vi.hoisted(() => vi.fn());
vi.mock("$lib/rpc/client", () => ({
	rpc: { streaming: { setConfig } },
}));

import PreviewEncodeControl from "./PreviewEncodeControl.svelte";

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

function testid(container: HTMLElement, id: string): HTMLElement | null {
	return container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
}

/** Render, open the settings popover, and return the body it portals into. */
async function renderOpen(): Promise<HTMLElement> {
	render(PreviewEncodeControl);
	const trigger = testid(document.body, "preview-settings");
	if (!trigger) throw new Error("settings trigger did not render");
	trigger.click();
	await tick();
	await tick();
	return document.body;
}

afterEach(() => cleanup());

beforeEach(() => {
	currentCaps = CAPABLE;
	currentStatus = undefined;
	currentConfig = undefined;
	setConfig.mockReset();
	setConfig.mockResolvedValue({
		success: true,
		applied: { previewEncode: "hardware" },
	});
});

describe("visibility — capability is the only gate", () => {
	it("renders the control when the board publishes the capability", async () => {
		const container = await renderOpen();
		expect(testid(container, "preview-encode-control")).not.toBeNull();
		expect(testid(container, "preview-encode-switch")).not.toBeNull();
	});

	it.each([
		[
			"an explicit false",
			{ enabled: true, bound: true, preview_hw_capability: false },
		],
		["an absent capability field", { enabled: true, bound: true }],
	] as const)("renders NOTHING for %s", (_label, preview) => {
		currentCaps = { ...BASE_CAPS, preview };
		const { container } = render(PreviewEncodeControl);
		expect(testid(container, "preview-settings")).toBeNull();
		expect(
			container.querySelectorAll('[data-testid="preview-encode-control"]'),
		).toHaveLength(0);
		expect(
			container.querySelectorAll('[data-testid="preview-encode-switch"]'),
		).toHaveLength(0);
	});

	it("renders NOTHING when the preview block is absent entirely", () => {
		currentCaps = BASE_CAPS;
		const { container } = render(PreviewEncodeControl);
		expect(testid(container, "preview-settings")).toBeNull();
		expect(
			container.querySelectorAll('[data-testid="preview-encode-control"]'),
		).toHaveLength(0);
	});

	it("renders NOTHING before any capability snapshot has arrived", () => {
		currentCaps = undefined;
		const { container } = render(PreviewEncodeControl);
		expect(testid(container, "preview-settings")).toBeNull();
		expect(
			container.querySelectorAll('[data-testid="preview-encode-control"]'),
		).toHaveLength(0);
	});
});

describe("the toggle — default OFF, mutating the persisted request", () => {
	it("is unchecked when the config never stated a preference", async () => {
		const container = await renderOpen();
		expect(
			testid(container, "preview-encode-switch")?.getAttribute("aria-checked"),
		).toBe("false");
	});

	it("is checked when the persisted config requests hardware", async () => {
		currentConfig = { previewEncode: "hardware" } as ConfigMessage;
		const container = await renderOpen();
		expect(
			testid(container, "preview-encode-switch")?.getAttribute("aria-checked"),
		).toBe("true");
	});

	it('dispatches setConfig({previewEncode:"hardware"}) when switched on', async () => {
		const container = await renderOpen();
		testid(container, "preview-encode-switch")?.click();
		await tick();
		expect(setConfig).toHaveBeenCalledWith({ previewEncode: "hardware" });
	});

	it('dispatches setConfig({previewEncode:"software"}) when switched back off', async () => {
		currentConfig = { previewEncode: "hardware" } as ConfigMessage;
		setConfig.mockResolvedValue({
			success: true,
			applied: { previewEncode: "software" },
		});
		const container = await renderOpen();
		testid(container, "preview-encode-switch")?.click();
		await tick();
		expect(setConfig).toHaveBeenCalledWith({ previewEncode: "software" });
	});

	it("states that the choice applies to the NEXT stream", async () => {
		const container = await renderOpen();
		expect(
			testid(container, "preview-encode-helper")?.textContent ?? "",
		).toMatch(/next stream/i);
	});
});

describe("the active reading — realized, never requested", () => {
	it("draws no active line while nothing is realized (a request is not a reading)", async () => {
		currentConfig = { previewEncode: "hardware" } as ConfigMessage;
		const container = await renderOpen();
		expect(testid(container, "preview-encode-switch")).not.toBeNull();
		expect(testid(container, "preview-encode-active")).toBeNull();
		expect(container.textContent ?? "").not.toMatch(/not encoding/i);
	});

	it("names the hardware element a delivered session realized", async () => {
		currentStatus = {
			preview_encoder_realized: {
				selected_element: "mpph264enc",
				realized_element: "mpph264enc",
				mode: "hardware",
			},
		};
		const container = await renderOpen();
		const active = testid(container, "preview-encode-active");
		expect(active?.getAttribute("data-mode")).toBe("hardware");
		expect(active?.textContent ?? "").toContain("mpph264enc");
	});

	it("names the SOFTWARE element a fallen-back session actually built", async () => {
		currentConfig = { previewEncode: "hardware" } as ConfigMessage;
		currentStatus = {
			preview_encoder_realized: {
				selected_element: "mpph264enc",
				realized_element: "x264enc",
				mode: "software",
				fallback_reason: { code: "factory-missing" },
			},
		};
		const container = await renderOpen();
		const active = testid(container, "preview-encode-active");
		expect(active?.getAttribute("data-mode")).toBe("software");
		expect(active?.textContent ?? "").toContain("x264enc");
	});
});

describe("the fallback band — honest about WHY", () => {
	beforeEach(() => {
		currentConfig = { previewEncode: "hardware" } as ConfigMessage;
	});

	it("is absent when hardware was asked for and delivered", async () => {
		currentStatus = {
			preview_encoder_realized: {
				selected_element: "mpph264enc",
				realized_element: "mpph264enc",
				mode: "hardware",
			},
		};
		const container = await renderOpen();
		expect(
			container.querySelectorAll('[data-testid="preview-encode-fallback"]'),
		).toHaveLength(0);
	});

	it("renders the factory-missing code with its own message", async () => {
		currentStatus = {
			preview_encoder_realized: {
				selected_element: "mpph264enc",
				realized_element: "x264enc",
				mode: "software",
				fallback_reason: { code: "factory-missing" },
			},
		};
		const container = await renderOpen();
		const band = testid(container, "preview-encode-fallback");
		expect(band?.getAttribute("data-code")).toBe("factory-missing");
		expect(
			testid(container, "preview-encode-fallback-message")?.textContent ?? "",
		).toMatch(/isn't installed/i);
		// factory-missing names no property; there must be no empty slot for one.
		expect(
			container.querySelectorAll(
				'[data-testid="preview-encode-fallback-property"]',
			),
		).toHaveLength(0);
	});

	it("renders the property-failure code AND the exact refused property", async () => {
		currentStatus = {
			preview_encoder_realized: {
				selected_element: "mpph264enc",
				realized_element: "x264enc",
				mode: "software",
				fallback_reason: { code: "property-failure", property: "bps" },
			},
		};
		const container = await renderOpen();
		const band = testid(container, "preview-encode-fallback");
		expect(band?.getAttribute("data-code")).toBe("property-failure");
		expect(
			testid(container, "preview-encode-fallback-message")?.textContent ?? "",
		).toMatch(/rejected a setting/i);
		expect(
			testid(container, "preview-encode-fallback-property")?.textContent,
		).toBe("bps");
	});

	it("is gone once the stop edge retracts the realized field with an explicit null", async () => {
		// `subscriptions.svelte.ts` nulls `preview_encoder_realized` on the
		// true→false streaming edge precisely so a stale fallback cannot outlive
		// the session it described. An omitted field would be PRESERVED by the
		// status merge, which is why the retraction is a null and not a delete.
		currentStatus = { preview_encoder_realized: null };
		const container = await renderOpen();
		expect(
			container.querySelectorAll('[data-testid="preview-encode-fallback"]'),
		).toHaveLength(0);
		expect(testid(container, "preview-encode-active")).toBeNull();
	});
});

describe("the settings trigger", () => {
	it("is a named button that stays closed until pressed", () => {
		const { container } = render(PreviewEncodeControl);
		const trigger = testid(container, "preview-settings");
		expect(trigger?.getAttribute("aria-label")).toBe("Preview settings");
		expect(testid(document.body, "preview-encode-control")).toBeNull();
	});

	it("opens a named dialog panel", async () => {
		const body = await renderOpen();
		const panel = body.querySelector<HTMLElement>('[role="dialog"]');
		expect(panel?.getAttribute("aria-label")).toBe("Preview settings");
		expect(panel?.contains(testid(body, "preview-encode-switch"))).toBe(true);
	});

	it("is absent with the control on a board without the capability", () => {
		currentCaps = BASE_CAPS;
		const { container } = render(PreviewEncodeControl);
		expect(testid(container, "preview-settings")).toBeNull();
	});

	it("carries a warning dot and says why while the preview fell back", () => {
		currentStatus = {
			preview_encoder_realized: {
				selected_element: "mpph264enc",
				realized_element: "x264enc",
				mode: "software",
				fallback_reason: { code: "factory-missing" },
			},
		};
		const { container } = render(PreviewEncodeControl);
		const trigger = testid(container, "preview-settings");
		expect(trigger?.getAttribute("data-fallback")).toBe("true");
		expect(testid(container, "preview-settings-attention")).not.toBeNull();
		expect(trigger?.getAttribute("aria-label")).toMatch(
			/fell back to software/i,
		);
	});

	it("has no dot while hardware was delivered", () => {
		currentStatus = {
			preview_encoder_realized: {
				selected_element: "mpph264enc",
				realized_element: "mpph264enc",
				mode: "hardware",
			},
		};
		const { container } = render(PreviewEncodeControl);
		expect(
			testid(container, "preview-settings")?.getAttribute("data-fallback"),
		).toBe("false");
		expect(testid(container, "preview-settings-attention")).toBeNull();
	});
});

describe("a write in flight survives closing the popover", () => {
	it("keeps the reopened switch disabled until the reply, so no second write is sent", async () => {
		let settle: (value: unknown) => void = () => undefined;
		setConfig.mockImplementation(
			() =>
				new Promise((resolve) => {
					settle = resolve;
				}),
		);
		const body = await renderOpen();
		testid(body, "preview-encode-switch")?.click();
		await tick();
		expect(setConfig).toHaveBeenCalledTimes(1);

		// Close (Escape) and reopen while the write is still pending. The popover
		// must really close, unmounting the switch and its own pending lock.
		const pending = testid(body, "preview-encode-switch");
		document.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
		);
		await tick();
		await tick();
		const trigger = testid(body, "preview-settings");
		expect(trigger?.getAttribute("aria-expanded")).toBe("false");
		await waitFor(() =>
			expect(testid(body, "preview-encode-switch")).toBeNull(),
		);
		trigger?.click();
		await tick();
		await tick();
		expect(testid(body, "preview-encode-switch")).not.toBe(pending);
		const reopened = testid(body, "preview-encode-switch");
		expect(
			reopened?.hasAttribute("disabled") ||
				reopened?.getAttribute("data-disabled") !== null,
		).toBe(true);
		reopened?.click();
		await tick();
		expect(setConfig).toHaveBeenCalledTimes(1);

		settle({ success: true, applied: { previewEncode: "hardware" } });
		await tick();
		await tick();
		expect(
			testid(body, "preview-encode-switch")?.hasAttribute("disabled"),
		).toBe(false);
	});
});
