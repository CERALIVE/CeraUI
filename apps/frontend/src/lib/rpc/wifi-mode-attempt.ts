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

// One record on the existing osCommand key. Generations are relative to this
// dispatch, not wire IDs. Only the correlated reply can establish admission.
export class WifiModeAttempt {
	private generation = 0;
	private owner?: number;
	private answered = false;
	admitted = false;
	private pending?: WifiAdapterMode;
	terminal?: WifiAdapterModeResult;
	private publishedChannelFailure = false;

	constructor(
		readonly device: string,
		readonly radio: string,
		readonly mode: WifiAdapterMode,
		readonly from: WifiAdapterMode,
	) {}

	invoke = (incarnation?: string) =>
		wifiModeRpc.setAdapterMode({
			device: this.device,
			mode: this.mode,
			...(incarnation !== undefined ? { incarnation } : {}),
		});

	// The registry owns the deadline and rejected promises, even after dismissal.
	get settledBy() {
		if (this.answered) return "reply";
		const phase = getOperationPhase(wifiAdmissionFor(this.radio));
		if (phase === "timed_out") return "timeout";
		if (phase === "failed") return "error";
		return undefined;
	}

	observe(frame: WifiAdapterModeResult) {
		if (frame.pending) {
			this.generation++;
			this.pending = frame.mode;
			this.terminal = undefined;
			if (frame.mode === this.mode) this.owner ??= this.generation;
			return this.owner === this.generation ? this : frame.mode;
		}
		if (!frame.success && !frame.error) return;
		if (this.pending && frame.mode && frame.mode !== this.pending) return;
		if (!this.pending) this.generation++;
		if (frame.mode === this.mode) this.owner ??= this.generation;
		// The channel check can also reject before Start. Only a published
		// failure following this echo distinguishes that case from a private refusal.
		if (
			this.pending === this.mode &&
			this.owner === this.generation &&
			frame.error === "activation-failed" &&
			frame.reason === "hybrid-channel-not-permitted"
		)
			this.publishedChannelFailure = true;
		this.terminal = frame;
		this.pending = undefined;
	}

	classify(result: SetWifiAdapterModeOutput) {
		this.answered = true;
		const { error, reason } = result;
		this.admitted =
			result.success ||
			error === "deactivation-failed" ||
			error === "not-confirmed" ||
			(error === "activation-failed" &&
				(reason !== "hybrid-channel-not-permitted" ||
					this.publishedChannelFailure));
		if (!this.admitted) return classifyWifiMutation(result);

		const newer = this.owner !== undefined && this.generation > this.owner;
		const unrelated = this.pending && this.pending !== this.mode;
		if (newer || unrelated) {
			revealOperationFailure(this.radio);
		} else if (!result.success) {
			beginOperation(this.radio, this);
			failOperation(this.radio, wifiFailureReason(result) ?? "failed");
		} else if (result.accepted) {
			// An early AP terminal can precede the reply, even without an echo.
			if (
				this.terminal &&
				(this.owner === this.generation ||
					this.terminal.error === "activation-failed" ||
					this.terminal.error === "not-confirmed")
			)
				revealOperationFailure(this.radio);
			else beginOperation(this.radio, this, 90_000);
		} else clearOperation(this.radio);
		return { ok: true, clear: !result.success || this.mode !== "station" };
	}
}

export function pendingWifiModeAttempt(radio: string) {
	const call = getOperationTarget(wifiAdmissionFor(radio));
	return call instanceof WifiModeAttempt && !call.settledBy ? call : undefined;
}
