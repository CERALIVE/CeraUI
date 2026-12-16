import { OsAttemptIntentRecoveryFlight } from "./os-attempt-intent-admission.ts";
import { OsAttemptIntentCleanup } from "./os-attempt-intent-cleanup.ts";
import {
	OsSnapshotReplay,
	type OsSnapshotReplayPort,
} from "./os-snapshot-replay.ts";
import { reduceOrchestrator } from "./reducer.ts";
import type { OrchestratorEvent, OrchestratorState } from "./types.ts";

/** dispatch adopts memory before writing; a thrown write cannot grant admission. */
export class OsSettlementPersistence {
	readonly intentCleanup = new OsAttemptIntentCleanup();
	readonly intentRecovery = new OsAttemptIntentRecoveryFlight();
	#pending = false;
	#replay: OsSnapshotReplay | undefined;
	constructor(
		readonly publishingPending: () => boolean = () => false,
		readonly publish?: () => void,
	) {}

	get pending(): boolean {
		return (
			this.#pending || this.intentCleanup.pending || this.publishingPending()
		);
	}

	get snapshotPending(): boolean {
		return this.#pending;
	}

	get replayPending(): boolean {
		return this.#replay !== undefined;
	}

	settle(
		port: {
			readonly snapshot: () => OrchestratorState;
			readonly dispatch: (event: OrchestratorEvent) => OrchestratorState;
		},
		event: OrchestratorEvent,
	): OrchestratorState {
		const baseline = port.snapshot();
		const settled = reduceOrchestrator(baseline, event);
		let result = baseline;
		this.save(baseline, settled, () => {
			result = port.dispatch(event);
		});
		return result;
	}

	async replay(port: OsSnapshotReplayPort): Promise<boolean> {
		const replay = this.#replay;
		if (!replay) return false;
		await replay.replay(port);
		// Joined callers must not release a replacement or publish twice.
		if (this.#replay !== replay) return true;
		this.#replay = undefined;
		this.#pending = false;
		this.publish?.();
		return true;
	}

	save(
		baseline: OrchestratorState | null,
		settled: OrchestratorState,
		write: () => void,
	): void {
		this.#replay = new OsSnapshotReplay(baseline, settled);
		this.persist(() => {
			write();
			this.#replay = undefined;
		});
	}

	persist(write: () => void): void {
		this.#pending = true;
		try {
			write();
			this.#pending = false;
		} finally {
			// A throw leaves the hold visible; success publishes only after release.
			this.publish?.();
		}
	}

	resetForTest(): void {
		this.intentCleanup.resetForTest();
		this.intentRecovery.resetForTest();
		this.#pending = false;
		this.#replay = undefined;
	}
}
