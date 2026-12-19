import fs from "node:fs";

import { writeFileAtomicSync } from "../../helpers/config-loader.ts";
import { logger } from "../../helpers/logger.ts";
import { readSystemBootId } from "../streaming/armed-stream-marker.ts";
import { isPositiveDisruptiveFailure } from "./disruptive-action-reservation.ts";

/**
 * Holds the id of the boot that asked for the restart. It lives beside
 * config.json, so it outlives the restart and a system slot change.
 */
export const UPDATE_REBOOT_FILE = "update-reboot.pending";
/** A box still running this long after the note did not restart. */
export const UPDATE_REBOOT_WINDOW_MS = 5 * 60_000;

let lapse: ReturnType<typeof setTimeout> | undefined;

function armLapse(): void {
	clearTimeout(lapse);
	lapse = setTimeout(dropUpdateReboot, UPDATE_REBOOT_WINDOW_MS);
	lapse.unref();
}

/**
 * Note that this restart finishes an update, so Start at boot stays off after it.
 * A note that cannot be saved never holds the restart back: on a failing disk the
 * restart may be the only way out.
 */
export function noteUpdateReboot(): void {
	try {
		writeFileAtomicSync(UPDATE_REBOOT_FILE, readSystemBootId() ?? "");
		armLapse();
	} catch (error) {
		logger.warn("update reboot not noted; Start at boot may go live", {
			error,
		});
	}
}

export function dropUpdateReboot(): void {
	clearTimeout(lapse);
	try {
		fs.rmSync(UPDATE_REBOOT_FILE, { force: true });
	} catch (error) {
		logger.warn("update reboot note not removed", { error });
	}
}

/** Take the note back only when the restart certainly never began. */
export function noteRebootFailed(error: unknown): void {
	if (isPositiveDisruptiveFailure(error)) dropUpdateReboot();
}

/** Whether an update's restart led to this boot; answers true only once. */
export function takeUpdateReboot(): boolean {
	if (!fs.existsSync(UPDATE_REBOOT_FILE)) return false;
	const askedIn = fs.readFileSync(UPDATE_REBOOT_FILE, "utf8");
	if (askedIn === (readSystemBootId() ?? "")) {
		// Only this service restarted; the box may still be on its way down.
		armLapse();
		return false;
	}
	dropUpdateReboot();
	return true;
}
