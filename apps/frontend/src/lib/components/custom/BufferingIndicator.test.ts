// @vitest-environment jsdom
import { render } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";

import type { BufferingState } from "$lib/stores/buffering.svelte";
import BufferingIndicator from "./BufferingIndicator.svelte";

function indicator(container: HTMLElement): HTMLElement | null {
	return container.querySelector('[data-testid="buffering-indicator"]');
}

describe("BufferingIndicator (Task 34)", () => {
	it("renders nothing when the capability is absent (state null)", () => {
		const { container } = render(BufferingIndicator, {
			props: { state: null },
		});
		expect(indicator(container)).toBeNull();
	});

	it("renders the calm indicator with spooled bytes when buffering is active", () => {
		const state: BufferingState = {
			active: true,
			spooledBytes: 1024 * 1024 * 12,
			dataHeadroomBytes: null,
			diskWarning: false,
		};
		const { container } = render(BufferingIndicator, { props: { state } });
		const el = indicator(container);
		expect(el).not.toBeNull();
		expect(el?.getAttribute("role")).toBe("status");
		expect(
			container.querySelector('[data-testid="buffering-spooled"]')?.textContent,
		).toContain("12");
	});

	it("gives up its words below lg and its amount below 360 px, not its name", () => {
		const state: BufferingState = {
			active: true,
			spooledBytes: 1024 * 1024 * 12,
			dataHeadroomBytes: null,
			diskWarning: false,
		};
		const { container } = render(BufferingIndicator, { props: { state } });
		const el = indicator(container);
		const [word, detail, amount] = [...(el?.querySelectorAll("span") ?? [])];
		expect([...(word?.classList ?? [])]).toEqual(
			expect.arrayContaining(["sr-only", "lg:not-sr-only"]),
		);
		expect([...(detail?.classList ?? [])]).toEqual(
			expect.arrayContaining(["hidden", "lg:inline"]),
		);
		expect([...(amount?.classList ?? [])]).toEqual(
			expect.arrayContaining(["hidden", "min-[360px]:inline"]),
		);
		expect(el?.getAttribute("aria-label")).toContain("Buffering");
		expect(el?.getAttribute("aria-label")).toContain("12");
	});

	it("gives the Status sheet the active buffering label and amount without a second live region", () => {
		const state: BufferingState = {
			active: true,
			spooledBytes: 1024 * 1024 * 12,
			dataHeadroomBytes: null,
			diskWarning: false,
		};
		const { getByTestId, getByRole } = render(BufferingIndicator, {
			props: { state, detailed: true },
		});
		expect(getByTestId("buffering-detail").textContent).toContain("Buffering");
		expect(getByTestId("buffering-spooled").textContent).toBe("12 MB");
		expect(getByRole("status").getAttribute("aria-live")).toBe("off");
	});

	it("renders nothing on recovery (active false)", () => {
		const state: BufferingState = {
			active: false,
			spooledBytes: null,
			dataHeadroomBytes: null,
			diskWarning: false,
		};
		const { container } = render(BufferingIndicator, { props: { state } });
		expect(indicator(container)).toBeNull();
	});
});
