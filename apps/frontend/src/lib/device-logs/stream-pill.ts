export type StreamPillState = "live" | "dead" | "idle" | "offline";

/** Offline wins, so a dropped connection never reads as live (the HUD's rule). */
export function streamPillState(
	streaming: boolean,
	offline: boolean,
	dead: boolean,
): StreamPillState {
	if (offline) return "offline";
	if (!streaming) return "idle";
	return dead ? "dead" : "live";
}
