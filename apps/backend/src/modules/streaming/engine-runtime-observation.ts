import { AsyncLocalStorage } from "node:async_hooks";
import type { BoundStream } from "./authority-stop.ts";
import type { SenderSession } from "./sender-loss.ts";
import type { EngineRuntimeState } from "./streaming-backend.ts";

type RuntimeObservation = {
	readonly fresh?: boolean;
	readonly liveApply?: {
		readonly target: BoundStream | undefined;
		/** Vacancy or a replaced engine needs independent release verification. */
		readonly checkRelease: () => void;
	};
	readonly current: () => boolean;
	readonly occupied?: (session: SenderSession) => void;
	readonly uncertainStatus: () => void;
	readonly quarantine: (target: BoundStream) => void;
	readonly adopt: (
		binding: BoundStream | undefined,
		session?: SenderSession,
	) => void;
};
const observations = new AsyncLocalStorage<RuntimeObservation>();

export function currentLiveApplyCheck() {
	return observations.getStore()?.liveApply;
}

export function requiresFreshRuntimeObservation(): boolean {
	return observations.getStore()?.fresh === true;
}

export function withRuntimeObservationOwner(
	observation: RuntimeObservation,
	query: () => Promise<EngineRuntimeState>,
): Promise<EngineRuntimeState> {
	return observations.run(observation, query);
}

export function reportRuntimeAdoption(
	binding: BoundStream | undefined,
	session?: SenderSession,
): void {
	const observation = observations.getStore();
	if (observation?.current()) observation.adopt(binding, session);
}

export function reportRuntimeQuarantine(target: BoundStream): void {
	const observation = observations.getStore();
	if (observation?.current()) observation.quarantine?.(target);
}

export function currentRuntimeObservationOwner(): () => boolean {
	return observations.getStore()?.current ?? (() => true);
}

/** Capture the owner here, not in the socket reader's async context. */
export function currentRuntimeOccupancy() {
	return observations.getStore()?.occupied;
}

export function currentRuntimeObservationUncertainty(): () => void {
	const observation = observations.getStore();
	return () => {
		if (observation?.current()) observation.uncertainStatus?.();
	};
}

export function classifyRuntimeState(
	state: unknown,
	streaming: unknown,
): EngineRuntimeState {
	if (state === "streaming" && streaming) return "streaming";
	if (state === "idle" && !streaming) return "idle";
	return "unknown";
}
