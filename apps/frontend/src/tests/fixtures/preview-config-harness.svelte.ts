/**
 * Reactive config-source harness for PreviewCanvas.test.ts.
 *
 * A plain `vi.fn` mock of `getConfig()` cannot drive Svelte reactivity across the
 * `$effect` boundary — the component's applied-source follow effect only re-runs
 * when it reads a genuine `$state`. This compiled rune module owns that `$state`
 * and exposes it through `getHarnessConfig()`, so the mocked `getConfig()` can
 * delegate here and a `setHarnessSource(...)` call re-runs the effect exactly like
 * a real `config` broadcast would.
 */
import type { CaptureStreamSource, ConfigMessage } from "@ceraui/rpc/schemas";

type CaptureRequest = Pick<
	ConfigMessage,
	"source_orientation" | "input_mode" | "resolution" | "framerate"
>;

let source = $state<string | undefined>(undefined);
let capture = $state.raw<CaptureRequest>({});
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
	source = next;
}

/** The saved camera settings beside the source, replaced as a whole. */
export function setHarnessCapture(next: CaptureRequest): void {
	capture = next;
}

export function getHarnessConfig(): { source?: string } & CaptureRequest {
	return { source, ...capture };
}

export function resetHarnessConfig(): void {
	source = undefined;
	capture = {};
	roster = undefined;
}
