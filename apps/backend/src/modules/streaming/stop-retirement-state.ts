/** Both protocols reduce to the same evidence. Browser traffic supplies none. */
export const retirementStep = {
	waiting: {
		disconnect: "reattach",
		matching: "sweep",
	},
	swept: {
		disconnect: "reattach",
		matching: "release",
	},
	fenced: {
		disconnect: "fence",
	},
} as const;

export const RETIREMENT_OBSERVER_LIMIT_MS = 90_000;

export function retirementState(facts: {
	replacement?: boolean;
	swept?: boolean;
}) {
	return facts.replacement ? "fenced" : facts.swept ? "swept" : "waiting";
}

export function unconfirmedRetirement(reason: string): boolean {
	return (
		reason === "authority_lost" ||
		reason === "retirement_unconfirmed" ||
		reason === "release_unproven"
	);
}
