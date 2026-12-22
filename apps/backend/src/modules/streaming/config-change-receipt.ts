import {
	CHANGE_RECEIPT_CAPACITY,
	CHANGE_RECEIPT_FEATURE,
	type ChangeReceipt,
	type ChangeReceiptKey,
	connect,
	LIFECYCLE_AUTHORITY_FEATURE,
} from "@ceraui/cerastream";
import {
	CONFIG_CHANGE_REASON_DEADLINE,
	CONFIG_CHANGE_REASON_ENGINE_LOST,
	type ConfigChangeResult,
} from "@ceraui/rpc/schemas";
import { logger } from "../../helpers/logger.ts";
import { setup } from "../setup.ts";
import {
	notificationBroadcast,
	notificationExists,
	notificationRemove,
} from "../ui/notifications.ts";
import { runningSize } from "./armed-stream-marker.ts";
import {
	abandonStagedConfigChange,
	type CompositionCommit,
	commitStagedConfigChange,
	settleReceiptedConfigChange,
} from "./config-change-persistence.ts";
import {
	changesCaptureRoute,
	clearStagedConfigChange,
	getStagedConfigChange,
	type InflightConfigMarker,
	releaseStagedConfigChange,
	retireUnknowableReceipt,
} from "./config-change-staging.ts";

const NOTICE = "apply_receipt_unconfirmed";
const RETRY_NOTICE = "apply_receipt_unconfirmed_retry";
const RECEIPT_RPC_TIMEOUT_MS = 1_000;
let retryFields: string[] = [];

function removePendingNotice(): void {
	if (notificationExists(NOTICE) !== undefined) notificationRemove(NOTICE);
}

function removeRetryNotice(): void {
	retryFields = [];
	if (notificationExists(RETRY_NOTICE) !== undefined)
		notificationRemove(RETRY_NOTICE);
}

/** Only an explicit, durable save addressing the affected fields retires this advice. */
export function noteIdleConfigSave(input: object): void {
	if (
		retryFields.length > 0 &&
		retryFields.every((key) => Object.hasOwn(input, key))
	)
		removeRetryNotice();
}

function reportUnconfirmed(permanent = false): void {
	const id = permanent ? RETRY_NOTICE : NOTICE;
	if (permanent) removePendingNotice();
	if (notificationExists(id) !== undefined) return;
	notificationBroadcast(
		id,
		"warning",
		permanent
			? "Your last change wasn’t confirmed. You can set it again."
			: "Change not confirmed.",
		0,
		true,
		true,
		true,
		permanent
			? "live.encoder.applyPhase.unconfirmedRetry"
			: "live.encoder.applyPhase.unconfirmed",
	);
}

async function withReceiptPeer<T>(
	request: (
		peer: Awaited<ReturnType<typeof connect>>,
	) => Promise<T | undefined>,
): Promise<T | undefined> {
	try {
		const peer = await connect({
			...(setup.cerastream_socket === undefined
				? {}
				: { socketPath: setup.cerastream_socket }),
			autoReconnect: false,
			requestTimeoutMs: RECEIPT_RPC_TIMEOUT_MS,
		});
		try {
			return await request(peer);
		} finally {
			await peer.close();
		}
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		logger.debug("Apply receipt peer did not answer", { error });
		return undefined;
	}
}

function finish(
	marker: InflightConfigMarker,
	key: ChangeReceiptKey,
	outcome: Parameters<typeof settleReceiptedConfigChange>[1],
): void {
	settleReceiptedConfigChange(marker, outcome);
	removePendingNotice();
	if (outcome.installed && outcome.write?.keepSavedComposition !== true)
		noteIdleConfigSave(marker.candidate);
	if (outcome.installed && outcome.sizeUnread) return;
	// Cleanup only; never a prerequisite for admitting Stop or Start.
	void withReceiptPeer(async (peer) => {
		if (peer.hello.instance_id !== key.instance_id) return undefined;
		const { features } = await peer.getCapabilities();
		return features?.includes(CHANGE_RECEIPT_FEATURE)
			? peer.ackChangeReceipt?.(key)
			: undefined;
	});
}

type ReceiptEvidence = ChangeReceipt | { readonly status: "unrecoverable" };

function lookup(key: ChangeReceiptKey): Promise<ReceiptEvidence | undefined> {
	return withReceiptPeer<ReceiptEvidence>(async (peer) => {
		const instance = peer.hello.instance_id;
		if (instance === undefined) {
			const { features } = await peer.getCapabilities();
			return features?.includes(LIFECYCLE_AUTHORITY_FEATURE) ||
				features?.includes(CHANGE_RECEIPT_FEATURE)
				? undefined
				: { status: "unrecoverable" };
		}
		if (instance !== key.instance_id) return { status: "unrecoverable" };
		const { features } = await peer.getCapabilities();
		if (!features?.includes(CHANGE_RECEIPT_FEATURE)) return undefined;
		const receipt = await peer.getChangeReceipt?.(key);
		if (receipt?.status === "instance_mismatch")
			return { status: "unrecoverable" };
		if (
			receipt?.status !== "not_found" ||
			!features.includes(LIFECYCLE_AUTHORITY_FEATURE)
		)
			return receipt;

		// A lookup on a new connection can overtake a queued Apply on the old
		// one. Require exact-stream retirement BEFORE the conclusive lookup.
		const snapshot = Promise.withResolvers<boolean>();
		const subscription = await peer.subscribeEvents(
			{ topics: ["status"], snapshot: true, authority: true },
			(frame) => {
				if (frame.type === "status" && frame.snapshot === true)
					snapshot.resolve(
						frame.vacant === true ||
							(frame.last_end?.stream_id === key.stream_id &&
								frame.last_end.outcome === "released") ||
							(frame.state === "streaming" &&
								frame.stream_id !== undefined &&
								frame.stream_id !== key.stream_id),
					);
			},
		);
		const timer = setTimeout(
			() => snapshot.resolve(false),
			RECEIPT_RPC_TIMEOUT_MS,
		);
		try {
			if (!(await snapshot.promise)) return receipt;
			const after = await peer.getChangeReceipt?.(key);
			return after?.status === "not_found" ||
				after?.status === "instance_mismatch"
				? { status: "unrecoverable" }
				: after;
		} finally {
			clearTimeout(timer);
			subscription.close();
		}
	});
}

function retireUnconfirmed(marker: InflightConfigMarker): void {
	retireUnknowableReceipt(marker);
	retryFields = Object.entries(marker.candidate)
		.filter(
			([key, value]) => key !== "saved_composition" && value !== undefined,
		)
		.map(([key]) => key);
	reportUnconfirmed(true);
}

export async function recoverConfigChangeReceipt(
	marker: InflightConfigMarker,
	key: ChangeReceiptKey,
): Promise<
	| "persisted_candidate"
	| "retained_previous"
	| "unconfirmed"
	| "retired_unconfirmed"
	| "already_saved"
> {
	const saved = marker.receipt?.installed === true;
	let receipt: ReceiptEvidence | undefined =
		marker.receipt?.prepared === true
			? { status: "unrecoverable" }
			: await lookup(key);
	if (receipt?.status === "pending") {
		// An in-progress receipt gets one bounded recheck; a missing one is not negative proof.
		await Bun.sleep(RECEIPT_RPC_TIMEOUT_MS);
		receipt = await lookup(key);
	}
	try {
		// The change is known to have applied, so without its receipt only the exact
		// size is lost, and the next restart that needs one computes it.
		if (
			saved &&
			(receipt?.status === "unrecoverable" || receipt?.status === "not_found")
		) {
			clearStagedConfigChange();
			return "already_saved";
		}
		if (receipt?.status === "unrecoverable") {
			retireUnconfirmed(marker);
			return "retired_unconfirmed";
		}
		if (receipt?.status === "settled") {
			const installed = receipt.phase === "applied";
			finish(
				marker,
				key,
				installed
					? { installed, lockedSize: receipt.locked_size }
					: { installed },
			);
			if (saved) return "already_saved";
			return installed ? "persisted_candidate" : "retained_previous";
		}
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		logger.warn("Apply receipt could not be persisted; stage kept", { error });
	}
	if (saved) return "already_saved";
	reportUnconfirmed();
	return "unconfirmed";
}

/** Whether applying `fields` moves the size the engine locked for the stream. */
function movesLockedSize(fields: InflightConfigMarker["candidate"]): boolean {
	return (
		fields.picture_shape !== undefined ||
		(fields.resolution != null && runningSize()?.locked_size !== undefined)
	);
}

/** Settle a live waiter without trusting a timeout, a disconnect or a snapshot. */
export async function finishLiveConfigChange(
	stageId: string,
	outcome: ConfigChangeResult,
	compositionCommit: () => CompositionCommit = () => ({
		keepSavedComposition: false,
	}),
): Promise<ConfigChangeResult> {
	const marker = getStagedConfigChange();
	const key = marker?.attemptId === stageId ? marker.receipt?.key : undefined;
	if (marker === undefined || key === undefined) {
		if (outcome.result === "applied") {
			const write = compositionCommit();
			const saved = commitStagedConfigChange(
				stageId,
				write,
				outcome.lockedSize,
			);
			if (saved !== undefined && !write.keepSavedComposition)
				noteIdleConfigSave(saved);
		} else if (
			marker?.attemptId === stageId &&
			changesCaptureRoute(marker.candidate) &&
			outcome.result === "rollback_failed" &&
			(outcome.reason === CONFIG_CHANGE_REASON_ENGINE_LOST ||
				outcome.reason === CONFIG_CHANGE_REASON_DEADLINE)
		) {
			// The authority engine may still install on the detached connection.
			// Keep the marker for legacy observation instead of admitting a switch.
			releaseStagedConfigChange();
		} else abandonStagedConfigChange(stageId);
		return outcome;
	}
	try {
		switch (outcome.result) {
			case "applied": {
				// The engine's event settles a change without naming its size. When the
				// reply that does was lost, only the receipt still has it. A failed read
				// is not a lost size: the receipt stays unacknowledged for a later one.
				const sizeOwed =
					outcome.lockedSize === undefined && movesLockedSize(marker.candidate);
				const receipt = sizeOwed ? await lookup(key) : undefined;
				const sizeUnread =
					sizeOwed && (receipt === undefined || receipt.status === "pending");
				finish(marker, key, {
					installed: true,
					write: compositionCommit(),
					lockedSize:
						receipt?.status === "settled"
							? receipt.locked_size
							: outcome.lockedSize,
					sizeUnread,
				});
				return sizeUnread ? outcome : { ...outcome, confirmation: "saved" };
			}
			case "reverted":
				finish(marker, key, { installed: false });
				return outcome;
			case "busy":
			case "rejected":
				if (
					outcome.result === "rejected" &&
					outcome.reason === CHANGE_RECEIPT_CAPACITY
				)
					settleReceiptedConfigChange(marker, { installed: false });
				else finish(marker, key, { installed: false });
				return outcome;
			case "rollback_failed": {
				if (
					outcome.reason !== CONFIG_CHANGE_REASON_ENGINE_LOST &&
					outcome.reason !== CONFIG_CHANGE_REASON_DEADLINE
				) {
					finish(marker, key, { installed: false });
					return outcome;
				}
				const terminal: ReceiptEvidence | undefined =
					marker.receipt?.prepared === true
						? { status: "unrecoverable" }
						: await lookup(key);
				if (terminal?.status === "settled") {
					finish(
						marker,
						key,
						terminal.phase === "applied"
							? {
									installed: true,
									write: compositionCommit(),
									lockedSize: terminal.locked_size,
								}
							: { installed: false },
					);
					return terminal.phase === "applied"
						? {
								result: "applied",
								attemptId: key.attempt_id,
								confirmation: "saved",
							}
						: {
								result: terminal.phase,
								attemptId: key.attempt_id,
								reason: terminal.reason,
							};
				}
				if (terminal?.status === "unrecoverable") {
					retireUnconfirmed(marker);
					return outcome;
				}
				break;
			}
		}
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		logger.warn("Apply receipt could not be persisted; stage kept", { error });
	}
	releaseStagedConfigChange();
	reportUnconfirmed();
	return {
		result: "rollback_failed",
		attemptId: key.attempt_id,
		reason: CONFIG_CHANGE_REASON_ENGINE_LOST,
	};
}
