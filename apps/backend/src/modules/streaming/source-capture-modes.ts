import {
	deviceKindToPipelineId,
	MEDIA_TYPE_MJPEG,
	pipelineIdForInputMode,
} from "@ceraui/rpc";
import type {
	CaptureCap,
	CaptureDevice,
	CaptureInputMode,
	DeviceMode,
	InputMode,
} from "@ceraui/rpc/schemas";
import {
	inputModeSchema,
	normalizeFramerateToRung,
	parseFramerateFraction,
} from "@ceraui/rpc/schemas";
import { groupDeviceCaps } from "./capabilities.ts";

/** Count before deduplication: even two copies of one id can disagree on limits. */
export function offeredCapturePipelines(
	sources: readonly { id: string }[],
): ReadonlySet<string> {
	const ids = sources.map(({ id }) => id);
	const offered = new Set(ids);
	const jpeg = ids.filter((id) => id === "usb_mjpeg" || id === "v4l_mjpeg");
	if (jpeg.length > 1) {
		offered.delete("usb_mjpeg");
		offered.delete("v4l_mjpeg");
	}
	return offered;
}

/** Generic has no libuvch264 descriptor. Only a listed JPEG family can use V4L. */
export function capturePipeline(
	device: CaptureDevice,
	offered: ReadonlySet<string>,
): string | undefined {
	const scalar = deviceKindToPipelineId(device.kind);
	if (scalar !== "usb_mjpeg" && scalar !== "libuvch264") return scalar;
	if (scalar === "libuvch264" && offered.has(scalar)) return scalar;
	// Pre-family engines keep their original scalar bridge, never a V4L guess.
	if (!device.modes) return scalar;
	const jpeg = jpegPipeline(device, offered);
	return scalar === "usb_mjpeg" || jpeg === "v4l_mjpeg" ? jpeg : undefined;
}

// A backup can open at an exact camera fraction even when it needs retiming.
// Match capture/orientation.rs::fraction, retaining decimal output presets.
function hasCaptureRate(rate: string): boolean {
	if (/^\d+\.\d+$/.test(rate))
		return normalizeFramerateToRung(rate) !== undefined;
	const match = /^(\d+)(?:\/(\d+))?$/.exec(rate);
	if (!match) return false;
	const numerator = Number(match[1]);
	const denominator = Number(match[2] ?? 1);
	return (
		numerator > 0 &&
		numerator <= 0x7fffffff &&
		denominator > 0 &&
		denominator <= 0x7fffffff
	);
}

function jpegPipeline(device: CaptureDevice, offered: ReadonlySet<string>) {
	const usb = offered.has("usb_mjpeg");
	const v4l = offered.has("v4l_mjpeg");
	if (usb === v4l) return undefined;
	const families = device.modes?.filter((m) => m.pipeline_kind === "mjpeg");
	const mode = families?.[0];
	if (
		families?.length !== 1 ||
		mode?.media_type !== MEDIA_TYPE_MJPEG ||
		!mode.caps.length ||
		mode.caps.some(
			(cap) =>
				cap.media_type !== undefined && cap.media_type !== MEDIA_TYPE_MJPEG,
		)
	)
		return undefined;
	// An empty ladder means unrestricted to legacy save guards, not native proof.
	if (
		v4l &&
		!mode.caps.some(
			({ width = 0, height = 0, framerate = "" }) =>
				width > 0 && height > 0 && hasCaptureRate(framerate),
		)
	)
		return undefined;
	return usb ? "usb_mjpeg" : "v4l_mjpeg";
}

/**
 * The ladder of ONE format, with the rates that are no setting beside it. The engine opens a
 * turned camera at the best rate up to the one asked for, so 24 fps answers a request for 25.
 */
function groupFamilyCaps(caps: readonly CaptureCap[]): DeviceMode[] {
	return groupDeviceCaps(caps).map((mode) => {
		const other = caps
			.filter(
				({ width, height }) => width === mode.width && height === mode.height,
			)
			.flatMap(({ framerate = "" }) =>
				normalizeFramerateToRung(framerate) === undefined
					? (parseFramerateFraction(framerate) ?? [])
					: [],
			);
		return other.length === 0
			? mode
			: { ...mode, other_framerates: [...new Set(other)] };
	});
}

/**
 * The mode families this device exposes that the board can ACTUALLY open.
 *
 * A family is published only when its `pipeline_kind` bridges to a pipeline the
 * engine currently advertises as a coarse capability source — exactly the rule
 * `buildSources` already applies to a whole device. Without it a camera could
 * offer the operator an MJPEG mode on a board whose engine never offered
 * an MJPEG pipeline, and the pick would die at `pipeline_not_in_offered_set` after
 * they had already committed to it.
 *
 * Each family carries its OWN ladder, projected through the same `groupDeviceCaps`
 * the flat list uses (`groupFamilyCaps`), so the two can never disagree about a rung.
 */
export function buildInputModes(
	device: CaptureDevice,
	offeredPipelineIds: ReadonlySet<string>,
): CaptureInputMode[] {
	const out: CaptureInputMode[] = [];
	for (const mode of device.modes ?? []) {
		const pipelineId =
			mode.pipeline_kind === "mjpeg"
				? jpegPipeline(device, offeredPipelineIds)
				: pipelineIdForInputMode(mode.pipeline_kind);
		if (pipelineId === undefined || !offeredPipelineIds.has(pipelineId))
			continue;
		out.push({
			inputMode: mode.pipeline_kind,
			mediaType: mode.media_type,
			pipelineId,
			modes: groupFamilyCaps(mode.caps),
		});
	}
	return out;
}

/**
 * The format this device's leg will be opened under.
 *
 * The engine's scalar kind supplies the default only when its per-device modes
 * confirm it. No mode data means no selector; global offerings are not evidence.
 */
export function resolveSelectedInputMode(
	device: CaptureDevice,
	inputModes: readonly CaptureInputMode[],
): InputMode | undefined {
	const parsed = inputModeSchema.safeParse(device.kind);
	return parsed.success &&
		inputModes.some((mode) => mode.inputMode === parsed.data)
		? parsed.data
		: undefined;
}
