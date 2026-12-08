import type { LifecycleState } from "@ceraui/rpc/schemas";
import { broadcastMsg } from "../ui/websocket-server.ts";

let lifecycleState: LifecycleState = "idle";
let stopAuthority = false;

export function getStreamLifecycleState(): LifecycleState {
	return lifecycleState;
}

/** The device settles its own Stop (a lifecycle-authority engine): browsers only observe it. */
export function getStreamStopAuthority(): boolean {
	return stopAuthority;
}

export function seedStreamLifecycleState(state: LifecycleState): void {
	lifecycleState = state;
}

export function updateStreamLifecycleState(
	state: LifecycleState,
	authority = false,
): void {
	const changed = authority !== stopAuthority;
	lifecycleState = state;
	stopAuthority = authority;
	// A device that never speaks lifecycle authority never sends the field.
	broadcastMsg("status", {
		stream_lifecycle: state,
		...(authority || changed ? { stop_authority: authority } : {}),
	});
}
