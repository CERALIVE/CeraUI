import { LIVE_PROGRAM_OUTPUT_FEATURE } from "@ceraui/rpc/schemas";
import { untrack } from "svelte";

import { LIVE_APPLY_TIMEOUT_MS } from "$lib/rpc/rpc-timeouts";
import { getStreamSessionEpoch } from "$lib/rpc/session-epoch.svelte";
import { statusFieldIsCurrent } from "$lib/rpc/status-field-order";
import {
	getCapabilities,
	getSources,
	getStatus,
} from "$lib/rpc/subscriptions.svelte";
import {
	type MatchAction,
	settledCapture,
} from "$lib/streaming/capture-failover";
import { liveProgramOutput } from "$lib/streaming/liveProgramOutput";

/**
 * Follow a live action until its proof. `step` sees every report from the
 * device, and answers how to finish once it is over. A new stream or link, a
 * Stop and the time limit end it. This lives outside the page, because
 * navigation unmounts Live. The returned function runs `step` at once.
 */
function follow(
	step: (ended: boolean) => (() => void) | undefined,
): () => void {
	const session = getStreamSessionEpoch();
	const program = getStatus()?.program_session;
	let expired = false;

	function check(): void {
		const named = getStatus()?.program_session;
		const finish = step(
			expired ||
				session !== getStreamSessionEpoch() ||
				Boolean(program && named && program !== named),
		);
		if (!finish) return;
		stop();
		clearTimeout(timer);
		untrack(finish);
	}
	const stop = $effect.root(() => {
		$effect(check);
	});
	const timer = setTimeout(() => {
		expired = true;
		check();
	}, LIVE_APPLY_TIMEOUT_MS);
	return check;
}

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
 * change can withdraw, or right away with `now`. What ends it early ends the
 * hold; a late result still runs and judges itself.
 */
export function beginLiveChange(
	match: MatchAction | undefined,
	swapInput: string | undefined,
	layoutSwitch: LiveChange["layoutSwitch"],
): (report: () => void, now: boolean) => void {
	const program = getStatus()?.program_session;
	const change: LiveChange = {
		match: match && { ...match, held: true },
		swapInput,
		layoutSwitch,
	};
	let result: { report: () => void; now: boolean } | undefined;
	running = change;

	const settle = follow((ended) => {
		// An engine that named no program before will not name one now.
		const withheld = program && getStatus()?.program_session === null;
		if (!ended && (!result || (withheld && !result.now))) return;
		if (untrack(getLiveChange) === change) running = undefined;
		return result?.report;
	});
	return (report, now) => {
		result = { report, now };
		settle();
	};
}

let cut = $state.raw<object>();

/** This browser's Switch was answered, but no report shows yet what is on air since. */
export function isCutUnconfirmed(): boolean {
	return cut !== undefined;
}

/**
 * Wait for the device to show what is on air after a Switch from `previous` to
 * `target`. Call it with the answer: the device withdraws the old picture with
 * every cut, so what it reports after that is newer than the cut, whoever made
 * the last one. A report that it never withdrew can be an old one.
 */
export function awaitCut(target: string, previous: string | undefined): void {
	const answered = {};
	const retained = getStatus()?.active_encode;
	let withdrawn = false;
	cut = answered;

	follow((ended) => {
		withdrawn ||= !getStatus()?.active_encode;
		if (!ended && cut === answered && !isShown()) return;
		return () => {
			if (cut === answered) cut = undefined;
		};
	});

	function isShown(): boolean {
		const encode = provenEncode();
		const active = encode?.active_input;
		if (!active || encode === retained) return false;
		if (withdrawn || active === target || (previous && active !== previous))
			return true;
		// The old camera again, because the new one is lost.
		const { state, live_inputs, degraded_inputs } = encode.capture ?? {};
		return (
			state === "degraded" &&
			!live_inputs?.includes(target) &&
			degraded_inputs?.some((leg) => leg.input_id === target) === true
		);
	}
}

/** The running encode, once its camera report agrees with the camera it names. */
function provenEncode() {
	const status = getStatus(true);
	const encode = status?.active_encode;
	if (!encode || !statusFieldIsCurrent("active_encode")) return undefined;
	const caps = getCapabilities(true);
	const proven = caps?.features?.includes(LIVE_PROGRAM_OUTPUT_FEATURE)
		? status.program_session &&
			liveProgramOutput(caps, encode, getSources(true)?.sources)
		: settledCapture(encode);
	return proven ? encode : undefined;
}
