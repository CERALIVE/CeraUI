// @vitest-environment jsdom
import { render } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";
import UpdateRefusalBand from "./UpdateRefusalBand.svelte";

// The component harness preloads everything. Cold Live has not opened System
// Logs, so timeline lookups still echo the key as the registry does on a miss.
vi.mock("@ceraui/i18n/svelte", async (original) => {
	const i18n = await original<typeof import("@ceraui/i18n/svelte")>();
	return {
		...i18n,
		m: new Proxy(i18n.m, {
			get(target, key) {
				return typeof key === "string" && key.startsWith("timeline.")
					? () => key
					: Reflect.get(target, key);
			},
		}),
	};
});

it("keeps the past update progress without presenting its estimate as current", () => {
	const { getByText, queryByTestId } = render(UpdateRefusalBand, {
		refusal: {
			source: "refusal",
			phase: "committing",
			percent: 42,
			etaMinutes: 2,
		},
	});

	expect(getByText("An update was being installed.")).toBeDefined();
	expect(getByText("42%")).toBeDefined();
	expect(queryByTestId("update-refusal-eta")).toBeNull();
});
