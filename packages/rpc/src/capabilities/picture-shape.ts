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
	AVAILABLE_FRAMERATES,
	AVAILABLE_RESOLUTIONS,
	type DeviceMode,
	type Framerate,
	type InputMode,
	normalizeFramerateToRung,
	normalizeResolutionToRung,
	type PictureShape,
	type Resolution,
	type SourceOrientation,
	toEngineResolution,
} from '../schemas/streaming.schema';
import { closestPair, type SourceModeCeiling } from './device-mode-truth';
import {
	intersectCaps,
	type OfferedSet,
	type PlatformCaps,
	type VideoSourceCap,
	videoSourceCapFromStreamSource,
} from './intersect-caps';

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

const TIERS: readonly Resolution[] = ['480p', '720p', '1080p', '1440p', '2160p'];

function fitsTier(width: number, height: number, tier: Resolution): boolean {
	const [long = 0, short = 0] = toEngineResolution(tier).split('x').map(Number);
	return Math.max(width, height) <= long && Math.min(width, height) <= short;
}

/**
 * The smallest tier whose box holds both sides of a mode in its own orientation, as
 * the engine places it: 1080x1920 is 1080p, 2048x858 is 1440p. `undefined` when it
 * is larger than any tier. Not `normalizeResolutionToRung`, which rounds down.
 */
export function orientedTier(width: number, height: number): Resolution | undefined {
	return TIERS.find((tier) => fitsTier(width, height, tier));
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

/** What a turned camera can be asked for, and the modes of that orientation behind it. */
export interface OrientedOutput extends OfferedSet {
	readonly turned: readonly DeviceMode[];
}

/**
 * Oriented capture ranks camera modes under the output ceilings at open time, so a larger
 * output than any of them is fine, within what the platform and pipeline can encode. But the
 * engine refuses a Start with no mode of that orientation at or below the request.
 */
export function orientedOutputCaps(
	saved: SourceOrientation | undefined,
	context: SourceOrientationContext & {
		readonly platform: PlatformCaps;
		readonly pipelines: readonly VideoSourceCap[] | undefined;
	},
): OrientedOutput | undefined {
	const { source, platform } = context;
	const orientation = effectiveSourceOrientation(saved, context);
	if (!source || orientation === undefined) return undefined;
	// The row inherits the scalar kind's limits, not necessarily the picked format's.
	const family = governingFamily(source, context.inputMode);
	const pipeline = context.pipelines?.find((entry) => entry.id === family?.pipelineId);
	const caps = intersectCaps(
		platform,
		pipeline ?? videoSourceCapFromStreamSource(source),
		'streaming',
	);
	const turned = (family?.modes ?? []).filter((mode) => modeOrientation(mode) === orientation);
	return {
		...caps,
		resolutions: caps.resolutions.filter((value) => {
			const tier = normalizeResolutionToRung(value);
			return tier !== undefined && turned.some((mode) => fitsTier(mode.width, mode.height, tier));
		}),
		turned,
	};
}

/** Every rate that the camera lists for a mode, also those that are no setting. */
function listedRates({ framerates, other_framerates = [] }: DeviceMode): readonly number[] {
	return [...framerates, ...other_framerates];
}

/**
 * Whether a turned camera has a mode at or below this rate within the size. A film rate (24,
 * 23.98) is no rung and is never judged, and a mode without any rate says nothing.
 */
function opensAtRate(
	turned: readonly DeviceMode[],
	resolution: Resolution | undefined,
	framerate: Framerate,
): boolean {
	const ceiling = normalizeFramerateToRung(framerate);
	const fitting = turned.filter(
		({ width, height }) => resolution === undefined || fitsTier(width, height, resolution),
	);
	return (
		ceiling === undefined ||
		fitting.length === 0 ||
		fitting.some((mode) => {
			const rates = listedRates(mode);
			return rates.length === 0 || rates.some((rate) => rate <= ceiling + RATE_TOLERANCE);
		})
	);
}

/** The RPC accepts 4k and film rates even though they are not separate menu choices. */
export function orientedOutputSupport(
	output: OrientedOutput,
	resolution: Resolution | undefined,
	framerate: Framerate | undefined,
) {
	const tier = resolution === undefined ? undefined : normalizeResolutionToRung(resolution);
	return {
		resolution:
			resolution === undefined ||
			output.resolutions.some((value) => normalizeResolutionToRung(value) === tier),
		framerate:
			framerate === undefined ||
			((output.supportsFramerateOverride || output.framerates.includes(framerate)) &&
				opensAtRate(output.turned, resolution, framerate)),
	};
}

/** The closest size and rate that a turned camera can be asked for, see {@link closestPair}. */
export function nearestOrientedOutput(
	output: OrientedOutput,
	resolution: Resolution | undefined,
	framerate: Framerate | undefined,
): SourceModeCeiling | undefined {
	const pairs = AVAILABLE_RESOLUTIONS.flatMap((tier) =>
		AVAILABLE_FRAMERATES.map((rate) => ({ resolution: tier, framerate: rate })),
	).filter((pair) => {
		const support = orientedOutputSupport(output, pair.resolution, pair.framerate);
		return support.resolution && support.framerate;
	});
	return closestPair(pairs, resolution, framerate);
}

export interface OrientedCapture {
	readonly width: number;
	readonly height: number;
	readonly framerate: number;
}

const RATE_TOLERANCE = 0.01;

/**
 * The camera mode the engine opens for an orientation (cerastream 0.36.0,
 * `rank` in `capture/orientation.rs`): within one format's ladder, modes of that
 * orientation that fit the requested tier, at a rate no higher than requested. The
 * highest tier wins, then the largest area, then the widest, then the highest rate.
 * An omitted axis is no ceiling: without a size the tier the engine encodes by
 * default (`defaultResolution`) comes first, without a rate 30 fps does.
 * `undefined` is the engine's `source-orientation-unavailable`.
 */
export function resolveOrientedCapture(
	modes: readonly DeviceMode[],
	orientation: SourceOrientation,
	request: {
		readonly resolution?: Resolution | undefined;
		readonly framerate?: number | undefined;
		readonly defaultResolution?: Resolution | undefined;
	},
): OrientedCapture | undefined {
	const { resolution, framerate: ceiling } = request;
	let best: { readonly rank: readonly number[]; readonly capture: OrientedCapture } | undefined;
	for (const mode of modes) {
		const { width, height } = mode;
		const tier = orientedTier(width, height);
		if (modeOrientation({ width, height }) !== orientation || tier === undefined) continue;
		if (resolution !== undefined && !fitsTier(width, height, resolution)) continue;
		for (const framerate of listedRates(mode)) {
			if (ceiling !== undefined && framerate > ceiling + RATE_TOLERANCE) continue;
			const rank = [
				Number(resolution === undefined && tier === request.defaultResolution),
				TIERS.indexOf(tier),
				width * height,
				width,
				Number(ceiling === undefined && framerate === 30),
				framerate,
			];
			if (best === undefined || outranks(rank, best.rank))
				best = { rank, capture: { width, height, framerate } };
		}
	}
	return best?.capture;
}

function outranks(a: readonly number[], b: readonly number[]): boolean {
	const decisive = a.findIndex((value, index) => value !== b[index]);
	return decisive !== -1 && (a[decisive] ?? 0) > (b[decisive] ?? 0);
}
