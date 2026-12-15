import type { LifecycleState } from "@ceraui/rpc/schemas";
import { broadcastMsg } from "../ui/websocket-server.ts";
import type { StreamProfile } from "./stream-profile.ts";

let lifecycleState: LifecycleState = "idle";
let stopAuthority = false;
let stopOutcome:
	| { readonly phase: "held" }
	| { readonly phase: "held-handback" | "handback"; readonly id?: string }
	| undefined;
let liveProfile: StreamProfile | undefined;

export function getStreamLifecycleState(): LifecycleState {
	return lifecycleState;
}

export function getLiveStreamProfile(): StreamProfile | undefined {
	return liveProfile;
}

/** The device settles its own Stop (a lifecycle-authority engine): browsers only observe it. */
export function getStreamStopAuthority(): boolean {
	return stopAuthority;
}

export function streamStopRestartStatus() {
	return {
		stop_restart_required:
			stopOutcome?.phase === "held" || stopOutcome?.phase === "held-handback",
		stop_restart_recovered:
			stopOutcome?.phase === "handback" ||
			stopOutcome?.phase === "held-handback",
		...(stopOutcome && "id" in stopOutcome && stopOutcome.id !== undefined
			? { stop_outcome_id: stopOutcome.id }
			: {}),
	};
}

export function setStreamStopRestartRequired(required: boolean): void {
	if (streamStopRestartStatus().stop_restart_required === required) return;
	stopOutcome = required
		? { phase: "held" }
		: {
				phase: "handback",
				...(stopOutcome?.phase === "held-handback"
					? { id: stopOutcome.id }
					: {}),
			};
	broadcastMsg("status", streamStopRestartStatus());
}

/** Publish the old failure before the separate current-availability update. */
export function noteStreamStopHandback(): void {
	if (streamStopRestartStatus().stop_restart_recovered) return;
	stopOutcome = {
		phase: stopOutcome?.phase === "held" ? "held-handback" : "handback",
		id: crypto.randomUUID(),
	};
	broadcastMsg("status", streamStopRestartStatus());
}

export function clearStreamStopOutcome(): void {
	if (stopOutcome === undefined) return;
	stopOutcome = undefined;
	broadcastMsg("status", {
		...streamStopRestartStatus(),
		stop_outcome_id: null,
	});
}

export function seedStreamLifecycleState(state: LifecycleState): void {
	lifecycleState = state;
	stopOutcome = undefined;
	liveProfile = undefined;
}

export function updateStreamLifecycleState(
	state: LifecycleState,
	authority = false,
	profile?: StreamProfile,
): void {
	const changed = authority !== stopAuthority;
	liveProfile =
		state === "streaming" || state === "reconfiguring"
			? (profile ?? liveProfile)
			: undefined;
	lifecycleState = state;
	stopAuthority = authority;
	// A device that never speaks lifecycle authority never sends the field.
	broadcastMsg("status", {
		stream_lifecycle: state,
		...(authority || changed ? { stop_authority: authority } : {}),
	});
}
