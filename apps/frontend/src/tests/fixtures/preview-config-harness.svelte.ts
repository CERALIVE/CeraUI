/** Reactive camera roster and device config frames for PreviewCanvas.test.ts. */
import type { CaptureStreamSource, ConfigMessage } from "@ceraui/rpc/schemas";
import {
	handleMessageForTest,
	resetState,
} from "$lib/rpc/subscriptions.svelte";

type CaptureRequest = Pick<
	ConfigMessage,
	"source_orientation" | "input_mode" | "resolution" | "framerate"
>;

let capture: CaptureRequest = {};
let roster = $state.raw<readonly Camera[]>();

type Camera = Pick<CaptureStreamSource, "id"> & Partial<CaptureStreamSource>;

export function setCameras(...rows: Camera[]): void {
	roster = rows;
}

export function getHarnessSources() {
	if (!roster) return undefined;
	return {
		sources: roster.map((row) => ({
			origin: "capture",
			available: true,
			...(row.lost ? {} : { signal: "present" }),
			...row,
		})),
	};
}

export function setHarnessSource(next: string | undefined): void {
	if (next === undefined)
		handleMessageForTest("config_clear", { keys: ["source"] });
	else handleMessageForTest("config", { source: next });
}

/** The saved camera settings beside the source, replaced as a whole. */
export function setHarnessCapture(next: CaptureRequest): void {
	// Send clear frames from the device's last choice, not the merged tab state.
	const keys = Object.keys(capture).filter((key) => !Object.hasOwn(next, key));
	capture = next;
	handleMessageForTest("config", next);
	if (keys.length) handleMessageForTest("config_clear", { keys });
}

export function resetHarnessConfig(): void {
	resetState();
	capture = {};
	roster = undefined;
}
