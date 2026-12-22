import {
	retiringSweep,
	type StopRequest,
	StreamStopUnconfirmed,
} from "./authority-stop.ts";
import { RETIREMENT_OBSERVER_LIMIT_MS } from "./stop-retirement-state.ts";
import type { StreamSessionOrchestratorDeps } from "./stream-session-orchestrator.ts";

type Timer = ReturnType<typeof globalThis.setTimeout> | number;
type CleanupFlight = {
	readonly result: Promise<void>;
	readonly release: () => void;
	readonly reject: (error: unknown) => void;
};

/** A deadline ends the caller's wait, not the ownership of submitted cleanup. */
export function createSessionCleanup(
	deps: StreamSessionOrchestratorDeps,
	clock: {
		readonly schedule: (callback: () => void, delayMs: number) => Timer;
		readonly cancel: (timer: Timer) => void;
		readonly deadlineMs: number;
		/** The device is no longer owned by a cleanup. */
		readonly onRetired?: () => void;
	},
) {
	let flight: CleanupFlight | undefined;
	return {
		get pending() {
			return flight !== undefined;
		},
		run: (
			generation: number,
			confirmUnknown = false,
			request?: StopRequest,
			deadlineMs = clock.deadlineMs,
		): Promise<void> => {
			if (flight !== undefined) return flight.result;
			const answer = Promise.withResolvers<void>();
			const current: CleanupFlight = {
				result: answer.promise,
				release: () => answer.resolve(),
				reject: answer.reject,
			};
			flight = current;
			let engineRetiring = false;
			let timer = clock.schedule(() => {
				if (!engineRetiring) current.reject(new Error("stop_timeout"));
			}, deadlineMs);
			let raw: Promise<void>;
			try {
				raw = deps.stopRuntime(generation, confirmUnknown, {
					...request,
					noteRetiring: () => {
						if (engineRetiring) return;
						engineRetiring = true;
						const facts = request?.facts;
						if (!facts?.legacy || request?.recoverAdmission) return;
						// The legacy observer drops its timer at matching release.
						// Keep the same bound through the sweep, not the fresh verifier.
						clock.cancel(timer);
						timer = clock.schedule(() => {
							if (!facts.swept)
								current.reject(
									new StreamStopUnconfirmed("retirement_unconfirmed"),
								);
						}, RETIREMENT_OBSERVER_LIMIT_MS);
					},
				});
			} catch (error) {
				raw = Promise.reject(error);
			}
			const retire = () => {
				clock.cancel(timer);
				if (flight === current) flight = undefined;
				clock.onRetired?.();
			};
			void raw.then(
				() => {
					retire();
					current.release();
				},
				(error: unknown) => {
					// An answer that came before its sweep ended keeps the device until then.
					const retiring = retiringSweep(error);
					if (retiring === undefined) retire();
					else {
						clock.cancel(timer);
						void retiring.then(retire, retire);
					}
					current.reject(error);
				},
			);
			return current.result;
		},
	};
}
