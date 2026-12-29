import {
	evaluateDeviceMode,
	intersectCaps,
	type OfferedSet,
	orientedOutputCaps,
	orientedOutputSupport,
	orientedTier,
	resolveOrientedCapture,
	type SourceModeCeiling,
} from "@ceraui/rpc";
import {
	type ActiveEncode,
	AVAILABLE_FRAMERATES,
	AVAILABLE_RESOLUTIONS,
	type CapabilitiesMessage,
	type CaptureStreamSource,
	type ConfigMessage,
	type DeviceMode,
	type Framerate,
	fromEngineResolution,
	type InputMode,
	LIVE_PROGRAM_OUTPUT_FEATURE,
	modesByTier,
	normalizeFramerateToRung,
	type Resolution,
	resolutionSchema,
	type StreamSource,
	toEngineResolution,
} from "@ceraui/rpc/schemas";
import { STREAMING_MODE } from "$lib/components/streaming/ValidationAdapter";
import { isChosenSource } from "./effective-source";

export interface LiveProgramOutput {
	source: CaptureStreamSource;
	missingMain: boolean;
	pipeline: string;
	inputMode: InputMode | undefined;
	nativeModes: readonly DeviceMode[];
	ceiling: SourceModeCeiling | undefined;
	caps: CapabilitiesMessage;
	resolution: Resolution;
	framerate: Framerate;
	offered: OfferedSet;
}

function runningTier(encode: ActiveEncode): Resolution | undefined {
	const [width = 0, height = 0] = encode.resolution.split("x").map(Number);
	if (
		`${width}x${height}` !== encode.resolution ||
		![width, height].every((side) => side >= 128 && side % 2 === 0)
	)
		return undefined;
	const shape = encode.picture_shape;
	if (shape === "match-feed") return orientedTier(width, height);
	if (shape !== undefined && shape !== "vertical" && shape !== "widescreen")
		return undefined;
	const pixels =
		shape === "vertical" ? `${height}x${width}` : encode.resolution;
	return pixels === "640x480" ? "480p" : fromEngineResolution(pixels);
}

function fits(size: Resolution, limit: string): boolean {
	const label = resolutionSchema.safeParse(limit).data;
	const pixels = label ? toEngineResolution(label) : limit;
	const [width = 0, height = 0] = pixels.split("x").map(Number);
	const [w = 0, h = 0] = toEngineResolution(size).split("x").map(Number);
	return (
		/^\d+x\d+$/.test(pixels) &&
		`${width}x${height}` === pixels &&
		w <= width &&
		h <= height
	);
}

// Only an exact camera tuple can supply a label with pixel dimensions.
function deviceMaximum(
	modes: readonly DeviceMode[],
	active: NonNullable<ActiveEncode["capture"]>["active_source"],
): SourceModeCeiling | undefined {
	// A family list can be truncated. The negotiated pad can disprove it,
	// but cannot add a new camera offer or establish a maximum by itself.
	const padRate = active && normalizeFramerateToRung(active.framerate);
	let padAccountedFor = !active;
	let best: SourceModeCeiling | undefined;
	for (const mode of modes) {
		const resolution = fromEngineResolution(`${mode.width}x${mode.height}`);
		if (!resolution) continue;
		for (const framerate of AVAILABLE_FRAMERATES) {
			if (!mode.framerates.includes(framerate)) continue;
			if (
				active &&
				mode.width === active.width &&
				mode.height === active.height &&
				framerate === padRate
			)
				padAccountedFor = true;
			if (
				!best ||
				AVAILABLE_RESOLUTIONS.indexOf(resolution) >
					AVAILABLE_RESOLUTIONS.indexOf(best.resolution) ||
				(resolution === best.resolution && framerate > best.framerate)
			)
				best = { resolution, framerate };
		}
	}
	return padAccountedFor ? best : undefined;
}

// The producer matches automatic UVC capture to the next output codec.
// The scalar kind and selectedInputMode can both name the other family.
function nextStartFamily(program: LiveProgramOutput, saved: ConfigMessage) {
	const { source, pipeline, caps } = program;
	if (source.kind === "hdmi" || source.kind === "camlink")
		return saved.input_mode === undefined ? source.kind : undefined;
	const families = source.inputModes?.filter(
		(row) => row.pipelineId === pipeline,
	);
	if (saved.input_mode !== undefined)
		return families?.find((row) => row.inputMode === saved.input_mode)
			?.inputMode;
	if (!families || families.length < 2) return families?.[0]?.inputMode;
	const codec = saved.video_codec ?? caps.encoder.default_codec;
	const match = codec === "x264" ? "h264" : codec;
	return families.find((row) => row.inputMode === `uvc_${match}`)?.inputMode;
}

/** Compare each omitted axis to its own baseline, never the other preset. */
export function isNativeProgramEdit(
	program: LiveProgramOutput,
	saved: ConfigMessage | undefined,
	edit: Pick<ConfigMessage, "resolution" | "framerate">,
): boolean {
	const { source, inputMode, nativeModes, caps } = program;
	if (
		!saved ||
		program.missingMain ||
		!isChosenSource(source, saved) ||
		saved.pipeline !== program.pipeline ||
		nextStartFamily(program, saved) !== inputMode
	)
		return false;
	const orientation = saved.source_orientation;
	const turned = orientedOutputCaps(orientation, {
		source,
		inputMode,
		platform: caps.platform,
		pipelines: caps.sources,
		takesOrientation: caps.features?.includes("source-orientation") === true,
	});
	const native = (
		resolution: Resolution | undefined,
		framerate: Framerate | undefined,
	) => {
		if (!resolution || !framerate || !AVAILABLE_FRAMERATES.includes(framerate))
			return false;
		if (orientation && turned) {
			// For a turned camera the requested axes are ceilings, not a capture tuple.
			const support = orientedOutputSupport(turned, resolution, framerate);
			const capture = resolveOrientedCapture(turned.turned, orientation, {
				resolution,
				framerate,
			});
			return (
				support.resolution &&
				support.framerate &&
				capture !== undefined &&
				capture.framerate > 0
			);
		}
		if (inputMode === "hdmi" || inputMode === "camlink") {
			return (
				modesByTier(nativeModes).some(([mode]) =>
					mode.framerates.some(
						(rate) => normalizeFramerateToRung(rate) !== undefined,
					),
				) &&
				evaluateDeviceMode({
					modes: nativeModes,
					kind: inputMode,
					resolution,
					framerate,
				}).supported
			);
		}
		return nativeModes.some(
			(mode) =>
				`${mode.width}x${mode.height}` === toEngineResolution(resolution) &&
				mode.framerates.includes(framerate),
		);
	};
	if (
		!native(
			edit.resolution ?? program.resolution,
			edit.framerate ?? program.framerate,
		)
	)
		return false;
	return native(
		edit.resolution ?? saved.resolution,
		edit.framerate ?? saved.framerate,
	);
}

function captureFamily(
	source: CaptureStreamSource,
	codec: string | undefined,
): InputMode | undefined {
	if (source.kind === "hdmi" || source.kind === "camlink")
		return codec === undefined ? source.kind : undefined;
	switch (codec) {
		case "h264":
			return "uvc_h264";
		case "h265":
			return "uvc_h265";
		case "mjpeg":
			return "mjpeg";
		default:
			return undefined;
	}
}

/** Output settings only. Never add a scaled or retimed mode to the camera. */
export function liveProgramOutput(
	caps: CapabilitiesMessage | undefined,
	encode: ActiveEncode | null | undefined,
	sources: readonly StreamSource[] | undefined,
): LiveProgramOutput | undefined {
	const capture = encode?.capture;
	const id = encode?.active_input;
	if (
		!caps?.features?.includes(LIVE_PROGRAM_OUTPUT_FEATURE) ||
		caps.engineUnavailable ||
		caps.engineStarting ||
		encode?.passthrough !== false ||
		encode.route_reason === "passthrough" ||
		!id ||
		!capture ||
		capture.transition ||
		(capture.state !== "normal" && capture.state !== "degraded") ||
		capture.suspension?.kind === "passthrough_source_absent"
	)
		return undefined;

	// Before layout suspension the engine can still name the missing main.
	// The survivor supplies the limits, not a new choice of main camera.
	const missingMain =
		encode.route_reason === "composition" &&
		capture.state === "degraded" &&
		capture.live_inputs.length === 1 &&
		capture.degraded_inputs.some((row) => row.input_id === id);
	const serving = missingMain ? capture.live_inputs[0] : id;
	const source = sources?.find((row) => row.id === serving);
	if (
		source?.origin !== "capture" ||
		source.lost ||
		!source.available ||
		!capture.live_inputs.includes(source.id) ||
		capture.degraded_inputs.some((row) => row.input_id === serving) ||
		(capture.active_source && capture.active_source.input_id !== serving)
	)
		return undefined;

	const resolution = runningTier(encode);
	const framerate = AVAILABLE_FRAMERATES.find(
		(rate) => rate === encode.framerate,
	);
	if (
		!resolution ||
		!framerate ||
		(encode.tier !== undefined && encode.tier !== resolution)
	)
		return undefined;

	// A dual-format row's scalar kind need not be the running capture format.
	const raw = source.kind === "hdmi" || source.kind === "camlink";
	const inputMode = missingMain
		? undefined
		: captureFamily(source, encode.input_codec);
	const family = source.inputModes?.find((row) => row.inputMode === inputMode);
	if (
		!missingMain &&
		(!inputMode ||
			(!family && (source.inputModes?.length || source.kind !== inputMode)))
	)
		return undefined;
	if (
		family &&
		(family.mediaType !==
			(inputMode === "mjpeg"
				? "image/jpeg"
				: `video/x-${encode.input_codec}`) ||
			family.modes.some(
				(mode) =>
					mode.media_type !== undefined && mode.media_type !== family.mediaType,
			))
	)
		return undefined;
	const pipeline = family?.pipelineId ?? source.pipelineId;
	const nativeModes = missingMain
		? []
		: raw
			? source.modes
			: (family?.modes ?? []);
	const cap = caps.sources.find((row) => row.id === pipeline);
	const encoder = caps.encoders?.find((row) => row.codec === encode.codec);
	if (
		!cap?.supports_resolution_override ||
		!cap.supports_framerate_override ||
		!caps.encoder.codecs.includes(encode.codec) ||
		(caps.encoders && !encoder)
	)
		return undefined;

	const offered = intersectCaps(caps.platform, cap, STREAMING_MODE);
	offered.resolutions = AVAILABLE_RESOLUTIONS.filter(
		(size) =>
			fits(size, caps.platform.max_resolution) &&
			(!encoder || fits(size, encoder.max_resolution)),
	);
	if (encoder) {
		offered.framerates = offered.framerates.filter(
			(rate) => rate <= encoder.max_framerate,
		);
	}
	if (
		!offered.resolutions.includes(resolution) ||
		!offered.framerates.includes(framerate)
	)
		return undefined;
	return {
		source,
		missingMain,
		pipeline,
		inputMode,
		nativeModes,
		caps,
		ceiling: deviceMaximum(nativeModes, capture.active_source),
		resolution,
		framerate,
		offered,
	};
}
