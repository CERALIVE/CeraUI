import { z } from 'zod';

// Frozen copy of the pre-0.27.0 audio-level and switch-audio schemas, so the
// tests prove a consumer on the previous bindings keeps parsing new frames.
// Copied verbatim from bindings-v2026.11.3 (the package CeraUI pins), whose
// bytes are identical at origin/main 2ad2349 and at the plan snapshot 0b3a0f4:
//   inputModeSchema         src/types.ts:17
//   seq                     src/events.ts:20 (2ad2349: 20; 0b3a0f4: 19)
//   audioInputLevelSchema   src/events.ts:179-184 (2ad2349: 180-185; 0b3a0f4: 177-182)
//   audioLevelEventSchema   src/events.ts:197-213 (2ad2349: 198-214; 0b3a0f4: 195-211)
//   switchAudioParamsSchema src/messages.ts:159-162 (0b3a0f4: 157-160)
//   switchAudioResultSchema src/messages.ts:165-168 (0b3a0f4: 163-166)
// Never edit these schemas to follow the live ones.

export const inputModeSchema = z.enum(['manual', 'auto']);

const seq = z.number().int().nonnegative();

export const audioInputLevelSchema = z.object({
	input_id: z.string(),
	channels: z.number().int().min(0).max(255),
	rms_db: z.array(z.number()),
	peak_db: z.array(z.number()),
});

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
});

export const switchAudioParamsSchema = z.object({
	audio_input_id: z.string(), // audio device/input identifier from list-devices
	mode: inputModeSchema.optional(),
});

export const switchAudioResultSchema = z.object({
	active_audio_input: z.string(),
	mode: inputModeSchema,
});
