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
	readonly soleUpdatedEngine?: boolean;
}): Promise<IdleEvaluation> {
	let lastStreamEndedAt: number | null;
	try {
		lastStreamEndedAt = await loadIdleState();
	} catch (error) {
		if (!(error instanceof IdleStateReadError)) throw error;
		return { idle: false, since: null, blockers: [error.reason] };
	}
	const memory = getIdleMemory();
	const engine = input.staleService === "cerastream.service";
	// The updater restarts CeraUI itself. Keep real stream ends and clock faults.
	const bootFloor =
		engine && input.soleUpdatedEngine && memory.bootAt <= input.now
			? 0
			: memory.bootAt;
	return evaluateIdle({
		now: input.now,
		idleMinutes: 30,
		schedule: input.schedule,
		lastActivity: {
			// Unknown liveness is current activity: only confirmed idle ages it.
			stream: !isStreamConfirmedIdle()
				? input.now
				: Math.max(lastStreamEndedAt ?? 0, bootFloor),
			preview: getActivePreviewProxyCount() > 0 ? input.now : memory.preview,
			remote: hasActiveRemoteSession(input.now)
				? input.now
				: getLastRemoteCommandAt(),
			// A focused tab sends passive heartbeats while Go Live waits for
			// the updated engine. Stream and preview activity still block it.
			ui: engine ? null : memory.ui,
			startLease:
				currentLifecycleHolder() === "streaming"
					? input.now
					: memory.startLease,
		},
	});
}
