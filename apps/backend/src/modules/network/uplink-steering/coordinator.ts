import { logger } from "../../../helpers/logger.ts";
import {
	InterfaceReplacedError,
	interfaceEffect,
} from "../interface-effect.ts";
import { IDENTITY_READINESS_DEADLINE_MS } from "../router-cellular-scan.ts";
import type { PreparedSteeringState } from "./applier.ts";
import {
	type SteeringAvailability,
	SteeringUnavailableError,
	type SteeringUnavailableReason,
	SteeringWithdrawalError,
} from "./contracts.ts";
import type {
	DesiredSteeringState,
	PendingSteeringState,
	SteeringReadinessContext,
} from "./state-builder.ts";

export const UPLINK_STEERING_RETRY_DELAYS_MS = [100, 500] as const;

export interface UplinkSteeringCoordinatorDeps {
	readDesiredState(
		context: SteeringReadinessContext,
	): Promise<DesiredSteeringState>;
	apply(
		previous: PreparedSteeringState | undefined,
		next: PreparedSteeringState,
	): Promise<void>;
	publishAvailability(status: SteeringAvailability): void;
	/** Whether an applied state still names the netdevs it was built from. */
	isCurrent?(state: PreparedSteeringState): boolean;
	waitBeforeRetry?(delayMs: number): Promise<void>;
	retryCleanup?(): Promise<void>;
	retryWithdrawal?(): Promise<void> | undefined;
	now?(): number;
	schedule?(callback: () => Promise<void>, delayMs: number): () => void;
}

export class UplinkSteeringCoordinator {
	readonly #deps: UplinkSteeringCoordinatorDeps;
	#applied: PreparedSteeringState | undefined;
	#dirty = false;
	#cancelReread: (() => void) | undefined;
	#needsApply = false;
	// From a detected replacement until the one ready on settled inputs.
	#settling = false;
	#running: Promise<void> | undefined;
	#pendingReadiness: PendingSteeringState | undefined;
	#readinessDeadlineArmed = false;
	#cancelReadinessDeadline: (() => void) | undefined;
	#zonesReadyBypass = false;
	#lastFailure:
		| {
				stateKey: string;
				reason: SteeringUnavailableReason;
				attempts: number;
				nextAttemptAt: number;
		  }
		| undefined;

	constructor(deps: UplinkSteeringCoordinatorDeps) {
		this.#deps = deps;
	}

	requestReconcile(): Promise<void> {
		// The pending reread starts after this notification, so it reads its state.
		if (this.#cancelReread) return this.#running ?? Promise.resolve();
		this.#dirty = true;
		if (this.#running !== undefined) return this.#running;
		this.#running = this.#drain().finally(() => {
			this.#running = undefined;
		});
		return this.#running;
	}

	appliedState(): PreparedSteeringState | undefined {
		return this.#applied;
	}

	stop(): void {
		this.#cancelReread?.();
		this.#cancelReread = undefined;
		this.#cancelReadinessDeadline?.();
		this.#cancelReadinessDeadline = undefined;
	}

	#awaitReadiness(pending: PendingSteeringState): void {
		this.#pendingReadiness = pending;
		if (!pending.netifReady || this.#readinessDeadlineArmed) return;
		this.#readinessDeadlineArmed = true;
		this.#cancelReadinessDeadline = (this.#deps.schedule ?? defaultSchedule)(
			async () => {
				this.#cancelReadinessDeadline = undefined;
				if (this.#pendingReadiness?.netifReady === false) return;
				this.#zonesReadyBypass = true;
				if (this.#pendingReadiness?.reason === "zones") {
					logger.warn(
						"uplink steering Wi-Fi zones readiness deadline expired; bypassing classification",
					);
				}
				await this.requestReconcile();
			},
			IDENTITY_READINESS_DEADLINE_MS,
		);
	}

	#reread(delayMs: number = UPLINK_STEERING_RETRY_DELAYS_MS[0]): void {
		this.#needsApply = true;
		this.#settling = true;
		this.#dirty = false;
		this.#cancelReread ??= (this.#deps.schedule ?? defaultSchedule)(
			async () => {
				this.#cancelReread = undefined;
				await this.requestReconcile();
			},
			delayMs,
		);
	}

	async #drain(): Promise<void> {
		let retryIndex = 0;
		while (this.#dirty) {
			this.#dirty = false;
			let desiredKey: string | undefined;
			try {
				const withdrawal = this.#deps.retryWithdrawal?.();
				if (withdrawal) await withdrawal;
				const desired = await this.#deps.readDesiredState({
					hasAppliedState: this.#applied !== undefined,
					zonesReadyBypass: this.#zonesReadyBypass,
				});
				if ("pending" in desired) {
					if (desired.reason === "replaced") {
						this.#reread();
						return;
					}
					this.#awaitReadiness(desired);
					continue;
				}
				this.#pendingReadiness = undefined;
				desiredKey = stateKey(desired);
				if (this.#lastFailure?.stateKey !== desiredKey) {
					this.#lastFailure = undefined;
				}
				if (
					this.#lastFailure === undefined ||
					(this.#deps.now ?? Date.now)() >= this.#lastFailure.nextAttemptAt
				) {
					// An applied state naming a replaced netdev lost its kernel routes with it.
					const stale =
						this.#applied !== undefined &&
						this.#deps.isCurrent?.(this.#applied) === false;
					const current = () => this.#deps.isCurrent?.(desired) !== false;
					if (
						this.#needsApply ||
						stale ||
						stateKey(this.#applied) !== desiredKey
					) {
						await interfaceEffect(current, () =>
							this.#deps.apply(this.#applied, desired),
						);
					}
					interfaceEffect(current, () => {
						this.#applied = desired;
						this.#needsApply = false;
						this.#lastFailure = undefined;
						// While settling, a pass that received a notification is not settled.
						if (!this.#settling || !this.#dirty) {
							this.#settling = false;
							this.#deps.publishAvailability({ available: true });
						}
					});
					retryIndex = 0;
				}
				try {
					await this.#deps.retryCleanup?.();
				} catch (error) {
					if (
						error instanceof InterfaceReplacedError ||
						error instanceof SteeringWithdrawalError
					)
						throw error;
					logger.warn("uplink steering pending cleanup failed", { err: error });
				}
				if (this.#applied && this.#deps.isCurrent?.(this.#applied) === false) {
					this.#reread();
					return;
				}
			} catch (error) {
				if (error instanceof InterfaceReplacedError) {
					this.#reread();
					return;
				}
				const reason =
					error instanceof SteeringUnavailableError
						? error.reason
						: "ruleset_reload_failed";
				this.#deps.publishAvailability({
					available: false,
					reason,
					detail: error instanceof Error ? error.message : String(error),
				});
				if (error instanceof SteeringWithdrawalError) {
					this.#reread(
						desiredKey === undefined
							? UPLINK_STEERING_RETRY_DELAYS_MS[1]
							: UPLINK_STEERING_RETRY_DELAYS_MS[0],
					);
					return;
				}
				const retryDelay =
					this.#lastFailure === undefined || desiredKey === undefined
						? UPLINK_STEERING_RETRY_DELAYS_MS[retryIndex]
						: undefined;
				if (retryDelay !== undefined) {
					retryIndex++;
					await (this.#deps.waitBeforeRetry ?? defaultWait)(retryDelay);
					this.#dirty = true;
				} else if (desiredKey !== undefined) {
					const attempts = (this.#lastFailure?.attempts ?? 0) + 1;
					this.#lastFailure = {
						stateKey: desiredKey,
						reason,
						attempts,
						nextAttemptAt:
							(this.#deps.now ?? Date.now)() +
							Math.min(5_000 * 2 ** (attempts - 1), 60_000),
					};
				}
			}
		}
	}
}

function stateKey(
	state: PreparedSteeringState | undefined,
): string | undefined {
	return state === undefined ? undefined : JSON.stringify(state);
}

async function defaultWait(delayMs: number): Promise<void> {
	await Bun.sleep(delayMs);
}

function defaultSchedule(
	callback: () => Promise<void>,
	delayMs: number,
): () => void {
	const timer = setTimeout(() => {
		void callback();
	}, delayMs).unref();
	return () => clearTimeout(timer);
}
