/**
 * capture-failover — the mid-stream standby / suspension / rate-adaptation
 * verdicts every live surface reads (LiveCockpit bands, LiveSourceSwitch chips
 * and the "Match this camera" action). Pure and rune-free.
 *
 * The wire shape is the producer's own `captureStatusSchema`. Every status enum
 * on it is OPEN (a plain string), so an unknown future token renders NOTHING
 * here rather than a wrong band.
 */
import {
	type ActiveEncode,
	type Framerate,
	normalizeFramerateToRung,
	normalizeResolutionToRung,
	RESOLUTION_ENGINE_DIMS,
	type Resolution,
} from "@ceraui/rpc/schemas";

export type CaptureStatus = NonNullable<ActiveEncode["capture"]>;

/** The engine's synthetic black leg; never listed in `switch_targets`. */
export const STANDBY_LEG_ID = "standby";

export interface CaptureBand {
	kind:
		| "standby"
		| "composition-suspended"
		| "passthrough-suspended"
		| "rate-adapted";
}

export interface MatchAction {
	inputId: string;
	mode: string;
	resolution: Resolution;
	framerate: Framerate;
	temporaryOutputFor?: string;
	/** Shown but inert: this browser's live change is still running. */
	held?: boolean;
}

// LiveView owns current-link and Switch evidence. Both the confirmation and
// its dispatch must read the same offer, including when it is withdrawn.
export const CAMERA_MATCH = Symbol("camera-match");

const SUSPENSION_BANDS: Record<string, CaptureBand["kind"]> = {
	composition_primary_absent: "composition-suspended",
	passthrough_source_absent: "passthrough-suspended",
	rate_adapted: "rate-adapted",
};

function isPositive(value: number | undefined): value is number {
	return value !== undefined && Number.isFinite(value) && value > 0;
}

/** The engine's exact rate as the setting it is (60000/1001 is 59.94); any other keeps two decimals. */
export function captureRate(framerate: number): number {
	return (
		normalizeFramerateToRung(framerate) ?? Math.round(framerate * 100) / 100
	);
}

export function formatCaptureMode(
	width: number | undefined,
	height: number | undefined,
	framerate: number | undefined,
): string | undefined {
	if (!isPositive(width) || !isPositive(height) || !isPositive(framerate)) {
		return undefined;
	}
	return `${height}p${captureRate(framerate)}`;
}

export function isCaptureStandby(
	capture: CaptureStatus | undefined,
	activeInput: string | undefined,
): boolean {
	return capture?.state === "standby" || activeInput === STANDBY_LEG_ID;
}

/**
 * At most one band, for what viewers see now. The engine keeps reporting a suspension
 * while the program is black. After a passthrough loss it also does while the picked
 * camera is back on air (`isPickOnAir`), encoded until passthrough resumes. No backup
 * is on air in either case.
 */
export function deriveCaptureBands(
	capture: CaptureStatus | undefined,
	isPickOnAir = false,
): CaptureBand[] {
	if (!capture) return [];
	if (capture.state === "standby") return [{ kind: "standby" }];
	const suspended = capture.suspension
		? SUSPENSION_BANDS[capture.suspension.kind]
		: undefined;
	if (suspended === undefined) return [];
	if (suspended === "passthrough-suspended" && isPickOnAir) return [];
	return [{ kind: suspended }];
}

function exactResolutionRung(
	width: number,
	height: number,
): Resolution | undefined {
	const rung = normalizeResolutionToRung(`${width}x${height}`);
	if (rung === undefined) return undefined;
	return RESOLUTION_ENGINE_DIMS[rung].endsWith(`x${height}`) ? rung : undefined;
}

/** The capture report, once it agrees with the camera the engine names on air. */
export function settledCapture(
	encode: ActiveEncode | null | undefined,
): CaptureStatus | undefined {
	const capture = encode?.capture;
	const active = encode?.active_input ?? capture?.active_source?.input_id;
	if (
		!active ||
		!capture ||
		capture.transition ||
		(capture.state !== "normal" && capture.state !== "degraded") ||
		capture.suspension?.kind === "passthrough_source_absent" ||
		(capture.active_source && capture.active_source.input_id !== active) ||
		!capture.live_inputs.includes(active) ||
		capture.degraded_inputs.some((leg) => leg.input_id === active)
	)
		return undefined;
	return capture;
}

export function deriveMatchAction(
	capture: CaptureStatus | undefined,
): MatchAction | undefined {
	if (!capture || capture.state === "standby") return undefined;
	if (capture.failover_rate_policy !== "retime") return undefined;
	const source = capture.active_source;
	if (!source || !(source.retimed || source.rescaled)) return undefined;
	const mode = formatCaptureMode(source.width, source.height, source.framerate);
	const resolution = exactResolutionRung(source.width, source.height);
	const framerate = normalizeFramerateToRung(source.framerate);
	if (
		mode === undefined ||
		resolution === undefined ||
		framerate === undefined
	) {
		return undefined;
	}
	return { inputId: source.input_id, mode, resolution, framerate };
}
