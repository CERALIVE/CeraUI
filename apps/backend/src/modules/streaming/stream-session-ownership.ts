import {
	isLegalLifecycleTransition,
	type LifecycleState,
} from "@ceraui/rpc/schemas";
import { adapterReleasePending } from "./adapter-leases.ts";
import type { LaunchRetirement } from "./stream-launch-retirement.ts";
import type { StreamProfile } from "./stream-profile.ts";
import type { StreamSessionOrchestratorDeps } from "./stream-session-orchestrator.ts";

export type SessionOwner = {
	readonly generation: number;
	readonly epoch: number;
};
export type SessionLiveness = "idle" | "streaming" | "unknown";

/** Session writes are atomic with the transition guard, never its aftermath. */
export function createSessionOwnership(deps: StreamSessionOrchestratorDeps) {
	const initialLiveness =
		typeof deps.initialLiveness === "function"
			? deps.initialLiveness()
			: (deps.initialLiveness ?? "idle");
	let state: LifecycleState =
		initialLiveness === "unknown" ? "reconciling" : "idle";
	deps.seedLifecycleState?.(state);
	let generation = 0;
	let epoch = 0;
	let protectedForOta = false;
	let cleared = false;
	let launches = 0;
	let retirement: LaunchRetirement | undefined;
	let observation: symbol | undefined;
	let needsVacancy = false;
	const pending = (withinLaunch = false) =>
		launches > (withinLaunch ? 1 : 0) || retirement?.pending === true;
	const requireVacancy = () => {
		needsVacancy = true;
		observation = undefined;
		protectionRequired = true;
		deps.launchProof?.()?.requireVacancy();
	};
	const beforeObservation = (withinLaunch = false) => {
		const proof = deps.launchProof?.();
		observation =
			pending(withinLaunch) || adapterReleasePending()
				? undefined
				: proof
					? proof.beforeObservation()
					: Symbol();
		return observation;
	};
	let protectionRequired = initialLiveness === "unknown";
	let confirmedLiveness: SessionLiveness = initialLiveness;
	let published = false;
	// Confirmed cleanup can restore the same absent-sentinel baseline as boot.
	const sentinelAbsent = () =>
		typeof deps.initialLiveness !== "function" ||
		deps.initialLiveness() === "idle";
	const unprotectedBaseline = () =>
		!adapterReleasePending() &&
		!deps.launchProof?.()?.held &&
		!protectionRequired &&
		!pending() &&
		!needsVacancy &&
		sentinelAbsent();
	const capture = (): SessionOwner => ({ generation, epoch });
	const owns = (owner: SessionOwner) =>
		owner.generation === generation && owner.epoch === epoch;
	const invalidate = () => {
		observation = undefined;
		epoch++;
		return capture();
	};
	const canTransition = (next: LifecycleState): boolean => {
		if (state !== next && !isLegalLifecycleTransition(state, next)) {
			deps.invariantViolation?.(state, next);
			return false;
		}
		return true;
	};
	const transition = (
		next: LifecycleState,
		profile?: StreamProfile,
		unchanged?: boolean,
	): boolean => {
		if (state === next && published) return true;
		if (!canTransition(next)) return false;
		state = next;
		deps.setLifecycleState?.(state, profile, unchanged);
		published = true;
		return true;
	};
	const protect = () => {
		cleared = false;
		protectionRequired = true;
		if (protectedForOta) return true;
		try {
			const proof = deps.launchProof?.();
			protectedForOta = proof
				? proof.mark(deps.markStreamingForOta)
				: deps.markStreamingForOta?.() !== false;
		} catch {
			protectedForOta = false;
		}
		return protectedForOta;
	};
	const clear = (
		vacancy: symbol | undefined,
		withinLaunch = false,
	): boolean => {
		if (adapterReleasePending()) {
			requireVacancy();
			return false;
		}
		if (cleared && unprotectedBaseline()) return true;
		if (
			pending(withinLaunch) ||
			(needsVacancy && (!vacancy || vacancy !== observation))
		)
			return false;
		try {
			const proof = deps.launchProof?.();
			if (
				proof
					? !proof.clear(vacancy, deps.unmarkStreamingForOta ?? (() => false))
					: deps.unmarkStreamingForOta?.() === false
			)
				return false;
		} catch {
			return false;
		}
		observation = undefined;
		needsVacancy = false;
		retirement = undefined;
		protectionRequired = false;
		protectedForOta = false;
		cleared = true;
		return true;
	};

	const commit = (
		owner: SessionOwner,
		next: LifecycleState,
		liveness: SessionLiveness,
		profile?: StreamProfile,
		vacancy?: symbol,
		unchanged?: boolean,
	): boolean => {
		if (!owns(owner) || !canTransition(next)) return false;
		if (liveness === "idle" && !clear(vacancy)) {
			protectionRequired = true;
			confirmedLiveness = "unknown";
			transition("reconciling");
			return false;
		}
		if (!transition(next, profile, unchanged)) return false;
		confirmedLiveness = liveness;
		switch (liveness) {
			case "unknown":
				if (!unprotectedBaseline()) protect();
				break;
			case "streaming":
				protect();
				deps.setStreamingStatus(true);
				break;
			case "idle":
				deps.setStreamingStatus(false);
				break;
		}
		return true;
	};
	return {
		get state() {
			return state;
		},
		get generation() {
			return generation;
		},
		streamLiveness: (): SessionLiveness =>
			unprotectedBaseline() && state === "idle"
				? "idle"
				: confirmedLiveness === "streaming" &&
						protectedForOta &&
						state === "streaming"
					? "streaming"
					: "unknown",
		get launchPending() {
			return pending();
		},
		get needsVacancy() {
			return needsVacancy || deps.launchProof?.()?.held === true;
		},
		requireVacancy,
		beforeObservation,
		trackRetirement: (next: LaunchRetirement) => {
			retirement = next;
		},
		clearForRetry: (
			owner: SessionOwner,
			vacancy: symbol,
			withinLaunch: boolean,
		) => owns(owner) && state === "starting" && clear(vacancy, withinLaunch),
		capture,
		owns,
		invalidate,
		transition,
		commit,
		settleUnprotectedObservation: (owner: SessionOwner): boolean =>
			owns(owner) && unprotectedBaseline() && transition("idle"),
		protect,
		begin: () => {
			generation++;
			return invalidate();
		},
		trackLaunch: (
			launch: Promise<void>,
			settled: () => void,
		): Promise<void> => {
			launches++;
			return launch.finally(() => {
				launches--;
				settled();
			});
		},
	};
}

export type SessionOwnership = ReturnType<typeof createSessionOwnership>;
