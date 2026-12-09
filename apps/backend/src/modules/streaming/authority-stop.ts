import {
	type CerastreamClient,
	CerastreamRpcError,
	type EventParams,
	INTERNAL_TRANSITION_WORST_CASE_BOUND_MS,
	LIFECYCLE_AUTHORITY_FEATURE,
	type StopCause,
	type Subscription,
} from "@ceralive/cerastream";
import type { StopResult } from "@ceraui/rpc/schemas";
import type { StreamStopCause } from "./armed-stream-marker.ts";
import { STOP_DEADLINE_MS } from "./start-lifecycle-timing.ts";

/** Release and local sweep, once the engine no longer reports the stream live. */
export const STOP_RELEASE_DEADLINE_MS = 25_000;
/**
 * The bound a legacy Stop answers in, so the answer lands inside the browser's
 * 15 s Stop TTL and watchdog; a release still running answers `stopping`.
 */
export const STOP_CALLER_WAIT_MS = STOP_DEADLINE_MS;
export const AUTHORITY_STOP_BACKSTOP_MS =
	INTERNAL_TRANSITION_WORST_CASE_BOUND_MS +
	2 * STOP_RELEASE_DEADLINE_MS +
	5_000;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000] as const;
const RECONNECT_MAX_DELAY_MS = 5_000;

/** A Stop's facts, fixed when it is admitted; only a person's press upgrades `cause`. */
export type StopFacts = {
	cause: StreamStopCause | undefined;
	/** The peer settled its own Stop at admission: sticky for this Stop's lifetime. */
	readonly authority: boolean;
	/** The stream this Stop may write to; without one it only observes and adopts. */
	readonly target: BoundStream | undefined;
};

export type StopRequest = {
	/** Absent: a Stop admitted without authority, on the legacy route. */
	readonly facts?: StopFacts;
	readonly observeOnly?: boolean;
};

export class StreamStopUnconfirmed extends Error {
	/** The local sweep still running when this Stop ended. */
	readonly retiring: Promise<void> | undefined;
	constructor(reason: string, retiring?: Promise<void>) {
		super(reason);
		this.retiring = retiring;
	}
}
export class StreamReplacedDuringStop extends Error {
	readonly retiring: Promise<void> | undefined;
	constructor(retiring?: Promise<void>) {
		super("another_stream_live");
		this.retiring = retiring;
	}
}

/** The sweep a failed Stop left running: until it ends the old sender may own its port. */
export function retiringSweep(error: unknown): Promise<void> | undefined {
	return error instanceof StreamStopUnconfirmed ||
		error instanceof StreamReplacedDuringStop
		? error.retiring
		: undefined;
}

/** The peer no longer speaks lifecycle authority: its replacement must be learned. */
export function authorityLost(error: unknown): boolean {
	return (
		error instanceof StreamStopUnconfirmed && error.message === "authority_lost"
	);
}

/** The Stop met a peer other than the one it was admitted against: learn that peer. */
export function peerChanged(error: unknown): boolean {
	return (
		authorityLost(error) ||
		(error instanceof StreamStopUnconfirmed &&
			error.message === "authority_negotiated")
	);
}

/** Decided on the socket itself: a hello without an instance id predates lifecycle authority. */
export async function speaksAuthority(
	client: CerastreamClient,
): Promise<boolean> {
	if (client.hello.instance_id === undefined) return false;
	const { features } = await client.getCapabilities();
	return features?.includes(LIFECYCLE_AUTHORITY_FEATURE) === true;
}

export type BoundStream = {
	readonly instance: string;
	readonly id: string;
	dispatched: boolean;
	launchAnswered: boolean;
	stopAnswered: boolean;
	stopWritten: boolean;
};

export function newBoundStream(
	instance: string,
	id: string,
	adopted: boolean,
): BoundStream {
	return {
		instance,
		id,
		dispatched: false,
		launchAnswered: adopted,
		stopAnswered: false,
		stopWritten: false,
	};
}

type Timer = ReturnType<typeof setTimeout>;
type Status = Extract<EventParams, { type: "status" }>;
type Decision =
	| "vacant"
	| "target_live"
	| "ending"
	| "quarantined"
	| "other_live"
	| "pending";
type Outcome =
	| { readonly kind: "released" }
	| { readonly kind: "replaced" }
	| { readonly kind: "unconfirmed"; readonly reason: string };

export type AuthorityIo = {
	readonly connect: () => Promise<CerastreamClient>;
	readonly schedule: (callback: () => void, delayMs: number) => Timer;
	readonly cancel: (timer: Timer) => void;
	readonly warn: (message: string, meta: Record<string, unknown>) => void;
};

export function engineStopCause(cause: StreamStopCause | undefined): StopCause {
	return cause === "operator" || cause === "reconfigure" ? cause : "client";
}

/** One authority frame, judged alone: a missed or replayed frame only delays. */
export function admissionDecision(
	frame: Status,
	target: string | undefined,
): Decision | undefined {
	if (frame.vacant === undefined) return undefined;
	if (frame.vacant) return "vacant";
	if (frame.stream_id === undefined) return "pending";
	if (frame.stream_id === target) {
		if (frame.state === "streaming" || frame.state === "starting")
			return "target_live";
		return frame.last_end?.stream_id === target &&
			frame.last_end.outcome === "quarantined"
			? "quarantined"
			: "ending";
	}
	return frame.state === "streaming" && frame.active_encode !== undefined
		? "other_live"
		: "pending";
}

export type BoundFlight = {
	readonly settled: Promise<void>;
	/** A person's press joined this flight: write `operator` unless the open still will. */
	readonly upgrade: () => void;
};

/**
 * Settle one Stop from its admitted facts: write at most one targeted Stop (a
 * person's later press adds one `operator` write), then read authority
 * snapshots until the device is vacant behind a launch fence, the local sweep
 * ran and a subscription opened after it confirms vacancy again. Without a
 * target it only observes. Authority is sticky: a reconnect to a peer without
 * it ends unconfirmed, never in bare Idle.
 */
export function settleBound(
	io: AuthorityIo,
	facts: StopFacts,
	observeOnly: boolean,
	sweep: () => Promise<void>,
): BoundFlight {
	const target = facts.target;
	const settled = Promise.withResolvers<void>();
	let done = false;
	let phase: "A" | "B" | undefined;
	let deadline: Timer | undefined;
	let reconnect: Timer | undefined;
	let client: CerastreamClient | undefined;
	let subscription: Subscription | undefined;
	let attempts = 0;
	/** The cause this flight put on the wire. */
	let written: StopCause | undefined;
	/** An open already passed its write point: a later upgrade writes itself. */
	let decided = false;
	let processChanged = false;
	let swept: "no" | "running" | "done" = "no";
	let sweeping: Promise<void> | undefined;
	let after: Outcome | undefined;
	// Read at write time, so a press that joins before the write makes it the person's.
	const wanted = (): StopCause | undefined => {
		if (target === undefined || processChanged) return undefined;
		if (facts.cause === "operator") return "operator";
		return observeOnly ? undefined : engineStopCause(facts.cause);
	};
	const fenced = () =>
		processChanged ||
		target === undefined ||
		!target.dispatched ||
		target.launchAnswered ||
		target.stopAnswered;

	const detach = () => {
		subscription?.close();
		subscription = undefined;
		const stale = client;
		client = undefined;
		void stale?.close().catch(() => undefined);
	};
	const finish = (outcome: Outcome) => {
		if (done) return;
		done = true;
		if (deadline !== undefined) io.cancel(deadline);
		if (reconnect !== undefined) io.cancel(reconnect);
		detach();
		// The peer's answer is final here; local retirement may not be.
		const retiring = swept === "running" ? sweeping : undefined;
		if (outcome.kind === "released") settled.resolve();
		else if (outcome.kind === "replaced")
			settled.reject(new StreamReplacedDuringStop(retiring));
		else settled.reject(new StreamStopUnconfirmed(outcome.reason, retiring));
	};
	const expiryReason = () => {
		// An outcome already decided, waiting only on the sweep, keeps its reason.
		if (after?.kind === "unconfirmed") return after.reason;
		if (phase === "A") return "transaction_deadline";
		if (swept === "running") return "sweep_deadline";
		return fenced() ? "release_deadline" : "launch_unfenced";
	};
	const arm = (next: "A" | "B") => {
		if (phase === next) return;
		phase = next;
		if (deadline !== undefined) io.cancel(deadline);
		deadline = io.schedule(
			() => finish({ kind: "unconfirmed", reason: expiryReason() }),
			next === "A"
				? INTERNAL_TRANSITION_WORST_CASE_BOUND_MS
				: STOP_RELEASE_DEADLINE_MS,
		);
	};
	const retry = () => {
		if (done) return;
		detach();
		const delay = RECONNECT_DELAYS_MS[attempts] ?? RECONNECT_MAX_DELAY_MS;
		attempts += 1;
		reconnect = io.schedule(() => {
			reconnect = undefined;
			void open();
		}, delay);
	};
	const startSweep = () => {
		swept = "running";
		sweeping = sweep();
		void sweeping.then(
			() => {
				if (done) return;
				swept = "done";
				if (after !== undefined) finish(after);
				else {
					// Only a subscription opened after the sweep may confirm vacancy.
					detach();
					void open();
				}
			},
			(error: unknown) => {
				io.warn("authority stop: local sweep failed", { error });
				finish({ kind: "unconfirmed", reason: "local_cleanup_failed" });
			},
		);
	};
	const settleAfterSweep = (outcome: Outcome) => {
		after = outcome;
		if (swept === "done") finish(outcome);
		else if (swept === "no") startSweep();
	};
	const judge = (frame: Status, afterSweep: boolean) => {
		const decision = admissionDecision(frame, target?.id);
		if (decision === undefined || done) return;
		switch (decision) {
			case "target_live":
				arm("A");
				return;
			case "ending":
			case "pending":
				arm("B");
				return;
			case "quarantined":
				settleAfterSweep({ kind: "unconfirmed", reason: "quarantined" });
				return;
			case "other_live":
				settleAfterSweep({ kind: "replaced" });
				return;
			case "vacant":
				arm("B");
				if (!fenced()) return;
				if (swept === "no") startSweep();
				else if (swept === "done" && afterSweep) finish({ kind: "released" });
		}
	};
	const writeStop = async (
		next: CerastreamClient,
		stream: BoundStream,
		cause: StopCause,
	) => {
		written = cause;
		stream.stopWritten = true;
		try {
			const reply = await next.stop({ attempt_id: stream.id, cause });
			stream.stopAnswered = true;
			if (reply.outcome === "quarantined")
				settleAfterSweep({ kind: "unconfirmed", reason: "quarantined" });
			return true;
		} catch (error) {
			// A typed refusal is still the engine's answer to this Stop.
			if (error instanceof CerastreamRpcError) {
				stream.stopAnswered = true;
				return true;
			}
			return false;
		}
	};
	const open = async () => {
		let next: CerastreamClient;
		try {
			next = await io.connect();
		} catch {
			retry();
			return;
		}
		if (done) {
			void next.close().catch(() => undefined);
			return;
		}
		client = next;
		try {
			const instance = next.hello.instance_id;
			if (instance === undefined || instance !== target?.instance) {
				// This socket's own negotiation decides; a stale binding never does.
				if (!(await speaksAuthority(next))) {
					// The stream lived in a process that is gone: retire its local side first.
					settleAfterSweep({ kind: "unconfirmed", reason: "authority_lost" });
					return;
				}
				// The target lived in a process that has since been replaced.
				if (target !== undefined) processChanged = true;
			}
			if (done || client !== next) return;
			decided = true;
			const cause = wanted();
			if (
				target !== undefined &&
				cause !== undefined &&
				written === undefined &&
				!(await writeStop(next, target, cause))
			) {
				retry();
				return;
			}
			if (done || client !== next) return;
			const afterSweep = swept === "done";
			subscription = await next.subscribeEvents(
				{ topics: ["status"], snapshot: true, authority: true },
				(event) => {
					if (client === next && event.type === "status")
						judge(event, afterSweep);
				},
				{
					onDisconnect: () => {
						if (client === next) retry();
					},
				},
			);
		} catch {
			if (client === next) retry();
		}
	};
	const upgrade = () => {
		if (done || processChanged || target === undefined) return;
		if (written === "operator") return;
		// Not at its write point yet: the open reads the person's cause itself.
		if (written === undefined && !decided) return;
		written = "operator";
		target.stopWritten = true;
		void (async () => {
			const next = await io.connect();
			try {
				if (next.hello.instance_id !== target.instance) return;
				await next.stop({ attempt_id: target.id, cause: "operator" });
				target.stopAnswered = true;
			} finally {
				await next.close();
			}
		})().catch((error: unknown) =>
			io.warn("authority stop: operator upgrade failed", { error }),
		);
	};
	arm("B");
	void open();
	return { settled: settled.promise, upgrade };
}

export function answerStopWithin(
	flight: Promise<StopResult>,
	schedule: (callback: () => void, delayMs: number) => Timer,
	cancel: (timer: Timer) => void,
): Promise<StopResult> {
	return new Promise<StopResult>((resolve, reject) => {
		const timer = schedule(
			() => resolve({ result: "stopping" }),
			STOP_CALLER_WAIT_MS,
		);
		flight.then(
			(result) => {
				cancel(timer);
				resolve(result);
			},
			(error: unknown) => {
				cancel(timer);
				reject(error);
			},
		);
	});
}
