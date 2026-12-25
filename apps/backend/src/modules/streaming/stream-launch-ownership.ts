import { AsyncLocalStorage } from "node:async_hooks";
import type { RuntimeConfig } from "../../helpers/config-schemas.ts";
import { logger } from "../../helpers/logger.ts";
import {
	StreamStartCancelled,
	StreamStartFailure,
} from "./start-failure-taxonomy.ts";
import type { StreamProfile } from "./stream-profile.ts";
import type { StreamLaunchContext } from "./stream-session-orchestrator.ts";
import type { LaunchLimit } from "./stream-start-retry.ts";

const launches = new AsyncLocalStorage<StreamLaunchContext>();

export function currentManagedLaunch() {
	return launches.getStore()?.managed;
}

export function beginSenderLaunch() {
	assertStreamDispatch();
	const context = launches.getStore();
	if (!context?.launchProof) return;
	const launch = context.launchProof.begin(
		context.attemptId,
		context.senderExited,
	);
	context.senderLaunch = launch;
	try {
		assertStreamDispatch();
	} catch (error) {
		launch.notCreated();
		throw error;
	}
	return launch;
}

export function currentSenderLaunch() {
	return launches.getStore()?.senderLaunch;
}

/** Register before the writer can open anything. Stop, transaction rollback
 * and the launch's finally all join this physical publication, not its retry. */
export function registerBondRetirement(
	release: (held: () => void) => Promise<void>,
) {
	const context = launches.getStore();
	let closing: Promise<void> | undefined;
	const retire = () => {
		closing ??= release(() => context?.requireBondVacancy?.()).catch(
			(error: unknown) => {
				// Reconciliation owns the detached registry and its exact fault.
				// Do not replace the launch verdict with a second error.
				logger.warn("launch adapter retirement unconfirmed", { error });
			},
		);
		return closing;
	};
	if (context) {
		context.retireBond = retire;
		context.registerBond?.(retire);
	}
	return retire;
}

export function currentBondRetirement() {
	return launches.getStore()?.retireBond;
}

/** A dispatch gate is not a lifetime predicate for a live subscription. */
export function assertStreamDispatch(): void {
	assertStreamLaunchOwnership();
	launches.getStore()?.assertDispatch?.();
}

/** This launch's limit (see `LaunchLimit`); a launch outside a session has none. */
export function currentLaunchLimit(): LaunchLimit | undefined {
	return launches.getStore()?.limit;
}

export function secondCameraRefused(): boolean {
	return launches.getStore()?.secondCameraRefused === true;
}

/**
 * Free what this launch holds after the engine refused its second camera, so that it
 * can go on without that one. Returns whether it can.
 */
export async function releaseRefusedSecondCamera(): Promise<boolean> {
	const context = launches.getStore();
	if (context === undefined) return false;
	context.limit?.renew();
	const release = context.releaseBeforeRetry?.();
	if (release && !(await release)) return false;
	context.secondCameraRefused = true;
	return true;
}

/** A lost Start reply is not a failed preparation. Never turn it into a replay. */
export function noteStartSubmitted(): void {
	const context = launches.getStore();
	if (context) context.startSubmitted = true;
}

/** Check before unwinding resources and again at the caller's settlement.
 * A different public refusal must not discard physical release obligations. */
export function rejectStreamPreparation(error: unknown): never {
	const context = launches.getStore();
	if (
		context &&
		!context.startSubmitted &&
		!context.cancelled() &&
		!(error instanceof StreamStartCancelled)
	)
		context.assertDispatch?.(
			error instanceof StreamStartFailure ? error : undefined,
		);
	throw error;
}

export function assertEngineDispatch(): void {
	assertStreamDispatch();
	const context = launches.getStore();
	if (context?.launchProof && !context.senderLaunch)
		throw new Error("missing physical launch owner");
}

/** Network listeners are attached before spawn and invoked outside its context. */
export function captureSenderReload(): () => boolean {
	const context = launches.getStore();
	return () =>
		context !== undefined &&
		!context.cancelled() &&
		context.senderLaunch?.reload() === true;
}

export function withStreamLaunchOwnership(
	context: StreamLaunchContext,
	launch: () => Promise<void>,
): Promise<void> {
	return launches.run(context, async () => {
		try {
			await launch();
		} catch (error) {
			rejectStreamPreparation(error);
		}
	});
}

export function currentStreamLaunchOwner(): () => boolean {
	const context = launches.getStore();
	return () => context === undefined || !context.cancelled();
}

export type LaunchRollback =
	| {
			readonly kind: "transaction";
			readonly run: () => Promise<void>;
			readonly pending: () => boolean;
			readonly rollingBack: () => boolean;
			readonly watch: (notify: () => void) => void;
	  }
	| { readonly kind: "legacy-dispatched" };

export function registerLaunchRollback(rollback: LaunchRollback): void {
	launches.getStore()?.registerRollback?.(rollback);
}

/** Who asked for this launch; `undefined` for one outside a session. */
export function currentLaunchOrigin():
	| StreamLaunchContext["origin"]
	| undefined {
	return launches.getStore()?.origin;
}

export type ConfirmedLaunchSource = {
	readonly sourceId: string;
	readonly stableId?: string | undefined;
	readonly composition?: RuntimeConfig["composition"];
};

export function noteConfirmedLaunchSource(
	config: Pick<
		RuntimeConfig,
		"source" | "selected_video_input" | "source_stable_id" | "composition"
	>,
): void {
	const context = launches.getStore();
	const sourceId = config.selected_video_input ?? config.source;
	// A cancelled launch records nothing but must not throw: the engine already
	// answered, and the cancelling Stop settles that answer.
	if (context === undefined || context.cancelled() || sourceId === undefined)
		return;
	context.confirmSource?.({
		sourceId,
		stableId: config.source_stable_id,
		// Nobody watches a launch nobody tapped, so it does not say which camera an
		// older layout means.
		composition:
			context.origin === "ui" || context.origin === "remote-control"
				? config.composition
				: undefined,
	});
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
