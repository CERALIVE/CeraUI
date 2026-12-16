import { z } from 'zod';

export const startAttemptIdSchema = z.uuidv4();
export type StartAttemptId = z.infer<typeof startAttemptIdSchema>;

export const prepareStartResultSchema = z.object({
	attempt_id: startAttemptIdSchema,
	expires_in_ms: z.number().int().positive(),
});
export type PrepareStartResult = z.infer<typeof prepareStartResultSchema>;

export const cancelStartSchema = z.object({ attempt_id: startAttemptIdSchema });
export type CancelStart = z.infer<typeof cancelStartSchema>;
