import { vi } from "vitest";

/**
 * Leave fake timers without stopping animation frames. jsdom keeps its frame
 * loop on the faked clock: a frame still pending when real timers return is
 * lost, and that window never fires another (jsdom/jsdom#4455, not planned).
 */
export async function restoreRealTimers(): Promise<void> {
	await vi.advanceTimersByTimeAsync(17);
	vi.useRealTimers();
}
