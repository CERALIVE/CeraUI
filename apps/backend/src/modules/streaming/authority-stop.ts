import {
	type CerastreamClient,
	CerastreamRpcError,
	type EventParams,
	INTERNAL_TRANSITION_WORST_CASE_BOUND_MS,
	LIFECYCLE_AUTHORITY_FEATURE,
	STATUS_SNAPSHOT_FEATURE,
	type StopCause,
	type StreamEnd,
	type Subscription,
} from "@ceraui/cerastream";
import type { StopResult } from "@ceraui/rpc/schemas";
import type { StreamStopCause } from "./armed-stream-marker.ts";
import type { SenderSession } from "./sender-loss.ts";
import { STOP_DEADLINE_MS } from "./start-lifecycle-timing.ts";
import {
	RETIREMENT_OBSERVER_LIMIT_MS,
	retirementStep,
} from "./stop-retirement-state.ts";
import type { SenderDeparture } from "./stream-launch-proof.ts";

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

export type LegacyStopProof = {
	readonly attempt: string;
	readonly instance: string | undefined;
};

/** A Stop's facts, fixed when it is admitted; only a person's press upgrades `cause`. */
export type StopFacts = {
	cause: StreamStopCause | undefined;
	/** A queued cut of Start cannot become a cut of the committed stream. */
	readonly currentLaunch?: () => boolean;
	/** A live legacy profile owns one run, not the next listener. */
	readonly legacyProfile?: {
		readonly current: () => boolean;
		submitted: boolean;
	};
	/** An automatic end is permission for one observed stream, not its successor. */
	readonly senderLoss?: {
		readonly session: SenderSession;
		readonly continuous: () => boolean;
		readonly permission: () => SenderDeparture;
		submitted: boolean;
		revoked?: true;
	};
	/** The peer settled its own Stop at admission: sticky for this Stop's lifetime. */
	readonly authority: boolean;
	/** The stream this Stop may write to; without one it only observes and adopts. */
	readonly target: BoundStream | undefined;
	readonly releaseReservation?: () => void;
	/** Only the subscription opened after local cleanup can carry this cut. */
	readonly beforeObservation?: () => symbol | undefined;
	readonly retireLaunch?: () => Promise<void>;
	vacancy?: symbol | undefined;
	/** This ticket admitted a confirmed live session, not an idle resend. */
	retiringLive?: boolean;
	failureReported?: boolean;
	stopAnswered?: true;
	/** The legacy peer that received Stop, including one with no UUID. */
	legacy?: {
		readonly instance: string | undefined;
		readonly settleAdmission?: (
			request: StopRequest,
			sweep: () => Promise<void>,
		) => Promise<void> | undefined;
		retirement?: LegacyStopProof;
		settlement?: "released";
	};
	/** Final for this Stop, even if local cleanup also fails. Only vacancy, from
	 * the same instance or its replacement, reopens admission. */
	quarantined?: boolean;
	/** A superseded Stop can observe a successor's quarantine, never write to it. */
	quarantinedSuccessor?: string;
	/** A replacement cannot clear this hold or start another passive flight. */
	replacement?: boolean;
	/** Once a peer calls this retirement, reconnect never reverts to bare vacancy. */
	matchingRequired?: boolean;
	/** A successful sweep is not repeated just to re-read release. */
	swept?: boolean;
	/** The target instance's own record of how the target ended, as last read. */
	end?: StreamEnd;
	/** A failed live settings change's Events row tells this end; no `stream_stopped` row is added. */
	endClaimed?: boolean;
};

export type StopRequest = {
	/** Absent: a Stop admitted without authority, on the legacy route. */
	readonly facts?: StopFacts;
	readonly observeOnly?: boolean;
	readonly requireRelease?: boolean;
	readonly recoverAdmission?: boolean;
	readonly noteAdmissionHandback?: () => void;
	readonly noteRetiring?: () => void;
	readonly noteQuarantined?: () => void;
};

export class StreamStopUnconfirmed extends Error {
	/** The local sweep still running when this Stop ended. */
	readonly retiring: Promise<void> | undefined;
	constructor(reason: string, retiring?: Promise<void>) {
		super(reason);
		this.retiring = retiring;
	}
}

/** Internal only: the verified socket withheld its automatic write solely
 * because the prior sender could not be inspected. */
export class SenderInspectionUnavailable extends StreamStopUnconfirmed {
	constructor() {
		super("release_unproven");
	}
}

export class LocalStopCleanupFailed extends StreamStopUnconfirmed {
	constructor(error: unknown) {
		super(error instanceof Error ? error.message : "local_cleanup_failed");
	}
}

export class StreamStopQuarantined extends StreamStopUnconfirmed {
	constructor(retiring?: Promise<void>) {
		super("quarantined", retiring);
	}
}

/** Transport loss may recover; a different producer is not a transport loss. */
export class StopPeerReplaced extends StreamStopUnconfirmed {
	constructor(retiring?: Promise<void>) {
		super("authority_lost", retiring);
	}
}

export function needsMatchingStopRelease(
	error: unknown,
	target?: BoundStream,
): boolean {
	return (
		error instanceof LocalStopCleanupFailed ||
		(target !== undefined &&
			error instanceof Error &&
			(error.message === "release_deadline" ||
				error.message === "launch_unfenced" ||
				error.message === "transaction_deadline" ||
				error.message === "stop_timeout")) ||
		(error instanceof StreamStopUnconfirmed &&
			(error.message === "authority_lost" ||
				error.message === "local_cleanup_failed" ||
				error.message === "sweep_deadline" ||
				error.message === "retirement_unconfirmed" ||
				error.message === "quarantined"))
	);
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

/** A contradictory frame permanently revokes the ticket, even if the old
 * stream ID returns before the fresh connection is ready. */
export function matchesSenderFrame(
	frame: Status,
	session: SenderSession,
): boolean {
	return (
		frame.state === "streaming" &&
		frame.streaming &&
		frame.vacant !== true &&
		(frame.stream_id ?? frame.attempt_id) === session.id &&
		frame.capture_transition_active !== true &&
		frame.active_encode?.capture?.transition === undefined
	);
}

/** Re-observe on the socket that will carry the automatic write. Keep the
 * subscription until the caller checks it in the same turn as stop(). */
export async function watchSenderLoss(
	client: CerastreamClient,
	facts: StopFacts,
): Promise<() => StreamStopUnconfirmed | undefined> {
	const loss = facts.senderLoss;
	if (!loss || client.hello.instance_id !== loss.session.instance)
		throw new StreamStopUnconfirmed("authority_lost");
	const { features } = await client.getCapabilities();
	const authority = features?.includes(LIFECYCLE_AUTHORITY_FEATURE) === true;
	if (authority !== facts.authority)
		throw new StreamStopUnconfirmed("authority_lost");
	const snapshot =
		authority || features?.includes(STATUS_SNAPSHOT_FEATURE) === true;
	const first = Promise.withResolvers<void>();
	let valid = true;
	let observed = false;
	const sub = await client.subscribeEvents(
		{
			topics: ["status"],
			...(snapshot && { snapshot: true }),
			...(authority && { authority: true }),
		},
		(frame) => {
			if (frame.type !== "status") return;
			valid &&=
				matchesSenderFrame(frame, loss.session) &&
				(!authority || frame.vacant === false);
			if (!observed && snapshot && frame.snapshot !== true && valid) return;
			observed = true;
			first.resolve();
		},
		{
			onDisconnect: () => {
				valid = false;
				first.resolve();
			},
		},
	);
	await first.promise;
	return () => {
		sub.close();
		if (valid && observed && !loss.revoked) {
			const permission = loss.permission();
			if (permission === "departed") return;
			if (permission === "inspection_unavailable")
				return new SenderInspectionUnavailable();
		}
		return new StreamStopUnconfirmed("release_unproven");
	};
}

export type BoundStream = {
	readonly instance: string;
	readonly id: string;
	dispatched: boolean;
	launchAnswered: boolean;
	stopWritten: boolean;
	superseded?: true;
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
		stopWritten: false,
	};
}

type Timer = ReturnType<typeof setTimeout>;
type Status = Extract<EventParams, { type: "status" }>;

/** An occupied successor fences writes before its encode is ready to settle Stop. */
export function noteBoundStreamOwner(
	target: BoundStream | undefined,
	frame: Status,
): void {
	if (
		target !== undefined &&
		frame.vacant === false &&
		frame.stream_id !== undefined &&
		frame.stream_id !== target.id
	)
		target.superseded = true;
}

type Decision =
	| "vacant"
	| "target_live"
	| "ending"
	| "quarantined"
	| "other_live"
	| "pending";
type Outcome =
	| { readonly kind: "withheld"; readonly error: StreamStopUnconfirmed }
	| { readonly kind: "released" }
	| { readonly kind: "replaced" }
	| { readonly kind: "unconfirmed"; readonly reason: string };

export type AuthorityIo = {
	readonly connect: () => Promise<CerastreamClient>;
	readonly ownsTarget: (target: BoundStream) => boolean;
	readonly schedule: (callback: () => void, delayMs: number) => Timer;
	readonly cancel: (timer: Timer) => void;
	readonly warn: (message: string, meta: Record<string, unknown>) => void;
};

export function engineStopCause(cause: StreamStopCause | undefined): StopCause {
	return cause === "operator" || cause === "reconfigure" ? cause : "client";
}

export function quarantineTarget(
	instance: string | undefined,
	frame: Status,
): BoundStream | undefined {
	const id = frame.stream_id;
	if (
		instance !== undefined &&
		id !== undefined &&
		frame.vacant === false &&
		frame.state === "stopping" &&
		!frame.streaming &&
		frame.last_end?.stream_id === id &&
		frame.last_end.outcome === "quarantined"
	)
		return newBoundStream(instance, id, true);
	return undefined;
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
	/** Record the person's intent and deliver it if the initial writer has passed. */
	readonly upgrade: () => void;
};

/** Only admission can trust legacy Idle; the old Stop is never confirmed here. */
function canReadStopHandback(
	instance: string | undefined,
	authority: boolean,
	facts: StopFacts,
): boolean {
	if (facts.authority && !authority) return false;
	if (instance === undefined) return !authority;
	const old = facts.target?.instance ?? facts.legacy?.instance;
	return old !== undefined ? instance !== old : facts.legacy !== undefined;
}

/**
 * Settle one Stop from its admitted facts: send the initial targeted Stop,
 * then read authority. Only a person's press can request another write,
 * and only until the engine answers the operator cause. Read authority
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
	request: Pick<
		StopRequest,
		| "requireRelease"
		| "noteRetiring"
		| "noteQuarantined"
		| "recoverAdmission"
		| "noteAdmissionHandback"
	> = {},
): BoundFlight {
	const target = facts.target;
	const checkingHandback = request.recoverAdmission === true;
	let replacement: { readonly instance: string | undefined } | undefined;
	const settled = Promise.withResolvers<void>();
	let done = false;
	let phase: "A" | "B" | undefined;
	let deadline: Timer | undefined;
	let reconnect: Timer | undefined;
	let opening: object | undefined;
	let client: CerastreamClient | undefined;
	let upgradeClient: CerastreamClient | undefined;
	let upgrading = false;
	let subscription: Subscription | undefined;
	let attempts = 0;
	// Reconnecting the observer never initiates a second write.
	let initialWritePassed = false;
	let operatorWrite: "unsent" | "pending" | "answered" = "unsent";
	let retiring = false;
	let retirementDeadline: Timer | undefined;
	let swept: "no" | "running" | "done" = "no";
	let sweeping: Promise<void> | undefined;
	let after: Outcome | undefined;
	// Read at write time, so a press that joins before the write makes it the person's.
	const readOnlyRecovery =
		checkingHandback ||
		facts.quarantined === true ||
		(request.requireRelease === true && facts.matchingRequired === true);
	const writableTarget = (): BoundStream | undefined =>
		target !== undefined &&
		!done &&
		!readOnlyRecovery &&
		!facts.quarantined &&
		!target.superseded &&
		after === undefined &&
		swept === "no" &&
		io.ownsTarget(target)
			? target
			: undefined;
	const fenced = () =>
		target === undefined ||
		!target.dispatched ||
		target.launchAnswered ||
		facts.stopAnswered === true;

	const detach = () => {
		opening = undefined;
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
		if (retirementDeadline !== undefined) io.cancel(retirementDeadline);
		detach();
		const upgrade = upgradeClient;
		upgradeClient = undefined;
		void upgrade?.close().catch(() => undefined);
		// The peer's answer is final here; local retirement may not be.
		const retiring = swept === "running" ? sweeping : undefined;
		if (outcome.kind === "released") settled.resolve();
		else if (outcome.kind === "withheld") settled.reject(outcome.error);
		else if (outcome.kind === "replaced")
			settled.reject(new StreamReplacedDuringStop(retiring));
		else
			settled.reject(
				facts.quarantined
					? new StreamStopQuarantined(retiring)
					: outcome.reason === "authority_lost" && facts.replacement
						? new StopPeerReplaced(retiring)
						: new StreamStopUnconfirmed(outcome.reason, retiring),
			);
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
			() => {
				deadline = undefined;
				if (retiring && client !== undefined && swept === "no") return;
				finish({ kind: "unconfirmed", reason: expiryReason() });
			},
			next === "A"
				? INTERNAL_TRANSITION_WORST_CASE_BOUND_MS
				: STOP_RELEASE_DEADLINE_MS,
		);
	};
	const retry = () => {
		if (checkingHandback) {
			finish({ kind: "unconfirmed", reason: "release_unproven" });
			return;
		}
		if (done || reconnect !== undefined || facts.replacement) return;
		detach();
		retiring = false;
		if (deadline === undefined) {
			phase = undefined;
			arm("B");
		}
		const delay = RECONNECT_DELAYS_MS[attempts] ?? RECONNECT_MAX_DELAY_MS;
		attempts += 1;
		reconnect = io.schedule(() => {
			reconnect = undefined;
			void open();
		}, delay);
	};
	const noteRetirement = () => {
		retiring = true;
		facts.matchingRequired = true;
		request.noteRetiring?.();
		retirementDeadline ??= io.schedule(() => {
			finish({ kind: "unconfirmed", reason: "retirement_unconfirmed" });
		}, RETIREMENT_OBSERVER_LIMIT_MS);
	};
	const startSweep = () => {
		if (deadline === undefined) {
			phase = undefined;
			arm("B");
		}
		swept = "running";
		try {
			sweeping = facts.swept ? Promise.resolve() : sweep();
		} catch (error) {
			sweeping = Promise.reject(error);
		}
		void sweeping.then(
			() => {
				// Cleanup retains the Stop's ownership until its sweep retires.
				facts.swept = true;
				if (done) return;
				swept = "done";
				if (after !== undefined) finish(after);
				else {
					// Only a subscription opened after the sweep may confirm vacancy.
					if (reconnect !== undefined) io.cancel(reconnect);
					reconnect = undefined;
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
	const quarantine = () => {
		facts.quarantined = true;
		facts.matchingRequired = true;
		request.noteQuarantined?.();
		settleAfterSweep({ kind: "unconfirmed", reason: "quarantined" });
	};
	const judge = (
		frame: Status,
		afterSweep: boolean,
		authority: boolean,
		sameAuthority: boolean,
		instance: string | undefined,
	) => {
		if (done || (facts.quarantined && !checkingHandback)) return;
		// Stop or its recovery read can be first to see the new owner. Only
		// exact current quarantine changes handback, never the Stop ticket.
		if (
			!facts.quarantined &&
			target &&
			authority &&
			instance === target.instance &&
			fenced() &&
			frame.stream_id !== target.id
		) {
			const successor = quarantineTarget(instance, frame);
			if (successor) {
				noteBoundStreamOwner(target, frame);
				facts.quarantinedSuccessor = successor.id;
				quarantine();
				return;
			}
		}
		if (
			target !== undefined &&
			frame.last_end?.stream_id === target.id &&
			(!checkingHandback || sameAuthority)
		)
			facts.end = frame.last_end;
		if (
			authority &&
			target &&
			instance === target.instance &&
			frame.last_end?.stream_id === target.id &&
			(frame.last_end.outcome === "released" || frame.vacant === true)
		)
			facts.releaseReservation?.();
		if (checkingHandback) {
			const heldId = facts.quarantinedSuccessor ?? target?.id;
			if (
				(authority && frame.vacant !== true) ||
				frame.vacant === false ||
				frame.state !== "idle" ||
				frame.streaming ||
				frame.stream_id !== undefined ||
				// The same engine must name this stream's own end. Without it the
				// report may predate the Stop, or a Start it has not consumed yet.
				(sameAuthority && frame.last_end?.stream_id !== heldId)
			) {
				finish({ kind: "unconfirmed", reason: "release_unproven" });
				return;
			}
			const step =
				retirementStep[swept === "done" ? "swept" : "waiting"].matching;
			if (step === "release" && afterSweep) {
				// A quarantined end that released late frees the engine, not the Stop.
				const sameRelease =
					sameAuthority &&
					facts.quarantinedSuccessor === undefined &&
					frame.last_end?.outcome === "released";
				const legacy = facts.legacy?.retirement;
				const sameLegacyRelease =
					!authority &&
					legacy !== undefined &&
					instance === legacy.instance &&
					frame.stop_settlement?.attempt_id === legacy.attempt &&
					frame.stop_settlement.outcome === "released";
				// Only the initial verifier already has a successful reply from this peer.
				const sameLegacyReply =
					request.requireRelease !== true &&
					!authority &&
					facts.legacy !== undefined &&
					instance === facts.legacy.instance;
				if (!sameRelease && !sameLegacyRelease && !sameLegacyReply)
					request.noteAdmissionHandback?.();
				finish({ kind: "released" });
			} else if (step === "sweep" && swept === "no") startSweep();
			return;
		}
		if (authority) noteBoundStreamOwner(target, frame);
		const decision = admissionDecision(frame, target?.id);
		if (decision === undefined || done) return;
		switch (decision) {
			case "target_live":
				retiring = false;
				arm("A");
				return;
			case "ending":
				noteRetirement();
				arm("B");
				return;
			case "pending":
				arm("B");
				return;
			case "quarantined":
				quarantine();
				return;
			case "other_live":
				settleAfterSweep({ kind: "replaced" });
				return;
			case "vacant": {
				if (
					target !== undefined &&
					frame.last_end?.stream_id === target.id &&
					frame.last_end.outcome === "quarantined"
				) {
					quarantine();
					return;
				}
				if (
					(request.requireRelease === true ||
						facts.matchingRequired === true) &&
					(target === undefined ||
						frame.last_end?.stream_id !== target.id ||
						frame.last_end.outcome !== "released")
				)
					return;
				arm("B");
				if (!fenced()) return;
				const next =
					retirementStep[swept === "done" ? "swept" : "waiting"].matching;
				if (next === "sweep" && swept === "no") startSweep();
				else if (next === "release" && afterSweep) finish({ kind: "released" });
			}
		}
	};
	const writeStop = async (
		next: CerastreamClient,
		cause: StopCause,
	): Promise<"skipped" | "answered" | "lost"> => {
		const ownsSocket = () =>
			!done && (client === next || upgradeClient === next);
		const stream = writableTarget();
		if (
			stream === undefined ||
			!ownsSocket() ||
			next.hello.instance_id !== stream.instance ||
			(cause === "operator" && operatorWrite !== "unsent")
		)
			return "skipped";
		if (cause === "operator") operatorWrite = "pending";
		const noteAnswer = () => {
			facts.stopAnswered = true;
			if (cause === "operator") operatorWrite = "answered";
		};
		if (facts.senderLoss) facts.senderLoss.submitted = true;
		stream.stopWritten = true;
		try {
			const reply = await next.stop({ attempt_id: stream.id, cause });
			if (!ownsSocket()) return "lost";
			noteAnswer();
			if (
				reply.attempt_id === stream.id &&
				(reply.outcome === "not_started" || reply.outcome === "released")
			)
				facts.releaseReservation?.();
			if (reply.outcome === "retiring" && reply.attempt_id === stream.id) {
				noteRetirement();
			}
			if (reply.outcome === "quarantined" && reply.attempt_id === stream.id)
				quarantine();
			return "answered";
		} catch (error) {
			// A typed refusal is still the engine's answer to this Stop.
			if (ownsSocket() && error instanceof CerastreamRpcError) {
				noteAnswer();
				return "answered";
			}
			return "lost";
		} finally {
			if (cause === "operator" && operatorWrite === "pending")
				operatorWrite = "unsent";
		}
	};
	const open = async () => {
		const attempt = {};
		opening = attempt;
		let next: CerastreamClient;
		try {
			next = await io.connect();
		} catch {
			if (opening === attempt) retry();
			return;
		}
		if (done || opening !== attempt) {
			void next.close().catch(() => undefined);
			return;
		}
		opening = undefined;
		client = next;
		try {
			const instance = next.hello.instance_id;
			let authority = true;
			let snapshot = true;
			let sameAuthority = false;
			if (checkingHandback) {
				const { features } = await next.getCapabilities();
				if (done || client !== next) return;
				authority = features?.includes(LIFECYCLE_AUTHORITY_FEATURE) === true;
				sameAuthority =
					authority && instance !== undefined && instance === target?.instance;
				if (
					(replacement !== undefined && instance !== replacement.instance) ||
					(sameAuthority
						? facts.replacement === true
						: !canReadStopHandback(instance, authority, facts) &&
							(authority ||
								facts.quarantined ||
								facts.replacement ||
								instance !== facts.legacy?.instance))
				) {
					finish({ kind: "unconfirmed", reason: "release_unproven" });
					return;
				}
				replacement = { instance };
				snapshot =
					authority || features?.includes(STATUS_SNAPSHOT_FEATURE) === true;
			} else if (instance === undefined || instance !== target?.instance) {
				// This socket's own negotiation decides; a stale binding never does.
				const speaks = await speaksAuthority(next);
				if (done || client !== next) return;
				if (!speaks) {
					// Retire only the local sender. The peer cannot confirm this Stop.
					facts.replacement = true;
					settleAfterSweep({ kind: "unconfirmed", reason: "authority_lost" });
					return;
				}
				// The target lived in a process that has since been replaced.
				if (target !== undefined) {
					const previous = next.hello.previous_stream;
					if (
						previous?.instance_id === target.instance &&
						previous.stream_id === target.id &&
						previous.end?.outcome === "quarantined"
					) {
						quarantine();
						return;
					}
					facts.replacement = true;
					settleAfterSweep({ kind: "unconfirmed", reason: "authority_lost" });
					return;
				}
			}
			if (done || client !== next) return;
			if (!initialWritePassed) {
				if (facts.senderLoss && facts.cause === "sender_loss" && !observeOnly) {
					const check = await watchSenderLoss(next, facts);
					const refusal = check();
					if (done || client !== next) return;
					if (refusal && facts.cause === "sender_loss") {
						finish({ kind: "withheld", error: refusal });
						return;
					}
				}
				initialWritePassed = true;
				const cause = facts.cause;
				if (
					(!observeOnly || cause === "operator") &&
					(await writeStop(next, engineStopCause(cause))) === "lost"
				) {
					if (client === next) retry();
					return;
				}
			}
			if (done || client !== next) return;
			const afterSweep = swept === "done";
			if (afterSweep) facts.vacancy = facts.beforeObservation?.();
			const observed = await next.subscribeEvents(
				{
					topics: ["status"],
					...(snapshot && { snapshot: true }),
					...(authority && { authority: true }),
				},
				(event) => {
					if (client !== next || event.type !== "status") return;
					if (checkingHandback && snapshot && event.snapshot !== true) return;
					judge(event, afterSweep, authority, sameAuthority, instance);
				},
				{
					onDisconnect: () => {
						if (client === next) retry();
					},
				},
			);
			if (done || client !== next) observed.close();
			else subscription = observed;
		} catch {
			if (client === next && facts.senderLoss && !facts.senderLoss.submitted) {
				finish({ kind: "unconfirmed", reason: "authority_unreadable" });
				return;
			}
			if (client === next) retry();
		}
	};
	const upgrade = () => {
		if (writableTarget() === undefined) return;
		facts.cause = "operator";
		if (!initialWritePassed || operatorWrite !== "unsent" || upgrading) return;
		upgrading = true;
		void (async () => {
			const next = await io.connect();
			upgradeClient = next;
			try {
				await writeStop(next, "operator");
			} finally {
				if (upgradeClient === next) {
					upgradeClient = undefined;
					await next.close();
				}
			}
		})()
			.finally(() => {
				upgrading = false;
			})
			.catch((error: unknown) =>
				io.warn("authority stop: operator upgrade failed", { error }),
			);
	};
	if (checkingHandback && facts.swept) swept = "done";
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
