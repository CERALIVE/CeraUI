import { z } from 'zod';

export const startAttemptIdSchema = z.uuidv4();
export type StartAttemptId = z.infer<typeof startAttemptIdSchema>;

// Compare canonical strings, never round an opaque u64 through a JS number.
export const prepareHandleSchema = z
	.string()
	.regex(/^[1-9][0-9]{0,19}$/)
	.refine((text) => text.length < 20 || text <= '18446744073709551615');
export type PrepareHandle = z.infer<typeof prepareHandleSchema>;

const keyedPrepare = z.strictObject({ prepare_handle: prepareHandleSchema });
export const prepareStartParamsSchema = keyedPrepare.nullable().optional();
export type PrepareStartParams = z.infer<typeof prepareStartParamsSchema>;

export const fencePrepareParamsSchema = keyedPrepare.extend({
	instance_id: z.uuidv4().regex(/^[0-9a-f-]+$/),
});
export type FencePrepareParams = z.infer<typeof fencePrepareParamsSchema>;
export const fencePrepareResultSchema = fencePrepareParamsSchema.extend({
	outcome: z.literal('fenced'),
});
export type FencePrepareResult = z.infer<typeof fencePrepareResultSchema>;

export const prepareStartResultSchema = z.object({
	attempt_id: startAttemptIdSchema,
	expires_in_ms: z.number().int().positive(),
});
export type PrepareStartResult = z.infer<typeof prepareStartResultSchema>;

export const cancelStartSchema = z.object({ attempt_id: startAttemptIdSchema });
export type CancelStart = z.infer<typeof cancelStartSchema>;
