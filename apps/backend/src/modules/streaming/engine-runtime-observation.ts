import { AsyncLocalStorage } from "node:async_hooks";
import type { BoundStream } from "./authority-stop.ts";
import type { EngineRuntimeState } from "./streaming-backend.ts";

type RuntimeObservation = {
	readonly current: () => boolean;
	readonly uncertainStatus: () => void;
	readonly quarantine: (target: BoundStream) => void;
	readonly adopt: (binding: BoundStream | undefined) => void;
};
const observations = new AsyncLocalStorage<RuntimeObservation>();

export function withRuntimeObservationOwner(
	observation: RuntimeObservation,
	query: () => Promise<EngineRuntimeState>,
): Promise<EngineRuntimeState> {
	return observations.run(observation, query);
}

export function reportRuntimeAdoption(binding: BoundStream | undefined): void {
	const observation = observations.getStore();
	if (observation?.current()) observation.adopt(binding);
}

export function reportRuntimeQuarantine(target: BoundStream): void {
	const observation = observations.getStore();
	if (observation?.current()) observation.quarantine?.(target);
}

export function currentRuntimeObservationOwner(): () => boolean {
	return observations.getStore()?.current ?? (() => true);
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
