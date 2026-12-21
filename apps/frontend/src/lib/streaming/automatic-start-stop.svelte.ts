import { clearOperation } from "$lib/rpc/async-operation.svelte";

export const AUTOMATIC_START_STOP = "automatic-start-stop";

// Local button identity only. The device reports an aggregate wait, not an ID.
let epoch = $state(0);

export function automaticWaitEpoch(): number {
	return epoch;
}

// A clear and another wait can arrive between renders or while Live is away.
export function endAutomaticWait(): void {
	epoch += 1;
	clearOperation(AUTOMATIC_START_STOP);
}
