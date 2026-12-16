import { z } from 'zod';
import { AUDIO_MIX_MAX_INPUTS } from './constants.js';
import { audioConfigSchema } from './types.js';

const proofSchema = z
	.string()
	.length('mic-report-v1:'.length + 64)
	.regex(/^mic-report-v1:[0-9a-f]{64}$/);

export const micRouteProofsSchema = z.array(proofSchema).max(AUDIO_MIX_MAX_INPUTS);

export const checkMicRoutesParamsSchema = z.strictObject({
	audio: audioConfigSchema,
	network: z.boolean(),
	operation: z.discriminatedUnion('kind', [
		z.strictObject({ kind: z.literal('admit') }),
		z.strictObject({
			kind: z.literal('verify'),
			expected: micRouteProofsSchema,
		}),
	]),
});
export type CheckMicRoutesParams = z.infer<typeof checkMicRoutesParamsSchema>;

export const checkMicRoutesResultSchema = z.discriminatedUnion('status', [
	z.object({
		status: z.literal('checked'),
		proofs: z.array(proofSchema).min(1).max(AUDIO_MIX_MAX_INPUTS),
	}),
	z.object({
		status: z.enum(['not_required', 'unavailable', 'ambiguous', 'mismatch']),
	}),
]);
export type CheckMicRoutesResult = z.infer<typeof checkMicRoutesResultSchema>;
