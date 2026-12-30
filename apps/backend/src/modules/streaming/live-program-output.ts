import {
	type ActiveEncode,
	LIVE_PROGRAM_OUTPUT_FEATURE,
	SOURCE_ORIENTATION_FEATURE,
} from "@ceraui/cerastream";
import {
	AVAILABLE_FRAMERATES,
	type CaptureInputMode,
	type CaptureStreamSource,
	evaluateDeviceMode,
	fromEngineResolution,
	modesByTier,
	normalizeFramerateToRung,
	orientedOutputCaps,
	orientedOutputSupport,
	orientedTier,
	type Resolution,
	resolutionSchema,
	resolveOrientedCapture,
	type StreamingSetConfigInput,
	type StreamSource,
	toEngineResolution,
} from "@ceraui/rpc";
import type { RuntimeConfig } from "../../helpers/config-schemas.ts";
import { getApplyNowGate } from "./config-change-bridge.ts";
import { changesRunningStream } from "./config-change-candidate.ts";
import type { InflightConfigMarker } from "./config-change-staging.ts";
import {
	captureMode,
	DEVICE_MODE_UNSUPPORTED_ERROR,
} from "./device-mode-guard.ts";
import { findSavedSource } from "./sources.ts";
import { newAttemptId } from "./start-failure-taxonomy.ts";

function fits(resolution: Resolution, limit: string): boolean {
	const label = resolutionSchema.safeParse(limit).data;
	const pixels = label ? toEngineResolution(label) : limit;
	const [width = 0, height = 0] = pixels.split("x").map(Number);
	const [w = 0, h = 0] = toEngineResolution(resolution).split("x").map(Number);
	return (
		/^\d+x\d+$/.test(pixels) &&
		`${width}x${height}` === pixels &&
		w <= width &&
		h <= height
	);
}

function outputTier(encode: ActiveEncode): Resolution | undefined {
	const dimensions = /^([1-9]\d*)x([1-9]\d*)$/.exec(encode.resolution);
	const width = Number(dimensions?.[1]);
	const height = Number(dimensions?.[2]);
	if (!dimensions || width < 128 || height < 128 || width % 2 || height % 2)
		return;
	const tier = orientedTier(width, height);
	if (!tier || (encode.tier !== undefined && encode.tier !== tier)) return;
	if (encode.picture_shape === "match-feed") return tier;
	if (
		encode.picture_shape !== undefined &&
		encode.picture_shape !== "vertical" &&
		encode.picture_shape !== "widescreen"
	)
		return;
	const landscape =
		encode.picture_shape === "vertical"
			? `${height}x${width}`
			: encode.resolution;
	return landscape === "640x480" ? "480p" : fromEngineResolution(landscape);
}

type Axes = Pick<RuntimeConfig, "resolution" | "framerate">;

function nativePair(
	{
		camera,
		family,
		orientation,
		turned,
	}: {
		camera: CaptureStreamSource;
		family: CaptureInputMode | undefined;
		orientation: RuntimeConfig["source_orientation"];
		turned: ReturnType<typeof orientedOutputCaps>;
	},
	axes: Axes,
): boolean {
	const { framerate } = axes;
	const resolution = axes.resolution === "4k" ? "2160p" : axes.resolution;
	if (!resolution || !framerate || !AVAILABLE_FRAMERATES.includes(framerate))
		return false;
	if (turned && orientation) {
		const support = orientedOutputSupport(turned, resolution, framerate);
		const capture = resolveOrientedCapture(turned.turned, orientation, axes);
		return (
			support.resolution &&
			support.framerate &&
			capture !== undefined &&
			capture.framerate > 0
		);
	}
	if (family) {
		return family.modes.some(
			(mode) =>
				`${mode.width}x${mode.height}` === toEngineResolution(resolution) &&
				mode.framerates.includes(framerate),
		);
	}
	// A raw HDMI signal is a ceiling, but an unknown ladder is not a positive offer.
	return (
		(camera.kind === "hdmi" || camera.kind === "camlink") &&
		modesByTier(camera.modes).some(([mode]) =>
			mode.framerates.some(
				(rate) => normalizeFramerateToRung(rate) !== undefined,
			),
		) &&
		evaluateDeviceMode({
			modes: camera.modes,
			kind: camera.kind,
			resolution,
			framerate,
		}).supported
	);
}

function ordinarySource(saved: StreamSource | undefined, encode: ActiveEncode) {
	const id = encode.active_input;
	if (
		encode.capture?.live_inputs.length ||
		encode.capture?.state === "standby" ||
		encode.capture?.transition
	)
		return false;
	return (
		(saved?.origin === "virtual" &&
			saved.id === "test" &&
			(id === "a" || id === "b")) ||
		(saved?.origin === "network" &&
			((saved.id === "rtmp" && id === "rtmp_localhost") ||
				(saved.id === "srt" && id === "srt_port_4000")))
	);
}

type Selection = {
	target: StreamSource | undefined;
	inputMode: RuntimeConfig["input_mode"];
	orientation: RuntimeConfig["source_orientation"];
};

type LiveRefusal =
	| "live_session_mismatch"
	| "live_program_unconfirmed"
	| "live_camera_unconfirmed"
	| "live_output_unconfirmed"
	| "live_format_unconfirmed"
	| "live_capabilities_unconfirmed"
	| "live_route_mismatch"
	| "live_output_mixed"
	| typeof DEVICE_MODE_UNSUPPORTED_ERROR;

/** Undefined keeps native save semantics. Refusals precede every sibling write. */
export function liveProgramChange(
	input: StreamingSetConfigInput,
	config: RuntimeConfig,
	sources: readonly StreamSource[],
	{ target, inputMode, orientation }: Selection,
): InflightConfigMarker | "native" | LiveRefusal | undefined {
	if (
		(input.resolution === undefined && input.framerate === undefined) ||
		!changesRunningStream(input)
	)
		return;
	const program = getApplyNowGate().liveProgram?.();
	// Without an encode the program is unproven, which is not another session.
	if (
		program?.encode &&
		input.temporary_output_for !== undefined &&
		input.temporary_output_for !== program.sessionId
	)
		return "live_session_mismatch";
	if (!program?.caps.features?.includes(LIVE_PROGRAM_OUTPUT_FEATURE)) return;
	const { caps, encode } = program;
	const saved = findSavedSource(config, sources);
	const capture = encode?.capture;
	const id = encode?.active_input;
	if (
		encode?.pipeline_playing !== true ||
		encode.passthrough !== false ||
		encode.route_reason === "passthrough" ||
		!id
	)
		return "live_program_unconfirmed";
	if (saved?.pipelineId === config.pipeline && ordinarySource(saved, encode))
		return;
	// A compositor briefly keeps the missing main's name until suspension.
	// Check the surviving leg's limits without selecting it as a new main.
	const grace =
		encode?.route_reason === "composition" &&
		capture?.state === "degraded" &&
		capture.live_inputs.length === 1 &&
		capture.degraded_inputs.some((row) => row.input_id === id);
	const serving = grace ? capture.live_inputs[0] : id;
	const camera = sources.find((row) => row.id === serving);
	if (
		!capture ||
		capture.transition ||
		(capture.state !== "normal" && capture.state !== "degraded") ||
		capture.suspension?.kind === "passthrough_source_absent" ||
		camera?.origin !== "capture" ||
		camera.lost ||
		!camera.available ||
		!capture.live_inputs.includes(camera.id) ||
		capture.degraded_inputs.some((row) => row.input_id === camera.id) ||
		(capture.active_source && capture.active_source.input_id !== camera.id)
	)
		return "live_camera_unconfirmed";

	const tier = outputTier(encode);
	const rate = AVAILABLE_FRAMERATES.find((value) => value === encode.framerate);
	if (!tier || !rate) return "live_output_unconfirmed";
	const resolution = input.resolution ?? tier;
	const framerate = input.framerate ?? rate;
	const pair = { resolution, framerate };
	const codec = grace ? undefined : encode.input_codec;
	const family = codec === "mjpeg" ? codec : `uvc_${codec}`;
	const mode = camera.inputModes?.find((row) => row.inputMode === family);
	const raw = camera.kind === "hdmi" || camera.kind === "camlink";
	if (
		!grace &&
		(raw
			? codec !== undefined
			: !codec ||
				(!mode && (camera.inputModes?.length || camera.kind !== family)))
	)
		return "live_format_unconfirmed";
	const pipeline = mode?.pipelineId ?? camera.pipelineId;
	const source = caps.sources.find((row) => row.id === pipeline);
	const encoder = caps.encoders?.find((row) => row.codec === encode.codec);
	if (!source || (caps.encoders && !encoder))
		return "live_capabilities_unconfirmed";
	if (
		!source.supports_resolution_override ||
		!source.supports_framerate_override ||
		!AVAILABLE_FRAMERATES.includes(framerate) ||
		!fits(tier, caps.platform.max_resolution) ||
		!fits(resolution, caps.platform.max_resolution) ||
		!caps.encoder.codecs.includes(encode.codec) ||
		(encoder &&
			(!fits(tier, encoder.max_resolution) ||
				!fits(resolution, encoder.max_resolution) ||
				rate > encoder.max_framerate ||
				framerate > encoder.max_framerate))
	)
		return DEVICE_MODE_UNSUPPORTED_ERROR;

	if (input.source !== undefined && target?.origin !== "capture") return;
	const selected =
		input.source !== undefined && target?.origin === "capture"
			? target
			: camera;
	const newCamera =
		selected !== camera &&
		selected.id !== id &&
		(!selected.stableId || selected.stableId !== camera.stableId);
	const newFormat =
		!grace &&
		input.input_mode !== undefined &&
		input.input_mode !== mode?.inputMode &&
		target === camera;
	const route = input.pipeline ?? config.pipeline;
	if (
		(input.pipeline !== undefined &&
			!newCamera &&
			!newFormat &&
			route !== pipeline) ||
		(input.selected_video_input !== undefined &&
			input.selected_video_input !== selected.id)
	)
		return "live_route_mismatch";

	// Only a genuine pick replaces the observed capture family. Even then the
	// live delta inherits missing axes from the program, not the saved preset.
	const nextCodec =
		input.video_codec === undefined ? config.video_codec : input.video_codec;
	const next = captureMode(
		selected,
		route,
		inputMode,
		nextCodec ?? caps.encoder.default_codec,
	);
	const running =
		newCamera || newFormat
			? captureMode(
					selected,
					route,
					inputMode,
					input.video_codec ?? encode.codec,
				)
			: mode;
	const signal = selected.kind === "hdmi" || selected.kind === "camlink";
	const preset = {
		resolution: input.resolution ?? config.resolution,
		framerate: input.framerate ?? config.framerate,
	};
	const turned = orientedOutputCaps(orientation, {
		source: selected,
		inputMode: next?.inputMode,
		platform: caps.platform,
		pipelines: caps.sources,
		takesOrientation:
			caps.features?.includes(SOURCE_ORIENTATION_FEATURE) === true,
	});
	const format = { camera: selected, family: next, orientation, turned };
	if (
		(newCamera || (!grace && target === camera)) &&
		!selected.lost &&
		selected.available &&
		(signal
			? inputMode === undefined && route === selected.pipelineId
			: next !== undefined &&
				running?.inputMode === next.inputMode &&
				running.pipelineId === next.pipelineId) &&
		nativePair(format, pair) &&
		nativePair(format, preset)
	)
		return "native";

	// Never let an output-only edit carry implicit mode clears or another pick.
	if (
		Object.entries(input).some(
			([key, value]) =>
				value !== undefined &&
				key !== "apply_now" &&
				key !== "temporary_output_for" &&
				key !== "resolution" &&
				key !== "framerate",
		)
	)
		return "live_output_mixed";
	return {
		attemptId: newAttemptId(),
		startedAt: Date.now(),
		previous: { resolution: tier, framerate: rate },
		liveOutput: pair,
		candidate: {
			...(input.resolution !== undefined && { resolution }),
			...(input.framerate !== undefined && { framerate }),
		},
	};
}
