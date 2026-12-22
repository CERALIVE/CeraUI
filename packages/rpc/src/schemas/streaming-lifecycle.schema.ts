/**
 * Start-lifecycle contract — the canonical typed result model for the streaming
 * start/stop lifecycle (device-quality-wave2 Todo 25).
 *
 * This module is the single source of truth for:
 *   (a) the wire RESULT UNION `StartResult = started | busy | cancelled | failed`
 *       and the `StartFailure` taxonomy it carries;
 *   (b) the stop-result union `stopping → stopped | stop_failed`;
 *   (e) the lifecycle state set + its legal transitions.
 *
 * `busy` and `cancelled` are FIRST-CLASS results, NOT failure classes: Todo 26
 * returns them for concurrent-entry and stop-during-start. There
 * is deliberately NO `superseded` failure class — an attempt superseded/cancelled
 * by a stop terminates as the first-class `cancelled` result (one concept, one
 * representation).
 *
 * EVERY canonical union variant carries `attemptId` so Todo 29 can fence a stale
 * response from an older attempt. The public `streaming.start` adapter exposes
 * that metadata only for the new `busy` and `cancelled` variants; established
 * success/failure response shapes remain backward compatible.
 *
 * Todo 26 wires the lifecycle/result contract into start/stop runtime paths;
 * retry, suppression, and stale-response fencing remain Todos 27-29. This is browser-safe
 * (pure Zod + pure predicates, no Node/Bun deps) so both the backend producer
 * and the frontend renderer consume the identical types.
 */

import { z } from 'zod';

import { updateOrchestratorPhaseSchema } from './update-orchestrator.schema';

// ─── (a) StartFailure taxonomy ───────────────────────────────────────────────

/**
 * The phase of the start pipeline a failure surfaced in. Mirrors the real start
 * flow: input validation → sender spawn → engine connect → hello handshake →
 * event subscription → the `start` RPC → the wait for the engine to reach
 * PLAYING.
 */
export const START_FAILURE_PHASES = [
	'params',
	'spawn-sender',
	'connect',
	'hello',
	'subscribe',
	'start-rpc',
	'playing-wait',
] as const;
export const startFailurePhaseSchema = z.enum(START_FAILURE_PHASES);
export type StartFailurePhase = z.infer<typeof startFailurePhaseSchema>;

/**
 * The taxonomy class a failure is bucketed into. Deliberately small and
 * behaviour-oriented (retry vs surface vs update-prompt), NOT a 1:1 mirror of
 * every engine code — many codes collapse onto one class.
 *
 * There is NO `superseded` class: a stop-cancelled attempt is the first-class
 * `cancelled` StartResult, never a failure.
 */
export const START_FAILURE_CLASSES = [
	'engine_unavailable',
	'engine_restarting',
	'protocol_incompatible',
	'start_invalid',
	'engine_internal',
	'start_timeout',
	'attempt_capacity',
	'audio_source_unavailable',
	'modem_transition_active',
	// The device is still REPLAYING its durable modem-mutation journal, so it
	// cannot yet say whether a modem is mid-rollback. Distinct from
	// `modem_transition_active` (a mutation is provably running NOW) because the
	// honest statement here is "ask again in a moment", not "a switch is running".
	// Only EXTERNAL origins can ever see it: internal boot origins AWAIT the
	// replay barrier instead of being refused, so a boot intent is never
	// terminally discarded by a race with recovery.
	'recovery_pending',
	// A modem mutation failed and its rollback could not be completed, so the
	// device's true modem state is UNKNOWN. Fail-closed: autostart stays blocked
	// until an operator acknowledges through one of the two typed paths.
	'mutation_blocked',
	// The engine could not bring the selected CAPTURE input up, and said WHY in
	// the structured `error.data.capture_causes` the start RPC rejects with. It
	// is its own class rather than a `start_invalid` because that class is
	// deterministic by definition ("an identical retry fails identically"), and
	// one of this class's causes is transient — see `captureCause` below.
	'capture_source_unavailable',
	// Match the feed had no picture to take its shape from: nothing is wrong, the
	// input is just not sending video yet.
	'no_picture_to_match',
	// D8 admission refusal; see docs/DEVICE-UPDATES.md and root AGENTS.md's
	// "D8 stream/update admission: what it does NOT cover".
	'update_in_progress',
] as const;
export const startFailureClassSchema = z.enum(START_FAILURE_CLASSES);
export type StartFailureClass = z.infer<typeof startFailureClassSchema>;

/**
 * Why the capture input could not be used, verbatim from the engine's typed
 * `capture_causes`. It rides `StartFailure` as an additive-optional field rather
 * than becoming three classes because it discriminates exactly ONE class, and
 * splitting it would put three near-identical rows in every phase table.
 */
export const START_FAILURE_CAPTURE_CAUSES = [
	'negotiation_failed',
	'no_signal',
	'device_busy',
	// The two-leg composition causes. Their HYPHENATED spelling is the producer's
	// own (`captureCauseSchema`) and is mirrored verbatim — the mapping compares
	// the engine's string directly, so "tidying" these to snake_case would make
	// both silently unjudgeable and drop them back to the legacy classification.
	'composition-unsupported',
	'secondary-unavailable',
] as const;
export const startFailureCaptureCauseSchema = z.enum(START_FAILURE_CAPTURE_CAUSES);
export type StartFailureCaptureCause = z.infer<typeof startFailureCaptureCauseSchema>;

/**
 * A structured start failure. `attemptId` is REQUIRED on every failure (Todo 29
 * fences stale responses on it). `code` is the engine's numeric JSON-RPC code
 * (e.g. -32603) or its stable string data-code (e.g.
 * `cerastream.protocol.unsupported_version`) when the failure came from an
 * engine error response; absent for local/transport failures. `retriable` is
 * the MATERIALIZED verdict for THIS (class, phase, captureCause) — see
 * `isRetriableStartFailure`. `captureCause` is present ONLY on
 * `capture_source_unavailable`, and every operator surface that renders that
 * class must read it: the class alone names no action.
 */
export const startFailureSchema = z.object({
	attemptId: z.string(),
	phase: startFailurePhaseSchema,
	class: startFailureClassSchema,
	code: z.union([z.number(), z.string()]).optional(),
	message: z.string().optional(),
	captureCause: startFailureCaptureCauseSchema.optional(),
	// Update phase is a different axis from the start pipeline's `phase` above.
	// Probe-only payload semantics: docs/DEVICE-UPDATES.md, D8 section.
	updatePhase: updateOrchestratorPhaseSchema.optional(),
	updatePercent: z.number().min(0).max(100).optional(),
	updateEtaSeconds: z.number().min(0).optional(),
	retriable: z.boolean(),
});
export type StartFailure = z.infer<typeof startFailureSchema>;

// ─── (a) StartResult wire union — every variant echoes attemptId ─────────────

export const STREAM_STOP_CAUSES = [
	'operator',
	'engine_loss',
	'reconfigure',
	'sender_loss',
] as const;
export const streamStopCauseSchema = z.enum(STREAM_STOP_CAUSES);
export type StreamStopCause = z.infer<typeof streamStopCauseSchema>;

export const startResultSchema = z.discriminatedUnion('result', [
	z.object({ result: z.literal('started'), attemptId: z.string() }),
	z.object({
		result: z.literal('busy'),
		attemptId: z.string(),
		// A change a Stop cut short still owes its verdict: Start again once it settles.
		reason: z.literal('change_settling').optional(),
	}),
	// `stopCause` is present only when a Stop cut the Start short.
	z.object({
		result: z.literal('cancelled'),
		attemptId: z.string(),
		stopCause: streamStopCauseSchema.optional(),
	}),
	z.object({
		result: z.literal('failed'),
		attemptId: z.string(),
		failure: startFailureSchema,
	}),
]);
export type StartResult = z.infer<typeof startResultSchema>;

// ─── (a) Stop-result wire union — stopping → stopped | stop_failed ───────────

export const stopResultSchema = z.discriminatedUnion('result', [
	z.object({ result: z.literal('stopping') }),
	z.object({ result: z.literal('stopped') }),
	z.object({
		result: z.literal('stop_failed'),
		reason: z.string(),
		/** Optional label for old tabs which already know the `stop_failed` envelope. */
		confirmation: z.enum(['unconfirmed', 'restart_required']).optional(),
	}),
]);
export type StopResult = z.infer<typeof stopResultSchema>;

// ─── (e) Lifecycle state set + legal transitions ─────────────────────────────

/**
 * The backend lifecycle state set. `starting` is DISTINCT from `streaming`
 * (Todo 26: `is_streaming=true` only after engine confirmation); `reconciling`
 * is the boot/reconnect state where the backend queries the engine's actual
 * runtime state and adopts it; `stop_failed` is a terminal-until-retried state
 * a stop can land in.
 *
 * `reconfiguring` (wave-3 Todo 12) is the live stream being RECONFIGURED as one
 * engine transaction (`change-config`). It is deliberately its own state rather
 * than a `stopping`/`starting` pair: the stream is still committed to the engine
 * for the whole transaction, the stop deadline must NOT apply to it (see
 * `RECONFIGURE_DEADLINE_MS`), and a stop requested during it is QUEUED rather
 * than raced against a transaction already holding the capture hardware.
 */
export const LIFECYCLE_STATES = [
	'idle',
	'starting',
	'streaming',
	'reconfiguring',
	'stopping',
	'stop_failed',
	'reconciling',
] as const;
export const lifecycleStateSchema = z.enum(LIFECYCLE_STATES);
export type LifecycleState = z.infer<typeof lifecycleStateSchema>;

/**
 * The complete set of LEGAL `[from, to]` transitions. Anything not listed is
 * illegal (an invariant violation Todo 26 turns into structured recovery, not a
 * silent state stomp). A self-loop is never a transition.
 */
export const LEGAL_LIFECYCLE_TRANSITIONS: ReadonlyArray<readonly [LifecycleState, LifecycleState]> =
	[
		// start requested / boot reconcile entry
		['idle', 'starting'],
		['idle', 'reconciling'],
		// launch outcomes
		['starting', 'streaming'], // engine confirmed PLAYING
		['starting', 'idle'], // terminal start failure OR cancelled-and-cleaned
		['starting', 'stopping'], // an explicit stop arrived mid-start
		['starting', 'reconciling'], // backend reconnect mid-start
		// running
		['streaming', 'stopping'],
		['streaming', 'reconciling'], // backend reconnect while streaming
		['streaming', 'reconfiguring'], // an apply-now config change was admitted
		// config-change transaction outcomes (wave-3 Todo 12)
		['reconfiguring', 'streaming'], // applied OR reverted — the stream survived
		['reconfiguring', 'idle'], // rollback_failed — the engine went Idle and said so
		['reconfiguring', 'reconciling'], // deadline/unknown — adopt the engine's truth
		['reconfiguring', 'stopping'], // a person's or a profile Stop cut into the change
		// stopping outcomes
		['stopping', 'idle'], // stopped
		['stopping', 'stop_failed'], // stop did not settle within the bound
		['stopping', 'reconciling'], // the target ended but release was not proved, or another stream holds the device
		// stop recovery
		['stop_failed', 'stopping'], // retry the stop
		['stop_failed', 'idle'], // reconciled/abandoned to idle
		['stop_failed', 'reconciling'], // ask the engine what is actually true
		// reconcile outcomes — adopt the engine truth
		['reconciling', 'streaming'],
		['reconciling', 'idle'],
	] as const;

const LEGAL_TRANSITION_KEYS = new Set(
	LEGAL_LIFECYCLE_TRANSITIONS.map(([from, to]) => `${from}>${to}`),
);

/** True iff `from → to` is a declared legal lifecycle transition. */
export function isLegalLifecycleTransition(from: LifecycleState, to: LifecycleState): boolean {
	return LEGAL_TRANSITION_KEYS.has(`${from}>${to}`);
}

// ─── (d) Retriability — every class carries an explicit WHY ───────────────────

/**
 * Per-class retriability metadata. `retriablePhases` is the exact set of phases
 * on which the class is retriable (empty = never); `why` is the required one-line
 * rationale — a bare boolean is not a decision.
 *
 * Retriability is phase-scoped to the connection-establishment phases because a
 * failure BEFORE the engine has accepted the start (connect/hello) is a
 * boot/restart race a clean re-dial resolves, whereas a failure AFTER
 * (subscribe/start-rpc/playing-wait) means the engine accepted us then faltered
 * mid-start — a blind retry there would stack a duplicate/half-applied start, so
 * Todo 27 rolls back and escalates instead.
 */
export const START_FAILURE_RETRIABILITY: Record<
	StartFailureClass,
	{ retriablePhases: readonly StartFailurePhase[]; why: string }
> = {
	engine_unavailable: {
		retriablePhases: ['connect', 'hello'],
		why: 'The engine is not answering yet (ENOENT/refused/dropped while connecting); a bounded retry across the boot/restart window reconnects with no operator action — but only before the start is accepted.',
	},
	engine_restarting: {
		retriablePhases: ['connect', 'hello'],
		why: 'A known systemd RestartSec=5 restart is in flight; retrying across the restart window reaches the fresh engine — only while still establishing the connection.',
	},
	start_timeout: {
		retriablePhases: ['connect'],
		why: 'A connect-phase timeout is a slow-boot race and retries cleanly; a timeout AFTER connect means a half-applied start on a wedged engine, so a retry would stack a duplicate start — escalate instead.',
	},
	attempt_capacity: {
		retriablePhases: [],
		why: 'The engine cannot reserve another Start attempt. Wait for existing attempts to settle rather than competing with them automatically.',
	},
	protocol_incompatible: {
		retriablePhases: [],
		why: 'An engine/bindings protocol-major mismatch is deterministic — the same binaries never negotiate on retry, so surface an update prompt instead of looping.',
	},
	start_invalid: {
		retriablePhases: [],
		why: 'Invalid params/config are deterministic — an identical retry fails identically, so the operator (or cloud) must fix the input first.',
	},
	engine_internal: {
		retriablePhases: [],
		why: 'A deterministic engine-side fault or state conflict (e.g. already_streaming / -32603); retrying masks a real bug and can orphan resources — surface with a journal pointer.',
	},
	audio_source_unavailable: {
		retriablePhases: [],
		why: 'The selected audio input never appeared. The probe ALREADY spent its own grace window waiting for the device to come back, so a further retry re-runs the same wait against the same absent hardware — tell the operator to reconnect or pick another input instead of looping.',
	},
	modem_transition_active: {
		retriablePhases: [],
		why: 'A USB-composition-mode switch holds the lifecycle interlock and is re-enumerating a modem, so the bond link list is about to change underneath any launch. The transition is bounded and operator-initiated, so the honest answer is "wait for it and start again" — an automatic retry would race a mutation of the very links the start is bonding.',
	},
	recovery_pending: {
		retriablePhases: [],
		why: 'Modem-mutation journal replay has not finished, so the device cannot yet prove no modem is mid-rollback. Replay is bounded and completes on its own, and the INTERNAL boot origins await it rather than failing — so an external caller is told to ask again rather than being put on an automatic retry that would race the recovery it is waiting for.',
	},
	mutation_blocked: {
		retriablePhases: [],
		why: 'A modem mutation failed and its rollback did not complete, so that modem\u2019s true state is unknown and fail-closed policy holds autostart. Only an explicit operator acknowledgement (verified rollback, or an accepted rebaseline of the current hardware) can clear it — a retry cannot.',
	},
	capture_source_unavailable: {
		retriablePhases: [],
		why: 'The capture input could not be brought up, and by default that is a standing condition — an unsupported signal format and an absent signal both fail identically on retry. The ONE transient cause is overridden per-cause below rather than by widening this row, so a class that is deterministic for two of its three causes never advertises itself as retriable.',
	},
	no_picture_to_match: {
		retriablePhases: [],
		why: 'The engine already waited for a picture. The operator starts sending video or picks another shape; autostart, with nobody there to choose, starts once more as widescreen itself.',
	},
	update_in_progress: {
		retriablePhases: [],
		why: 'Wait for the update-admission refusal condition to clear rather than retry automatically. A positive or fail-closed commit-stage probe can refuse without a known commit; reaching `settled` is not required.',
	},
};

/**
 * The phases each capture cause is retriable on — the cause-aware OVERRIDE of
 * the class row above. `device_busy` is the only transient one: the input is
 * held for a moment (a libuvc rebind, the idle meter releasing a card), and the
 * bounded retry runner is exactly the right length of wait for it. It is scoped
 * to `start-rpc` because that is the only phase the engine can report a capture
 * cause from.
 */
export const START_FAILURE_CAPTURE_CAUSE_RETRIABILITY: Record<
	StartFailureCaptureCause,
	readonly StartFailurePhase[]
> = {
	negotiation_failed: [],
	no_signal: [],
	device_busy: ['start-rpc'],
	// Neither composition cause is transient: a board whose `rgacompositor` trial
	// failed will not pass it inside a retry budget, and a secondary input that is
	// not there does not appear because it was asked again.
	'composition-unsupported': [],
	'secondary-unavailable': [],
};

/**
 * The materialized retriability verdict for a concrete (class, phase), narrowed
 * by `captureCause` where the class carries one. A `capture_source_unavailable`
 * with NO cause is non-retriable: nothing has said the condition is transient.
 */
export function isRetriableStartFailure(
	cls: StartFailureClass,
	phase: StartFailurePhase,
	captureCause?: StartFailureCaptureCause,
): boolean {
	if (cls === 'capture_source_unavailable') {
		return captureCause === undefined
			? false
			: START_FAILURE_CAPTURE_CAUSE_RETRIABILITY[captureCause].includes(phase);
	}
	return START_FAILURE_RETRIABILITY[cls].retriablePhases.includes(phase);
}
