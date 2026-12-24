import { CerastreamTimeoutError } from "@ceraui/cerastream";
import { ownsAdapterFailure } from "./adapter-leases.ts";
import {
	classifyStartFailure,
	StreamStartFailure,
} from "./start-failure-taxonomy.ts";
import {
	START_PHASE_DEADLINES_MS,
	type StartDeadlinePhase,
} from "./start-lifecycle-timing.ts";
import {
	currentSenderLaunch,
	registerLaunchRollback,
} from "./stream-launch-ownership.ts";

type LaunchTimer = ReturnType<typeof globalThis.setTimeout> | number;

export type LaunchDeadlineTimers = {
	readonly schedule: (callback: () => void, delayMs: number) => LaunchTimer;
	readonly cancel: (timer: LaunchTimer) => void;
};

type ResourceKind =
	"local" | "sender" | "telemetry" | "reservation" | "legacy-stop";
type Cleanup = () => void | Promise<void>;
type LaunchErrorSite =
	StartDeadlinePhase | { phase: "start-rpc"; inputId: string };

export type LaunchTransaction = {
	readonly register: (cleanup: Cleanup, kind?: ResourceKind) => void;
	readonly acquirePhase: <Resource>(
		phase: StartDeadlinePhase,
		operation: () => Promise<Resource>,
		cleanup: (resource: Resource) => void | Promise<void>,
		errorPhase?: (error: unknown) => StartDeadlinePhase,
	) => Promise<Resource>;
	readonly runPhase: <Result>(
		phase: StartDeadlinePhase,
		operation: () => Promise<Result>,
		errorPhase?: (error: unknown) => LaunchErrorSite,
		/** This phase's own limit; absent keeps the shared table's. */
		deadlineMs?: number,
	) => Promise<Result>;
	readonly rollback: () => Promise<void>;
};

const realTimers: LaunchDeadlineTimers = {
	schedule: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
	cancel: (timer) => globalThis.clearTimeout(timer),
};

export function createLaunchTransaction(
	attemptId: string,
	options: {
		readonly timers?: LaunchDeadlineTimers;
		readonly warn?: (message: string, meta?: Record<string, unknown>) => void;
	} = {},
): LaunchTransaction {
	const timers = options.timers ?? realTimers;
	const cleanups: Array<{ run: Cleanup; kind: ResourceKind }> = [];
	// A phase can time out before it returns the handle we have to close.
	const outstanding = new Set<symbol>();
	let changed: (() => void) | undefined;
	const take = () => {
		const token = Symbol();
		outstanding.add(token);
		if (rolledBack) changed?.();
		return () => {
			outstanding.delete(token);
			if (rolledBack) changed?.();
		};
	};
	let rolledBack = false;
	let rollbackPromise: Promise<void> | undefined;
	const warn = options.warn ?? (() => undefined);

	const runCleanup = async (
		cleanup: Cleanup,
		kind: ResourceKind,
	): Promise<void> => {
		const release = take();
		try {
			await cleanup();
			release();
		} catch (error) {
			// These have independent, exact witnesses. A failed local
			// close with no other witness must stay outstanding.
			if (
				kind === "reservation" ||
				(kind === "sender" && sender) ||
				(kind === "telemetry" && ownsAdapterFailure(error))
			)
				release();
			warn("stream launch cleanup failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
	let sender = false;
	const register = (cleanup: Cleanup, kind: ResourceKind = "local"): void => {
		if (kind === "sender") sender = currentSenderLaunch() !== undefined;
		if (rolledBack) {
			void runCleanup(cleanup, kind);
			return;
		}
		cleanups.push({ run: cleanup, kind });
	};
	const runPhase = async <Result>(
		phase: StartDeadlinePhase,
		operation: () => Promise<Result>,
		errorPhase: (error: unknown) => LaunchErrorSite = () => phase,
		deadlineMs = START_PHASE_DEADLINES_MS[phase],
	): Promise<Result> => {
		let timer: LaunchTimer | undefined;
		let deadlineExpired = false;
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = timers.schedule(() => {
				deadlineExpired = true;
				reject(new CerastreamTimeoutError(phase, deadlineMs));
			}, deadlineMs);
		});
		try {
			return await Promise.race([operation(), timeout]);
		} catch (error) {
			if (error instanceof StreamStartFailure) throw error;
			const site = deadlineExpired ? phase : errorPhase(error);
			throw new StreamStartFailure(
				classifyStartFailure(
					typeof site === "string" ? site : site.phase,
					error,
					attemptId,
					typeof site === "string" ? { warn } : { warn, inputId: site.inputId },
				),
			);
		} finally {
			if (timer !== undefined) timers.cancel(timer);
		}
	};

	const transaction: LaunchTransaction = {
		register,
		acquirePhase: (phase, operation, cleanup, errorPhase) =>
			runPhase(
				phase,
				async () => {
					const acquired = take();
					try {
						const resource = await operation();
						register(() => cleanup(resource));
						return resource;
					} finally {
						acquired();
					}
				},
				errorPhase,
			),
		runPhase,
		rollback: () => {
			if (rollbackPromise !== undefined) return rollbackPromise;
			rolledBack = true;
			const done = Promise.withResolvers<void>();
			rollbackPromise = done.promise;
			// Only the legacy rollback Stop needs the launch socket. A scoped
			// Cancel has its own connection and never delays the exact child.
			let socket: Promise<void> | undefined;
			const work = cleanups
				.splice(0)
				.reverse()
				.map(({ run, kind }) => {
					if (socket && kind === "local")
						return socket.then(() => runCleanup(run, kind));
					const task = runCleanup(run, kind);
					if (kind === "legacy-stop") socket = task;
					return task;
				});
			void Promise.all(work).then(() => done.resolve(), done.reject);
			return rollbackPromise;
		},
	};
	registerLaunchRollback({
		kind: "transaction",
		run: transaction.rollback,
		pending: () => outstanding.size !== 0,
		rollingBack: () => rolledBack,
		watch: (notify) => {
			changed = notify;
		},
	});
	return transaction;
}
