import { describe, expect, it } from "vitest";
import { type LinksLayout, visibleLinkCount } from "./hud-links-overflow";

const layout = (
	width: number,
	badges: number[],
	over: Partial<LinksLayout> = {},
): LinksLayout => ({
	area: { width, height: 16 },
	badges,
	gap: 10,
	countWidth: 14,
	countGap: 6,
	...over,
});
const six = [30, 30, 30, 30, 30, 30];

describe("visibleLinkCount", () => {
	it("shows every badge when all of them fit, with no room kept for the count", () => {
		// 6 × 30 + 5 × 10 = 230: exactly the area.
		expect(visibleLinkCount(layout(230, six))).toBe(6);
	});

	it("keeps the count's room before placing badges when they do not all fit", () => {
		// 229 - 6 - 14 = 209 leaves five badges (190), not six.
		expect(visibleLinkCount(layout(229, six))).toBe(5);
		// 120 - 20 = 100: three badges end at 110, two at 70.
		expect(visibleLinkCount(layout(120, six))).toBe(2);
	});

	it("gives the count's room back once every badge fits again", () => {
		const narrow = visibleLinkCount(layout(200, six));
		expect(narrow).toBe(4);
		expect(visibleLinkCount(layout(230, six))).toBe(6);
	});

	it("follows the badges' own widths, not only the area", () => {
		expect(visibleLinkCount(layout(160, six))).toBe(3);
		expect(visibleLinkCount(layout(160, [50, 50, 50, 50, 50, 50]))).toBe(2);
	});

	it("shows no badge when the first one is wider than the room beside the count", () => {
		expect(visibleLinkCount(layout(48, [60, 30, 30, 30, 30, 30]))).toBe(0);
		expect(visibleLinkCount(layout(20, six))).toBe(0);
	});

	it("tolerates float error but not a fraction of a pixel", () => {
		expect(visibleLinkCount(layout(0.3, [0.1, 0.2], { gap: 0 }))).toBe(2);
		// One layout unit (1/64 px) short wraps the last badge away.
		expect(visibleLinkCount(layout(230 - 1 / 64, six))).toBe(5);
	});

	it("shows every badge before the area is laid out", () => {
		expect(
			visibleLinkCount(layout(0, six, { area: { width: 0, height: 0 } })),
		).toBe(6);
	});

	it("has nothing to hide without badges", () => {
		expect(visibleLinkCount(layout(10, []))).toBe(0);
	});
});
