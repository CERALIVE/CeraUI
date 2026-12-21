import { z } from 'zod';
import { captureStatusSchema } from './capture-status.js';
import { captureCauseSchema, processErrorCodeSchema, processErrorSourceSchema } from './errors.js';
import { sessionSwitchTargetSchema } from './session-switch.js';
import { startAttemptIdSchema } from './start-attempt.js';
import {
	captureDeviceSchema,
	configChangePhaseSchema,
	inputModeSchema,
	mediaClassSchema,
	previewEncodeFallbackSchema,
	previewEncodeModeSchema,
	sessionAudioSchema,
	streamStateSchema,
} from './types.js';

// Server → client `event` notifications, delivered after `subscribe-events`
// (schema.md "Events"). Each event is the inner `params` of an rpcEventSchema:
// { type, seq, … }. `type` discriminates; `seq` is a per-type monotonic counter.

const seq = z.number().int().nonnegative();

/** Terminal evidence for an ordinary Stop that reported retirement. */
export const stopSettlementSchema = z.object({
	attempt_id: startAttemptIdSchema,
	outcome: z.enum(['released', 'quarantined']),
});
export type StopSettlement = z.infer<typeof stopSettlementSchema>;

/** Why a stream ended (`lifecycle-authority`). The first recorded cause wins. */
export const stopCauseSchema = z.enum(['operator', 'reconfigure', 'client', 'engine']);
export type StopCause = z.infer<typeof stopCauseSchema>;

/**
 * The end of one engine stream identity (`lifecycle-authority`). Lifecycle
 * frames keep carrying it until the engine creates the next identity.
 */
export const streamEndSchema = z.object({
	stream_id: startAttemptIdSchema,
	outcome: z.enum(['released', 'quarantined']),
	cause: stopCauseSchema,
	live_ms: z.number().int().nonnegative(), // commit to end; 0 if it never went live
});
export type StreamEnd = z.infer<typeof streamEndSchema>;

/**
 * The engine's RESOLVED runtime encode state (0.4.0, additive), reported on the
 * `status` event as `active_encode`. Engine = reporter of record: this is the
 * encode actually running (realized graph), not the requested params. `decoder`
 * names the runtime-selected decode element for a compressed capture. Absent on a
 * legacy emitter or a bare state-only heartbeat.
 */
export const activeEncodeSchema = z.object({
	// 0.35.0, only on a stream that named a shape. Open strings, like route_reason,
	// so a future shape never makes a whole status frame unreadable.
	picture_shape: z.string().optional(),
	tier: z.string().optional(), // smallest tier whose box holds `resolution`, e.g. "1080p" for 1080x1920
	codec: z.string(), // egress codec actually encoding, e.g. "h264"/"h265"
	resolution: z.string(), // "WxH" pixels in effect, e.g. "1920x1080"
	framerate: z.number(), // fps in effect, e.g. 29.97
	active_input: z.string().optional(), // active input id feeding the encode
	switch_targets: z.array(sessionSwitchTargetSchema).optional(),
	decoder: z.string().optional(), // runtime-selected decode element when transcoding
	input_codec: z.string().optional(), // incoming pre-decode codec token: "h264"/"h265"/"mjpeg"
	passthrough: z.boolean().optional(), // 0.5.0: true when a same-codec passthrough graph is live (no decode/re-encode)
	route_reason: z.string().optional(), // 0.22.0: engine's session route decision; open for future tokens
	gop_probe_outcome: z.string().optional(), // 0.5.0: GOP preflight outcome: "eligible"|"ineligible"|"unknown"|"skipped"
	gop_probe_ms: z.number().int().nonnegative().optional(), // 0.5.0: GOP preflight duration in ms when a probe ran
	frames_emitted: z.number().int().nonnegative().optional(), // 0.7.0: monotonic egress-buffer counter; advances across status heartbeats while frames flow
	pipeline_playing: z.boolean().optional(), // 0.7.0: pipeline is in GStreamer PLAYING (false during an in-process reconnect)
	encoder_restarts: z.number().int().nonnegative().optional(), // 0.20.0: bounded MPP context restarts this session (any cause); ABSENT = not asked, Some(0) = asked and clean
	kernel_faults: z.number().int().nonnegative().optional(), // 0.20.0: the kernel-attributed subset; 0 is weak evidence — the plugin fault bridge is opt-in and ships off
	skip_to_live: z.number().int().nonnegative().optional(),
	capture: captureStatusSchema.optional().catch(undefined),
});
export type ActiveEncode = z.infer<typeof activeEncodeSchema>;

/**
 * What this session's PREVIEW branch is actually encoding with (additive),
 * reported on the `status` event as `preview_encoder_realized`. A separate
 * realized fact from {@link activeEncodeSchema}, which describes the EGRESS
 * encode — the two are different graph branches and are independently absent.
 *
 * Present only while a session has a preview branch spliced into its graph (the
 * branch exists for the life of the session even while its valve is closed).
 * ABSENT means "no preview branch, or a legacy emitter" — which is NOT
 * `mode: "software"` (a branch exists and encodes in software) and NOT
 * `preview.preview_hw_capability === false` (the board publishes no preview
 * encoder at all). Those three states must never be defaulted into each other.
 *
 * `mode` is the ACTIVE mode. The REQUESTED mode is deliberately not an engine
 * fact: it lives in CeraUI's persisted config.
 */
export const previewEncoderRealizedSchema = z.object({
	selected_element: z.string().optional(), // the element the platform's HAL descriptor publishes; absent ⇒ this board publishes none
	realized_element: z.string(), // the element actually built into the preview branch, e.g. "x264enc"/"mpph264enc"
	mode: previewEncodeModeSchema, // the encoder family actually realized — never the request
	fallback_reason: previewEncodeFallbackSchema.optional(), // why a hardware request is in software; absent is the normal case
});
export type PreviewEncoderRealized = z.infer<typeof previewEncoderRealizedSchema>;

/**
 * `status` event — stream state change + heartbeat. The trailing fields are
 * additive: the `buffering*` / `spooled_bytes` / `data_headroom_bytes` /
 * `disk_warning` egress-spool telemetry (Task 32) is absent on a plain heartbeat
 * and present only on a spool engage/drain transition or disk-usage warning;
 * `active_profile` (srt-receive-profiles) reports the profile/config the stream is
 * running under and is absent on a legacy emitter or a bare state-only heartbeat;
 * `active_encode` (0.4.0) reports the resolved runtime encode and is absent on a
 * legacy emitter or a bare state-only heartbeat; `preview_encoder_realized`
 * reports the PREVIEW branch's own encoder and is absent when the session has no
 * preview branch.
 */
export const statusEventSchema = z.object({
	type: z.literal('status'),
	seq,
	snapshot: z.boolean().optional(), // true for the private lifecycle receipt
	state: streamStateSchema,
	streaming: z.boolean(),
	attempt_id: startAttemptIdSchema.optional(),
	stop_settlement: stopSettlementSchema.optional(),
	// lifecycle-authority (additive): the engine's own lifecycle facts.
	stream_id: startAttemptIdSchema.optional(), // the identity this frame describes
	vacant: z.boolean().optional(), // nothing owns the program, a Start fence or a change
	capture_transition_active: z.boolean().optional(), // recovery for stream_id on authority status only
	stop_cause: stopCauseSchema.optional(), // the cause recorded for the current stream
	last_end: streamEndSchema.optional(), // the latest stream end
	active_input: z.string().optional(),
	active_profile: z.string().optional(),
	buffering: z.boolean().optional(),
	spooled_bytes: z.number().int().nonnegative().optional(),
	data_headroom_bytes: z.number().int().nonnegative().optional(),
	disk_warning: z.boolean().optional(),
	// On authority snapshots, freshly sampled for this frame's stream_id;
	// absent while a change or internal recovery is unsettled.
	active_encode: activeEncodeSchema.optional(),
	preview_encoder_realized: previewEncoderRealizedSchema.optional(),
	...sessionAudioSchema.shape, // 0.27.0: the running session's audio launch
});
/** Payload of a {@link statusEventSchema} event. */
export type StatusEvent = z.infer<typeof statusEventSchema>;

/**
 * `switch` event — active input changed (manual or failover). `media_class` is
 * additive (absent on legacy video-only emitters); `switch-audio` sets it to
 * `"audio"`.
 */
export const switchEventSchema = z.object({
	type: z.literal('switch'),
	seq,
	active_input: z.string(),
	mode: inputModeSchema,
	reason: z.string().optional(),
	media_class: mediaClassSchema.optional(),
});
/** Payload of a {@link switchEventSchema} event. */
export type SwitchEvent = z.infer<typeof switchEventSchema>;

/** `device` event — a GstDeviceMonitor hotplug add/remove. */
export const deviceEventSchema = z.object({
	type: z.literal('device'),
	seq,
	change: z.enum(['added', 'removed']),
	device: captureDeviceSchema,
});
/** Payload of a {@link deviceEventSchema} event. */
export type DeviceEvent = z.infer<typeof deviceEventSchema>;

/** `bitrate` event — the adaptive controller adjusted the encode bitrate. */
export const bitrateEventSchema = z.object({
	type: z.literal('bitrate'),
	seq,
	current_bitrate: z.number().int(),
	max_bitrate: z.number().int(),
});
/** Payload of a {@link bitrateEventSchema} event. */
export type BitrateEvent = z.infer<typeof bitrateEventSchema>;

/** `srt-stats` event — periodic SRT transport telemetry. */
export const srtStatsEventSchema = z.object({
	type: z.literal('srt-stats'),
	seq,
	rtt_ms: z.number(),
	send_buffer: z.number().int(),
	pkt_loss: z.number(),
});
/** Payload of a {@link srtStatsEventSchema} event. */
export type SrtStatsEvent = z.infer<typeof srtStatsEventSchema>;

/**
 * `error` event — a runtime error (replaces stderr scraping). Carries a Tier-2
 * code; the engine reports facts and CeraUI decides what to surface.
 */
export const runtimeErrorEventSchema = z.object({
	type: z.literal('error'),
	seq,
	code: processErrorCodeSchema, // Tier 2 (errors.ts)
	source: processErrorSourceSchema,
	reason: z.string().optional(), // structured replacement for the stderr <reason>
	selected: z.boolean().optional(), // additive (0.11.0): the degraded input is the operator's OWN selection, so the stream will not move itself and only they can pick another — a materially different operator response than a degraded non-selected input, and one to branch on rather than string-match. Absent ⇒ false
	// The code stays capture_video_error because older consumers reject unknown code values.
	capture_cause: captureCauseSchema.optional(),
});
/** Payload of a {@link runtimeErrorEventSchema} event. */
export type RuntimeErrorEvent = z.infer<typeof runtimeErrorEventSchema>;

/** `preview` event — a preview-session lifecycle/phase change. */
export const previewEventSchema = z.object({
	type: z.literal('preview'),
	seq,
	session_id: z.string(),
	phase: z.string(),
});
/** Payload of a {@link previewEventSchema} event. */
export type PreviewEvent = z.infer<typeof previewEventSchema>;

/** Per-input channel levels in dBFS. */
export const audioInputLevelSchema = z.object({
	input_id: z.string(),
	channels: z.number().int().min(0).max(255),
	rms_db: z.array(z.number()),
	peak_db: z.array(z.number()),
});
export type AudioInputLevel = z.infer<typeof audioInputLevelSchema>;

/** Idle meter target states (0.27.0). The wire accepts future tokens too. */
export const METER_INPUT_STATES = [
	'level',
	'quiet',
	'muted',
	'no_signal',
	'absent',
	'busy',
	'unsupported',
	'stale',
] as const;

export function isKnownMeterInputState(
	value: string,
): value is (typeof METER_INPUT_STATES)[number] {
	return METER_INPUT_STATES.some((state) => state === value);
}

/** One idle meter target's state, keyed by the `input_id` it was set with. */
export const audioInputMeterStateSchema = z.object({
	input_id: z.string(),
	state: z.string(), // known values: METER_INPUT_STATES
});
export type AudioInputMeterState = z.infer<typeof audioInputMeterStateSchema>;

/**
 * `audio-level` event — the always-on audio level meter (ADR-0007, additive Todo
 * 21). Either a real per-channel level from the current owner (the idle
 * `sidecar` or the `streaming` audio leg), or `unavailable: true` + `reason` for
 * a handoff gap or a degenerate `audio.mode` — never a fabricated level. A level
 * carries `source`/`channels`/`rms_db`/`peak_db`/`floor_db`; an unavailable event
 * carries `unavailable`/`reason` and omits the level fields. `floor_db` (`-1e6`)
 * is the sentinel a consumer maps back to "silence" (JSON has no `-Infinity`).
 * Independent of the preview-scoped `audio-level` WebSocket frame.
 */
export const audioLevelEventSchema = z.object({
	type: z.literal('audio-level'),
	seq,
	source: z
		.object({
			identity: z.string().optional(), // reboot-stable device id (Todo 20 stable_id)
			owner: z.enum(['sidecar', 'streaming']),
		})
		.optional(),
	channels: z.number().int().nonnegative().optional(),
	rms_db: z.array(z.number()).optional(),
	peak_db: z.array(z.number()).optional(),
	floor_db: z.number().optional(),
	unavailable: z.literal(true).optional(),
	reason: z.enum(['device_busy', 'no_device', 'mode_none', 'handoff']).optional(),
	inputs: z.array(audioInputLevelSchema).optional(),
	// 0.27.0: every idle meter target, with or without a reading; `no_signal` is a state here, never a `reason`
	input_states: z.array(audioInputMeterStateSchema).optional(),
});
/** Payload of a {@link audioLevelEventSchema} event. */
export type AudioLevelEvent = z.infer<typeof audioLevelEventSchema>;

/**
 * `config-change` event — one phase of a `change-config` transaction (0.10.0,
 * additive Todo 9). Exactly one `applying` at entry, then exactly ONE terminal
 * phase for the same `attempt_id` (which the RPC result also echoes, so a caller
 * that missed an event can still correlate). A Stop that cuts in after `applying`
 * publishes the `rollback_failed`/`stopped` terminal when it is accepted. An
 * `applied` or `reverted` terminal is published only after the outcome gate
 * resolved, so `applied` means "PLAYING **and** frames actually advancing",
 * never merely "PLAYING".
 */
export const configChangeEventSchema = z.object({
	type: z.literal('config-change'),
	seq,
	attempt_id: z.string(),
	phase: configChangePhaseSchema,
	reason: z.string().optional(), // absent on applying/applied; "teardown_timeout" marks the supervisor escalation, "stopped" a Stop that cut in, "internal_error" a change whose own work unwound
});
/** Payload of a {@link configChangeEventSchema} event. */
export type ConfigChangeEvent = z.infer<typeof configChangeEventSchema>;

/** Discriminated union of every v1 event payload (the inner `params`). */
export const eventParamsSchema = z.discriminatedUnion('type', [
	statusEventSchema,
	switchEventSchema,
	deviceEventSchema,
	bitrateEventSchema,
	srtStatsEventSchema,
	runtimeErrorEventSchema,
	previewEventSchema,
	audioLevelEventSchema,
	configChangeEventSchema,
]);
export type EventParams = z.infer<typeof eventParamsSchema>;

/** Full event envelope: { jsonrpc, method:"event", params } with typed params. */
export const cerastreamEventSchema = z.object({
	jsonrpc: z.literal('2.0'),
	method: z.literal('event'),
	params: eventParamsSchema,
});
export type CerastreamEvent = z.infer<typeof cerastreamEventSchema>;

/** The nine event topics (schema.md "Events" table) — count-assertion source.
 * `audio-level` (Todo 21) and `config-change` (Todo 9) are additive and appended
 * last, preserving the order of every prior topic. */
export const EVENT_TOPICS = [
	'status',
	'switch',
	'device',
	'bitrate',
	'srt-stats',
	'error',
	'preview',
	'audio-level',
	'config-change',
] as const;
export type EventTopicName = (typeof EVENT_TOPICS)[number];

/** topic → payload Zod schema. Tests assert every topic is represented here. */
export const eventSchemas = {
	status: statusEventSchema,
	switch: switchEventSchema,
	device: deviceEventSchema,
	bitrate: bitrateEventSchema,
	'srt-stats': srtStatsEventSchema,
	error: runtimeErrorEventSchema,
	preview: previewEventSchema,
	'audio-level': audioLevelEventSchema,
	'config-change': configChangeEventSchema,
} as const;
