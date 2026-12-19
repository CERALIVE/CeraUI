import fs from "node:fs";

import { writeFileAtomicSync } from "../../helpers/config-loader.ts";
import { logger } from "../../helpers/logger.ts";

/** Beside config.json: kept across a restart and a system slot change. */
export const UPDATE_REBOOT_FILE = "update-reboot.pending";
/** A box still running this long after the note did not restart. */
const UPDATE_REBOOT_WINDOW_MS = 5 * 60_000;

/** Note that this restart finishes an update, so Start at boot stays off after it. */
export function noteUpdateReboot(): void {
	try {
		writeFileAtomicSync(UPDATE_REBOOT_FILE, "");
	} catch (error) {
		logger.warn("update reboot not noted; Start at boot may go live", {
			error,
		});
		return;
	}
	setTimeout(takeUpdateReboot, UPDATE_REBOOT_WINDOW_MS).unref();
}

/** Whether an update's restart led to this start; answers true only once. */
export function takeUpdateReboot(): boolean {
	const noted = fs.existsSync(UPDATE_REBOOT_FILE);
	if (noted) fs.rmSync(UPDATE_REBOOT_FILE, { force: true });
	return noted;
}
