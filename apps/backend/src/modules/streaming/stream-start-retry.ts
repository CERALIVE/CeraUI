import type {
	StartFailure,
	StartFailureCaptureCause,
	StartFailureClass,
	StartFailurePhase,
} from "@ceraui/rpc/schemas";
import {
	DEFAULT_START_RETRY_POLICY,
	nextBackoffDelayMs,
	type RetryPolicy,
	StreamStartCancelled,
	StreamStartFailure,
	type SuppressionContext,
	shouldRetryStart,
	shouldSuppressTransientFailure,
} from "./start-failure-taxonomy.ts";
import type { LaunchRollback } from "./stream-launch-ownership.ts";

type RetryTimer = ReturnType<typeof globalThis.setTimeout> | number;

export type StartRetryDiagnostic = {
	readonly attemptId: string;
	readonly phase: StartFailurePhase;
	readonly class: StartFailureClass;
	readonly code?: number | string;
	readonly message?: string;
	readonly captureCause?: StartFailureCaptureCause;
	readonly retry:
		| {
				readonly state: "scheduled";
				readonly attempt: number;
				readonly nextAttempt: number;
				readonly maxAttempts: number;
				readonly delayMs: number;
				readonly suppressed: boolean;
		  }
		| {
				readonly state: "exhausted" | "not_retriable";
				readonly attempt: number;
				readonly maxAttempts: number;
				readonly suppressed: false;
		  };
};

export type StartRetryRunResult =
	| { readonly result: "started" }
	| {
			readonly result: "cancelled";
			readonly liveness: "idle" | "unknown";
			readonly byEngine?: true;
	  }
	| {
			readonly result: "failed";
			readonly failure: StartFailure;
			readonly liveness: "idle" | "unknown";
			readonly observeRuntime?: true;
	  };

/** One launch's own limit, moved by the launch itself; never past the run's budget. */
export type LaunchLimit = {
	/** This launch turned out to need `ms` more than the policy gives it. */
	readonly extend: (ms: number) => void;
	/** This launch starts over: the policy's limit counts again from now. */
	readonly renew: () => void;
};

export type StartRetryRunDeps = {
	readonly attemptId: string;
	readonly launch: (attempt: number, limit: LaunchLimit) => Promise<void>;
	readonly classifyUnknown: (error: unknown) => StartFailure;
	readonly cancelled: () => boolean;
	readonly onLaunchTimeout: (
		attempt: number,
		rollback?: LaunchRollback,
	) => Promise<void>;
	readonly launchRollback?: () => LaunchRollback | undefined;
	readonly setCancelWait: (cancel: (() => void) | undefined) => void;
	readonly schedule: (callback: () => void, delayMs: number) => RetryTimer;
	readonly cancelTimer: (timer: RetryTimer) => void;
	readonly scheduleDeadline: (
		callback: () => void,
		delayMs: number,
	) => RetryTimer;
	readonly cancelDeadline: (timer: RetryTimer) => void;
	readonly cleanupDeadlineMs: number;
	readonly cleanupBound?: () => Promise<void>;
	readonly releaseBeforeRetry?: (
		requireIdle: boolean,
	) => Promise<boolean> | undefined;
	/**
	 * Remaining grace of a bounded pre-engine gate the launch is legitimately
	 * sitting in, else 0. While positive the attempt deadline is deferred rather
	 * than fired, so the gate reports its own typed failure. MUST be bounded by
	 * that gate's hard timeout; an unbounded value disables the deadline.
	 */
	readonly pendingGateRemainingMs?: () => number;
	readonly retryPolicy?: RetryPolicy;
	readonly now?: () => number;
	readonly suppressionContext?: () => SuppressionContext;
	readonly reportRetry?: (diagnostic: StartRetryDiagnostic) => void;
	readonly reportTerminalFailure?: (diagnostic: StartRetryDiagnostic) => void;
	/**
	 * A launch could not reach the engine at all (`engine_unavailable`). Every
	 * start origin passes through here, and a cancelled attempt (an operator
	 * Stop closing a pending Start) returns before it, so this is exactly the
	 * evidence that the engine went away while no session held a connection.
	 */
	readonly onEngineUnavailable?: () => void;
};

const NO_SUPPRESSION: SuppressionContext = {
	softwareUpdateActive: false,
	engineRestartWindow: false,
	bootWindow: false,
	cancelledByStop: false,
};

// Slack added when deferring the attempt deadline behind a pre-engine gate, so
// the gate's own timeout always resolves first instead of tying with it.
const GATE_DEFERRAL_SLACK_MS = 500;

type LaunchOutcome =
	| { readonly result: "started" }
	| { readonly result: "failed"; readonly error: unknown }
	| {
			readonly result: "timed_out" | "cleanup_failed";
			readonly observeRuntime: boolean;
	  }
	| { readonly result: "cancelled" };

function runLaunchWithinDeadline(
	deps: StartRetryRunDeps,
	attempt: number,
	attemptMs: number,
	budgetMs: number,
): Promise<LaunchOutcome> {
	const now = deps.now ?? Date.now;
	const startedAt = now();
	const budgetEndsAt = startedAt + budgetMs;
	let endsAt = startedAt + attemptMs;
	return new Promise((resolve) => {
		let settled = false;
		let deadlineExpired = false;
		let timer: RetryTimer | undefined;
		let cleanupTimer: RetryTimer | undefined;
		const finish = (outcome: LaunchOutcome): void => {
			if (settled) return;
			settled = true;
			if (timer !== undefined) deps.cancelDeadline(timer);
			if (cleanupTimer !== undefined) deps.cancelDeadline(cleanupTimer);
			deps.setCancelWait(undefined);
			resolve(outcome);
		};
		const moveDeadline = (next: number): void => {
			endsAt = next;
			if (timer === undefined || settled || deadlineExpired || deps.cancelled())
				return;
			deps.cancelDeadline(timer);
			timer = deps.scheduleDeadline(
				onDeadline,
				Math.max(0, Math.min(endsAt, budgetEndsAt) - now()),
			);
		};
		const limit: LaunchLimit = {
			extend: (ms) => moveDeadline(endsAt + ms),
			renew: () => moveDeadline(now() + attemptMs),
		};
		const launch = deps
			.launch(attempt, limit)
			.then<LaunchOutcome, LaunchOutcome>(
				() => ({ result: "started" }),
				(error: unknown) =>
					error instanceof StreamStartCancelled
						? { result: "cancelled" }
						: { result: "failed", error },
			);
		void launch.then((outcome) => {
			if (!deadlineExpired) finish(outcome);
		});
		const bound = () =>
			deps.cleanupBound?.() ??
			new Promise<void>((expire) => {
				cleanupTimer = deps.scheduleDeadline(expire, deps.cleanupDeadlineMs);
			});
		const onDeadline = () => {
			if (settled || deadlineExpired || deps.cancelled()) return;
			const gateRemainingMs = deps.pendingGateRemainingMs?.() ?? 0;
			if (gateRemainingMs > 0) {
				const deferMs = gateRemainingMs + GATE_DEFERRAL_SLACK_MS;
				endsAt = now() + deferMs;
				timer = deps.scheduleDeadline(onDeadline, deferMs);
				return;
			}
			deadlineExpired = true;
			deps.setCancelWait(undefined);
			const rollback = deps.launchRollback?.();
			const cleanup = deps.onLaunchTimeout(attempt, rollback).then(
				async () => {
					await launch;
					return true;
				},
				() => false,
			);
			const cleanupDeadline = bound().then(() => false);
			void Promise.race([cleanup, cleanupDeadline]).then(
				(cleaned) =>
					finish({
						result: cleaned ? "timed_out" : "cleanup_failed",
						// Only a settled legacy Stop already checked post-sweep vacancy.
						observeRuntime: !cleaned || rollback?.kind !== "legacy-dispatched",
					}),
				() =>
					finish({
						result: "cleanup_failed",
						observeRuntime: true,
					}),
			);
		};
		timer = deps.scheduleDeadline(
			onDeadline,
			Math.min(endsAt - startedAt, budgetMs),
		);
		const cancel = () => {
			if (settled || deadlineExpired) return;
			if (timer !== undefined) deps.cancelDeadline(timer);
			deps.setCancelWait(undefined);
			void bound().then(() =>
				finish({ result: "cleanup_failed", observeRuntime: true }),
			);
		};
		if (deps.cancelled()) cancel();
		else deps.setCancelWait(cancel);
	});
}

function waitForRetry(
	deps: StartRetryRunDeps,
	delayMs: number,
): Promise<boolean> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (elapsed: boolean): void => {
			if (settled) return;
			settled = true;
			deps.setCancelWait(undefined);
			resolve(elapsed);
		};
		const timer = deps.schedule(() => finish(true), delayMs);
		deps.setCancelWait(() => {
			deps.cancelTimer(timer);
			finish(false);
		});
	});
}

function diagnostic(
	failure: StartFailure,
	retry: StartRetryDiagnostic["retry"],
): StartRetryDiagnostic {
	return {
		attemptId: failure.attemptId,
		phase: failure.phase,
		class: failure.class,
		...(failure.code !== undefined ? { code: failure.code } : {}),
		...(failure.message !== undefined ? { message: failure.message } : {}),
		...(failure.captureCause !== undefined
			? { captureCause: failure.captureCause }
			: {}),
		retry,
	};
}

export async function runStartWithRetry(
	deps: StartRetryRunDeps,
): Promise<StartRetryRunResult> {
	const policy = deps.retryPolicy ?? DEFAULT_START_RETRY_POLICY;
	const now = deps.now ?? Date.now;
	const startedAt = now();
	let attempts = 0;
	let retriedChangedSource = false;

	while (true) {
		attempts += 1;
		const remainingBeforeLaunch = Math.max(
			0,
			policy.totalBudgetMs - Math.max(0, now() - startedAt),
		);
		const launch = await runLaunchWithinDeadline(
			deps,
			attempts,
			policy.attemptTimeoutMs ??
				DEFAULT_START_RETRY_POLICY.attemptTimeoutMs ??
				policy.totalBudgetMs,
			remainingBeforeLaunch,
		);
		if (launch.result === "cancelled" || deps.cancelled()) {
			return {
				result: "cancelled",
				liveness:
					launch.result === "failed" &&
					launch.error instanceof StreamStartFailure
						? launch.error.liveness
						: "unknown",
				...(launch.result === "cancelled" ? { byEngine: true } : {}),
			};
		}
		if (launch.result === "started") return { result: "started" };
		{
			const deadline =
				launch.result === "timed_out" || launch.result === "cleanup_failed"
					? launch
					: undefined;
			const error =
				launch.result === "failed"
					? launch.error
					: new StreamStartFailure({
							attemptId: deps.attemptId,
							phase: "connect",
							class: "start_timeout",
							code:
								launch.result === "timed_out"
									? "start_attempt_deadline"
									: "start_cleanup_timeout",
							retriable:
								launch.result === "timed_out" && !launch.observeRuntime,
						});
			if (deps.cancelled()) return { result: "cancelled", liveness: "unknown" };
			const classified =
				error instanceof StreamStartFailure
					? error.failure
					: deps.classifyUnknown(error);
			if (classified.class === "engine_unavailable") {
				try {
					deps.onEngineUnavailable?.();
				} catch {
					// Reconnect bookkeeping must not change the start's outcome.
				}
			}
			let liveness =
				launch.result === "timed_out" && !launch.observeRuntime
					? "idle"
					: deadline !== undefined
						? "unknown"
						: error instanceof StreamStartFailure
							? error.liveness
							: "unknown";
			const suppression = deps.suppressionContext?.() ?? NO_SUPPRESSION;
			const failure: StartFailure =
				suppression.engineRestartWindow &&
				classified.class === "engine_unavailable"
					? { ...classified, class: "engine_restarting" }
					: classified;
			const elapsedMs = Math.max(0, now() - startedAt);
			const delayMs = nextBackoffDelayMs(attempts - 1, policy);
			const remainingMs = policy.totalBudgetMs - elapsedMs;

			const changed = failure.captureCause === "source-changed";
			const retry =
				(changed ? !retriedChangedSource : liveness === "idle") &&
				shouldRetryStart(failure, { attempts, elapsedMs }, policy) &&
				delayMs < remainingMs;
			// A scoped refusal does not prove idle. Only a fresh observation
			// under the current launch owner can authorize a new camera pick.
			const release = retry ? deps.releaseBeforeRetry?.(changed) : undefined;
			if (release) liveness = (await release) ? "idle" : "unknown";
			if (deps.cancelled()) return { result: "cancelled", liveness };
			if (
				retry &&
				liveness === "idle" &&
				now() - startedAt + delayMs < policy.totalBudgetMs
			) {
				if (changed) retriedChangedSource = true;
				deps.reportRetry?.(
					diagnostic(failure, {
						state: "scheduled",
						attempt: attempts,
						nextAttempt: attempts + 1,
						maxAttempts: policy.maxAttempts,
						delayMs,
						suppressed: shouldSuppressTransientFailure(suppression),
					}),
				);
				if (
					deps.cancelled() ||
					!(await waitForRetry(deps, delayMs)) ||
					deps.cancelled()
				) {
					return { result: "cancelled", liveness };
				}
				continue;
			}

			deps.reportTerminalFailure?.(
				diagnostic(failure, {
					state: failure.retriable ? "exhausted" : "not_retriable",
					attempt: attempts,
					maxAttempts: policy.maxAttempts,
					suppressed: false,
				}),
			);
			return {
				result: "failed",
				failure,
				liveness,
				...(deadline?.observeRuntime ||
				(error instanceof StreamStartFailure && error.observeRuntime)
					? { observeRuntime: true }
					: {}),
			};
		}
	}
}
