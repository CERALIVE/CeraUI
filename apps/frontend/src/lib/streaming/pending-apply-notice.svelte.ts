import { untrack } from "svelte";

import { getStreamSessionEpoch } from "$lib/rpc/session-epoch.svelte";
import { getStatus } from "$lib/rpc/subscriptions.svelte";

let newestApply = 0;

/**
 * Become this tab's newest live Apply. The returned check says whether a newer
 * one took over: two can be on the wire before a status blocks the second, and an
 * older answer, held or late, would contradict the newer one.
 */
export function claimLiveApply(): () => boolean {
	newestApply += 1;
	const claim = newestApply;
	return () => claim !== newestApply;
}

/**
 * A live change can withdraw the program binding without ending the stream. Run
 * `show` once when a program is named again or this stream ends; the caller
 * checks whose program it is. Its own root, because navigation unmounts Live and
 * an effect of that page would take the only word of a refusal with it.
 */
export function showWhenProgramReturns(show: () => void): void {
	const session = getStreamSessionEpoch();
	const stop = $effect.root(() => {
		$effect(() => {
			if (
				session === getStreamSessionEpoch() &&
				getStatus()?.program_session === null
			)
				return;
			stop();
			untrack(show);
		});
	});
}
