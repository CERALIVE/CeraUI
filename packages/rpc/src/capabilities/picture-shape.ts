/**
 * Picture shape and source orientation selectors — the one rule for which shape
 * a stream runs and which camera orientation it asks for, shared by the backend
 * (Start, restore, idle preview, the save guard, the mock engine) and the UI (the
 * Source picker, the Encoder dialog and the route line).
 */

import type {
	CaptureInputMode,
	CaptureStreamSource,
	StreamSource,
} from '../schemas/sources.schema';
import {
	type DeviceMode,
	type InputMode,
	normalizeResolutionToRung,
	type PictureShape,
	type Resolution,
	type SourceOrientation,
	toEngineResolution,
} from '../schemas/streaming.schema';

/** What besides the saved choice decides the shape a stream runs. */
export interface PictureShapeContext {
	/** The engine takes `picture_shape` (it lists the `picture-shape` token). */
	readonly takesShape: boolean;
	/** A two-camera composition is on. */
	readonly twoCameras: boolean;
}

/**
 * The shape a stream actually runs for a saved choice. An engine that does not
 * take `picture_shape` streams widescreen as before, and any other shape needs a
 * single camera, so two cameras run widescreen too. The saved choice itself is
 * never rewritten: it applies again once both allow it.
 */
export function effectivePictureShape(
	saved: PictureShape | undefined,
	{ takesShape, twoCameras }: PictureShapeContext,
): PictureShape {
	if (!takesShape || twoCameras) return 'widescreen';
	return saved ?? 'widescreen';
}

/** Landscape is width at least height, so a square mode counts as landscape. */
export function modeOrientation(mode: { width: number; height: number }): SourceOrientation {
	return mode.height > mode.width ? 'portrait' : 'landscape';
}

/** The tier a mode sits on, read from its longer side: 1080x1920 is 1080p, never 1440p. */
export function orientedTier(width: number, height: number): Resolution | undefined {
	return normalizeResolutionToRung(`${Math.max(width, height)}x${Math.min(width, height)}`);
}

/** What of a capture source these rules read, for a camera the engine answered for directly. */
export type CameraFormats = Pick<
	CaptureStreamSource,
	'origin' | 'kind' | 'inputModes' | 'selectedInputMode'
>;

/**
 * The format this source is opened in, honouring a pick (saved or drafted) only
 * while the device still advertises it; otherwise the engine's own selection.
 */
export function governingInputMode(
	source: StreamSource | CameraFormats | undefined,
	inputMode?: InputMode | undefined,
): InputMode | undefined {
	if (source?.origin !== 'capture') return undefined;
	const selected = inputMode ?? source.selectedInputMode;
	if (
		selected !== undefined &&
		source.inputModes?.some((mode) => mode.inputMode === selected) === true
	) {
		return selected;
	}
	return source.selectedInputMode;
}

// HDMI capture (an HDMI-RX port or a Cam Link) follows its signal: the engine
// ignores the option there, so CeraUI never offers or sends it.
const SIGNAL_FOLLOWING: ReadonlySet<string> = new Set(['hdmi', 'camlink']);

function governingFamily(
	source: StreamSource | CameraFormats | undefined,
	inputMode?: InputMode | undefined,
): CaptureInputMode | undefined {
	if (source?.origin !== 'capture' || SIGNAL_FOLLOWING.has(source.kind)) return undefined;
	const mode = governingInputMode(source, inputMode);
	if (mode === undefined || SIGNAL_FOLLOWING.has(mode)) return undefined;
	return source.inputModes?.find((family) => family.inputMode === mode);
}

export function familyOffersOrientation(
	modes: readonly DeviceMode[],
	orientation: SourceOrientation,
): boolean {
	return modes.some((mode) => modeOrientation(mode) === orientation);
}

/**
 * Whether the governing format of this source offers both orientations, never
 * the union of its formats. HDMI, network and a single orientation are `false`.
 * `undefined` while nothing is known to judge by: the camera is not listed, or is
 * listed without formats, as after an engine crash. An unknown is not a "no".
 */
export function orientationsOffered(
	source: StreamSource | CameraFormats | undefined,
	inputMode?: InputMode | undefined,
): boolean | undefined {
	if (source === undefined) return undefined;
	if (source.origin !== 'capture' || SIGNAL_FOLLOWING.has(source.kind)) return false;
	const family = governingFamily(source, inputMode);
	if (family === undefined || family.modes.length === 0) return undefined;
	return (
		familyOffersOrientation(family.modes, 'landscape') &&
		familyOffersOrientation(family.modes, 'portrait')
	);
}

/** The choice can be offered: the governing format is known to hold both orientations. */
export function offersBothOrientations(
	source: StreamSource | undefined,
	inputMode?: InputMode | undefined,
): boolean {
	return orientationsOffered(source, inputMode) === true;
}

/**
 * The orientation a governing format can open in at all, for validating a save:
 * `undefined` when the source is not listed or reports no ladder to judge by (an
 * unknown never refuses), otherwise whether that format has a mode in
 * `orientation`.
 */
export function orientationDeliverable(
	source: StreamSource | undefined,
	orientation: SourceOrientation,
	inputMode?: InputMode | undefined,
): boolean | undefined {
	if (source === undefined) return undefined;
	if (source.origin !== 'capture' || SIGNAL_FOLLOWING.has(source.kind)) return false;
	const family = governingFamily(source, inputMode);
	if (family === undefined || family.modes.length === 0) return undefined;
	return familyOffersOrientation(family.modes, orientation);
}

/** What besides the saved choice decides whether a Start or idle preview sends it. */
export interface SourceOrientationContext {
	/** The engine on this very connection lists `source-orientation`. */
	readonly takesOrientation: boolean;
	/** The selected source the Start or preview opens. */
	readonly source: StreamSource | undefined;
	/** The format being opened (the saved pick); absent → the source's own. */
	readonly inputMode?: InputMode | undefined;
}

/**
 * The orientation a Start or idle preview actually sends: the saved choice, but
 * only to an engine that takes it and only for a camera whose governing format
 * offers both orientations. Anything else sends nothing and starts as before;
 * the saved choice itself is never rewritten here.
 */
export function effectiveSourceOrientation(
	saved: SourceOrientation | undefined,
	{ takesOrientation, source, inputMode }: SourceOrientationContext,
): SourceOrientation | undefined {
	if (saved === undefined || !takesOrientation) return undefined;
	return offersBothOrientations(source, inputMode) ? saved : undefined;
}

export interface OrientedCapture {
	readonly width: number;
	readonly height: number;
	readonly framerate: number;
}

const RATE_TOLERANCE = 0.01;

function tierBox(resolution: Resolution): { long: number; short: number } {
	const [width, height] = toEngineResolution(resolution).split('x').map(Number);
	return { long: Math.max(width ?? 0, height ?? 0), short: Math.min(width ?? 0, height ?? 0) };
}

const TIER_ORDER: readonly Resolution[] = ['480p', '720p', '1080p', '1440p', '2160p'];

function tierRank(width: number, height: number): number {
	const tier = orientedTier(width, height);
	return tier === undefined ? -1 : TIER_ORDER.indexOf(tier);
}

/**
 * The camera mode the engine opens for an orientation (cerastream 0.36.0):
 * within one format's ladder, modes of that orientation whose longer side fits
 * the requested tier's width and shorter side its height, at a rate no higher
 * than requested. The highest tier wins, then the largest area, then the widest,
 * then the highest rate at or below the request. An omitted axis is no ceiling.
 * `undefined` is the engine's `source-orientation-unavailable`.
 */
export function resolveOrientedCapture(
	modes: readonly DeviceMode[],
	orientation: SourceOrientation,
	request: {
		readonly resolution?: Resolution | undefined;
		readonly framerate?: number | undefined;
	},
): OrientedCapture | undefined {
	const box = request.resolution === undefined ? undefined : tierBox(request.resolution);
	let best: OrientedCapture | undefined;
	for (const mode of modes) {
		if (modeOrientation(mode) !== orientation) continue;
		const long = Math.max(mode.width, mode.height);
		const short = Math.min(mode.width, mode.height);
		if (box !== undefined && (long > box.long || short > box.short)) continue;
		for (const framerate of mode.framerates) {
			if (request.framerate !== undefined && framerate > request.framerate + RATE_TOLERANCE)
				continue;
			const candidate = { width: mode.width, height: mode.height, framerate };
			if (best === undefined || outranks(candidate, best)) best = candidate;
		}
	}
	return best;
}

function outranks(a: OrientedCapture, b: OrientedCapture): boolean {
	const order = [
		tierRank(a.width, a.height) - tierRank(b.width, b.height),
		a.width * a.height - b.width * b.height,
		a.width - b.width,
		a.framerate - b.framerate,
	];
	return (order.find((difference) => difference !== 0) ?? 0) > 0;
}
