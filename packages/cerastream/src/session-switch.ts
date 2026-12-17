import { z } from 'zod';

/** Already-built program-switch legs, not the idle source catalog. */
export const sessionSwitchTargetKindSchema = z.enum(['capture', 'synthetic', 'network']);
export type SessionSwitchTargetKind = z.infer<typeof sessionSwitchTargetKindSchema>;

export const sessionSwitchTargetSchema = z.object({
	input_id: z.string(),
	kind: sessionSwitchTargetKindSchema,
	source_width: z.number().int().nonnegative().optional(),
	source_height: z.number().int().nonnegative().optional(),
	source_framerate: z.number().optional(),
});
export type SessionSwitchTarget = z.infer<typeof sessionSwitchTargetSchema>;

export const listSwitchTargetsParamsSchema = z.object({});
export type ListSwitchTargetsParams = z.infer<typeof listSwitchTargetsParamsSchema>;

/** A snapshot, not a reservation; re-query before dispatch and handle switch refusal. */
export const listSwitchTargetsResultSchema = z.object({
	session_id: z.string().optional(),
	active_input: z.string().optional(),
	switch_targets: z.array(sessionSwitchTargetSchema),
});
export type ListSwitchTargetsResult = z.infer<typeof listSwitchTargetsResultSchema>;
