import type { BoundStream, StopFacts } from "./authority-stop.ts";

type Watch = {
	readonly instance: string;
	readonly stream: string;
	failed: boolean;
	released: boolean;
};

/**
 * A live settings change earns its Events row only when the engine confirms
 * the change failed and the engine itself, not a person, a profile switch or
 * this app, released that same stream on the same instance. The association
 * lives in memory: a fresh process cannot attribute an end it never watched.
 */
export function createFailedApplyEnds(publish: (stream: string) => boolean) {
	let watch: Watch | undefined;
	const flush = (): void => {
		if (watch?.failed && watch.released && publish(watch.stream))
			watch = undefined;
	};
	return {
		arm(target: BoundStream | undefined): (confirmedFailure: boolean) => void {
			const armed: Watch | undefined =
				target === undefined
					? undefined
					: {
							instance: target.instance,
							stream: target.id,
							failed: false,
							released: false,
						};
			watch = armed;
			return (confirmedFailure) => {
				if (armed === undefined || watch !== armed) return;
				if (!confirmedFailure) watch = undefined;
				else {
					armed.failed = true;
					flush();
				}
			};
		},
		/** True when this end is the failed change's to tell: its row is stored or still owed. */
		ended({ target, end }: Pick<StopFacts, "target" | "end">): boolean {
			if (
				watch === undefined ||
				target?.instance !== watch.instance ||
				end?.stream_id !== watch.stream
			)
				return false;
			if (end.outcome !== "released" || end.cause !== "engine") {
				watch = undefined;
				return false;
			}
			watch.released = true;
			const claimed = watch.failed;
			flush();
			return claimed;
		},
		/** A failed append leaves the row owed; a later engine status retries it. */
		retry: flush,
	};
}
