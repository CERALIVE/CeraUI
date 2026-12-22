/**
 * Why no package install may start right now.
 * - `check_unavailable`: startup has not read the saved update state yet, so
 *   nobody knows whether the spare slot is waiting for its copy. RPC is already
 *   open by then.
 * - `repair_pending`: it is waiting, or being copied. Installing would change
 *   the only system the device can boot.
 *
 * The orchestrator owns both answers and already imports the package launcher,
 * so it hands them over here instead of being imported back.
 */
export type PackageInstallHold = "check_unavailable" | "repair_pending";

let savedStateRead = false;
let readRepairHeld: () => boolean = () => false;

export function setSavedUpdateStateRead(read: boolean): void {
	savedStateRead = read;
}

export function setSpareRepairSource(read: () => boolean): void {
	readRepairHeld = read;
}

export function packageInstallHold(): PackageInstallHold | null {
	if (!savedStateRead) return "check_unavailable";
	return readRepairHeld() ? "repair_pending" : null;
}
