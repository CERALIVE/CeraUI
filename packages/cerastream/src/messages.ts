import { z } from 'zod';
import { failoverRatePolicyInputSchema } from './capture-status.js';
import { AUDIO_DELAY_MAX_MS } from './constants.js';
import { helloParamsSchema, helloResultSchema } from './envelope.js';
import { stopCauseSchema } from './events.js';
import { micRouteProofsSchema } from './mic-routes.js';
import { prepareHandleSchema, startAttemptIdSchema } from './start-attempt.js';
import {
	audioBackendSchema,
	balancerAlgorithmSchema,
	bitrateControlSchema,
	captureDeviceKindSchema,
	captureDeviceSchema,
	cerastreamConfigSchema,
	compositionConfigSchema,
	configChangePhaseSchema,
	inputModeSchema,
	mediaClassSchema,
	pictureShapeSchema,
	previewEncodeModeSchema,
	previewTierSchema,
	sessionAudioSchema,
	streamStateSchema,
	videoCodecSchema,
} from './types.js';

// The eight v1 control methods (schema.md "v1 messages"). Each is matched
// byte-for-byte to schema.md: the JSON shape on the wire is the contract.

// ---- 1. start ----
export const startParamsSchema = cerastreamConfigSchema.extend({
	attempt_id: startAttemptIdSchema.optional(),
	mic_route_proofs: micRouteProofsSchema.optional(),
});
export type StartParams = z.infer<typeof startParamsSchema>;

export const startResultSchema = z.object({
	locked_size: z.string().optional(), // 0.35.0: only when the request named picture_shape
	session_id: z.string(),
	state: streamStateSchema, // "starting" | "streaming"
	attempt_id: startAttemptIdSchema.optional(),
	...sessionAudioSchema.shape, // 0.27.0: the session's audio launch
});
export type StartResult = z.infer<typeof startResultSchema>;

// ---- 2. stop ----
const changeAttemptIdSchema = z
	.string()
	.min(1)
	.max(64)
	.regex(/^[A-Za-z0-9_-]+$/);

export const stopParamsSchema = z
	.object({
		reason: z.string().optional(),
		// lifecycle-authority (additive): stop only this engine identity, and why.
		attempt_id: startAttemptIdSchema.optional(),
		cause: stopCauseSchema.optional(),
		discard_change: changeAttemptIdSchema.optional(),
	})
	.refine((params) => params.discard_change === undefined || params.attempt_id !== undefined, {
		message: 'discard_change requires a targeted stop',
	})
	.optional();
export type StopParams = z.infer<typeof stopParamsSchema>;

/** What a targeted `stop` found for its identity (`lifecycle-authority`). */
export const targetedStopOutcomeSchema = z.enum([
	'released',
	'retiring',
	'quarantined',
	'not_started',
	'not_target',
]);
export type TargetedStopOutcome = z.infer<typeof targetedStopOutcomeSchema>;

export const stopResultSchema = z.object({
	state: streamStateSchema, // "idle"
	attempt_id: startAttemptIdSchema.optional(), // a targeted Stop echoes its identity
	outcome: targetedStopOutcomeSchema.optional(),
});
export type StopResult = z.infer<typeof stopResultSchema>;

// ---- 3. reload-config (replaces SIGHUP) ----
export const reloadConfigParamsSchema = z.object({
	bitrate: z
		.object({
			min_bitrate: z.number().int().min(1).optional(),
			max_bitrate: z.number().int().min(1).optional(),
			balancer: balancerAlgorithmSchema.optional(),
		})
		.optional(),
	srt: z
		.object({
			latency_ms: z.number().int().min(100).max(10_000).optional(),
		})
		.optional(),
	audio: z
		.object({
			backend: audioBackendSchema.optional(),
			delay_ms: z.number().int().min(0).max(AUDIO_DELAY_MAX_MS).optional(), // legacy unsigned; kept for 0.3.0 callers
			delay_ms_signed: z.number().int().optional(), // signed sibling; clamped at apply, so unbounded
			// additive (0.9.0): idle-meter card preference — absent leaves it unchanged,
			// `null` restores the engine's auto-pick, `hw:CARD=…` prefers that card
			// (a preference, not a pin: a card that never delivers is still demoted)
			meter_device: z.string().nullable().optional(),
		})
		.optional(),
	// Absent leaves the engine's current preview-encoder selection unchanged. This
	// belongs on `reload-config` rather than `change-config`: the preview encoder is
	// fixed when a session graph is built, so it takes effect on the NEXT stream
	// session, and routing it through the transactional method would restart a live
	// stream to change a preview setting.
	preview_encode: previewEncodeModeSchema.optional(),
	failover_rate_policy: failoverRatePolicyInputSchema.optional(),
	// lifecycle-authority (additive): apply only to the live stream `stream_id`,
	// all or nothing; never install an idle reload. `stream_id` is required with it.
	live_only: z.boolean().optional(),
	stream_id: startAttemptIdSchema.optional(),
});
export type ReloadConfigParams = z.infer<typeof reloadConfigParamsSchema>;

/** What a `live_only` reload did (`lifecycle-authority`). */
export const reloadLiveSchema = z.enum(['applied', 'next_only', 'not_live']);
export type ReloadLive = z.infer<typeof reloadLiveSchema>;

export const reloadConfigResultSchema = z.object({
	applied: reloadConfigParamsSchema, // post-clamp values actually applied
	// additive (0.5.0): a bitrate-bearing reload during passthrough is NOT applied —
	// "source-fixed" + reason "passthrough" report that. Absent on a transcode reload.
	bitrate_control: bitrateControlSchema.optional(),
	reason: z.string().optional(),
	applies: z.literal('next-session').optional(),
	live: reloadLiveSchema.optional(), // lifecycle-authority: a live_only reload's outcome
});
export type ReloadConfigResult = z.infer<typeof reloadConfigResultSchema>;

// ---- 4. set-bitrate ----
export const setBitrateParamsSchema = z.object({
	max_bitrate: z.number().int().min(1), // kbps
});
export type SetBitrateParams = z.infer<typeof setBitrateParamsSchema>;

export const setBitrateResultSchema = z.object({
	applied: z.object({ max_bitrate: z.number().int() }),
	// additive (0.5.0). On passthrough there is no encoder to drive, so a request is
	// NOT applied: "source-fixed" with reason "passthrough". Absent/"encoder" ⇒ applied.
	bitrate_control: bitrateControlSchema.optional(),
	reason: z.string().optional(),
});
export type SetBitrateResult = z.infer<typeof setBitrateResultSchema>;

export const requestKeyframeParamsSchema = z.object({});
export type RequestKeyframeParams = z.infer<typeof requestKeyframeParamsSchema>;
export const requestKeyframeResultSchema = z.object({ applied: z.boolean() });
export type RequestKeyframeResult = z.infer<typeof requestKeyframeResultSchema>;

// ---- 4b. hdmirx.setEdidProfile (additive, 0.17.0; not in V1_METHODS) ----
// The operator picks a named POLICY, never a blob: an EDID is a checksummed
// 256-byte structure whose contents the device owns.
export const edidProfileSchema = z.enum(['full', 'robust-4k60']);
export type EdidProfile = z.infer<typeof edidProfileSchema>;

export const setEdidProfileParamsSchema = z.object({
	profile: edidProfileSchema,
});
export type SetEdidProfileParams = z.infer<typeof setEdidProfileParamsSchema>;

// How the receiver settled before `devices` below was re-read, so a consumer can
// tell "relocked and here are its real modes" from "the link is dark".
export const edidSettleOutcomeSchema = z.enum(['relocked', 'no-signal', 'unknown']);
export type EdidSettleOutcome = z.infer<typeof edidSettleOutcomeSchema>;

export const setEdidProfileResultSchema = z.object({
	profile: edidProfileSchema,
	previous: edidProfileSchema,
	// Always true: a non-applied attempt is an RPC error, never this result.
	applied: z.literal(true),
	settle: edidSettleOutcomeSchema,
	// The POST-SETTLE list-devices projection — never the pre-switch mode list.
	devices: z.array(captureDeviceSchema),
});
export type SetEdidProfileResult = z.infer<typeof setEdidProfileResultSchema>;

// ---- 5. switch-input ----
export const switchInputParamsSchema = z.object({
	input_id: z.string(), // device/input identifier from list-devices
	mode: inputModeSchema.default('manual'),
});
export type SwitchInputParams = z.infer<typeof switchInputParamsSchema>;

export const switchInputResultSchema = z.object({
	active_input: z.string(),
	mode: inputModeSchema,
});
export type SwitchInputResult = z.infer<typeof switchInputResultSchema>;

// ---- 5b. switch-audio (additive; the audio mirror of switch-input) ----
// Drives the live audio fallbackswitch active-pad. Additive standalone schema
// (like get-capabilities): kept OUT of V1_METHODS / requestSchemas so the frozen
// eight-method contract count is unchanged. `mode` is optional (absent ⇒ manual).
export const switchAudioParamsSchema = z.object({
	audio_input_id: z.string(), // audio device/input identifier from list-devices
	mode: inputModeSchema.optional(),
	input_id: z.string().optional(), // 0.27.0: the running mix leg to re-bind to audio_input_id
});
export type SwitchAudioParams = z.infer<typeof switchAudioParamsSchema>;

export const switchAudioResultSchema = z.object({
	active_audio_input: z.string(),
	mode: inputModeSchema,
	bound_device: z.string().optional(), // 0.27.0: the device a re-bound leg now captures
});
export type SwitchAudioResult = z.infer<typeof switchAudioResultSchema>;

// Additive mix method, outside the frozen v1 method registry.
export const audioMixUpdateSchema = z.object({
	input_id: z.string(),
	gain_db: z.number().optional(),
	mute: z.boolean().optional(),
	delay_ms: z.number().int().min(0).max(4_294_967_295).optional(),
});
export type AudioMixUpdate = z.infer<typeof audioMixUpdateSchema>;

export const setAudioMixParamsSchema = z.object({
	inputs: z.array(audioMixUpdateSchema),
});
export type SetAudioMixParams = z.infer<typeof setAudioMixParamsSchema>;

export const audioMixStateSchema = z.object({
	input_id: z.string(),
	gain_db: z.number(),
	mute: z.boolean(),
	delay_ms: z.number().int().min(0).max(4_294_967_295),
	bound_device: z.string().optional(), // 0.27.0: the device the leg captures now
	tracks: z.array(z.number().int().min(0).max(255)).optional(), // 0.27.0: running tracks
});
export type AudioMixState = z.infer<typeof audioMixStateSchema>;

export const setAudioMixResultSchema = z.object({
	inputs: z.array(audioMixStateSchema),
});
export type SetAudioMixResult = z.infer<typeof setAudioMixResultSchema>;

// Additive read of the running mix session (0.27.0); refused with audio-mix-inactive when none.
export const getAudioMixParamsSchema = z.object({});
export type GetAudioMixParams = z.infer<typeof getAudioMixParamsSchema>;

export const getAudioMixResultSchema = z.object({
	session_seq: z.number().int().nonnegative(),
	inputs: z.array(audioMixStateSchema),
});
export type GetAudioMixResult = z.infer<typeof getAudioMixResultSchema>;

// Additive idle meter targets (0.27.0): the complete list, replacing the last one.
export const meterTargetSchema = z.object({
	input_id: z.string(),
	device: z.string(), // capture device id
	backend: audioBackendSchema.optional(), // overrides the engine's capture backend for this target
});
export type MeterTarget = z.infer<typeof meterTargetSchema>;

export const setMeterTargetsParamsSchema = z.object({
	targets: z.array(meterTargetSchema),
});
export type SetMeterTargetsParams = z.infer<typeof setMeterTargetsParamsSchema>;

export const setMeterTargetsResultSchema = z.object({
	targets: z.array(meterTargetSchema),
});
export type SetMeterTargetsResult = z.infer<typeof setMeterTargetsResultSchema>;

// ---- 6. list-devices ----
export const listDevicesParamsSchema = z
	.object({
		media_class: mediaClassSchema.optional(),
	})
	.optional();
export type ListDevicesParams = z.infer<typeof listDevicesParamsSchema>;

export const listDevicesResultSchema = z.object({
	devices: z.array(captureDeviceSchema),
});
export type ListDevicesResult = z.infer<typeof listDevicesResultSchema>;

// ---- 7. subscribe-events ----
export const eventTopicSchema = z.enum([
	'status',
	'switch',
	'device',
	'bitrate',
	'srt-stats',
	'error',
	'preview',
	'audio-level',
	'config-change',
]);
export type EventTopic = z.infer<typeof eventTopicSchema>;

export const subscribeEventsParamsSchema = z.object({
	topics: z.array(eventTopicSchema).optional(), // default: all topics
	snapshot: z.boolean().optional(),
	// lifecycle-authority (additive): only lifecycle status frames, and a fresh
	// snapshot after any loss. Valid only with `snapshot` on a status subscription.
	authority: z.boolean().optional(),
});
export type SubscribeEventsParams = z.infer<typeof subscribeEventsParamsSchema>;

export const subscribeEventsResultSchema = z.object({
	subscribed: z.array(eventTopicSchema),
});
export type SubscribeEventsResult = z.infer<typeof subscribeEventsResultSchema>;

// ---- 8. preview-session ----
export const previewSessionParamsSchema = z.discriminatedUnion('action', [
	z.object({
		action: z.literal('start'),
		tier: previewTierSchema,
	}),
	z.object({ action: z.literal('stop'), session_id: z.string() }),
	z.object({
		action: z.literal('signal'), // webrtc only
		session_id: z.string(),
		sdp: z.string().optional(),
		ice: z.unknown().optional(),
	}),
]);
export type PreviewSessionParams = z.infer<typeof previewSessionParamsSchema>;

export const previewSessionResultSchema = z.object({
	session_id: z.string(),
	tier: previewTierSchema,
	transport: z.discriminatedUnion('kind', [
		z.object({
			kind: z.literal('uds-binary'),
			socket: z.literal('/run/cerastream/preview.sock'),
		}),
		z.object({ kind: z.literal('webrtc'), sdp: z.string().optional() }),
	]),
});
export type PreviewSessionResult = z.infer<typeof previewSessionResultSchema>;

// ---- 9. get-capabilities ----
// Deliberately absent from V1_METHODS / requestSchemas: it is an additive
// standalone schema, so the frozen eight-method contract-count stays eight.
export const videoSourceCapSchema = z.object({
	id: z.string(),
	supports_audio: z.boolean(),
	supports_resolution_override: z.boolean(),
	supports_framerate_override: z.boolean(),
	default_resolution: z.string(),
	default_framerate: z.number().int(),
});
export type VideoSourceCap = z.infer<typeof videoSourceCapSchema>;

export const bitrateRangeCapsSchema = z.object({
	min: z.number().int(),
	max: z.number().int(),
	unit: z.string(), // "bps" or "kbps"
});
export type BitrateRangeCaps = z.infer<typeof bitrateRangeCapsSchema>;

// SRT receive-latency range (ms) for the device-side latency slider. Continuous
// control (not discrete buckets): min/default/max bounds rendered by CeraUI.
export const latencyRangeCapsSchema = z.object({
	min: z.number().int(),
	default: z.number().int(),
	max: z.number().int(),
});
export type LatencyRangeCaps = z.infer<typeof latencyRangeCapsSchema>;

export const encoderCapsSchema = z.object({
	codecs: z.array(z.string()),
	default_codec: z.string().optional(),
	bitrate_range: bitrateRangeCapsSchema,
});
export type EncoderCaps = z.infer<typeof encoderCapsSchema>;

export const encoderGateStatusSchema = z.enum(['measured', 'kept', 'untested']);
export type EncoderGateStatus = z.infer<typeof encoderGateStatusSchema>;

export const encoderCapabilitySchema = z.object({
	codec: z.string(),
	max_resolution: z.string(),
	max_framerate: z.number().int().positive(),
	formats: z.array(z.string()),
	gates: z.object({
		'4k60': encoderGateStatusSchema,
		reason: z.string().optional(),
	}),
});
export type EncoderCapability = z.infer<typeof encoderCapabilitySchema>;

export const platformConverterSchema = z.enum(['librga', 'v4l2-rga2', 'none']);
export type PlatformConverter = z.infer<typeof platformConverterSchema>;

export const platformCapsSchema = z.object({
	supports_h265: z.boolean(),
	hardware_accelerated: z.boolean(),
	max_resolution: z.string(),
	// additive: the engine's resolved hardware kind and how it was resolved.
	// Optional so a pre-field engine (which omits both) still parses.
	hardware_kind: z.enum(['rk3588', 'jetson', 'n100', 'generic']).optional(),
	source: z.enum(['detected', 'override']).optional(),
	converter: platformConverterSchema.optional(),
});
export type PlatformCaps = z.infer<typeof platformCapsSchema>;

// Preview-server availability (0.4.0, additive). Lets the UI tell an unbound /
// port-conflicted preview (enabled:true, bound:false) from a down engine.
export const previewAvailabilitySchema = z.object({
	enabled: z.boolean(),
	port: z.number().int().min(1).max(65535).optional(), // present when a listener is (or would be) bound
	bound: z.boolean(),
	// Whether this PLATFORM publishes a hardware preview encoder at all — the fact
	// that decides whether a hardware-preview toggle may be offered. It rides the
	// capability fetch rather than stream status because a consumer reads
	// capabilities while IDLE, which is exactly when the operator picks the setting.
	// Three readings, none interchangeable: absent ⇒ legacy engine, capability
	// UNKNOWN (never assume false); false ⇒ this board publishes none, hide the
	// toggle; true ⇒ it does. Independent of whether any session is realizing it
	// (`status.preview_encoder_realized`).
	preview_hw_capability: z.boolean().optional(),
});
export type PreviewAvailability = z.infer<typeof previewAvailabilitySchema>;

export const audioMixCapsSchema = z.object({
	max_inputs: z.number().int().min(0).max(255),
	max_tracks: z.number().int().min(0).max(255),
	gain_db_min: z.number(),
	gain_db_max: z.number(),
	delay_ms_max: z.number().int().min(0).max(4_294_967_295),
});
export type AudioMixCaps = z.infer<typeof audioMixCapsSchema>;

export const getCapabilitiesResultSchema = z.object({
	platform: platformCapsSchema,
	encoder: encoderCapsSchema,
	encoders: z.array(encoderCapabilitySchema).optional(),
	sources: z.array(videoSourceCapSchema),
	audio_live_switch: z.boolean().optional(),
	audio_mix: audioMixCapsSchema.optional(),
	audio_backends: z
		.object({
			supported: z.array(audioBackendSchema),
			active: audioBackendSchema,
		})
		.optional(),
	latency_range: latencyRangeCapsSchema.optional(),
	fec_capable: z.boolean().optional(), // engine can encode FEC on egress (SRTO_PACKETFILTER)
	supported_profiles: z.array(z.string()).optional(), // SRT receive presets the device offers
	profile_catalog_version: z.string().optional(), // semver of the supported_profiles catalog
	preview: previewAvailabilitySchema.optional(), // preview-server availability (unbound vs down)
	network_embedded_audio: z.boolean().optional(), // engine routes network-ingest embedded audio to the mux
	features: z.array(z.string()).optional(), // named engine features (e.g. "video-passthrough") for fail-closed negotiation
	// 0.34.0 (`prepare-start-fence`): this socket's one Prepare key; null once claimed or fenced.
	prepare_handle: prepareHandleSchema.nullable().optional(),
	pixel_paths: z.literal('silicon-only').optional(),
});
export type GetCapabilitiesResult = z.infer<typeof getCapabilitiesResultSchema>;

// ---- 10. change-config (0.10.0, additive) ----
// Deliberately absent from V1_METHODS / requestSchemas, like get-capabilities and
// switch-audio, so the frozen eight-method contract count stays eight. Params are
// a DELTA of startParamsSchema: absent ⇒ keep the live value. An empty delta is
// refused with `cerastream.params.invalid` — a no-op that restarted the pipeline
// would be the worst possible outcome. `input_id` rides the transaction, so a
// source change renegotiates caps instead of going through `switch-input`.
export const changeConfigParamsSchema = z
	.object({
		stream_id: startAttemptIdSchema.optional(),
		attempt_id: changeAttemptIdSchema.optional(),
		receipt: z.boolean().optional(), // change-receipt: keep the terminal; needs stream_id + attempt_id
		pipeline: z.string().optional(),
		resolution: z.string().optional(), // "WxH" pixels, e.g. "3840x2160"
		framerate: z.number().optional(),
		codec: videoCodecSchema.optional(),
		input_id: z.string().nullable().optional(), // null clears; absent retains (capture-selection-clear)
		// Switching a LIVE device between a libuvc family (uvc_h264/uvc_h265) and
		// the v4l2 mjpeg family is NOT a plain rebuild: libuvc detaches uvcvideo, so
		// the /dev/videoN node the mjpeg leg needs does not exist until the hold is
		// released — and it then returns asynchronously, possibly renumbered. The
		// engine runs a release → re-enumeration-barrier → open transaction and
		// rolls back honestly (reason: mode_barrier_timeout) if the barrier expires.
		input_mode: captureDeviceKindSchema.nullable().optional(), // null restores defaults; absent retains
		composition: compositionConfigSchema.nullable().optional(),
		failover_rate_policy: failoverRatePolicyInputSchema.optional(),
		// 0.35.0: a new shape locks a new size; `locked_size` is refused here, Start only.
		picture_shape: pictureShapeSchema.optional(),
	})
	.refine(
		({ stream_id, attempt_id, receipt, ...delta }) =>
			Object.values(delta).some((v) => v !== undefined),
		{ message: 'change-config delta must carry at least one field' },
	);
export type ChangeConfigParams = z.infer<typeof changeConfigParamsSchema>;

// `Ok` for every phase the transaction actually reached — INCLUDING
// `rollback_failed`, an honest terminal outcome rather than an RPC fault. A
// Tier-1 error means the transaction never started, so a caller can tell
// "nothing happened" from "something happened and here is what".
export const changeConfigResultSchema = z.object({
	locked_size: z.string().optional(), // 0.35.0: the size this terminal left on air, for a shaped stream
	attempt_id: z.string(), // correlates with every config-change event of the attempt
	phase: configChangePhaseSchema, // the TERMINAL phase reached
	state: streamStateSchema, // engine state at the reply: streaming after applied/reverted, idle after rollback_failed; stopping or idle once a Stop retired the stream
	reason: z.string().optional(), // machine-stable cause on a non-applied phase
});
export type ChangeConfigResult = z.infer<typeof changeConfigResultSchema>;

/**
 * The `reason` a `rollback_failed` carries when a teardown deadline overran.
 * A TERMINAL supervisor escalation, not an ordinary failure: the engine could not
 * prove the old session released its capture devices within the bound, so it
 * refuses to build a second session that would race it. Mirrors the Rust
 * `REASON_TEARDOWN_TIMEOUT`; consumers render it distinctly.
 */
export const REASON_TEARDOWN_TIMEOUT = 'teardown_timeout' as const;

/**
 * `error.data.reason` beside `cerastream.params.invalid` (0.35.0): a vertical or
 * matched picture was asked for together with a two-camera layout. Refused
 * before Start or before a live replacement tears anything down.
 */
export const SHAPE_UNSUPPORTED_WITH_COMPOSITION = 'shape-unsupported-with-composition' as const;
/**
 * `error.data.reason` beside `cerastream.params.invalid` (0.35.0): match the feed
 * found no picture to measure within its read deadline. Also a rollback reason.
 */
export const NO_PICTURE_TO_MATCH = 'no-picture-to-match' as const;
/**
 * `error.data.reason` beside `cerastream.params.invalid`: a `change-config`
 * would rebuild a stream whose SRT input has no video. Refused before anything is
 * torn down; the change can be sent again once the publisher is back.
 */
export const SRT_INPUT_UNAVAILABLE = 'srt-input-unavailable' as const;
/**
 * `error.data.reason` beside `cerastream.params.invalid` (0.36.0), and the idle
 * preview's `preview-error` reason: the selected camera's format has no mode in
 * the requested orientation within the requested ceilings. Never retried as
 * another shape.
 */
export const SOURCE_ORIENTATION_UNAVAILABLE = 'source-orientation-unavailable' as const;

// ---- change receipts (change-receipt, additive) ----
// A change-config with `receipt: true`, `stream_id` and `attempt_id` keeps its
// one terminal under that exact key in the engine process until acknowledged.

/** `error.data.reason` beside `cerastream.state.change_receipt_capacity`: the receipt table is full. */
export const CHANGE_RECEIPT_CAPACITY = 'change-receipt-capacity' as const;
/** `cerastream.params.invalid` message prefix: `receipt` without `stream_id` and `attempt_id`. */
export const CHANGE_RECEIPT_KEY_REQUIRED = 'change-receipt-key-required' as const;
/** `cerastream.params.invalid` message prefix: the key already has a receipt; nothing ran. */
export const CHANGE_RECEIPT_DUPLICATE = 'change-receipt-duplicate' as const;

export const changeReceiptKeySchema = z.strictObject({
	instance_id: z.uuidv4(), // hello.instance_id of the engine that admitted the change
	stream_id: startAttemptIdSchema,
	attempt_id: changeAttemptIdSchema,
});
export type ChangeReceiptKey = z.infer<typeof changeReceiptKeySchema>;

// Only `settled` is a verdict. `pending`, `not_found` and `instance_mismatch`
// leave the outcome unknown: none of them means the change was not installed.
export const changeReceiptSchema = z.discriminatedUnion('status', [
	z.object({
		status: z.literal('settled'),
		locked_size: z.string().optional(), // 0.35.0: as the settled reply carried it
		phase: configChangePhaseSchema.exclude(['applying']),
		reason: z.string().optional(),
	}),
	z.object({ status: z.enum(['pending', 'not_found', 'instance_mismatch']) }),
]);
export type ChangeReceipt = z.infer<typeof changeReceiptSchema>;

export const ackChangeReceiptResultSchema = z.object({ retired: z.boolean() });
export type AckChangeReceiptResult = z.infer<typeof ackChangeReceiptResultSchema>;

// ---- method registry (count-assertion source of truth) ----

/** The eight v1 control methods (the literal JSON-RPC `method` strings). */
export const V1_METHODS = [
	'start',
	'stop',
	'reload-config',
	'set-bitrate',
	'switch-input',
	'list-devices',
	'subscribe-events',
	'preview-session',
] as const;
export type V1Method = (typeof V1_METHODS)[number];

/**
 * method → { params, result } Zod schema pair. `hello` is the handshake; the
 * eight in {@link V1_METHODS} are the v1 control surface. Tests assert every
 * ADR-0002 message is represented here.
 */
export const requestSchemas = {
	hello: { params: helloParamsSchema, result: helloResultSchema },
	start: { params: startParamsSchema, result: startResultSchema },
	stop: { params: stopParamsSchema, result: stopResultSchema },
	'reload-config': {
		params: reloadConfigParamsSchema,
		result: reloadConfigResultSchema,
	},
	'set-bitrate': {
		params: setBitrateParamsSchema,
		result: setBitrateResultSchema,
	},
	'switch-input': {
		params: switchInputParamsSchema,
		result: switchInputResultSchema,
	},
	'list-devices': {
		params: listDevicesParamsSchema,
		result: listDevicesResultSchema,
	},
	'subscribe-events': {
		params: subscribeEventsParamsSchema,
		result: subscribeEventsResultSchema,
	},
	'preview-session': {
		params: previewSessionParamsSchema,
		result: previewSessionResultSchema,
	},
} as const;
