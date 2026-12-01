import { uplinkFlowsResetEventSchema } from "@ceraui/rpc/schemas";
import { logger } from "../../../helpers/logger.ts";
import { run } from "../../../helpers/run.ts";
import { isRealDevice } from "../../system/device-detection.ts";
import { broadcastMsg } from "../../ui/websocket-server.ts";
import { onNetworkInterfacesChange } from "../network-interfaces.ts";
import { onUsbNetScanCommitted } from "../router-cellular-scan.ts";
import { onUplinkHealthChange } from "../uplink-health/state.ts";
import {
	applyNftablesRules,
	deactivateUplinkSharing,
	flushConntrack,
	setIpForwarding,
} from "../uplink-sharing.ts";
import { UplinkSteeringApplier } from "./applier.ts";
import { UplinkSteeringCoordinator } from "./coordinator.ts";
import {
	discoverOwnedUplinkRoutes,
	ensureUplinkRoute,
	removeUplinkRoute,
	rollbackUplinkRoute,
} from "./route-manager.ts";
import {
	isDesiredSteeringStateCurrent,
	readDesiredSteeringState,
} from "./state-builder.ts";
import {
	publishUplinkSteeringAvailability,
	UPLINK_FLOWS_RESET_EVENT,
} from "./status.ts";

const applier = new UplinkSteeringApplier({
	discoverRoutes: discoverOwnedUplinkRoutes,
	ensureRoute: (route, current) => ensureUplinkRoute(route, { run, current }),
	rollbackRoute: (receipt, current) =>
		rollbackUplinkRoute(receipt, { run, current }),
	removeRoute: (route, current) => removeUplinkRoute(route, { run, current }),
	applyRuleset: (ruleset, mode, current, restore) =>
		applyNftablesRules(ruleset, undefined, mode, { current, restore }),
	deactivateSharing: deactivateUplinkSharing,
	flushConntrack,
	setIpForwarding,
	publishFlowsReset: (event) =>
		broadcastMsg(
			UPLINK_FLOWS_RESET_EVENT,
			uplinkFlowsResetEventSchema.parse(event),
		),
});

const coordinator = new UplinkSteeringCoordinator({
	readDesiredState: (context) => readDesiredSteeringState(undefined, context),
	apply: (previous, next) => applier.apply(previous, next),
	retryCleanup: () => applier.retryPendingCleanup(),
	retryWithdrawal: () => applier.retryPendingWithdrawal(),
	publishAvailability: publishUplinkSteeringAvailability,
	isCurrent: isDesiredSteeringStateCurrent,
});

let unsubscribeNetif: (() => void) | undefined;
let unsubscribeHealth: (() => void) | undefined;
let unsubscribeScan: (() => void) | undefined;

export async function initUplinkSteering(): Promise<void> {
	if (unsubscribeNetif !== undefined || !(await isRealDevice())) return;
	const reconcile = () => {
		void coordinator.requestReconcile().catch((error: unknown) => {
			logger.warn("uplink steering reconcile failed", { err: error });
		});
	};
	unsubscribeNetif = onNetworkInterfacesChange(reconcile);
	unsubscribeHealth = onUplinkHealthChange(reconcile);
	unsubscribeScan = onUsbNetScanCommitted(reconcile);
	await coordinator.requestReconcile();
}

export function requestUplinkSteeringReconcile(): Promise<void> {
	return coordinator.requestReconcile();
}

export function stopUplinkSteeringForTest(): void {
	unsubscribeNetif?.();
	unsubscribeHealth?.();
	unsubscribeScan?.();
	coordinator.stop();
	unsubscribeNetif = undefined;
	unsubscribeHealth = undefined;
	unsubscribeScan = undefined;
}
