/**
 * Streaming configuration and status Zod schemas
 */
// Import producer-owned schemas through the workspace client's browser-safe
// subpath exports. The root also exports the Unix socket transport, which
// must stay out of the frontend bundle.
import { failoverRatePolicyInputSchema } from '@ceraui/cerastream/capture-status';
import {
	COMPOSITION_FEATURE,
	COMPOSITION_GEOMETRY_FEATURE,
	COMPOSITION_RECT_MIN,
	LIVE_PROGRAM_OUTPUT_FEATURE,
	PICTURE_SHAPE_FEATURE,
	SOURCE_ORIENTATION_FEATURE,
} from '@ceraui/cerastream/constants';
import { rpcErrorSchema } from '@ceraui/cerastream/envelope';
import {
	audioMixCapsSchema,
	audioMixStateSchema,
	audioMixUpdateSchema,
	type EncoderCapability,
	encoderCapabilitySchema,
	encoderCapsSchema,
	platformCapsSchema,
	videoSourceCapSchema,
} from '@ceraui/cerastream/messages';
import {
	audioInputConfigSchema,
	balancerAlgorithmSchema,
	type CompositionConfig,
	type CompositionLayout,
	type CompositionRect,
	compositionConfigSchema,
	compositionLayoutSchema,
	compositionRectSchema,
	type PictureShape,
	pictureShapeSchema,
	type SourceOrientation,
	sourceOrientationSchema,
} from '@ceraui/cerastream/types';
import { z } from 'zod';
import { configChangeResultSchema } from './config-change.schema';
import {
	startFailureSchema,
	stopResultSchema,
	streamStopCauseSchema,
} from './streaming-lifecycle.schema';
import { regulatoryCountrySchema } from './wifi.schema';

export {
	balancerAlgorithmSchema,
	COMPOSITION_FEATURE,
	COMPOSITION_GEOMETRY_FEATURE,
	COMPOSITION_RECT_MIN,
	type CompositionConfig,
	type CompositionLayout,
	type CompositionRect,
	compositionConfigSchema,
	compositionLayoutSchema,
	compositionRectSchema,
	type EncoderCapability,
	encoderCapabilitySchema,
	encoderCapsSchema,
	failoverRatePolicyInputSchema,
	LIVE_PROGRAM_OUTPUT_FEATURE,
	PICTURE_SHAPE_FEATURE,
	type PictureShape,
	pictureShapeSchema,
	platformCapsSchema,
	SOURCE_ORIENTATION_FEATURE,
	type SourceOrientation,
	sourceOrientationSchema,
	videoSourceCapSchema,
};

// Free geometry is placed on the preview; it is never a one-tap preset.
export const COMPOSITION_LAYOUTS = compositionLayoutSchema.options.filter(
	(layout) => layout !== 'custom',
);

const [firstCompositionLayout] = COMPOSITION_LAYOUTS;
if (firstCompositionLayout === undefined)
	throw new Error('compositionLayoutSchema advertises no layout options');
export const COMPOSITION_LAYOUT_DEFAULT: CompositionLayout = firstCompositionLayout;

/**
 * The composition as the device saves it, echoes it and restores it: with the
 * hardware identity of its second camera, because `secondary_input_id` is a
 * number the kernel gives to another camera once this one is gone. The device
 * sets the identity itself, and the engine is never sent it. Absent when the
 * engine named none.
 */
export const savedCompositionSchema = compositionConfigSchema.extend({
	secondary_stable_id: z.string().optional(),
});
export type SavedComposition = z.infer<typeof savedCompositionSchema>;

const RECT_UNIT = 10_000;

/**
 * Where the compositor puts the second input for a preset: half of each axis and
 * a 5% margin for the four insets (`gstrgacompositor.c`). In whole
 * ten-thousandths, so every value is exact. Shared by the backend, which turns a
 * preset into `custom` from the device's own layout, and the designer.
 */
export function presetRect(layout: Exclude<CompositionLayout, 'custom'>): CompositionRect {
	const half = RECT_UNIT / 2;
	const margin = RECT_UNIT / 20;
	const far = RECT_UNIT - margin - half;
	const rect = (x: number, y: number, width: number, height: number) => ({
		x: x / RECT_UNIT,
		y: y / RECT_UNIT,
		width: width / RECT_UNIT,
		height: height / RECT_UNIT,
	});
	switch (layout) {
		case 'pip-top-right':
			return rect(far, margin, half, half);
		case 'pip-top-left':
			return rect(margin, margin, half, half);
		case 'pip-bottom-right':
			return rect(far, far, half, half);
		case 'pip-bottom-left':
			return rect(margin, far, half, half);
		case 'pbp-left-right':
			return rect(half, 0, RECT_UNIT - half, RECT_UNIT);
		case 'pbp-top-bottom':
			return rect(0, half, RECT_UNIT, RECT_UNIT - half);
	}
}

/**
 * The engine's own admission rule for a free rectangle (fractions of the output
 * frame): finite, inside the frame, every side at least `COMPOSITION_RECT_MIN`.
 * Shared by the backend's save gate and the designer's clamp.
 */
export function compositionRectFits(rect: CompositionRect): boolean {
	const { x, y, width, height } = rect;
	return (
		[x, y, width, height].every((value) => Number.isFinite(value) && value >= 0) &&
		x + width <= 1 &&
		y + height <= 1 &&
		width >= COMPOSITION_RECT_MIN &&
		height >= COMPOSITION_RECT_MIN
	);
}

export const COMPOSITION_ALPHA_MIN = 0;
export const COMPOSITION_ALPHA_MAX = 1;

/**
 * Canonical bitrate range — SINGLE SOURCE OF TRUTH (Task 14).
 *
 * DECISION: keep the hardware-accurate range (500–50000 kbps) as the canonical
 * VALIDATION bound applied on both FE + BE. The encoder engine can legitimately
 * drive bitrates across this full window, so rejecting values inside it would drop
 * valid hardware states. The narrower 2000–12000 window is the PRACTICAL UI DEFAULT
 * used to seed the slider — it is a UX hint, NOT a validation gate.
 *
 * - BITRATE_MIN / BITRATE_MAX            → hardware limit, used by zod validation.
 * - BITRATE_DEFAULT_MIN / BITRATE_DEFAULT_MAX → practical slider default for the UI.
 *
 * FE slider bounds + FE validation MUST derive from these constants (no literals).
 */
export const BITRATE_MIN = 500;
export const BITRATE_MAX = 50000;
export const BITRATE_DEFAULT_MIN = 2000;
export const BITRATE_DEFAULT_MAX = 12000;

export const SRT_LATENCY_MIN = 100;
export const SRT_LATENCY_MAX = 10000;

// SRTLA egress latency FLOOR (T2). The schema VALIDATION min stays at
// SRT_LATENCY_MIN (100) so a legacy sub-2s config still parses on boot — do NOT
// raise it — but the effective latency is floored to this value at every layer
// (FE slider, backend setConfig/start clamps, device.setProfile, config load).
export const SRTLA_MIN_LATENCY_MS = 2000;

export const AUDIO_DELAY_MIN = -2000;
export const AUDIO_DELAY_MAX = 2000;

// Canonical SRTLA/SRT port range. FE port validation derives from these via the
// ValidationAdapter (no inline literals); srtla_port below references them too.
export const PORT_MIN = 1;
export const PORT_MAX = 65535;

// Audio codec enum. `pcm` was retired in C5 (coherence-contract-pass): it was
// never a real egress codec — no relay transport can carry raw PCM (all three
// are MPEG-TS) — so it only ever caused schema-vs-catalog drift. A persisted
// legacy `acodec: "pcm"` is coerced to "aac" at config load (backend
// `coerceLegacyAcodec`); this enum is now the strict egress set.
export const audioCodecSchema = z.enum(['opus', 'aac']);
export type AudioCodec = z.infer<typeof audioCodecSchema>;

// WHICH capture format a device's leg negotiates (cerastream schema 0.11.0
// `input_mode`). Deliberately NOT `deviceKindSchema`: that enum also carries
// CeraUI's own coarse `usb`/`other` guesses from the v4l2 display-name
// heuristic, which name no engine `InputKind` and would be refused as invalid
// params. Typed against exactly what the engine accepts. Declared this early
// because `streamingConfigInputSchema` references it.
export const inputModeSchema = z.enum([
	'audio',
	'hdmi',
	'uvc_h264',
	'uvc_h265',
	'mjpeg',
	'camlink',
	'test',
	'network',
	'raw_video',
	'unknown',
]);
export type InputMode = z.infer<typeof inputModeSchema>;

// WHICH encoder family the device-local PREVIEW branch is built with (cerastream
// `PreviewEncodeMode`). The SINGLE declaration of this vocabulary in this
// package: the persisted operator REQUEST (`previewEncode`, below) and the live
// engine REPORT (`previewEncoderRealizedSchema.mode`, status.schema.ts) are two
// different facts that must never drift apart in spelling. Declared here because
// status.schema.ts already imports from this module — the reverse would cycle.
export const previewEncodeModeSchema = z.enum(['software', 'hardware']);
export type PreviewEncodeMode = z.infer<typeof previewEncodeModeSchema>;

// Alias for frontend compatibility
export type AudioCodecs = 'aac' | 'opus';

// ─── Transport × audio-codec compatibility (C5) ──────────────────────────────
//
// Every relay transport CeraUI can egress over — srtla, srt, and rist — is an
// MPEG-TS carrier, and the BELABOX-lineage / OBS receivers on the far end expect
// AAC-in-TS. The engine's Opus path (`opusenc`) has ZERO golden coverage
// (cerastream `docs/CRATES.md`), so Opus egress is unproven end-to-end over any
// of these transports. This map is the SINGLE source of truth for which audio
// codecs are allowed per relay transport: the backend `streaming.start` gate
// reads it, and the frontend `ValidationAdapter` re-exports the helper to gate
// the codec picker (todo 21). Do not hardcode this map anywhere outside this
// package.
export const TRANSPORT_AUDIO_CODECS = {
	srtla: ['aac'],
	srt: ['aac'],
	rist: ['aac'],
} as const satisfies Record<RelayProtocol, readonly AudioCodec[]>;

// Stable structured code returned by streaming.start when the effective audio
// codec is not allowed for the effective relay transport.
export const AUDIO_CODEC_UNSUPPORTED_TRANSPORT = 'audio_codec_unsupported_transport';

/** True when `codec` may be carried over `protocol`'s MPEG-TS transport (C5). */
export function audioCodecAllowedForTransport(codec: AudioCodec, protocol: RelayProtocol): boolean {
	return (TRANSPORT_AUDIO_CODECS[protocol] as readonly AudioCodec[]).includes(codec);
}

// Typed audio-source model (Task 4/6). `id` is the EXACT current `asrc` wire string
// (e.g. "USB audio"), so `config.asrc` semantics are unchanged; `kind` distinguishes
// a real capture device from the two pseudo-sources; `labelKey` is an i18n key for
// the pseudo-sources only (device entries carry no key — hardware names are never
// translated). Broadcast beside the legacy `asrcs: string[]`, which REMAINS for
// back-compat. Additive + optional everywhere it is carried.
// Sentinel `asrc` wire value selecting the "Auto" audio source — the T5 resolver
// picks the concrete device at start/idle-preview (embedded → HDMI → Cam Link →
// USB same-physical-device → pipeline-default). Additive: the constant is the EXACT wire
// string, so `config.asrc === AUDIO_SOURCE_AUTO` opts into auto resolution.
export const AUDIO_SOURCE_AUTO = 'Auto';

// CeraUI stores picker ids; only the engine adapter resolves them to input_id.
export const audioInputSettingSchema = audioInputConfigSchema.omit({ input_id: true }).extend({
	id: z.string(),
	tracks: z.array(z.number()),
	gain_db: z.number(),
	mute: z.boolean().default(false),
	delay_ms: z.number(),
});
export type AudioInputSetting = z.infer<typeof audioInputSettingSchema>;

export function defaultAudioInput(id: string): AudioInputSetting {
	return { id, tracks: [1], gain_db: 0, mute: false, delay_ms: 0 };
}

/**
 * The audio mix with `primary` in it: the one rule the backend (Start, live and
 * idle admission, an explicit pick) and the Live strips share. A primary outside
 * the saved mix joins first on Track 1; in a full mix it takes the place and the
 * tracks of `previous`, the primary it replaces, or of the first entry (the UI
 * saves the primary first) when `previous` is not in the mix.
 */
export function audioMixWithPrimary(
	saved: readonly AudioInputSetting[] | null | undefined,
	primary: string | undefined,
	maxInputs: number,
	previous?: string,
): AudioInputSetting[] | undefined {
	if (!saved?.length) return undefined;
	if (primary === undefined || saved.some((input) => input.id === primary)) return [...saved];
	if (saved.length < maxInputs) return [defaultAudioInput(primary), ...saved];
	const replaced = saved.find((input) => input.id === previous) ?? saved[0];
	return [
		{ ...defaultAudioInput(primary), tracks: [...(replaced?.tracks ?? [1])] },
		...saved.filter((input) => input !== replaced),
	];
}

export const audioRemovalRevisionSchema = z
	.string()
	.min(1)
	.max(128)
	.regex(/^[A-Za-z0-9_-]+$/);

export const setAudioMixInputSchema = audioMixUpdateSchema
	.omit({ input_id: true })
	.extend({
		id: z.string(),
		delay_ms: z.number().optional(),
		// One strip's membership or track edit; the device composes it on its own saved
		// mix, and it applies at the next start.
		include: z.boolean().optional(),
		track: z.object({ number: z.number().int(), on: z.boolean() }).optional(),
		removal_revision: audioRemovalRevisionSchema.exactOptional(),
	})
	.refine(
		(input) =>
			input.removal_revision === undefined ||
			(input.include === false &&
				!Object.hasOwn(input, 'track') &&
				!Object.hasOwn(input, 'gain_db') &&
				!Object.hasOwn(input, 'mute') &&
				!Object.hasOwn(input, 'delay_ms')),
		{ path: ['removal_revision'], message: 'A removal revision requires include:false alone' },
	);
export const setAudioMixOutputSchema = z.object({
	success: z.boolean(),
	applied: audioMixStateSchema.omit({ input_id: true }).extend({ id: z.string() }).optional(),
	applies_next_start: z.boolean().optional(),
	error: z.string().optional(),
	engine_error: rpcErrorSchema.shape.error.optional(),
});
export type SetAudioMixInput = z.infer<typeof setAudioMixInputSchema>;
export type SetAudioMixOutput = z.infer<typeof setAudioMixOutputSchema>;

// The `auto` kind (T5) is APPENDED to the existing variants: it tags the "Auto"
// pseudo-source. Existing variants (device/none/pipeline_default) are unchanged and
// in their original order, so a legacy audio-source list still parses.
export const audioSourceKindSchema = z.enum(['device', 'none', 'pipeline_default', 'auto']);
export type AudioSourceKind = z.infer<typeof audioSourceKindSchema>;

// Physical transport tag for a device source (cerastream Todo 20). Mirrors the
// binding `deviceTransportSchema`; rendered beside the product name as
// `<Product Name> · USB`.
export const audioTransportSchema = z.enum(['usb', 'hdmi', 'bluetooth', 'onboard']);
export type AudioTransport = z.infer<typeof audioTransportSchema>;

// The SCO codec a Bluetooth microphone negotiated. CVSD is the narrowband
// mandatory codec (8 kHz mono); mSBC is HFP 1.6 wideband (16 kHz mono). Nothing
// else can ride a `PROFILE=sco` capture leg, so the enum is closed.
export const bluetoothMicCodecSchema = z.enum(['cvsd', 'msbc']);
export type BluetoothMicCodec = z.infer<typeof bluetoothMicCodecSchema>;

// The NEGOTIATED quality of a device source, present ONLY when the device
// actually reported it. Its absence is the honest "we do not know yet" state
// the UI renders as a ceiling ("up to 16 kHz mono") rather than a claim — a
// fabricated rate here would be the same class of lie as rendering a busy/idle
// encoder core as a percentage.
export const audioSourceQualitySchema = z.object({
	codec: bluetoothMicCodecSchema,
	sample_rate_hz: z.number().int().positive(),
	channels: z.number().int().positive(),
});
export type AudioSourceQuality = z.infer<typeof audioSourceQualitySchema>;

// Why a LISTED audio source cannot be selected. Closed on purpose: every member
// needs its own operator copy, and a free string would let a machine token reach
// the picker. `engine_update_required` is the todo-16 feature gate — the device
// has a working Bluetooth capture PCM but the engine does not advertise the
// `audio-pcm-spec` token, so it could not be told which PCM to open.
export const AUDIO_SOURCE_UNAVAILABLE_REASONS = {
	ENGINE_UPDATE_REQUIRED: 'engine_update_required',
} as const;
export const audioSourceUnavailableReasonSchema = z.enum([
	AUDIO_SOURCE_UNAVAILABLE_REASONS.ENGINE_UPDATE_REQUIRED,
]);
export type AudioSourceUnavailableReason = z.infer<typeof audioSourceUnavailableReasonSchema>;

export const audioSourceSchema = z.object({
	id: z.string(),
	kind: audioSourceKindSchema,
	labelKey: z.string().optional(),
	// Verbatim hardware name for a device source (never translated). Additive +
	// optional: pseudo-sources (none/pipeline_default/auto) carry `labelKey`
	// instead; a legacy device entry with no label still parses.
	label: z.string().optional(),
	// Real product name from the engine (cerastream Todo 20 `product_name`),
	// deduped with a #N suffix upstream. Additive + optional — a legacy entry
	// without it falls back to `label`.
	product_name: z.string().optional(),
	// Physical transport tag rendered beside the product name.
	transport: audioTransportSchema.optional(),
	// The opaque ALSA PCM string the engine opens for this source (todo 4's
	// `AlsaPcmSpec::Opaque`), e.g. `bluealsa:DEV=AA:BB:CC:DD:EE:FF,PROFILE=sco`.
	// Present only for a source that is NOT a kernel card; a card source keeps
	// its `hw:CARD=` form resolved backend-side and carries nothing here.
	pcm_spec: z.string().optional(),
	quality: audioSourceQualitySchema.optional(),
	// Present ONLY on a listed-but-unselectable row. The whole `audio_sources`
	// array is replaced on every broadcast, so present-only-when-true carries no
	// latch risk here (unlike a per-key merged field such as `policy_route_missing`).
	unavailable_reason: audioSourceUnavailableReasonSchema.optional(),
	// Reboot-stable hardware identity (cerastream Todo 20 `stable_id`). The UI
	// selection binds to this; the persisted `config.asrc` wire value is
	// unchanged (still the asrc key), so the engine ALSA path is untouched.
	stable_id: z.string().optional(),
	// The raw hardware descriptor `label` was cleaned from — the ALSA longname
	// with its `at <bus-path>, <speed> speed` tail and full legal manufacturer
	// name. Diagnostic-only: rendered as a tooltip/secondary line, never as the
	// primary label. Absent when the raw string needed no cleaning.
	detail: z.string().optional(),
});
export type AudioSource = z.infer<typeof audioSourceSchema>;

// Resolution and framerate types for pipeline overrides
export const resolutionSchema = z.enum(['480p', '720p', '1080p', '1440p', '2160p', '4k']);
export type Resolution = z.infer<typeof resolutionSchema>;

// Legal framerate rungs (VALIDATION / persistence ladder). 23.98 (24000/1001,
// NTSC-film) + 24 (cine) added so a device advertising film rates validates.
// `AVAILABLE_FRAMERATES` (the UI-offered + normalizer SNAP ladder below) is
// DELIBERATELY left at the pre-existing 6 rungs: adding the film rungs there would
// flip normalizeFramerateToRung('24000/1001')/(24) from the documented fail-closed
// `undefined` to a snapped value. Expanding that ladder is a downstream concern.
export const framerateSchema = z.union([
	z.literal(23.98),
	z.literal(24),
	z.literal(25),
	z.literal(29.97),
	z.literal(30),
	z.literal(50),
	z.literal(59.94),
	z.literal(60),
]);
export type Framerate = z.infer<typeof framerateSchema>;

// Egress video codec selection (Todo 19). Mirrors the cerastream StartParams
// `codec` wire enum (h264|h265). Additive/optional everywhere it is used — absent
// means "let the engine pick the platform default codec".
export const videoCodecSchema = z.enum(['h264', 'h265']);

// Only `on`, the operator's choice, sends the camera's own stream; an older CeraUI
// drops the unknown value on load and falls back to `auto`, which re-encodes.
export const videoPassthroughSchema = z.enum(['auto', 'force', 'off', 'on']);
export type VideoPassthrough = z.infer<typeof videoPassthroughSchema>;
export type VideoCodec = z.infer<typeof videoCodecSchema>;

// Engine audio backend. Mirrors the cerastream `audioBackendSchema` / StartParams
// `audio.backend` wire enum (alsa|pipewire) — the SAME kind of mirror as
// `videoCodecSchema` above, and CeraUI-owned for the SAME reason: this package
// must stay browser-safe and avoid the `@ceraui/cerastream` transport. Drift is caught at compile time instead, by the S6
// assertion in `apps/backend/src/modules/streaming/cerastream-wire-skew.ts`.
//
// It is ADDITIVE-OPTIONAL everywhere it is used, and ABSENT IS NOT A DEFAULT: an
// absent selection means CeraUI serializes NO backend key at all and the ENGINE'S
// OWN persisted default governs (shipped: pipewire). A CeraUI-side default
// constant would silently revert every existing config to whatever this file
// happened to name, which is precisely what must not happen.
export const audioBackendSchema = z.enum(['alsa', 'pipewire']);
export type AudioBackend = z.infer<typeof audioBackendSchema>;

// Resolution token ↔ engine "WxH" pixel-pair map (Todo 19). These dimensions MUST
// match cerastream's `Resolution::dims()` table EXACTLY
// (crates/cerastream-core/src/graph/spec.rs) so the device round-trips bijectively
// with the engine's realized encode dimensions (Todo 18 depends on this):
//   480p→852x480, 720p→1280x720, 1080p→1920x1080, 1440p→2560x1440, 2160p→3840x2160.
// '4k' is an ALIAS for '2160p': both map to "3840x2160" on toEngineResolution, but
// fromEngineResolution("3840x2160") returns ONLY the canonical '2160p' — never
// '4k'. This asymmetry is deliberate: canonical tokens are bijective; '4k' is a
// convenience alias that collapses onto '2160p' on the reverse mapping.
export const RESOLUTION_ENGINE_DIMS: Record<Resolution, string> = {
	'480p': '852x480',
	'720p': '1280x720',
	'1080p': '1920x1080',
	'1440p': '2560x1440',
	'2160p': '3840x2160',
	'4k': '3840x2160',
};

// Canonical reverse map — one canonical token per "WxH". '4k' is intentionally
// omitted so "3840x2160" resolves to the canonical '2160p' (documented asymmetry).
const ENGINE_DIMS_TO_RESOLUTION: Record<string, Resolution> = {
	'852x480': '480p',
	'1280x720': '720p',
	'1920x1080': '1080p',
	'2560x1440': '1440p',
	'3840x2160': '2160p',
};

/** Map a resolution token to the engine's "WxH" pixel form. Total on Resolution. */
export function toEngineResolution(token: Resolution): string {
	return RESOLUTION_ENGINE_DIMS[token];
}

/**
 * Map an engine "WxH" pixel form back to the canonical resolution token, or
 * `undefined` for an unknown dimension. Never returns '4k' (see the map comment).
 */
export function fromEngineResolution(wxh: string): Resolution | undefined {
	return ENGINE_DIMS_TO_RESOLUTION[wxh];
}

// Streaming configuration input schema
export const streamingConfigInputSchema = z.object({
	delay: z.number().int().min(AUDIO_DELAY_MIN).max(AUDIO_DELAY_MAX).optional(),
	srt_latency: z.number().int().min(SRT_LATENCY_MIN).max(SRT_LATENCY_MAX).optional(),
	pipeline: z.string().optional(),
	acodec: audioCodecSchema.optional(),
	relay_server: z.string().optional(),
	relay_account: z.string().optional(),
	relay_streamid_override: z.string().optional(),
	relay_protocol: relayProtocolSchema.optional(),
	srtla_addr: z.string().optional(),
	srtla_port: z.number().int().min(PORT_MIN).max(PORT_MAX).optional(),
	srt_streamid: z.string().optional(),
	// endpointId of the operator-selected platform-pushed ingest slot (T18/T19).
	// Identity is the endpointId, never host+port — the selection follows the
	// stable id across re-pushes that move the slot to a new host/port.
	selected_ingest_endpoint: z.string().optional(),
	asrc: z.string().optional(),
	audio_inputs: z.array(audioInputSettingSchema).nullable().optional(),
	// An explicit audio-picker pick of `asrc`: the backend adds it to the saved
	// mix against its own current mix and main input (`audioMixWithPrimary`).
	audio_pick: z.boolean().optional(),
	bitrate_overlay: z.boolean().optional(),
	max_br: z.number().int().min(BITRATE_MIN).max(BITRATE_MAX).optional(),
	balancer: balancerAlgorithmSchema.optional(),
	autostart: z.boolean().optional(),
	resolution: resolutionSchema.optional(),
	framerate: framerateSchema.optional(),
	// Operator-ordered video-source preference (input_id list, most-preferred
	// first). Governs operator-initiated switching only — the engine's
	// auto-failover is sticky and does NOT consult this list (Task 11).
	source_preference: z.array(z.string()).optional(),
	// Egress video codec + operator-selected video input_id (Todo 19). Both
	// additive/optional: absent codec → engine platform default; absent input →
	// engine default source. `selected_video_input` is a capture-device input_id.
	// On settings saves, null clears the saved codec; omission leaves it alone.
	video_codec: videoCodecSchema.nullable().optional(),
	selected_video_input: z.string().optional(),
	// Same-codec passthrough policy (auto/force/off), sent to the engine at start
	// (cerastream Todo 16). Additive-optional; absent = auto.
	video_passthrough: videoPassthroughSchema.optional(),
	// Device-first operator source selection (StreamSource id, see
	// sources.schema.ts). The backend derives `pipeline` + `selected_video_input`
	// from it (T3). Additive-optional; absent = the legacy
	// pipeline/selected_video_input path. Carried here so oRPC input validation
	// accepts `setConfig({ source })` (T13) — the contract consumes this schema.
	source: z.string().optional(),
	// SRT receive-profile tuning (Tasks 18/19). FEC is device-side
	// SRTO_PACKETFILTER, only ever enabled against a FEC-capable CeraLive
	// receiver; recovery preference routes to the L1 (standard) vs L2/Classic
	// (bandwidth-saver) receiver listener. Both additive-optional.
	fec_enabled: z.boolean().optional(),
	recovery_mode: streamRecoveryPreferenceSchema.optional(),
	// Which capture format the SELECTED device's leg is opened under, for a
	// device that exposes more than one (see `inputModeSchema`). Additive-optional;
	// absent hands the choice back to the engine's own precedence, which is H.264
	// first — the unchanged behaviour for every device and every existing caller.
	input_mode: inputModeSchema.optional(),
	// Which encoder family the device-local preview branch is built with. This
	// persisted value is the SINGLE source of the operator's preference — the
	// engine reports what it REALIZED (`preview_encoder_realized`) but never what
	// was asked for. The backend replays it to the engine before the next start;
	// the engine fixes the preview encoder when it builds the main graph, so a
	// change NEVER touches a live stream. Additive-optional; absent leaves the
	// engine's own default (software), which is what every device does today.
	previewEncode: previewEncodeModeSchema.optional(),
	// Engine audio backend override. Additive-optional and CAPABILITY-GATED: the
	// backend accepts a value only while the engine's capability payload lists it
	// as supported, so a selection can never name a backend the device cannot
	// honour. Absent means the operator stated nothing — CeraUI then sends NO
	// backend key and the engine's own default governs.
	audio_backend: audioBackendSchema.optional(),
	// Sender-owned input policy for capture failover. The producer schema is closed
	// so this config can never persist an engine value it would reject.
	failover_rate_policy: failoverRatePolicyInputSchema.optional(),
	// The program's shape, its own setting beside `resolution` (which still picks
	// the camera mode). Saved for every engine; sent only to one that advertises
	// `picture-shape`. Absent reads as widescreen.
	picture_shape: pictureShapeSchema.optional(),
	// Two-leg PiP/PbP composition, gated on the engine's `composition` feature
	// token. `null` is an explicit CLEAR — absent means "leave the persisted value
	// alone", so without it an operator could never turn composition back off.
	composition: compositionConfigSchema.nullable().optional(),
	// Places the second input: the backend writes `layout: 'custom'` and this
	// rectangle onto the composition IT has saved, so a placement never carries
	// the sender's possibly stale copy of the other composition fields.
	composition_rect: compositionRectSchema.optional(),
	// Changes only the stated fields of the saved composition (layout, second
	// input, opacity), merged by the backend onto the composition it has saved,
	// for the same reason. A preset drops the rectangle; `custom` takes the
	// device's own preset rectangle.
	composition_patch: compositionConfigSchema.omit({ rect: true }).partial().optional(),
});
export type StreamingConfigInput = z.infer<typeof streamingConfigInputSchema>;

const streamingConfigPatchSchema = streamingConfigInputSchema.extend({
	// A patch must not select the legacy default when the caller omitted the protocol.
	relay_protocol: relayProtocolSchema.unwrap().optional(),
	// How the selected USB camera captures: saved at once by `setConfig` alone and
	// sent only at Start and for its idle preview, to an engine that advertises
	// `source-orientation`. Absent keeps the saved value; `null` clears it.
	source_orientation: sourceOrientationSchema.nullable().optional(),
});

/**
 * `setConfig` input plus the apply-now DIRECTIVE. `apply_now` is deliberately
 * NOT a member of `streamingConfigInputSchema`: it is never persisted and never
 * echoed in `applied`, it only chooses WHEN an already-valid save takes effect.
 * Absent/false is the unchanged default — persist now, apply on next start —
 * so no existing caller changes behaviour.
 */
export const streamingSetConfigInputSchema = streamingConfigPatchSchema.extend({
	apply_now: z.boolean().optional(),
	// Echo status.program_session. Never fall back to a preset save.
	temporary_output_for: z.uuid().optional(),
	composition_write: z
		.object({
			expected: z.string().min(1).max(96),
			after: z.string().min(1).max(64).optional(),
			next: z.string().min(1).max(64),
		})
		.optional(),
});
export type StreamingSetConfigInput = z.infer<typeof streamingSetConfigInputSchema>;

// Bitrate input schema
export const bitrateInputSchema = z.object({
	max_br: z.number().int().min(BITRATE_MIN).max(BITRATE_MAX),
});
export type BitrateInput = z.infer<typeof bitrateInputSchema>;

// Bitrate output schema — contains-envelope (S3): { success } plus the applied
// bitrate (post hardware clamp) on success, or a structured error on failure.
// Clients lock the slider to `applied`, never to the value they sent.
export const bitrateOutputSchema = z.object({
	success: z.boolean(),
	applied: z.number().optional(),
	error: z.object({ message: z.string() }).optional(),
});
export type BitrateOutput = z.infer<typeof bitrateOutputSchema>;

// Hardware type schema
export const hardwareTypeSchema = z.enum(['jetson', 'rk3588', 'n100', 'generic']);
export type HardwareType = z.infer<typeof hardwareTypeSchema>;

// Hardware labels (browser-safe, no Node deps)
export const HARDWARE_LABELS: Record<HardwareType, string> = {
	jetson: 'NVIDIA Jetson',
	rk3588: 'Rockchip RK3588',
	n100: 'Intel N100',
	generic: 'Generic (Software)',
};

// Hardware descriptions for UI
export const HARDWARE_DESCRIPTIONS: Record<HardwareType, string> = {
	jetson: 'NVIDIA nvenc hardware encoding',
	rk3588: 'Rockchip MPP hardware encoding (supports 4K)',
	n100: 'Intel VAAPI hardware encoding',
	generic: 'Software x264/x265 encoding',
};

// Hardware colors for UI (Tailwind classes)
export const HARDWARE_COLORS: Record<HardwareType, { text: string; bg: string; border: string }> = {
	jetson: {
		text: 'text-green-600 dark:text-green-400',
		bg: 'bg-green-500',
		border: 'border-green-500 bg-green-500/20',
	},
	rk3588: {
		text: 'text-orange-600 dark:text-orange-400',
		bg: 'bg-orange-500',
		border: 'border-orange-500 bg-orange-500/20',
	},
	n100: {
		text: 'text-blue-600 dark:text-blue-400',
		bg: 'bg-blue-500',
		border: 'border-blue-500 bg-blue-500/20',
	},
	generic: {
		text: 'text-gray-600 dark:text-gray-400',
		bg: 'bg-gray-500',
		border: 'border-gray-500 bg-gray-500/20',
	},
};

// Video source labels (browser-safe)
export const VIDEO_SOURCE_LABELS: Record<string, string> = {
	camlink: 'Cam Link 4K',
	libuvch264: 'USB camera (UVC)',
	uvc_h264: 'UVC H.264 Camera',
	uvc_h265: 'UVC H.265 Camera',
	hdmi: 'HDMI Capture',
	usb_mjpeg: 'USB MJPEG',
	v4l_mjpeg: 'V4L2 MJPEG',
	rtmp: 'RTMP Ingest',
	srt: 'SRT Ingest',
	test: 'Test Pattern',
	decklink: 'Decklink SDI',
};

// Network-ingest gateway kinds (Task 17). A pipeline whose source is a local
// ingest server (rtmp/srt) only encodes once its corresponding gateway is up, so
// the entry carries the gateway kind it depends on. Additive/optional everywhere:
// absent means "no gateway dependency" (a direct-capture source like hdmi).
export const requiresGatewaySchema = z.enum(['rtmp', 'srt']);
export type RequiresGateway = z.infer<typeof requiresGatewaySchema>;

// Stable structured code returned by streaming.start when an rtmp/srt pipeline is
// started while its network-ingest gateway is inactive. The frontend maps it to a
// disabled-with-reason / start-blocked message (never a raw string).
export const GATEWAY_INACTIVE_ERROR = 'network_ingest_gateway_inactive';

// Stable structured code returned by streaming.start when a USB-composition-mode
// transition holds the lifecycle lease. The transition re-enumerates a modem and
// drops its bond link, so admitting a start beside it would build a bond over an
// interface that is about to disappear. The mirror refusal — a transition refused
// because a stream is live — is `setUsbModeRefusalSchema`'s `streaming_active`.
export const MODEM_TRANSITION_ACTIVE_ERROR = 'modem_transition_active';

// Per-pipeline audio provenance (Task 4/13). `selectable` = ALSA/device audio the
// operator picks (the legacy behavior); `embedded` = audio muxed into the incoming
// network stream (rtmp/srt); `none` = the pipeline carries no audio. Additive +
// optional: absent means the pipeline follows the legacy selectable-audio behavior.
export const pipelineAudioKindSchema = z.enum(['selectable', 'embedded', 'none']);
export type PipelineAudioKind = z.infer<typeof pipelineAudioKindSchema>;

// Pipeline schema - now based on video sources with structured metadata
export const pipelineSchema = z.object({
	name: z.string(),
	description: z.string(),
	supportsAudio: z.boolean(),
	supportsResolutionOverride: z.boolean(),
	supportsFramerateOverride: z.boolean(),
	defaultResolution: resolutionSchema.optional(),
	defaultFramerate: framerateSchema.optional(),
	// Network-ingest gateway dependency (Task 17). Present only on rtmp/srt
	// pipelines; the gateway kind must be up before starting the pipeline.
	requires_gateway: requiresGatewaySchema.optional(),
	// Audio provenance for this pipeline (Task 4/13 registry field). Additive +
	// optional; rtmp/srt pipelines are 'embedded', direct-capture pipelines
	// 'selectable'. Absent → legacy selectable-audio behavior.
	audio_kind: pipelineAudioKindSchema.optional(),
});
export type Pipeline = z.infer<typeof pipelineSchema>;

// Pipelines message schema - includes hardware info
export const pipelinesMessageSchema = z.object({
	hardware: hardwareTypeSchema,
	pipelines: z.record(z.string(), pipelineSchema),
});
export type PipelinesMessage = z.infer<typeof pipelinesMessageSchema>;

// Legacy alias for backwards compatibility
export const pipelinesSchema = z.record(z.string(), pipelineSchema);
export type Pipelines = z.infer<typeof pipelinesSchema>;

// Capability contract broadcast (Option A: cerastream emits, CeraUI consumes).
// Producer-owned schemas come directly from the in-repo @ceraui/cerastream binding. CeraUI adds
// only its own freshness and compatibility fields around that parsed payload.

// Per-device capture mode (Task 4). Mirrors one grouped entry derived from
// cerastream `captureDeviceSchema.caps[]` (docs/adr/schema.md:254-268): a concrete
// {width,height} plus the framerate rungs that device drives at it. `framerates` are
// NORMALIZED rung numbers (the engine emits string fractions like "30/1"; the backend
// folds + normalizes via normalizeFramerateToRung before broadcast). Additive +
// optional wherever it is carried.
export const deviceModeSchema = z.object({
	width: z.number().int().positive(),
	height: z.number().int().positive(),
	framerates: z.array(z.number()),
	media_type: z.string().optional(),
	// The rates that the camera lists too and that are no rung, for example 24 and 15. Only in
	// the list of one format (`inputModes`): a turned camera can be opened at one of them.
	other_framerates: z.array(z.number()).optional(),
});
export type DeviceMode = z.infer<typeof deviceModeSchema>;

// Capture-device kind namespace. Existing values are UNCHANGED and in their
// original order; the engine-typed capture kinds (uvc_h264/uvc_h265/mjpeg/camlink)
// are APPENDED (Todo 19) so a legacy device list still parses. Defined here (ahead
// of `deviceModeGroupSchema` + `captureDeviceSchema`) because both reference it.
export const deviceKindSchema = z.enum([
	'hdmi',
	'usb',
	'network',
	'test',
	'audio',
	'other',
	'uvc_h264',
	'uvc_h265',
	'mjpeg',
	'camlink',
	'raw_video',
	'unknown',
]);
export type DeviceKind = z.infer<typeof deviceKindSchema>;

// One device's mode group, keyed in `device_modes` by its list-devices input_id (the
// DEVICE id namespace, engine.rs:515-525 — DISTINCT from pipeline/source-kind ids).
// `kind` is the captureDeviceSchema kind that bridges the device id to a pipeline id
// (Oracle issue 4) — REQUIRED context because the two id namespaces differ. Typed as
// `deviceKindSchema` (C6) so the bridge value is a real device kind, not a raw string.
export const deviceModeGroupSchema = z.object({
	kind: deviceKindSchema.optional(),
	modes: z.array(deviceModeSchema),
});
export type DeviceModeGroup = z.infer<typeof deviceModeGroupSchema>;

export const capabilitiesMessageSchema = z.object({
	platform: platformCapsSchema,
	// The workspace encoder schema retains optional default_codec (since schema 0.22.0).
	encoder: encoderCapsSchema,
	encoders: z.array(encoderCapabilitySchema).optional(),
	sources: z.array(videoSourceCapSchema),
	// Relay transports the engine can honor (e.g. ["srtla", "rist"]). Absent on
	// legacy snapshots → the consumer treats it as srtla-only (back-compat).
	transports: z.array(z.string()).optional(),
	engineUnavailable: z.boolean().optional(),
	engineStarting: z.boolean().optional(),
	schemaVersionMismatch: z.boolean().optional(),
	// Audio live-switch capability flag (Task 2). Absent on legacy snapshots →
	// the consumer treats it as false (back-compat). Only the engine advertises
	// this; the backend never synthesizes it.
	audio_live_switch: z.boolean().optional(),
	// Which audio backends this engine build can run, and which one it is running
	// now. Forwarded verbatim from the engine's own `audio_backends` block. This
	// is the ONLY evidence a backend selection may be offered or accepted on:
	// absent means the engine never stated a capability, and a selector must then
	// offer nothing rather than assume the pair.
	audio_backends: z
		.object({
			supported: z.array(audioBackendSchema),
			active: audioBackendSchema,
		})
		.optional(),
	// SRT receive-profile capability advertised by the engine (cerastream Todo
	// 10). All ADDITIVE + OPTIONAL — absent on legacy snapshots, in which case
	// the Stream Tuning card treats the receiver as the Classic-only
	// (BELABOX-compatible) baseline. Field names are snake_case to match the
	// engine wire contract; the values are forwarded verbatim by the backend.
	supported_profiles: z.array(z.string()).optional(),
	profile_catalog_version: z.string().optional(),
	fec_capable: z.boolean().optional(),
	latency_range: z
		.object({
			min: z.number(),
			default: z.number(),
			max: z.number(),
		})
		.optional(),
	// Preview WebSocket availability (cerastream `PreviewAvailability`, Todo
	// 13-15). Additive + optional — absent on a legacy engine, in which case the
	// frontend treats preview as unavailable. Mirrors the additive-optional
	// pattern used by `latency_range` above; snake_case matches the engine wire.
	preview: z
		.object({
			enabled: z.boolean(),
			port: z.number().int().min(PORT_MIN).max(PORT_MAX).optional(),
			bound: z.boolean(),
			// Whether this BOARD publishes a hardware preview encoder — a platform
			// fact the engine stamps from its HAL descriptor, true whether or not a
			// session exists, so it is readable while idle. Absent is NOT `false`:
			// absent means a legacy engine never stated a capability, `false` means
			// the board publishes none. Gate the hardware-preview control on
			// `=== true` only; both other readings hide it, for different reasons.
			preview_hw_capability: z.boolean().optional(),
		})
		.optional(),
	// Picture-in-picture / compositing capability flag. Additive + optional —
	// absent on every engine snapshot today, since the engine currently drives a
	// single active input (`fallbackswitch`, no compositor element). This is a
	// pure reservation: no procedure or UI reads this field yet. See TD-pip in
	// `docs/TECHNICAL_DEBT.md` (stays open) and the full evaluation record in
	// `docs/PIP_EVALUATION.md` for the delivery contract this flag is the first
	// layer of.
	pip_supported: z.boolean().optional(),
	// Named engine features, forwarded VERBATIM from `get-capabilities`. This is
	// the fail-closed negotiation surface: a consumer sends an out-of-schema field
	// only while its token is listed, so an engine predating a feature (and
	// silently ignoring the field) never applies a semantic the caller assumed.
	// Absent on every fallback rung, which is what keeps the gate fail-closed.
	features: z.array(z.string()).optional(),
	audio_mix: audioMixCapsSchema.optional(),
	// Per-device capture modes (Task 4), keyed by the device's list-devices
	// input_id; each entry carries the device `kind` (the bridge to a pipeline id)
	// and its concrete {width,height,framerates} modes. Additive + optional — an
	// engine that emits no per-device caps omits this and the UI falls back to the
	// coarse platform/source offering (byte-identical to today).
	device_modes: z.record(z.string(), deviceModeGroupSchema).optional(),
	// Embedded-audio routing capability (Task 4, mirrors todo 21's engine flag).
	// When true the engine can route the audio muxed into an rtmp/srt publish to the
	// encode leg; absent/false means it cannot (the current engine), so a
	// network-ingest pipeline stays on the legacy selectable-ALSA path. Additive +
	// optional.
	network_embedded_audio: z.boolean().optional(),
});
export type CapabilitiesMessage = z.infer<typeof capabilitiesMessageSchema>;

// ─── Preview WebSocket proxy — single-origin contract (Task 20) ──────────────
//
// The preview WebSocket is served by the cerastream engine on a loopback port,
// but the browser NEVER dials the engine directly. The CeraUI backend proxies it
// through its OWN origin at `PREVIEW_WS_PATH`, so the preview travels the same
// authenticated, single-origin path as the RPC socket (remote-access safe: no
// second port to expose, no CORS/mixed-origin concerns). Auth is a short-lived,
// single-use token minted over the authenticated RPC socket
// (`system.mintPreviewToken`) and passed as a query parameter — the stored
// password/RPC credentials never appear in the URL.
//
// The route ALWAYS upgrades on a pathname match and validates+consumes the token
// AFTER the upgrade (on open), closing with `PREVIEW_CLOSE_UNAUTHORIZED` when the
// token is invalid/expired/consumed — never a pre-upgrade HTTP refusal (a browser
// WebSocket cannot distinguish a pre-upgrade HTTP error from a network failure).

/** Dedicated upgrade path the backend forks BEFORE the oRPC WebSocket handler. */
export const PREVIEW_WS_PATH = '/preview';

/** Query-parameter name carrying the single-use preview token on the dial URL. */
export const PREVIEW_TOKEN_PARAM = 'token';

/**
 * Preview WebSocket close codes (application range 4000-4999, pinned here so the
 * backend proxy and the frontend `PreviewCanvas` agree on one contract).
 *  • `4401` — token invalid / expired / already consumed (auth failure on open).
 *  • `4502` — the engine's loopback preview socket is unreachable (engine down).
 *  • `4503` — the engine reports its preview endpoint unbound/disabled.
 */
export const PREVIEW_CLOSE_UNAUTHORIZED = 4401;
export const PREVIEW_CLOSE_UPSTREAM_DOWN = 4502;
export const PREVIEW_CLOSE_UPSTREAM_UNAVAILABLE = 4503;

/** Output of `system.mintPreviewToken` — a single-use token + its TTL (ms). */
export const previewTokenOutputSchema = z.object({
	token: z.string(),
	ttlMs: z.number().int().positive(),
});
export type PreviewTokenOutput = z.infer<typeof previewTokenOutputSchema>;

// Available resolutions for UI
export const AVAILABLE_RESOLUTIONS: Resolution[] = ['480p', '720p', '1080p', '1440p', '2160p'];

// Available framerates for UI
export const AVAILABLE_FRAMERATES: Framerate[] = [25, 29.97, 30, 50, 59.94, 60];

// ─── Capability normalizers (Task 4) ────────────────────────────────────────
//
// Pure, browser-safe helpers mapping the engine's raw capability wire forms onto
// CeraUI's schema enums. normalizeFramerateToRung / normalizeResolutionToRung are
// FAIL-SAFE / fail-CLOSED: an unparseable or out-of-ladder value returns `undefined`
// (never a widened/guessed-up value), so a noisy engine payload can never WIDEN the
// offered set. normalizeBitrateRangeToKbps is the SINGLE unit-conversion seam.

// A device-caps framerate within this many fps of a rung snaps to it. Tight enough to
// separate 29.97 from 30 (0.03 apart) yet loose enough to absorb the NTSC rounding of
// the exact engine fractions (30000/1001 = 29.97003, 60000/1001 = 59.94006).
const FRAMERATE_MATCH_TOLERANCE = 0.01;

/** Parse a "num/den" fraction (or a plain numeric string) to a decimal, else undefined. */
export function parseFramerateFraction(value: string): number | undefined {
	const trimmed = value.trim();
	if (trimmed === '') {
		return undefined;
	}
	const fraction = trimmed.match(/^(\d+)\s*\/\s*(\d+)$/);
	if (fraction) {
		const numerator = Number(fraction[1]);
		const denominator = Number(fraction[2]);
		if (denominator === 0) {
			return undefined;
		}
		return numerator / denominator;
	}
	const numeric = Number(trimmed);
	return Number.isNaN(numeric) ? undefined : numeric;
}

/**
 * Map an engine framerate to the legal `Framerate` rung, or `undefined`.
 *
 * The engine device caps emit STRING fraction framerates ("30/1", "30000/1001";
 * docs/adr/schema.md:259-264); a plain number is also accepted (passthrough when it is
 * already a legal rung). Maps "30/1"→30, "30000/1001"→29.97, "60000/1001"→59.94; a
 * value that snaps to no rung within tolerance (e.g. "7/3", "24000/1001") → `undefined`
 * (fail-closed — never guess a nearby rung).
 */
export function normalizeFramerateToRung(value: string | number): Framerate | undefined {
	const decimal = typeof value === 'number' ? value : parseFramerateFraction(value);
	if (decimal === undefined || !Number.isFinite(decimal)) {
		return undefined;
	}
	let nearest: Framerate | undefined;
	let nearestDistance = Number.POSITIVE_INFINITY;
	for (const rung of AVAILABLE_FRAMERATES) {
		const distance = Math.abs(rung - decimal);
		if (distance < nearestDistance) {
			nearest = rung;
			nearestDistance = distance;
		}
	}
	return nearestDistance <= FRAMERATE_MATCH_TOLERANCE ? nearest : undefined;
}

// Resolution rungs keyed by pixel HEIGHT, ascending — the ladder a pixel-form
// resolution snaps DOWN to (never up).
const RESOLUTION_RUNG_BY_HEIGHT: ReadonlyArray<{ height: number; rung: Resolution }> = [
	{ height: 480, rung: '480p' },
	{ height: 720, rung: '720p' },
	{ height: 1080, rung: '1080p' },
	{ height: 1440, rung: '1440p' },
	{ height: 2160, rung: '2160p' },
];

/**
 * Map an engine resolution to a canonical `Resolution` rung, or `undefined`.
 *
 * Accepts BOTH rung forms ("2160p", "1080p", "4k"→'2160p') and pixel forms
 * ("3840x2160"→'2160p", "1920x1080"→'1080p'). An in-between pixel form snaps to the
 * nearest LOWER rung ("2000x1100"→'1080p'); a pixel form below the smallest rung and
 * any unparseable input → `undefined` (fail-closed — NEVER over-offers by rounding up).
 */
export function normalizeResolutionToRung(value: string): Resolution | undefined {
	const trimmed = value.trim();
	if (trimmed === '') {
		return undefined;
	}
	const rung = resolutionSchema.safeParse(trimmed);
	if (rung.success) {
		return rung.data === '4k' ? '2160p' : rung.data;
	}
	const pixels = trimmed.match(/^(\d+)\s*[x×]\s*(\d+)$/i);
	if (!pixels) {
		return undefined;
	}
	const height = Number(pixels[2]);
	if (!Number.isFinite(height)) {
		return undefined;
	}
	let snapped: Resolution | undefined;
	for (const candidate of RESOLUTION_RUNG_BY_HEIGHT) {
		if (height >= candidate.height) {
			snapped = candidate.rung;
		}
	}
	return snapped;
}

/**
 * Whether a camera is told this mode pixel by pixel, as a USB camera is in H.264, H.265 or
 * MJPEG. Raw video (HDMI) comes as it is and the engine scales it. A mode without a media
 * type says neither, and counts as raw.
 */
export function isCommandedMode({ media_type }: Pick<DeviceMode, 'media_type'>): boolean {
	return media_type !== undefined && media_type !== 'video/x-raw';
}

/**
 * The modes of a camera format that serve a tier, each with that tier, for a Start without
 * an orientation. The ONE place that says so, for the page, the save and the launch.
 *
 * The engine asks a USB camera for exactly the pixels of the tier, so only a mode with those
 * serves it: 1920x1200 is not 1080p, 640x480 is not 480p, and a portrait size is none at all.
 * Raw video is scaled, so its height alone counts and the nearest lower tier is right, also for
 * a portrait signal. A USB camera without a single one of the sizes, or with none at a rate that
 * can be set, has nothing right to offer: its modes count by their short side, and the engine
 * decides.
 */
export function modesByTier(modes: readonly DeviceMode[]): [DeviceMode, Resolution][] {
	const exact = ({ width, height }: DeviceMode) => fromEngineResolution(`${width}x${height}`);
	const near = (long: number, short: number) => normalizeResolutionToRung(`${long}x${short}`);
	const hasExact = modes.some(
		(mode) => isCommandedMode(mode) && mode.framerates.length > 0 && exact(mode) !== undefined,
	);
	const tierOf = (mode: DeviceMode): Resolution | undefined => {
		const { width, height } = mode;
		if (!isCommandedMode(mode)) return near(width, height);
		return hasExact ? exact(mode) : near(Math.max(width, height), Math.min(width, height));
	};
	return modes.flatMap((mode): [DeviceMode, Resolution][] => {
		const tier = tierOf(mode);
		return tier === undefined ? [] : [[mode, tier]];
	});
}

/**
 * The tier of a running OUTPUT size. The engine names it (`tier`) for a stream
 * that chose a shape, because a height alone misreads 1080x1920 as 1440p; an
 * older engine only ever sends a landscape size, which the camera-mode ladder
 * places correctly.
 */
export function outputResolutionRung(
	resolution: string,
	tier: string | undefined,
): Resolution | undefined {
	return normalizeResolutionToRung(tier ?? resolution);
}

/** A bitrate window with an explicit unit — the wire shape of `encoder.bitrate_range`. */
export interface BitrateRange {
	min: number;
	max: number;
	unit: string;
}

/**
 * Normalize a wire bitrate range to kbps — the SINGLE conversion seam.
 *
 * The engine may emit `encoder.bitrate_range` in bps (500_000–20_000_000) or kbps;
 * CeraUI speaks kbps everywhere (BITRATE_MIN/BITRATE_MAX), so every consumer routes the
 * raw wire range through this helper. Only an explicit `unit: "bps"` is converted
 * (÷1000, rounded); any other unit is treated as already-kbps values and passed
 * through with the unit tagged `kbps`.
 */
export function normalizeBitrateRangeToKbps(range: BitrateRange): BitrateRange {
	if (range.unit === 'bps') {
		return {
			min: Math.round(range.min / 1000),
			max: Math.round(range.max / 1000),
			unit: 'kbps',
		};
	}
	return { min: range.min, max: range.max, unit: 'kbps' };
}

// Audio codecs message schema (objects with name field)
export const audioCodecsMessageSchema = z.record(
	audioCodecSchema,
	z.object({
		name: z.string(),
	}),
);
export type AudioCodecsMessage = z.infer<typeof audioCodecsMessageSchema>;

import {
	customProviderInputSchema,
	detectionMethodSchema,
	providerSelectionSchema,
} from './cloud-provider.schema';
import { type RelayProtocol, relayProtocolSchema } from './relay.schema';
import { sourcesVisibilitySchema } from './sources-visibility.schema';
import {
	resolverDecidedBySchema,
	streamProfileIdSchema,
	streamRecoveryPreferenceSchema,
} from './stream-profile.schema';

// Config message schema (what the server sends to clients)
export const configMessageSchema = z.object({
	balancer: balancerAlgorithmSchema.optional(),
	asrc: z.string().optional(),
	audio_inputs: z.array(audioInputSettingSchema).optional(),
	ssh_pass: z.string().optional(),
	max_br: z.number().optional(),
	acodec: audioCodecSchema.optional(),
	delay: z.number().optional(),
	pipeline: z.string().optional(),
	srt_latency: z.number().optional(),
	bitrate_overlay: z.boolean().optional(),
	autostart: z.boolean().optional(),
	autostart_after_update: z.boolean().optional(),
	srtla_addr: z.string().optional(),
	srtla_port: z.number().optional(),
	srt_streamid: z.string().optional(),
	remote_key: z.string().optional(),
	remote_provider: providerSelectionSchema.optional(),
	custom_provider: customProviderInputSchema.optional(),
	relay_account: z.string().optional(),
	relay_server: z.string().optional(),
	relay_streamid_override: z.string().optional(),
	relay_protocol: relayProtocolSchema.optional(),
	// endpointId of the selected platform-pushed ingest slot (T18/T19), echoed
	// back so the UI can resolve the active slot's label and last-used selection.
	selected_ingest_endpoint: z.string().optional(),
	detectionMethod: detectionMethodSchema.optional(),
	resolution: resolutionSchema.optional(),
	framerate: framerateSchema.optional(),
	// Operator-ordered video-source preference (input_id list, most-preferred
	// first) — echoed back so the UI can render the saved order (Task 11).
	source_preference: z.array(z.string()).optional(),
	// Egress video codec + operator-selected video input_id (Todo 19), echoed
	// back so the Live UI reflects the saved selection on reload.
	video_codec: videoCodecSchema.optional(),
	selected_video_input: z.string().optional(),
	// Same-codec passthrough policy, echoed so the Encoder dialog reflects the
	// saved auto/force/off on reload. Additive-optional (cerastream Todo 16).
	video_passthrough: videoPassthroughSchema.optional(),
	// Device-first operator source selection, echoed back so the UI reflects the
	// saved source on reload (T3/T13). Additive-optional.
	source: z.string().optional(),
	// READ-ONLY echo of the identity of the camera that `source` was saved for: another
	// camera can have that number by now. Absent = saved without one.
	source_stable_id: z.string().optional(),
	// The capture format the selected device is opened under, echoed so the
	// picker reflects the saved mode on reload. Additive-optional.
	input_mode: inputModeSchema.optional(),
	// The persisted preview-encoder request, echoed so the toggle renders the
	// saved choice on reload and can be paired against the live realized mode.
	// Additive-optional.
	previewEncode: previewEncodeModeSchema.optional(),
	// The persisted audio-backend selection, echoed so a selector renders the
	// saved choice on reload. Absent means no selection was ever stated, which a
	// consumer must NOT render as `alsa`: the engine's default governs instead.
	audio_backend: audioBackendSchema.optional(),
	// Persisted capture failover policy. This is an apply-on-next-session setting;
	// CeraUI does not issue a live reload from this schema layer.
	failover_rate_policy: failoverRatePolicyInputSchema.optional(),
	// The saved picture shape, echoed so the Encoder dialog seeds from it.
	picture_shape: pictureShapeSchema.optional(),
	// The saved camera orientation, echoed so the Source picker seeds from it.
	source_orientation: sourceOrientationSchema.optional(),
	// The persisted composition selection, echoed so the card renders the saved
	// secondary/layout/alpha on reload. Absent means composition is off.
	composition: savedCompositionSchema.optional(),
	composition_revision: z.string().optional(),
	// SRT receive-profile tuning, echoed back so the card reflects the saved
	// values on reload (Tasks 18/19).
	fec_enabled: z.boolean().optional(),
	recovery_mode: streamRecoveryPreferenceSchema.optional(),
	// Active receive-profile preset id + who decided it, echoed so the card can
	// show the reconciled active profile and a "set by cloud · tap to override"
	// affordance when the cloud (operator/auto) pushed the profile (Task 21).
	stream_profile: streamProfileIdSchema.optional(),
	profile_decided_by: resolverDecidedBySchema.optional(),
	// Device-wide source-visibility flags, echoed so the Live source list and the
	// Sources dialog reflect the saved test-pattern visibility on reload. Written
	// only by streaming.setSourceVisibility (never streaming.setConfig).
	sources_visibility: sourcesVisibilitySchema.optional(),
	// Operator-declared regulatory country, echoed so the Settings dialog can
	// show the saved selection on reload. Absent = the world domain '00'.
	country: regulatoryCountrySchema.optional(),
	// READ-ONLY echo of the opt-in USB-composition provisioning gate
	// (`runtimeConfigSchema.modem_provisioning`). `streaming.setConfig` does NOT
	// accept it — it is not on `streamingConfigInputSchema` — so this is a
	// one-way projection of a device-level setting, never a UI-writable field.
	//
	// It is a TRISTATE, and all three arms are distinct on purpose:
	//   `false`     — provisioning is OFF and the device SAID so. The USB-mode
	//                 switch renders disabled-with-reason before any dispatch.
	//   `true`      — provisioning is ON. The control is offered.
	//   ABSENT      — an older backend that does not publish the key at all. We
	//                 were told nothing, so the control stays OFFERED and the
	//                 device's own typed `provisioning_disabled` refusal
	//                 withdraws it (the pre-echo behaviour, byte-identical).
	// Collapsing absent into `false` would hide a working control on every
	// device running a backend that predates this field.
	modem_provisioning: z.boolean().optional(),
});
export type ConfigMessage = z.infer<typeof configMessageSchema>;

// The keys `streaming.getConfig` returns (a backend test pins it to the
// handler). The reconnect safety hydrate applies that reply as a snapshot of
// exactly these keys: a listed key the reply omits is cleared, while a key it
// never returns (`autostart`) is left as it is.
export const GET_CONFIG_KEYS = [
	'asrc',
	'audio_inputs',
	'max_br',
	'balancer',
	'acodec',
	'audio_backend',
	'delay',
	'pipeline',
	'srt_latency',
	'fec_enabled',
	'recovery_mode',
	'stream_profile',
	'profile_decided_by',
	'bitrate_overlay',
	'resolution',
	'framerate',
	'video_codec',
	'video_passthrough',
	'failover_rate_policy',
	'picture_shape',
	'source_orientation',
	'selected_video_input',
	'source',
	'source_stable_id',
	'input_mode',
	'previewEncode',
	'composition',
	'composition_revision',
	'source_preference',
	'sources_visibility',
	'srtla_addr',
	'srtla_port',
	'srt_streamid',
	'remote_key',
	'relay_account',
	'relay_server',
	'relay_streamid_override',
	'relay_protocol',
	'selected_ingest_endpoint',
	'detectionMethod',
	'modem_provisioning',
] as const satisfies readonly (keyof ConfigMessage)[];

// Sent right after a `config` broadcast whose write cleared settings, on the
// same sockets: the keys the device now holds as absent. JSON drops an absent
// key, so the `config` frame cannot say it; `config` itself stays partial (an
// omitted key there still means unchanged). A client that predates this type
// ignores it.
export const CONFIG_CLEAR_EVENT = 'config_clear';
export const configClearMessageSchema = z.object({ keys: z.array(z.string()) });
export type ConfigClearMessage = z.infer<typeof configClearMessageSchema>;

// Streaming start output
export const streamingStartOutputSchema = z.object({
	success: z.boolean(),
	is_streaming: z.boolean().optional(),
});
export type StreamingStartOutput = z.infer<typeof streamingStartOutputSchema>;

// Streaming stop output
export const streamingStopOutputSchema = z
	.object({
		success: z.boolean(),
	})
	.and(stopResultSchema);
export type StreamingStopOutput = z.infer<typeof streamingStopOutputSchema>;

// Streaming setConfig output — includes applied config fields post-clamp, plus a
// stable structured `error` code (e.g. "unknown_source") returned when a setConfig
// carrying an unresolvable `source` is rejected (T3). Absent on success.
export const streamingSetConfigOutputSchema = z.object({
	success: z.boolean(),
	applied: streamingConfigPatchSchema.partial().optional(),
	error: z.string().optional(),
	// Present ONLY for an apply-now save: the transaction's terminal outcome.
	// `success` still reports whether the SAVE was accepted, so a `reverted`
	// change is `success: true` with a `configChange` the UI must render.
	configChange: configChangeResultSchema.optional(),
});
export type StreamingSetConfigOutput = z.infer<typeof streamingSetConfigOutputSchema>;

// Streaming start output extended — applied config fields post-clamp, plus a
// stable structured `error` code on a blocked start (e.g. a persisted pipeline
// the current hardware no longer offers).
const streamingStartLegacyOutputSchema = z.object({
	success: z.boolean(),
	is_streaming: z.boolean().optional(),
	applied: streamingConfigInputSchema.partial().optional(),
	error: z.string().optional(),
});

export const streamingStartOutputSchemaExtended = z.union([
	streamingStartLegacyOutputSchema.extend({
		result: z.literal('busy'),
		attemptId: z.string(),
	}),
	streamingStartLegacyOutputSchema.extend({
		result: z.literal('cancelled'),
		attemptId: z.string(),
		stopCause: streamStopCauseSchema.optional(),
	}),
	// Terminal failure echoes the typed StartFailure (phase/class/retriable) +
	// attemptId beside the legacy `error`; the UI renders it and fences stale
	// older-attempt responses on `attemptId`.
	streamingStartLegacyOutputSchema.extend({
		result: z.literal('failed'),
		attemptId: z.string(),
		failure: startFailureSchema,
	}),
	streamingStartLegacyOutputSchema,
]);
export type StreamingStartOutputExtended = z.infer<typeof streamingStartOutputSchemaExtended>;

// ─── Stream health (Task 13) ────────────────────────────────────────────────
//
// Tri-state liveness rollup for the active stream, derived from process
// liveness, engine frame production, SRT reconnect status, and srtla bond
// link count. This is the device's single source of truth for "is the stream
// actually working". READ-ONLY — never drives restart logic.
// `idle` (additive, device-stability Todo 19) is the truthful non-streaming
// posture: the device is up but no stream is requested, so process/frame
// liveness is UNKNOWN (rendered as `null`), never "dead". A consumer that
// predates `idle` still parses the enum by widening; the shipped HUD renders it.
export const healthStateSchema = z.enum(['healthy', 'degraded', 'dead', 'idle', 'unknown']);
export type HealthState = z.infer<typeof healthStateSchema>;

// The single most-actionable cause behind a non-healthy state — `component`
// names the failing subsystem (`process` | `frames` | `links`), `detail` is a
// short operator-facing sentence (e.g. "1 of 3 links down"). Present only when
// the stream is degraded or dead; a healthy stream carries no reason.
export const streamHealthReasonSchema = z.object({
	component: z.string(),
	detail: z.string(),
});
export type StreamHealthReason = z.infer<typeof streamHealthReasonSchema>;

export const streamHealthOutputSchema = z.object({
	state: healthStateSchema,
	reason: streamHealthReasonSchema.optional(),
	// `null` = unknown (idle posture): the device is up but not streaming, so
	// process/frame liveness cannot be asserted. A boolean is a real streaming
	// observation. Nullable is additive — legacy consumers coerced these with
	// `=== true`, which stays correct for `null`.
	process: z.object({
		alive: z.boolean().nullable(),
	}),
	frames: z.object({
		advancing: z.boolean().nullable(),
		count: z.number().int().nonnegative().nullable(),
	}),
	// Tri-state SRT reconnect: `true|false|null`. `null` = unknown — the honesty
	// contract for the current stats-file source, which carries NO reconnect flag,
	// so real hardware cannot truthfully produce `true`/`false` today.
	srt: z.object({
		reconnecting: z.boolean().nullable(),
		reconnectCount: z.number().int().nonnegative(),
	}),
	bond: z.object({
		linkCount: z.number().int().nonnegative(),
		activeLinks: z.number().int().nonnegative(),
		/** When true, the legacy count is not an observation of active links. */
		activity_unknown: z.literal(true).optional(),
	}),
});
export type StreamHealthOutput = z.infer<typeof streamHealthOutputSchema>;

// ─── Hotplug input picker + live switch (Task 34) ───────────────────────────
//
// `cerastream` is the only streaming engine; the schema stays so the wire shape
// (devices broadcast / getEngine RPC) is explicit and forward-extensible.
// Mirrors the backend `streamingEngineSchema`.
export const streamingEngineSchema = z.enum(['cerastream']);
export type StreamingEngineKind = z.infer<typeof streamingEngineSchema>;

// `deviceKindSchema` / `DeviceKind` are defined earlier in this file (ahead of
// `deviceModeGroupSchema`, which references the kind) — see that definition.

export const deviceMediaClassSchema = z.enum(['video', 'audio']);
export type DeviceMediaClass = z.infer<typeof deviceMediaClassSchema>;

export const captureCapSchema = z.object({
	width: z.number().int().optional(),
	height: z.number().int().optional(),
	framerate: z.string().optional(),
	// GStreamer media-type token (e.g. `video/x-h265`); additive, may be absent.
	media_type: z.string().optional(),
});
export type CaptureCap = z.infer<typeof captureCapSchema>;

/**
 * Whether a PRESENT capture device is actually carrying a usable signal — the
 * THIRD state, distinct from the two negatives that already existed:
 *
 *   • `lost`            — the device DISAPPEARED (unplugged); it is not in the
 *                         engine's device list at all.
 *   • "Not connected"   — a `coarse` capability row with no device bound to it.
 *   • `signal:'absent'` — the device IS enumerated and IS bound, but the ENGINE
 *                         enumerated zero capture modes for it. That is what an
 *                         idle HDMI-RX port looks like: the v4l2 node exists and
 *                         `list-devices` returns it, but `v4l2-ctl
 *                         --query-dv-timings` answers "Link has been severed" so
 *                         the engine projects no caps at all. Before this field
 *                         such a row rendered identically to a healthy one.
 *
 * `unknown` is the honest answer whenever the ENGINE is not the source of the
 * row — the v4l2 fallback scan and hotplug rows the engine never confirmed carry
 * no caps simply because nothing probed them. Verified on a real Rock 5B+: the
 * engine OMITS `caps` for a signal-less device rather than sending `[]`, so
 * absent-vs-empty on the wire proves nothing and PROVENANCE is the real
 * discriminator. Only the explicit `absent` may surface a negative state.
 */
export const sourceSignalSchema = z.enum(['present', 'absent', 'unknown']);
export type SourceSignal = z.infer<typeof sourceSignalSchema>;

// One mode FAMILY a capture device exposes, mirroring cerastream's
// `captureModeSchema`. Each family carries its OWN `caps` ladder: a resolution
// offered under `video/x-h264` says nothing about what `image/jpeg` offers on
// the same device, so the two are never unioned (ADR-0008 §10).
export const captureModeSchema = z.object({
	media_type: z.string(),
	pipeline_kind: inputModeSchema,
	caps: z.array(captureCapSchema),
});
export type CaptureMode = z.infer<typeof captureModeSchema>;

// Mirrors the cerastream `captureDeviceSchema` plus three CeraUI-owned UI facets:
// `kind` for grouping, `lost` for the unplugged-during-session grace state, and
// `signal` for the present-but-nothing-arriving state.
export const captureDeviceSchema = z.object({
	input_id: z.string(),
	device_path: z.string(),
	display_name: z.string(),
	media_class: deviceMediaClassSchema,
	kind: deviceKindSchema,
	caps: z.array(captureCapSchema).optional(),
	// Every mode family this ONE device exposes, each with its own ladder
	// (cerastream schema 0.11.0). ADDITIVE-OPTIONAL: absent on an older engine,
	// which reads as "no ladder split reported" — never as "no modes".
	modes: z.array(captureModeSchema).optional(),
	// Reboot-stable hardware identity (cerastream Todo 20 `stable_id`). Additive +
	// optional. Sources reconciliation keys a re-enumerated device (node path
	// changed, video1→video2) on this, not `input_id`, so a rename migrates the
	// row instead of orphaning a stale `lost:true` one (Todo 34).
	stable_id: z.string().optional(),
	// `usb:<topology-token>` shared by every row of ONE physical device
	// (cerastream ADR-0008). Additive + optional: absent on non-USB devices and
	// legacy producers, and an ABSENT group never matches — not even another
	// absent one (ADR-0008 §6).
	physical_group_id: z.string().optional(),
	lost: z.boolean().optional(),
	// Set ONLY by `fromEngineDevice` — the seam that knows the engine answered
	// for this device. Absent everywhere else, which reads as `unknown`.
	signal: sourceSignalSchema.optional(),
});
export type CaptureDevice = z.infer<typeof captureDeviceSchema>;

export const devicesMessageSchema = z.object({
	engine: streamingEngineSchema,
	active_input: z.string().optional(),
	devices: z.array(captureDeviceSchema),
});
export type DevicesMessage = z.infer<typeof devicesMessageSchema>;

export const listDevicesOutputSchema = devicesMessageSchema;
export type ListDevicesOutput = DevicesMessage;

export const getEngineOutputSchema = z.object({ engine: streamingEngineSchema });
export type GetEngineOutput = z.infer<typeof getEngineOutputSchema>;

export const switchInputInputSchema = z.object({ input_id: z.string() });
export type SwitchInputInput = z.infer<typeof switchInputInputSchema>;

// `SOURCE_LOST` is the unplugged-during-switch race; callers surface it as a
// specific toast (never a generic error).
export const SWITCH_INPUT_ERRORS = {
	SOURCE_LOST: 'SOURCE_LOST',
	NOT_STREAMING: 'NOT_STREAMING',
	SWITCH_FAILED: 'SWITCH_FAILED',
} as const;
export const switchInputErrorSchema = z.enum([
	SWITCH_INPUT_ERRORS.SOURCE_LOST,
	SWITCH_INPUT_ERRORS.NOT_STREAMING,
	SWITCH_INPUT_ERRORS.SWITCH_FAILED,
]);
export type SwitchInputError = z.infer<typeof switchInputErrorSchema>;

export const switchInputOutputSchema = z.object({
	success: z.boolean(),
	active_input: z.string().optional(),
	gap_ms: z.number().int().nonnegative().optional(),
	error: switchInputErrorSchema.optional(),
	// Deferred-follow hint (T7): true when the audio source is following the video
	// input in Auto mode but the live follow could not be applied now and will be
	// applied at the next stream start. Additive + optional; absent = no deferral.
	audio_follow_pending: z.boolean().optional(),
	// The picture is this input's, but the choice for the next start stays as it was: the saved
	// layout has this camera already, or CeraUI does not know the input.
	source_saved: z.literal(false).optional(),
});
export type SwitchInputOutput = z.infer<typeof switchInputOutputSchema>;

// ── Live audio source switch (Phase 1.5) ───────────────────────────────────
// Audio mirror of switchInput, gated on the engine's `audio_live_switch`
// capability. The engine returns a DISTINCT error for an unknown audio device
// (`cerastream.audio.device_not_found`, -32006) — never reuse the video
// SOURCE_LOST code. `mode` is optional (defaults to "manual" at the engine).
export const switchAudioInputSchema = z.object({
	audio_input_id: z.string(),
	mode: z.enum(['manual', 'auto']).optional(),
});
export type SwitchAudioInput = z.infer<typeof switchAudioInputSchema>;

// `AUDIO_DEVICE_NOT_FOUND` maps the engine's `cerastream.audio.device_not_found`
// (-32006); `SWITCH_FAILED` covers any other dispatch failure.
// `NOT_LIVE_SWITCHABLE` is the todo-16 refusal: the engine's live audio switch is
// REGISTRY-ID-based, and a Bluetooth microphone is addressed by an opaque
// BlueALSA PCM string that names no registry entry — so it is start-time
// selectable only. Distinct from `AUDIO_DEVICE_NOT_FOUND`, which means the
// engine looked and the device was gone.
export const SWITCH_AUDIO_ERRORS = {
	AUDIO_DEVICE_NOT_FOUND: 'AUDIO_DEVICE_NOT_FOUND',
	NOT_LIVE_SWITCHABLE: 'NOT_LIVE_SWITCHABLE',
	NOT_STREAMING: 'NOT_STREAMING',
	SWITCH_FAILED: 'SWITCH_FAILED',
} as const;
export const switchAudioErrorSchema = z.enum([
	'audio_mix_active',
	SWITCH_AUDIO_ERRORS.AUDIO_DEVICE_NOT_FOUND,
	SWITCH_AUDIO_ERRORS.NOT_LIVE_SWITCHABLE,
	SWITCH_AUDIO_ERRORS.NOT_STREAMING,
	SWITCH_AUDIO_ERRORS.SWITCH_FAILED,
]);
export type SwitchAudioError = z.infer<typeof switchAudioErrorSchema>;

export const switchAudioOutputSchema = z.object({
	success: z.boolean(),
	active_audio_input: z.string().optional(),
	gap_ms: z.number().int().nonnegative().optional(),
	error: switchAudioErrorSchema.optional(),
});
export type SwitchAudioOutput = z.infer<typeof switchAudioOutputSchema>;

// Live audio delay re-config (Phase 1.5) — hot-applies a signed audio delay to
// the running stream via the engine's `reload-config` (no stream restart). A
// success's `delay_ms` is what the engine applied to that stream, never the ask.
// The next-start-only errors mean the running engine cannot prove a live
// application, so nothing was sent. `RELOAD_FAILED` means no signed applied
// value came back from the stream that owned the write.
// `SAVE_FAILED`: the stream applied the delay but it was not persisted.
export const RELOAD_AUDIO_DELAY_ERRORS = {
	NEGATIVE_NEXT_START_ONLY: 'NEGATIVE_NEXT_START_ONLY',
	LIVE_NEXT_START_ONLY: 'LIVE_NEXT_START_ONLY',
	RELOAD_FAILED: 'RELOAD_FAILED',
	SAVE_FAILED: 'SAVE_FAILED',
} as const;
export const reloadAudioDelayErrorSchema = z.enum([
	RELOAD_AUDIO_DELAY_ERRORS.NEGATIVE_NEXT_START_ONLY,
	RELOAD_AUDIO_DELAY_ERRORS.LIVE_NEXT_START_ONLY,
	RELOAD_AUDIO_DELAY_ERRORS.RELOAD_FAILED,
	RELOAD_AUDIO_DELAY_ERRORS.SAVE_FAILED,
]);
export type ReloadAudioDelayError = z.infer<typeof reloadAudioDelayErrorSchema>;

export const reloadAudioDelayInputSchema = z.object({
	delay_ms: z.number().int().min(AUDIO_DELAY_MIN).max(AUDIO_DELAY_MAX),
	confirm_persisted: z.literal(true).optional(),
});
export type ReloadAudioDelayInput = z.infer<typeof reloadAudioDelayInputSchema>;

export const reloadAudioDelayOutputSchema = z.object({
	success: z.boolean(),
	delay_ms: z.number().int().optional(),
	applied_and_saved: z.literal(true).optional(),
	error: reloadAudioDelayErrorSchema.optional(),
});
export type ReloadAudioDelayOutput = z.infer<typeof reloadAudioDelayOutputSchema>;

// Dev-only mock hardware switcher schemas (includes generic for software fallback)
export const mockHardwareTypeSchema = z.enum(['jetson', 'n100', 'rk3588', 'generic']);
export type MockHardwareType = z.infer<typeof mockHardwareTypeSchema>;

export const setMockHardwareInputSchema = z.object({
	hardware: mockHardwareTypeSchema,
});
export type SetMockHardwareInput = z.infer<typeof setMockHardwareInputSchema>;

export const setMockHardwareOutputSchema = z.object({
	success: z.boolean(),
	hardware: mockHardwareTypeSchema.optional(),
	error: z.string().optional(),
});
export type SetMockHardwareOutput = z.infer<typeof setMockHardwareOutputSchema>;

export const getMockHardwareOutputSchema = z.object({
	hardware: mockHardwareTypeSchema.nullable(),
	effectiveHardware: z.string(),
	availableHardware: z.array(mockHardwareTypeSchema),
});
export type GetMockHardwareOutput = z.infer<typeof getMockHardwareOutputSchema>;

// Dev-only single-device unplug/replug seam (C7): detach/reattach ONE mock
// capture device by its list-devices input_id so e2e can drive the `lost` grace
// row (todo 11) + the `source_lost` start rejection (todo 12). No-op in prod.
export const setMockDeviceAttachedInputSchema = z.object({
	input_id: z.string().min(1),
	attached: z.boolean(),
});
export type SetMockDeviceAttachedInput = z.infer<typeof setMockDeviceAttachedInputSchema>;

export const setMockDeviceAttachedOutputSchema = z.object({
	success: z.boolean(),
	error: z.string().optional(),
});
export type SetMockDeviceAttachedOutput = z.infer<typeof setMockDeviceAttachedOutputSchema>;
