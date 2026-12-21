/**
 * Picture shape selector — the one rule for which shape a stream runs, shared by
 * the backend (Start, the save guard, the mock engine) and the UI (the Encoder
 * dialog and the route line).
 */

import type { PictureShape } from '../schemas/streaming.schema';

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
