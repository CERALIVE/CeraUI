/**
 * The ONE owner of the legacy install's terminal announcement (early oracle
 * F1/F3).
 *
 * Layout calls it with every `getUpdating()` value; the overlay calls it too
 * when it is rendered on its own. Each terminal object is announced once: the
 * store keeps an unchanged `updating` field's identity (`preserveWireIdentity`),
 * so a repeated frame, a re-mounted Layout or a second caller sees the same
 * object and stays quiet, while a new run's result is a new object and is
 * announced. Callers must pass that field-level object, never the aggregate
 * `getStatus().updating`: the aggregate is a new object whenever ANY sibling
 * field changes, so the same outcome would be announced again (early oracle R3).
 */
import { m } from "@ceraui/i18n/svelte";
import type {
	StatusMessage,
	UpdateOutcome,
	UpdateState,
} from "@ceraui/rpc/schemas";
import { toast } from "svelte-sonner";

import { viewLogsToast } from "$lib/device-logs/view-logs";

import { legacyInstall } from "./legacy-install";
import { packageFailureMessage } from "./package-failure";

const announced = new WeakSet<object>();

const sentNoReason = (reason: string): boolean => reason.trim() === "";

/** The device's failure text, or one honest sentence when it sent none. */
export function legacyFailureDescription(reason: string): string {
	return sentNoReason(reason)
		? m["settings.updates.failedReasonGeneric"]()
		: reason;
}

export function announceLegacyInstallOutcome(
	updating: StatusMessage["updating"] | undefined,
): void {
	const install = legacyInstall(updating);
	if (install.kind !== "succeeded" && install.kind !== "failed") return;
	if (announced.has(install.details)) return;
	announced.add(install.details);
	if (install.kind === "failed") {
		toast.error(m["updatingOverlay.failedMessage"](), {
			description: legacyFailureDescription(install.reason),
			// The honest sentence for a missing reason points at System Logs.
			...viewLogsToast(
				sentNoReason(install.reason)
					? "settings.updates.failedReasonGeneric"
					: undefined,
			),
		});
		return;
	}
	toast.success(m["updatingOverlay.successMessage"](), {
		description: m["updatingOverlay.installedDescription"](),
	});
}

const ENDED = { total: 0, downloading: 0, unpacking: 0, setting_up: 0 };

/** An install this tab showed ended without its result reaching the tab, but the device reported it. */
export function announceMissedInstallOutcome(state: UpdateState): void {
	if (state.kind === "success")
		announceLegacyInstallOutcome({ ...ENDED, result: 0 });
	else if (state.kind === "failed")
		announceLegacyInstallOutcome({
			...ENDED,
			result: packageFailureMessage(state.reason) ?? "",
		});
}

/**
 * What the device read back for an install whose result never reached the
 * tab: `success` means the install's own versions are there, not that the tab
 * saw it finish, so it is never the observed exit's "Successfully Updated".
 * Anything else is not confirmed; the fixed-name unit's exit is only a hint,
 * since it may be another run's.
 */
export function announceReadOutcome(outcome: UpdateOutcome | undefined): void {
	if (outcome?.kind === "success") {
		toast.success(m["settings.updates.phase.settled"](), {
			description: m["updatingOverlay.versionsInstalledDescription"](),
		});
		return;
	}
	const title = m["settings.updates.unconfirmed.title"]();
	if (outcome?.kind === "unknown" && outcome.exit !== undefined)
		toast.warning(title, {
			description: m["updatingOverlay.unitExitHint"]({ code: outcome.exit }),
		});
	else toast.warning(title);
}
