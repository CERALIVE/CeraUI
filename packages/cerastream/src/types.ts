import { z } from 'zod';
import { failoverRatePolicyInputSchema } from './capture-status.js';
import {
	DEFAULT_BALANCER,
	DEFAULT_MAX_BITRATE,
	DEFAULT_MIN_BITRATE,
	DEFAULT_SRT_LATENCY,
} from './constants.js';

// Shared domain enums + the unified engine config. Field names are domain-level
// (snake_case, matching the ceracoder config convention) — never engine
// internals (schema.md "Conventions").

export const streamStateSchema = z.enum(['idle', 'starting', 'streaming', 'stopping']);
export type StreamState = z.infer<typeof streamStateSchema>;

export const inputModeSchema = z.enum(['manual', 'auto']);
export type InputMode = z.infer<typeof inputModeSchema>;

// re-used from ceracoder (schema.md §"v1 messages" shared fragments)
export const balancerAlgorithmSchema = z.enum(['adaptive', 'fixed', 'aimd']);
export type BalancerAlgorithm = z.infer<typeof balancerAlgorithmSchema>;

export const mediaClassSchema = z.enum(['video', 'audio']);
export type MediaClass = z.infer<typeof mediaClassSchema>;

export const previewTierSchema = z.enum(['webcodecs', 'webrtc']);
export type PreviewTier = z.infer<typeof previewTierSchema>;

// Which encoder the LIVE preview branch uses. Set through `reload-config`
// (additive) and reported back as the ACTIVE mode on stream status. Applies to
// the NEXT stream session: the preview encoder is fixed when a session graph is
// built, so this never swaps an encoder mid-stream.
export const previewEncodeModeSchema = z.enum(['software', 'hardware']);
export type PreviewEncodeMode = z.infer<typeof previewEncodeModeSchema>;

// Why a `hardware` preview request is encoding in software anyway — a tagged
// union so a consumer branches on `code` and still receives the detail a code
// carries. `property-failure` names the property the element refused, which is
// the difference between "hardware preview is broken" and "this image's encoder
// plugin does not take `rc-mode`". ABSENT is the normal case (software was
// chosen, hardware was delivered, or the board never offered the toggle) — there
// is deliberately no `{code:"none"}` sentinel.
export const previewEncodeFallbackSchema = z.discriminatedUnion('code', [
	z.object({ code: z.literal('factory-missing') }),
	z.object({ code: z.literal('property-failure'), property: z.string() }),
]);
export type PreviewEncodeFallback = z.infer<typeof previewEncodeFallbackSchema>;

// Requested egress video codec (0.4.0, additive). Absent ⇒ the engine picks its
// platform default. Wire values are the codec id strings the encoder caps also
// advertise ("h264"/"h265") — never an encoder element name.
export const videoCodecSchema = z.enum(['h264', 'h265', 'av1']);
export type VideoCodec = z.infer<typeof videoCodecSchema>;

// Same-codec passthrough policy (0.5.0; "on" 0.32.0, feature
// `video-passthrough-on`). Absent ⇒ "auto". Only "on" can pass through: when
// adaptive bitrate is inactive and eligibility holds, else it transcodes and says
// why. "auto", "force" and "off" always transcode. See schema.md.
export const videoPassthroughSchema = z.enum(['auto', 'force', 'off', 'on']);
export type VideoPassthrough = z.infer<typeof videoPassthroughSchema>;

/** Composition presets and free geometry, gated by engine capability. */
export const compositionLayoutSchema = z.enum([
	'pip-top-right',
	'pip-top-left',
	'pip-bottom-right',
	'pip-bottom-left',
	'pbp-left-right',
	'pbp-top-bottom',
	'custom',
]);
export type CompositionLayout = z.infer<typeof compositionLayoutSchema>;

/** Fractions of the output frame; geometry policy is enforced by the engine. */
export const compositionRectSchema = z.object({
	x: z.number(),
	y: z.number(),
	width: z.number(),
	height: z.number(),
});
export type CompositionRect = z.infer<typeof compositionRectSchema>;

/** One secondary capture leg composited with the primary session input. */
export const compositionConfigSchema = z.object({
	secondary_input_id: z.string().min(1),
	layout: compositionLayoutSchema,
	alpha: z.number().min(0).max(1).optional(),
	rect: compositionRectSchema.optional(),
});
export type CompositionConfig = z.infer<typeof compositionConfigSchema>;

// Which surface owns the running bitrate, reported additively on a set-bitrate /
// reload-config response (0.5.0). "encoder" = applied; "source-fixed" = a
// passthrough graph fixes the bitrate at the source, so the request was NOT
// applied (paired with reason "passthrough").
export const bitrateControlSchema = z.enum(['encoder', 'source-fixed']);
export type BitrateControl = z.infer<typeof bitrateControlSchema>;

// Engine-typed capture-device family (0.4.0, additive). CeraUI groups a device
// by the engine's resolved kind (a UVC/USB dongle is uvc_h264/mjpeg, never
// mislabeled HDMI). Absent ⇒ CeraUI falls back to a bus/name heuristic.
export const captureDeviceKindSchema = z.enum([
	'hdmi',
	'uvc_h264',
	'uvc_h265',
	'mjpeg',
	'camlink',
	'raw_video',
	'unknown',
	'audio',
	'test',
	'network',
]);
export type CaptureDeviceKind = z.infer<typeof captureDeviceKindSchema>;

// How a capture device is physically attached (Todo 20, additive). The transport
// tag CeraUI renders beside the product name (e.g. "RØDE NT-USB · USB"). Distinct
// from captureDeviceKind: an HDMI-to-USB dongle is kind:uvc_h264 but transport:usb,
// while the SoC's dedicated HDMI-RX port is transport:hdmi. Absent on a legacy
// producer or when no hint identifies a transport.
export const deviceTransportSchema = z.enum(['usb', 'hdmi', 'bluetooth', 'onboard']);
export type DeviceTransport = z.infer<typeof deviceTransportSchema>;

// Phase of one `change-config` transaction (0.10.0, additive). `applying` is
// published once at entry, then exactly ONE terminal phase for the same
// attempt_id: `applied` (the new config satisfied the outcome gate),
// `reverted` (it did not and the single known-good rollback attempt did), or
// `rollback_failed` (no rollback was possible, or the one attempt also failed —
// the engine is idle, which is the truthful terminal state).
export const configChangePhaseSchema = z.enum([
	'applying',
	'applied',
	'reverted',
	'rollback_failed',
]);
export type ConfigChangePhase = z.infer<typeof configChangePhaseSchema>;

// ---- config sub-schemas (canonical; reused by `start` + the unified config) ----

/** SRT transport config. Mirrors schema.md `start.srt` exactly. */
export const srtConfigSchema = z.object({
	host: z.string(),
	port: z.number().int().min(1).max(65535),
	streamid: z.string().optional(),
	// Continuous device-side latency wired to SRTO_LATENCY, applied on (re)connect.
	latency_ms: z.number().int().min(100).max(10_000),
	// Receiver-advertised ceiling; latency_ms is clamped to it. Additive/optional.
	latency_max_ms: z.number().int().min(100).max(10_000).optional(),
	reduced_packet_size: z.boolean().optional(),
	// SRT FEC packet-filter config (sender full config). Wired to SRTO_PACKETFILTER
	// on (re)connect, but ONLY when receiver_supports_fec is true (G2). Additive.
	fec: z.string().optional(),
	// Receiver affirmatively known FEC-capable; gates `fec`. Additive (default off).
	receiver_supports_fec: z.boolean().optional(),
});
export type SrtConfig = z.infer<typeof srtConfigSchema>;

/** Bitrate / balancer config. Mirrors schema.md `start.bitrate` exactly. */
export const bitrateConfigSchema = z
	.object({
		min_bitrate: z.number().int().min(1),
		max_bitrate: z.number().int().min(1),
		balancer: balancerAlgorithmSchema.default(DEFAULT_BALANCER),
	})
	// Mirrors the Rust dispatch guard: an inverted range can't drive the balancer.
	.refine((b) => b.min_bitrate <= b.max_bitrate, {
		message: 'min_bitrate must not exceed max_bitrate',
		path: ['min_bitrate'],
	});
export type BitrateConfig = z.infer<typeof bitrateConfigSchema>;

/**
 * Audio config section of the unified engine config (0.4.0, additive). Every
 * field is optional, so a legacy caller omits the whole `audio` section and a
 * 0.3.0 engine ignores it. `delay_ms` is signed from birth (positive = audio
 * later, negative = earlier); it is clamped to ±AUDIO_DELAY_MAX_MS when applied,
 * never rejected — so the schema does NOT bound it.
 */
// How the program audio is sourced (0.6.0, additive). "none" = no audio branch
// (video-only TS); "default" = embedded audio for a network source, the selected
// device or a silent track for a capture source; "device" = the selected ALSA
// leg (requires `device`). Absent ⇒ legacy inference from `device`/source kind,
// so a pre-0.6.0 caller keeps working. Replaces leaking pseudo-source strings
// (e.g. "No audio") into `device`.
export const audioModeSchema = z.enum(['none', 'default', 'device']);
export type AudioMode = z.infer<typeof audioModeSchema>;

export const audioBackendSchema = z.enum(['alsa', 'pipewire']);
export type AudioBackend = z.infer<typeof audioBackendSchema>;

/** `embedded` names the selected network source's audio. Tracks are one-based IDs. */
export const audioInputConfigSchema = z.object({
	input_id: z.string(),
	tracks: z.array(z.number().int().min(0).max(255)),
	gain_db: z.number().optional(),
	mute: z.boolean().optional(),
	delay_ms: z.number().int().min(0).max(4_294_967_295).optional(),
	silent: z.boolean().optional(), // 0.27.0: with `silent-source`, a silence leg needing no device lookup
	device: z.string().optional(), // 0.27.0: with `source`, the device (or `embedded`) the Source leg captures
});
export type AudioInputConfig = z.infer<typeof audioInputConfigSchema>;

/** A session's effective audio launch (0.27.0). The wire accepts future tokens too. */
export const AUDIO_LAUNCHES = ['none', 'silence', 'single', 'mix'] as const;

export function isKnownAudioLaunch(value: string): value is (typeof AUDIO_LAUNCHES)[number] {
	return AUDIO_LAUNCHES.some((launch) => launch === value);
}

/**
 * Session audio report (0.27.0, additive) carried by the `start` result and the
 * `status` event. Absent fields are unknown. `audio_device` and `audio_silenced`
 * describe a `single` launch: its fixed device leg (never `silence`) and whether
 * the silence leg is selected.
 */
export const sessionAudioSchema = z.object({
	session_seq: z.number().int().nonnegative().optional(), // increments on every start
	audio_launch: z.string().optional(), // known values: AUDIO_LAUNCHES
	audio_device: z.string().optional(),
	audio_silenced: z.boolean().optional(),
});
export type SessionAudio = z.infer<typeof sessionAudioSchema>;

export const audioConfigSchema = z.object({
	backend: audioBackendSchema.optional(),
	mode: audioModeSchema.optional(),
	device: z.string().optional(), // ALSA capture device id; absent ⇒ test-tone fallback
	codec: z.string().optional(), // audio encoder codec id (e.g. "aac", "opus")
	delay_ms: z.number().int().optional(), // signed A/V-sync delay (clamped at apply)
	inputs: z.array(audioInputConfigSchema).optional(),
});
export type AudioConfig = z.infer<typeof audioConfigSchema>;

/**
 * The program's shape (0.35.0), separate from the camera mode `resolution` opens.
 * Send it only to an engine whose own `features` name `picture-shape`.
 */
export const pictureShapeSchema = z.enum(['widescreen', 'vertical', 'match-feed']);
export type PictureShape = z.infer<typeof pictureShapeSchema>;

/**
 * How the selected USB camera captures (0.36.0): `landscape` (width at least the
 * height, square included) or `portrait`. Start only, and only to an engine whose
 * own `features` name `source-orientation`. It never sets the output shape or size.
 */
export const sourceOrientationSchema = z.enum(['landscape', 'portrait']);
export type SourceOrientation = z.infer<typeof sourceOrientationSchema>;

/**
 * Unified cerastream engine config — the complete shape needed to `start` a
 * stream and the canonical persisted profile. `start` params ARE this config
 * (messages.ts re-exports it), so the wire contract and the stored config can
 * never drift.
 */
export const cerastreamConfigSchema = z.object({
	pipeline: z.string(), // pipeline id / profile name (NOT a Rust graph)
	srt: srtConfigSchema,
	bitrate: bitrateConfigSchema,
	input_id: z.string().optional(), // initial active input; defaults to primary
	codec: videoCodecSchema.optional(), // additive (0.4.0): egress codec; absent ⇒ platform default
	resolution: z.string().optional(), // additive (0.4.0): "WxH" pixel form (never a UI token)
	framerate: z.number().optional(), // additive (0.4.0): fps as a number, e.g. 29.97
	audio: audioConfigSchema.optional(), // additive (0.4.0): audio device/codec/signed delay
	video_passthrough: videoPassthroughSchema.optional(), // additive (0.5.0; on 0.32.0): only on passes through; absent ⇒ auto
	input_mode: captureDeviceKindSchema.optional(), // additive (0.11.0): which MODE family of the selected device to capture in, naming a list-devices modes[].pipeline_kind. Absent ⇒ the engine's precedence pick (h265 → h264 → mjpeg → raw). The ONLY way to reach the non-precedence family of a dual-format camera; a family the device does not expose is a typed cerastream.params.invalid, never a silent fallback
	composition: compositionConfigSchema.optional(),
	failover_rate_policy: failoverRatePolicyInputSchema.optional(),
	picture_shape: pictureShapeSchema.optional(), // 0.35.0: naming it locks the encoded size for the whole stream
	locked_size: z.string().optional(), // 0.35.0: "WxH" a restore re-sends with its picture_shape; Start only
	source_orientation: sourceOrientationSchema.optional(), // 0.36.0: positional element 15; Start only
});
export type CerastreamConfig = z.infer<typeof cerastreamConfigSchema>;
export type PartialCerastreamConfig = z.input<typeof cerastreamConfigSchema>;

// convenience defaults for building a config client-side
export const DEFAULT_BITRATE_CONFIG = {
	min_bitrate: DEFAULT_MIN_BITRATE,
	max_bitrate: DEFAULT_MAX_BITRATE,
	balancer: DEFAULT_BALANCER,
} as const;

export const DEFAULT_SRT_LATENCY_MS = DEFAULT_SRT_LATENCY;

// ---- capture device (list-devices result + device event) ----
export const captureCapSchema = z.object({
	width: z.number().int().optional(),
	height: z.number().int().optional(),
	framerate: z.string().optional(), // e.g. "30/1"
	media_type: z.string().optional(), // e.g. "video/x-h265"; additive, absent on legacy producers
});
export type CaptureCap = z.infer<typeof captureCapSchema>;

// One startable capture MODE family of a device (0.11.0, additive).
//
// A capture device is not necessarily one format family: the DJI Osmo Pocket 3
// exposes H.264 AND MJPEG on the SAME /dev/video1 node (selection is a
// VIDIOC_S_FMT pixelformat choice, not a different node). The scalar
// captureDevice.kind can only name ONE family, so before this contract a
// dual-format camera was classified uvc_h264 by precedence and its MJPEG ladder
// was unreachable — visible, but impossible to start.
//
// pipeline_kind is exactly what a caller echoes back as start.input_mode to drive
// the device in this family. caps is the ladder for THIS family ALONE, never the
// device-wide union: on the Osmo, H.264 offers 4K at 60/50/48 fps while MJPEG
// tops out at 30, so a merged list would advertise 4K60 MJPEG — a mode the device
// cannot deliver.
export const captureModeSchema = z.object({
	media_type: z.string(), // e.g. "image/jpeg"
	pipeline_kind: captureDeviceKindSchema, // the value start.input_mode takes to select this mode
	caps: z.array(captureCapSchema), // the {w × h × framerate} ladder for THIS media type only
});
export type CaptureMode = z.infer<typeof captureModeSchema>;

export const captureDeviceSchema = z.object({
	input_id: z.string(), // stable id used by switch-input
	device_path: z.string(), // e.g. /dev/video0 (dedup key)
	display_name: z.string(),
	media_class: mediaClassSchema,
	caps: z.array(captureCapSchema).optional(),
	kind: captureDeviceKindSchema.optional(), // additive (0.4.0): engine-typed device family; absent on legacy producers. A dual-format device reports its HIGHEST-PRECEDENCE family here; the full set is `modes`
	modes: z.array(captureModeSchema).optional(), // additive (0.11.0): every startable mode family, each with its OWN caps ladder; absent on legacy producers, on audio rows, and on a device with no probed caps. When present it ALWAYS contains the family named by `kind`, first
	alsa_card_id: z.string().optional(), // additive: ALSA card id for media_class:audio devices only; absent on video + legacy producers
	product_name: z.string().optional(), // additive (Todo 20): real product name, deduped with a #N suffix when shared; absent ⇒ use display_name
	transport: deviceTransportSchema.optional(), // additive (Todo 20): how the device is attached; absent on legacy producers
	stable_id: z.string().optional(), // additive (Todo 20): reboot-stable hardware identity, distinct from input_id/device_path
	physical_group_id: z.string().optional(), // additive (0.10.0, ADR-0008): `usb:<topology-token>` shared by one physical device's rows; absent on non-USB + legacy producers, and an absent group NEVER matches
	hardware_serial: z.string().optional(), // additive (0.10.0, ADR-0008): USB serial, DIAGNOSTIC ONLY — vendors ship placeholder serials, so never match/group/select on it
	device_address: z.string().optional(), // additive: the address the node's provider advertises, carried verbatim; the engine attaches no meaning to it, so the consumer owning the address space is the one that matches on it. Absent unless a provider published one
});
export type CaptureDevice = z.infer<typeof captureDeviceSchema>;

// ---- transport telemetry (srt-stats event payload) ----
export const srtStatsSchema = z.object({
	rtt_ms: z.number(),
	send_buffer: z.number().int(),
	pkt_loss: z.number(),
});
export type SrtStats = z.infer<typeof srtStatsSchema>;
