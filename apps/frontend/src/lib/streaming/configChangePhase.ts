import {
	type ConfigChangePhase,
	type ConfigChangeState,
	isTerminalConfigChangePhase,
} from "@ceraui/rpc/schemas";

export type ConfigChangeView =
	| { attemptId: string; phase: ConfigChangePhase; reason?: string }
	| undefined;

/**
 * Fold one `config-change` push onto the rendered view, fencing stale attempts.
 *
 * An engine verdict may be the first event a mid-transaction tab sees.
 * A display retirement, unlike a verdict, only affects a matching pending view.
 */
export function reduceConfigChange(
	current: ConfigChangeView,
	incoming: ConfigChangeState,
): ConfigChangeView {
	if (incoming.phase === "retired")
		return current?.phase === "applying" &&
			current.attemptId === incoming.attemptId
			? undefined
			: current;

	const next: ConfigChangeView = {
		attemptId: incoming.attemptId,
		phase: incoming.phase,
		...(incoming.reason === undefined ? {} : { reason: incoming.reason }),
	};

	// A fresh `applying` always supersedes — it IS a newer attempt by definition.
	if (!isTerminalConfigChangePhase(incoming.phase)) return next;

	if (current !== undefined && current.attemptId !== incoming.attemptId)
		return current;
	return next;
}

export function isConfigChangeInFlight(view: ConfigChangeView): boolean {
	return view?.phase === "applying";
}
