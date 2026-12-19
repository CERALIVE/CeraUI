import { AsyncLocalStorage } from "node:async_hooks";
import type { RuntimeConfig } from "../../helpers/config-schemas.ts";
import { StreamStartFailure } from "./start-failure-taxonomy.ts";
import type { StreamProfile } from "./stream-profile.ts";
import type { StreamLaunchContext } from "./stream-session-orchestrator.ts";

const launches = new AsyncLocalStorage<StreamLaunchContext>();

export function currentManagedLaunch() {
	return launches.getStore()?.managed;
}

export function withStreamLaunchOwnership(
	context: StreamLaunchContext,
	launch: () => Promise<void>,
): Promise<void> {
	return launches.run(context, () => {
		try {
			return launch();
		} catch (error) {
			return Promise.reject(error);
		}
	});
}

export function currentStreamLaunchOwner(): () => boolean {
	const context = launches.getStore();
	return () => context === undefined || !context.cancelled();
}

export type LaunchRollback =
	| { readonly kind: "transaction"; readonly run: () => Promise<void> }
	| { readonly kind: "legacy-dispatched" };

export function registerLaunchRollback(rollback: LaunchRollback): void {
	launches.getStore()?.registerRollback?.(rollback);
}

export type ConfirmedLaunchSource = {
	readonly sourceId: string;
	readonly stableId?: string | undefined;
};

export function noteConfirmedLaunchSource(
	config: Pick<
		RuntimeConfig,
		"source" | "selected_video_input" | "source_stable_id"
	>,
): void {
	const context = launches.getStore();
	const sourceId = config.selected_video_input ?? config.source;
	// A cancelled launch records nothing but must not throw: the engine already
	// answered, and the cancelling Stop settles that answer.
	if (context === undefined || context.cancelled() || sourceId === undefined)
		return;
	context.confirmSource?.({ sourceId, stableId: config.source_stable_id });
}

export function recordAcceptedStreamProfile(profile: StreamProfile): void {
	launches.getStore()?.acceptProfile?.(profile);
}

export function currentProfileRestart(): StreamLaunchContext["profileRestart"] {
	return launches.getStore()?.profileRestart;
}

export function assertStreamLaunchOwnership(): void {
	const context = launches.getStore();
	if (context?.cancelled())
		throw new StreamStartFailure({
			attemptId: context.attemptId,
			phase: "params",
			class: "start_invalid",
			code: "cancelled_launch",
			retriable: false,
		});
}
