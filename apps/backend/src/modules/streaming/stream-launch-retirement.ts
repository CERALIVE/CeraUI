import type { LaunchDeadlineTimers } from "./launch-transaction.ts";
import type { LaunchRollback } from "./stream-launch-ownership.ts";

/** The deadline belongs to the cut, not to individual Start/Stop waiters. */
export class LaunchRetirement {
	private timer: ReturnType<LaunchDeadlineTimers["schedule"]> | undefined;
	private readonly deadline = Promise.withResolvers<void>();
	private readonly resources = new Set<
		Extract<LaunchRollback, { kind: "transaction" }>
	>();
	private rollback: LaunchRollback | undefined;
	private bond: (() => Promise<void>) | undefined;
	private cut = false;
	expired = false;

	constructor(
		private readonly clock: LaunchDeadlineTimers,
		private readonly boundMs: number,
		private readonly changed: () => void,
	) {}

	get submitted() {
		if (this.rollingBack) return [...this.resources].at(-1);
		return this.rollback;
	}

	get pending() {
		return [...this.resources].some((tx) => tx.pending());
	}

	get rollingBack() {
		return [...this.resources].some((tx) => tx.rollingBack());
	}

	registerBond(retire: () => Promise<void>): void {
		this.bond = retire;
		if (this.cut) void retire();
	}

	register(rollback: LaunchRollback): void {
		if (rollback.kind === "transaction") {
			this.resources.add(rollback);
			rollback.watch(this.changed);
			if (this.cut) {
				void rollback.run();
				return;
			}
		}
		this.rollback = rollback;
	}

	bound(): Promise<void> {
		if (!this.cut) {
			this.cut = true;
			this.timer = this.clock.schedule(() => {
				this.expired = true;
				this.deadline.resolve();
			}, this.boundMs);
		}
		return this.deadline.promise;
	}

	async retire(): Promise<void> {
		const work = [...this.resources].map((tx) => tx.run());
		if (this.bond) work.push(this.bond());
		await Promise.all(work);
	}

	finish(): void {
		if (this.timer !== undefined) this.clock.cancel(this.timer);
	}
}
