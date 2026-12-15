import type {
	SetWifiAdapterModeOutput,
	WifiAdapterMode,
	WifiAdapterModeResult,
} from "@ceraui/rpc/schemas";
import {
	classifyWifiMutation,
	wifiFailureReason,
} from "$lib/helpers/wifi-mode-outcome";
import {
	beginOperation,
	clearOperation,
	failOperation,
	getOperationPhase,
	getOperationTarget,
	revealOperationFailure,
	wifiAdmissionFor,
} from "./async-operation.svelte";
import { wifiModeRpc } from "./wifi-adapter-modes.svelte";

type Observation = {
	generation: number;
	mode?: WifiAdapterMode;
	terminal?: WifiAdapterModeResult;
};

type Attempt = {
	mode: WifiAdapterMode;
	current?: Observation;
	owner?: Observation;
	provisional: readonly Observation[];
	outcome?:
		| "private"
		| "keep"
		| "wait"
		| "fail"
		| "clear"
		| "timeout"
		| "error";
	awaiting?: SetWifiAdapterModeOutput;
};

function matches(
	frame: WifiAdapterModeResult | undefined,
	reply: Pick<SetWifiAdapterModeOutput, "error" | "reason">,
) {
	return (
		frame?.error !== undefined &&
		frame.error === reply.error &&
		frame.reason === reply.reason
	);
}

// UI lifetime and visibility changes are not radio events. A missing echo
// leaves a terminal unbound until a reply can identify it.
function reduceAttempt(
	state: Attempt,
	event: WifiAdapterModeResult | SetWifiAdapterModeOutput | "timeout" | "error",
): Attempt {
	const { current, owner, provisional } = state;
	const pending = current && !current.terminal;
	if (state.outcome) {
		// A mismatched success cannot close an open start. Without a start,
		// the next observation either proves publication or supersedes it.
		if (!state.awaiting || typeof event === "string" || !("device" in event))
			return state;
		if (pending && !event.pending && event.mode && event.mode !== state.mode)
			return state;
		return {
			...state,
			awaiting: undefined,
			outcome: matches(event, state.awaiting) ? "keep" : "private",
		};
	}
	if (typeof event === "string") return { ...state, outcome: event };
	if ("device" in event) {
		if (!event.pending && !event.success && !event.error) return state;
		const closes = pending && !event.pending;
		if (closes && current.mode && event.mode && current.mode !== event.mode)
			return state;
		const next: Observation = {
			generation: closes ? current.generation : (current?.generation ?? 0) + 1,
			mode: closes ? (current.mode ?? event.mode) : event.mode,
			terminal: event.pending ? undefined : event,
		};
		const mine = owner
			? owner.generation === next.generation
			: next.mode === state.mode;
		return {
			...state,
			current: next,
			owner: mine ? next : owner,
			provisional:
				!owner &&
				!next.mode &&
				event.error &&
				!provisional.some((p) => matches(p.terminal, event))
					? [...provisional, next]
					: provisional,
		};
	}

	const candidate =
		owner ??
		provisional.find(({ terminal }) =>
			event.accepted
				? terminal?.error === "activation-failed" ||
					terminal?.error === "not-confirmed"
				: matches(terminal, event),
		);
	// These can be rejected before admission or published by delegated Start/Stop.
	const requiresStart =
		event.error === "DEVICE_BUSY" ||
		event.error === "no-device" ||
		event.error === "unsupported" ||
		event.error === "radio-unverified" ||
		(event.error === "activation-failed" &&
			event.reason === "hybrid-channel-not-permitted");
	const dual = requiresStart || event.error === "radio-changed";
	if (dual && !matches((requiresStart ? owner : candidate)?.terminal, event)) {
		const canPublish = pending ? owner === current : !owner && !requiresStart;
		return {
			...state,
			outcome: "private",
			awaiting: canPublish ? event : undefined,
		};
	}
	if (
		!event.success &&
		!dual &&
		event.error !== "deactivation-failed" &&
		event.error !== "activation-failed" &&
		event.error !== "not-confirmed"
	)
		return { ...state, outcome: "private" };

	const newer =
		candidate && current && current.generation > candidate.generation;
	if (newer || (pending && current.mode !== state.mode))
		return { ...state, outcome: "keep" };
	if (!event.success) return { ...state, outcome: "fail" };
	if (!event.accepted) return { ...state, outcome: "clear" };
	return { ...state, outcome: candidate?.terminal ? "keep" : "wait" };
}

// Only this adapter touches the registry. The reducer never reads the radio
// phase, the current picker, or a clock to decide which generation owns a reply.
export class WifiModeAttempt {
	private state: Attempt;

	constructor(
		readonly device: string,
		readonly radio: string,
		readonly mode: WifiAdapterMode,
		readonly from: WifiAdapterMode,
	) {
		this.state = { mode, provisional: [] };
	}

	invoke = (incarnation?: string) =>
		wifiModeRpc.setAdapterMode({
			device: this.device,
			mode: this.mode,
			...(incarnation !== undefined ? { incarnation } : {}),
		});

	// The registry owns the deadline and rejected promises, even after dismissal.
	get terminal() {
		return this.state.current?.terminal;
	}

	get admitted() {
		return this.settledBy === "reply" && this.state.outcome !== "private";
	}

	get settledBy() {
		if (this.state.outcome) return "reply";
		const phase = getOperationPhase(wifiAdmissionFor(this.radio));
		if (phase === "timed_out" || phase === "failed")
			return reduceAttempt(this.state, phase === "failed" ? "error" : "timeout")
				.outcome;
		return undefined;
	}

	observe(frame: WifiAdapterModeResult) {
		const before = this.state;
		if (!before.awaiting && this.settledBy) return frame.mode;
		this.state = reduceAttempt(before, frame);
		if (before.awaiting && this.state.outcome === "keep")
			clearOperation(wifiAdmissionFor(this.radio));
		return !before.outcome && this.state.owner === this.state.current
			? this
			: frame.mode;
	}

	classify(result: SetWifiAdapterModeOutput) {
		this.state = reduceAttempt(this.state, result);
		switch (this.state.outcome) {
			case "private":
				return classifyWifiMutation(result);
			case "keep":
				revealOperationFailure(this.radio);
				break;
			case "fail":
				beginOperation(this.radio, this);
				failOperation(this.radio, wifiFailureReason(result) ?? "failed");
				break;
			case "wait":
				beginOperation(this.radio, this, 90_000);
				break;
			case "clear":
				clearOperation(this.radio);
				break;
		}
		return { ok: true, clear: !result.success || this.mode !== "station" };
	}
}

export function wifiModeAttempt(radio: string) {
	const call = getOperationTarget(wifiAdmissionFor(radio));
	return call instanceof WifiModeAttempt ? call : undefined;
}
