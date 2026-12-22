/**
 * Whether the spare slot is waiting for its copy, or being copied right now.
 * Installing then would change the only system the device can boot. The
 * orchestrator owns the answer and already imports the package launcher, so it
 * hands its read over here instead of being imported back.
 */
let readHold: () => boolean = () => false;

export function setMirrorRepairHoldSource(read: () => boolean): void {
	readHold = read;
}

export function isMirrorRepairHeld(): boolean {
	return readHold();
}
