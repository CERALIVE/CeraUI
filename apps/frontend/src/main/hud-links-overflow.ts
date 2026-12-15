export type LinksLayout = {
	/** The links area: the badges' row plus the count after it. */
	area: { width: number; height: number };
	/** Each badge's own width, in order. */
	badges: readonly number[];
	/** The gap between two badges. */
	gap: number;
	/** The count's width, sized for the widest count it can show. */
	countWidth: number;
	/** The gap between the last shown badge and the count. */
	countGap: number;
};

/**
 * Float error only. The badges wrap onto the hidden row as soon as they exceed
 * the row by one layout unit (1/64 px), so a wider tolerance would count a
 * badge as shown that the row has already wrapped away.
 */
const TOL = 0.01;

/**
 * How many link badges the strip shows, from the first. Every badge shows when
 * all of them fit the links area; otherwise the count takes its room first and
 * the badges fill what is left, whole or not at all. The decision uses the
 * area and the badges' own widths, never where the badges ended up, so it does
 * not depend on whether the count showed last time: widening the strip gives
 * the count's room back to the badges. An area that is not laid out (height 0)
 * shows every badge.
 */
export function visibleLinkCount({
	area,
	badges,
	gap,
	countWidth,
	countGap,
}: LinksLayout): number {
	if (area.height <= 0) return badges.length;
	let end = 0;
	const ends = badges.map((w, i) => (end += w + (i > 0 ? gap : 0)));
	if (badges.length === 0 || (ends.at(-1) ?? 0) <= area.width + TOL)
		return badges.length;
	const room = area.width - countGap - countWidth;
	const fit = ends.findIndex((e) => e > room + TOL);
	return fit === -1 ? badges.length : fit;
}
