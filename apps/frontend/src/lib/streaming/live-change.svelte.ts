import { untrack } from "svelte";

import { LIVE_APPLY_TIMEOUT_MS } from "$lib/rpc/rpc-timeouts";
import { getStreamSessionEpoch } from "$lib/rpc/session-epoch.svelte";
import { getStatus } from "$lib/rpc/subscriptions.svelte";
import type { MatchAction } from "$lib/streaming/capture-failover";

interface LiveChange {
	/** The Match offer at the press, so its button can stay where it is. */
	readonly match: MatchAction | undefined;
	/** The camera whose Switch swapped a waiting layout then, kept for the same reason. */
	readonly swapInput: string | undefined;
	/** The sources that had Switch then, so that none gets or loses it meanwhile. */
	readonly layoutSwitch: Readonly<Record<string, boolean>> | null | undefined;
}

let running = $state.raw<LiveChange>();

/** The Match or Encoder Apply this browser has sent and not reported yet. */
export function getLiveChange(): LiveChange | undefined {
	return running;
}

/**
 * Hold further live changes in this browser until this one is over: the device
 * does one at a time and refuses the rest. Pass its result to the returned
 * function, once. It is shown when the device names the program again, which a
 * change can withdraw, or right away with `now`. A new stream or link, a Stop
 * and the time limit end the hold; a late result still runs and judges itself.
 *
 * It lives outside the page, because navigation unmounts Live.
 */
export function beginLiveChange(
	match: MatchAction | undefined,
	swapInput: string | undefined,
	layoutSwitch: LiveChange["layoutSwitch"],
): (report: () => void, now: boolean) => void {
	const session = getStreamSessionEpoch();
	const program = getStatus()?.program_session;
	const change: LiveChange = {
		match: match && { ...match, held: true },
		swapInput,
		layoutSwitch,
	};
	let result: { report: () => void; now: boolean } | undefined;
	let expired = false;
	running = change;

	function settle(): void {
		const named = getStatus()?.program_session;
		const over =
			expired ||
			session !== getStreamSessionEpoch() ||
			(program && named && program !== named);
		// An engine that named no program before will not name one now.
		if (!over && (!result || (program && named === null && !result.now)))
			return;
		if (untrack(getLiveChange) === change) running = undefined;
		if (!result) return;
		stop();
		clearTimeout(timer);
		untrack(result.report);
	}
	const stop = $effect.root(() => {
		$effect(settle);
	});
	const timer = setTimeout(() => {
		expired = true;
		settle();
	}, LIVE_APPLY_TIMEOUT_MS);
	return (report, now) => {
		result = { report, now };
		settle();
	};
}
