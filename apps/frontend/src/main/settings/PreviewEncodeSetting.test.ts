// @vitest-environment jsdom
/**
 * The capability-gated hardware-preview switch in Settings → Streaming.
 *
 *  1. The row is ABSENT from the DOM unless the board explicitly published
 *     `preview_hw_capability === true`. Not disabled, not greyed: absent. A
 *     greyed switch invites an operator to hunt for the thing that would enable
 *     it; on a board with no hardware preview encoder there is nothing to hunt.
 *  2. The switch is OFF until the persisted config says otherwise, and flipping
 *     it dispatches exactly `streaming.setConfig({ previewEncode })`.
 *  3. A refused write leaves the switch where it was and says so.
 *
 * `osCommand` runs unmocked.
 */
import type { CapabilitiesMessage, ConfigMessage } from "@ceraui/rpc/schemas";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { destroyAsyncOperations } from "$lib/rpc/async-operation.svelte";
import { RPC_CALL_TIMEOUT_MS } from "$lib/rpc/rpc-timeouts";

let currentCaps: CapabilitiesMessage | undefined;
let currentConfig: ConfigMessage | undefined;

vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getCapabilities: () => currentCaps,
	getConfig: () => currentConfig,
}));

const setConfig = vi.hoisted(() => vi.fn());
vi.mock("$lib/rpc/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/rpc/client")>()),
	rpc: { streaming: { setConfig } },
}));

const toastError = vi.hoisted(() => vi.fn());
vi.mock("svelte-sonner", () => ({
	toast: { error: toastError, success: vi.fn() },
}));

import PreviewEncodeSetting from "./PreviewEncodeSetting.svelte";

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

function toggleOf(container: HTMLElement): HTMLButtonElement {
	const found = container.querySelector<HTMLButtonElement>(
		'[data-testid="preview-encode-switch"]',
	);
	if (!found) throw new Error("the preview encoder switch did not render");
	return found;
}

beforeEach(() => {
	currentCaps = CAPABLE;
	currentConfig = undefined;
	toastError.mockClear();
	setConfig.mockReset();
	setConfig.mockResolvedValue({
		success: true,
		applied: { previewEncode: "hardware" },
	});
});

afterEach(() => {
	cleanup();
	destroyAsyncOperations();
	vi.useRealTimers();
});

describe("visibility: capability is the only gate", () => {
	it("renders the row when the board publishes the capability", () => {
		const { container } = render(PreviewEncodeSetting);
		expect(toggleOf(container)).not.toBeNull();
	});

	it.each([
		[
			"an explicit false",
			{ enabled: true, bound: true, preview_hw_capability: false },
		],
		["an absent capability field", { enabled: true, bound: true }],
		["an absent preview block", undefined],
	] as const)("renders NOTHING for %s", (_label, preview) => {
		currentCaps = { ...BASE_CAPS, ...(preview ? { preview } : {}) };
		const { container } = render(PreviewEncodeSetting);
		expect(container.querySelectorAll("[data-testid]")).toHaveLength(0);
	});

	it("renders NOTHING before any capabilities frame has arrived", () => {
		currentCaps = undefined;
		const { container } = render(PreviewEncodeSetting);
		expect(container.querySelectorAll("[data-testid]")).toHaveLength(0);
	});
});

describe("the persisted request", () => {
	it("is OFF by default and ON once the config says hardware", () => {
		const first = render(PreviewEncodeSetting);
		expect(toggleOf(first.container).getAttribute("aria-checked")).toBe(
			"false",
		);
		first.unmount();
		currentConfig = { previewEncode: "hardware" } as ConfigMessage;
		const { container } = render(PreviewEncodeSetting);
		expect(toggleOf(container).getAttribute("aria-checked")).toBe("true");
	});

	it.each([
		["on", undefined, "hardware"],
		["off", "hardware", "software"],
	] as const)(
		"switching it %s writes exactly that request",
		async (_label, saved, next) => {
			currentConfig = (saved ? { previewEncode: saved } : {}) as ConfigMessage;
			setConfig.mockResolvedValue({
				success: true,
				applied: { previewEncode: next },
			});
			const { container } = render(PreviewEncodeSetting);
			await fireEvent.click(toggleOf(container));
			expect(setConfig).toHaveBeenCalledTimes(1);
			expect(setConfig).toHaveBeenCalledWith({ previewEncode: next });
			await waitFor(() => expect(toggleOf(container).disabled).toBe(false));
			expect(toastError).not.toHaveBeenCalled();
		},
	);

	it("states that the choice applies to the NEXT stream", () => {
		const { container } = render(PreviewEncodeSetting);
		expect(
			container.querySelector('[data-testid="preview-encode-helper"]')
				?.textContent ?? "",
		).toMatch(/next stream/i);
	});
});

describe("a write the device did not take", () => {
	it.each([
		["refused", () => Promise.resolve({ success: false })],
		[
			"answered with another value",
			() =>
				Promise.resolve({
					success: true,
					applied: { previewEncode: "software" },
				}),
		],
		["thrown", () => Promise.reject(new Error("boom"))],
	])(
		"%s: stays off, says so once, and can be retried",
		async (_label, reply) => {
			setConfig.mockImplementation(reply);
			const { container } = render(PreviewEncodeSetting);
			await fireEvent.click(toggleOf(container));
			await waitFor(() =>
				expect(toastError.mock.calls).toEqual([["Failed to save"]]),
			);
			expect(toggleOf(container).getAttribute("aria-checked")).toBe("false");
			await waitFor(() => expect(toggleOf(container).disabled).toBe(false));
			await fireEvent.click(toggleOf(container));
			expect(setConfig).toHaveBeenCalledTimes(2);
		},
	);
});

describe("a write in flight survives leaving Settings", () => {
	it("keeps the remounted switch disabled until the reply, so no second write is sent", async () => {
		let settle: (value: unknown) => void = () => undefined;
		setConfig.mockImplementation(
			() =>
				new Promise((resolve) => {
					settle = resolve;
				}),
		);
		const first = render(PreviewEncodeSetting);
		await fireEvent.click(toggleOf(first.container));
		expect(setConfig).toHaveBeenCalledTimes(1);
		first.unmount();

		const { container } = render(PreviewEncodeSetting);
		expect(toggleOf(container).disabled).toBe(true);
		await fireEvent.click(toggleOf(container));
		expect(setConfig).toHaveBeenCalledTimes(1);

		settle({ success: true, applied: { previewEncode: "hardware" } });
		await waitFor(() => expect(toggleOf(container).disabled).toBe(false));
	});

	it("stays locked past the operation store's default deadline, until the call itself ends", async () => {
		vi.useFakeTimers();
		let settle: (value: unknown) => void = () => undefined;
		setConfig.mockImplementation(
			() =>
				new Promise((resolve) => {
					settle = resolve;
				}),
		);
		const first = render(PreviewEncodeSetting);
		await fireEvent.click(toggleOf(first.container));
		first.unmount();

		// The client gives up on a call after RPC_CALL_TIMEOUT_MS, not before.
		await vi.advanceTimersByTimeAsync(RPC_CALL_TIMEOUT_MS - 1_000);
		const { container } = render(PreviewEncodeSetting);
		expect(toggleOf(container).disabled).toBe(true);
		await fireEvent.click(toggleOf(container));
		expect(setConfig).toHaveBeenCalledTimes(1);

		settle({ success: true, applied: { previewEncode: "hardware" } });
		await vi.advanceTimersByTimeAsync(0);
		expect(toggleOf(container).disabled).toBe(false);
		expect(toastError).not.toHaveBeenCalled();
	});
});
