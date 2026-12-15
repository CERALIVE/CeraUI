import {
	getOperationPhase,
	getOperationReason,
	getOperationTarget,
	wifiAdmissionFor,
} from "$lib/rpc/async-operation.svelte";
import { pendingWifiModeAttempt } from "$lib/rpc/wifi-mode-attempt";
import { wifiModeFrom, wifiModeTarget } from "./wifi-adapter-mode-view";
import { wifiModeOpKey } from "./wifi-station-lock";

// Broadcasts own the radio key. Only the RPC and its deadline own admission.
export function wifiModeAdmissionKey(device: string, token?: string): string {
	return wifiAdmissionFor(wifiModeOpKey(device, token));
}

export function wifiModeOperation(device: string, token?: string) {
	const local = wifiModeAdmissionKey(device, token);
	const radio = wifiModeOpKey(device, token);
	const admission = getOperationPhase(local);
	const observed = getOperationPhase(radio);
	const call = pendingWifiModeAttempt(radio);
	const target = call ?? getOperationTarget(radio);
	const privateFailure = admission === "failed" || admission === "timed_out";
	return {
		phase:
			call || (privateFailure && observed !== "pending") ? admission : observed,
		target: wifiModeTarget(target),
		from: wifiModeFrom(target),
		failurePhase: privateFailure ? admission : undefined,
		failureReason: getOperationReason(privateFailure ? local : radio),
	};
}
