import type { UpdateSettings } from "@ceraui/rpc/schemas";
import {
	getLastRemoteCommandAt,
	hasActiveRemoteSession,
} from "../remote-control/command-router.ts";
import { currentLifecycleHolder } from "../streaming/lifecycle-admission.ts";
import { getActivePreviewProxyCount } from "../ui/preview-proxy.ts";
import { evaluateIdle, type IdleEvaluation } from "./idle-detector.ts";
import {
	getIdleMemory,
	IdleStateReadError,
	loadIdleState,
} from "./idle-state.ts";
import { isStreamConfirmedIdle } from "./stream-liveness-source.ts";

export { noteUiHeartbeat, setIdleStateFilePathForTest } from "./idle-state.ts";

export async function getIdleStatus(input: {
	readonly now: number;
	readonly schedule: UpdateSettings["schedule"];
	readonly staleService?: string;
}): Promise<IdleEvaluation> {
	let lastStreamEndedAt: number | null;
	try {
		lastStreamEndedAt = await loadIdleState();
	} catch (error) {
		if (!(error instanceof IdleStateReadError)) throw error;
		return { idle: false, since: null, blockers: [error.reason] };
	}
	const memory = getIdleMemory();
	// Start and Reboot are refused until these restarts are done, so a long wait
	// for quiet, for the page to close or for the window only blocks the user.
	const restartingServices = input.staleService !== undefined;
	return evaluateIdle({
		now: input.now,
		idleMinutes: restartingServices ? 1 : 30,
		schedule: restartingServices
			? { ...input.schedule, mode: "any-idle" }
			: input.schedule,
		lastActivity: {
			// Unknown liveness is current activity: only confirmed idle ages it.
			stream: !isStreamConfirmedIdle()
				? input.now
				: Math.max(lastStreamEndedAt ?? 0, memory.bootAt),
			preview: getActivePreviewProxyCount() > 0 ? input.now : memory.preview,
			remote: hasActiveRemoteSession(input.now)
				? input.now
				: getLastRemoteCommandAt(),
			ui: restartingServices ? null : memory.ui,
			startLease:
				currentLifecycleHolder() === "streaming"
					? input.now
					: memory.startLease,
		},
	});
}
