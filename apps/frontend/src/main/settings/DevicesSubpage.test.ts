// @vitest-environment jsdom
import { fireEvent, render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

const navigateToDestination = vi.hoisted(() => vi.fn());
vi.mock("$lib/stores/navigation-lazy", () => ({ navigateToDestination }));
vi.mock("$lib/rpc/subscriptions.svelte", () => ({
	getStatus: () => undefined,
}));

import DevicesSubpage from "./DevicesSubpage.svelte";

beforeEach(() => {
	navigateToDestination.mockReset();
});

describe("Settings › Devices, Back", () => {
	it("returns to the Settings index when opened from Settings", async () => {
		const onClose = vi.fn();
		const view = render(DevicesSubpage, {
			props: { origin: "settings", onClose },
		});
		await vi.waitFor(() =>
			expect(document.activeElement).toBe(view.getByTestId("devices-title")),
		);
		const back = view.getByTestId("devices-back");
		expect(back.textContent?.trim()).toBe("Settings");
		await fireEvent.click(back);
		expect(onClose).toHaveBeenCalledOnce();
		expect(navigateToDestination).not.toHaveBeenCalled();
	});

	it("returns to Network when opened from there", async () => {
		const onClose = vi.fn();
		const view = render(DevicesSubpage, {
			props: { origin: "network", onClose },
		});
		const back = view.getByTestId("devices-back");
		expect(back.textContent?.trim()).toBe("Network");
		await fireEvent.click(back);
		await vi.waitFor(() =>
			expect(navigateToDestination).toHaveBeenCalledExactlyOnceWith("network"),
		);
		// Leaving Settings: the Settings row must not take focus first.
		expect(onClose).toHaveBeenCalledExactlyOnceWith(false);
	});
});
