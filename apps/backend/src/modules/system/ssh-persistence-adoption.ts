import {
	closeSync,
	constants,
	fsyncSync,
	lstatSync,
	openSync,
	unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomicSync } from "../../helpers/config-loader.ts";
import { logger } from "../../helpers/logger.ts";
import { getConfigFilePath } from "../config.ts";

function fencePath(): string {
	return join(dirname(getConfigFilePath()), "ssh-persistence.pending");
}

export function canAdoptSshBootState(): boolean {
	return lstatSync(fencePath(), { throwIfNoEntry: false }) === undefined;
}

/** Arm before mutating the slot; config damage recovery must not erase this evidence. */
export function armSshBootAdoptionFence(): string | undefined {
	const path = fencePath();
	const existing = lstatSync(path, { throwIfNoEntry: false });
	writeFileAtomicSync(path, "SSH boot state may not reflect a saved choice.\n");
	const parent = openSync(
		dirname(path),
		constants.O_RDONLY | constants.O_DIRECTORY,
	);
	try {
		fsyncSync(parent);
	} finally {
		closeSync(parent);
	}
	// An older fence may describe a rejected request on a different slot.
	return existing === undefined ? path : undefined;
}

export function clearSshBootAdoptionFence(ownedPath: string | undefined): void {
	if (ownedPath === undefined) return;
	try {
		unlinkSync(ownedPath);
	} catch (err) {
		// Leaving a fence only inhibits adoption; it cannot undo a successful save.
		logger.warn("Could not clear SSH boot adoption fence", { err });
	}
}
