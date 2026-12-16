import { z } from 'zod';

/** Already-built program-switch legs, not the idle source catalog. */
export const sessionSwitchTargetKindSchema = z.enum(['capture', 'synthetic', 'network']);
export type SessionSwitchTargetKind = z.infer<typeof sessionSwitchTargetKindSchema>;

export const sessionSwitchTargetSchema = z.object({
	input_id: z.string(),
	kind: sessionSwitchTargetKindSchema,
});
export type SessionSwitchTarget = z.infer<typeof sessionSwitchTargetSchema>;

export const activeEncodeSchema = z.object({
	codec: z.string(), // egress codec actually encoding, e.g. "h264"/"h265"
	resolution: z.string(), // "WxH" pixels in effect, e.g. "1920x1080"
	framerate: z.number(), // fps in effect, e.g. 29.97
	active_input: z.string().optional(), // active input id feeding the encode
	switch_targets: z.array(sessionSwitchTargetSchema).optional(),
	decoder: z.string().optional(), // runtime-selected decode element when transcoding
	input_codec: z.string().optional(), // incoming pre-decode codec token: "h264"/"h265"/"mjpeg"
	passthrough: z.boolean().optional(), // 0.5.0: true when a same-codec passthrough graph is live (no decode/re-encode)
	gop_probe_outcome: z.string().optional(), // 0.5.0: GOP preflight outcome: "eligible"|"ineligible"|"unknown"|"skipped"
	gop_probe_ms: z.number().int().nonnegative().optional(), // 0.5.0: GOP preflight duration in ms when a probe ran
	frames_emitted: z.number().int().nonnegative().optional(), // 0.7.0: monotonic egress-buffer counter; advances across status heartbeats while frames flow
	pipeline_playing: z.boolean().optional(), // 0.7.0: pipeline is in GStreamer PLAYING (false during an in-process reconnect)
	encoder_restarts: z.number().int().nonnegative().optional(), // 0.20.0: bounded MPP context restarts this session (any cause); ABSENT = not asked, Some(0) = asked and clean
	kernel_faults: z.number().int().nonnegative().optional(), // 0.20.0: the kernel-attributed subset; 0 is weak evidence — the plugin fault bridge is opt-in and ships off
	skip_to_live: z.number().int().nonnegative().optional(),
});
