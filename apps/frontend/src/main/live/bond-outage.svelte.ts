import { untrack } from "svelte";

import { STALE_THRESHOLD_MS } from "$lib/stores/hud/constants";

export function trackBondOutage(
	isStreaming: () => boolean,
	isStarting: () => boolean,
	activeLinks: () => number | undefined,
): () => boolean {
	const streaming = $derived(isStreaming());
	let registrationGrace = $state(false);

	$effect.pre(() => {
		if (!streaming) {
			registrationGrace = isStarting();
			return;
		}
		// Attaching to an already-live stream (including reload) is not a Start.
		if (!untrack(() => registrationGrace || isStarting())) return;
		registrationGrace = true;
		const timer = setTimeout(() => {
			registrationGrace = false;
		}, STALE_THRESHOLD_MS);
		return () => clearTimeout(timer);
	});

	$effect.pre(() => {
		if (streaming && (activeLinks() ?? 0) > 0) registrationGrace = false;
	});

	return () => streaming && !registrationGrace && activeLinks() === 0;
}
