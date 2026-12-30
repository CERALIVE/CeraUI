import type { MessageFn, MessageKey } from "@ceraui/i18n/svelte";
import {
	CONFIG_CHANGE_REASON_DEADLINE,
	CONFIG_CHANGE_REASON_ENGINE_LOST,
	CONFIG_CHANGE_REASON_NO_PICTURE,
	CONFIG_CHANGE_REASON_ORIENTATION,
	CONFIG_CHANGE_REASON_REJECTED,
	CONFIG_CHANGE_REASON_SRT_NO_VIDEO,
	CONFIG_CHANGE_REASON_STOPPED,
	CONFIG_CHANGE_REASON_TEARDOWN_TIMEOUT,
	type ConfigChangeResult,
	isLivePictureUnconfirmed,
} from "@ceraui/rpc/schemas";

/** The subset of the facade's `m` these pure helpers need: keyed lookup only. */
type Messages = Readonly<
	Pick<
		Record<MessageKey, MessageFn>,
		| ReturnType<typeof reasonKey>
		| "live.encoder.applyPhase.applied"
		| "live.encoder.applyPhase.reverted"
		| "live.encoder.applyPhase.rollbackFailed"
		| "live.encoder.applyPhase.unconfirmed"
		| "network.os.deviceBusy"
		| "notifications.saveFailed"
		| "notifications.saved"
	>
>;

export type ConfigChangeReport = {
	level: "success" | "warning" | "error";
	message: string;
	/** The reason sentence's key, when the message carries one. */
	reasonKey?: MessageKey;
};

/**
 * Resolve a keyed operator sentence for a machine reason.
 *
 * The engine's `reason` is a machine-stable token, never operator copy — the
 * repo's operator-copy gate exists because raw engine strings (ALSA device
 * paths, unit names) have shipped to an audience with no console. An unmapped
 * reason therefore points at the in-app log viewer rather than leaking itself.
 */
function reasonKey(reason: string | undefined) {
	if (reason === CONFIG_CHANGE_REASON_TEARDOWN_TIMEOUT)
		return "live.encoder.applyPhase.reasonTeardownTimeout";
	if (reason === CONFIG_CHANGE_REASON_DEADLINE)
		return "live.encoder.applyPhase.reasonDeadlineExceeded";
	if (reason === CONFIG_CHANGE_REASON_ENGINE_LOST)
		return "live.encoder.applyPhase.reasonEngineLost";
	if (reason === CONFIG_CHANGE_REASON_REJECTED)
		return "live.encoder.applyPhase.reasonRejected";
	if (reason === CONFIG_CHANGE_REASON_NO_PICTURE)
		return "live.encoder.applyPhase.reasonNoPictureToMatch";
	if (reason === CONFIG_CHANGE_REASON_SRT_NO_VIDEO)
		return "live.encoder.applyPhase.reasonSrtNoVideo";
	if (reason === CONFIG_CHANGE_REASON_ORIENTATION)
		return "live.preview.unavailable.orientationUnavailable.body";
	return "live.encoder.applyPhase.reasonUnknown";
}

/** The program this page meant is not the one the device runs. */
export function refusedAsReplaced(
	change: ConfigChangeResult | undefined,
): boolean {
	return (
		change?.result === "rejected" && change.reason === "live_session_mismatch"
	);
}

/** Refused before a look at the settings, which another change can have put on air. */
export function refusedUnjudged(
	change: ConfigChangeResult | undefined,
): boolean {
	return (
		change?.result === "busy" ||
		refusedAsReplaced(change) ||
		(change?.result === "rejected" &&
			change.reason === "live_program_unconfirmed")
	);
}

/** No report for a change a Stop cut short: the Stop is the outcome, and nothing was saved. */
export function configChangeReport(
	change: ConfigChangeResult,
	msg: Messages,
	anotherRuns = false,
): ConfigChangeReport | undefined {
	if (
		change.result === "rollback_failed" &&
		change.reason === CONFIG_CHANGE_REASON_STOPPED
	)
		return undefined;
	if (change.result === "applied") {
		return {
			level: "success",
			message:
				change.confirmation === "saved"
					? msg["notifications.saved"]()
					: msg["live.encoder.applyPhase.applied"](),
		};
	}
	if (change.result === "reverted") {
		const key = reasonKey(change.reason);
		return {
			level: "warning",
			message: `${msg["live.encoder.applyPhase.reverted"]()} ${msg[key]()}`,
			reasonKey: key,
		};
	}
	if (change.result === "rollback_failed") {
		if (isLivePictureUnconfirmed(change.result, change.reason))
			return {
				level: "warning",
				message: msg["live.encoder.applyPhase.unconfirmed"](),
			};
		const key = reasonKey(change.reason);
		// A local timeout or disconnect is not a terminal verdict from the engine.
		const headline =
			change.reason === CONFIG_CHANGE_REASON_DEADLINE ||
			change.reason === CONFIG_CHANGE_REASON_ENGINE_LOST
				? "live.encoder.applyPhase.unconfirmed"
				: "live.encoder.applyPhase.rollbackFailed";
		return {
			level: "error",
			message: `${msg[headline]()} ${msg[key]()}`,
			reasonKey: key,
		};
	}
	if (refusedUnjudged(change))
		return change.result === "busy" || anotherRuns
			? { level: "error", message: msg["network.os.deviceBusy"]() }
			: {
					level: "warning",
					message: msg["live.encoder.applyPhase.unconfirmed"](),
				};
	// The device looked at the settings and refused them: nothing was applied or saved.
	return { level: "error", message: msg["notifications.saveFailed"]() };
}
