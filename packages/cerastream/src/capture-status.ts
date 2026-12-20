import { z } from 'zod';
import { captureCauseSchema } from './errors.js';

export const CAPTURE_STATES = ['normal', 'degraded', 'standby'] as const;
export const SUSPENSION_KINDS = [
	'composition_primary_absent',
	'passthrough_source_absent',
	'rate_adapted',
] as const;
export const TRANSITION_KINDS = ['suspend', 'resume', 'adapt', 'restore', 'safe_harbor'] as const;
export const FAILOVER_RATE_POLICIES = ['retime', 'adapt'] as const;
export const CAPTURE_CAUSES = captureCauseSchema.options;

export function isKnownCaptureState(value: string): value is (typeof CAPTURE_STATES)[number] {
	return CAPTURE_STATES.some((state) => state === value);
}

export function isKnownSuspensionKind(value: string): value is (typeof SUSPENSION_KINDS)[number] {
	return SUSPENSION_KINDS.some((kind) => kind === value);
}

export function isKnownTransitionKind(value: string): value is (typeof TRANSITION_KINDS)[number] {
	return TRANSITION_KINDS.some((kind) => kind === value);
}

export function isKnownFailoverRatePolicy(
	value: string,
): value is (typeof FAILOVER_RATE_POLICIES)[number] {
	return FAILOVER_RATE_POLICIES.some((policy) => policy === value);
}

export function isKnownCaptureCause(value: string): value is (typeof CAPTURE_CAUSES)[number] {
	return CAPTURE_CAUSES.some((cause) => cause === value);
}

/** Inputs are owned by the sender and remain closed; status values remain open. */
export const failoverRatePolicyInputSchema = z.enum(FAILOVER_RATE_POLICIES);
export type FailoverRatePolicyInput = z.infer<typeof failoverRatePolicyInputSchema>;

/** Unknown future enum tokens must not make the parent `status` event fail validation. */
export const captureStatusSchema = z.object({
	state: z.string(),
	live_inputs: z.array(z.string()),
	degraded_inputs: z.array(z.object({ input_id: z.string(), cause: z.string().optional() })),
	standby_since_ms: z.number().int().nonnegative().optional(),
	// Only on standby for a network input (0.33.0): whether it comes back by itself.
	network_auto_resume: z.boolean().optional(),
	suspension: z
		.object({
			kind: z.string(),
			since_ms: z.number().int().nonnegative(),
			resume_attempts: z.number().int().nonnegative(),
		})
		.optional(),
	transition: z.object({ kind: z.string(), since_ms: z.number().int().nonnegative() }).optional(),
	active_source: z
		.object({
			input_id: z.string(),
			width: z.number().int().nonnegative(),
			height: z.number().int().nonnegative(),
			framerate: z.number(),
			retimed: z.boolean(),
			rescaled: z.boolean(),
		})
		.optional(),
	retime: z
		.object({
			in: z.number().int().nonnegative(),
			out: z.number().int().nonnegative(),
			drop: z.number().int().nonnegative(),
			duplicate: z.number().int().nonnegative(),
		})
		.optional(),
	failover_rate_policy: z.string(),
});
export type CaptureStatus = z.infer<typeof captureStatusSchema>;
