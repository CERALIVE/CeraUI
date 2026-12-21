import type { BoundStream } from "./authority-stop.ts";
import type { LaunchProof } from "./stream-launch-proof.ts";

/** A legacy observation can have an attempt UUID without a targeted Stop. */
export type SenderSession = {
	readonly instance: string | undefined;
	readonly id: string | undefined;
};

export function sameSession(a: SenderSession, b: SenderSession): boolean {
	return a.instance === b.instance && a.id === b.id;
}

export function matchesSenderLaunch(
	proof: LaunchProof,
	observed: SenderSession,
	target: BoundStream | undefined,
): boolean {
	if (target?.superseded || (target && !sameSession(target, observed)))
		return false;
	const record = proof.evidence;
	if (!record) return true;
	const { stream, engine } = record;
	if (stream && (!target || !sameSession(stream, target))) return false;
	// In-process launch adapters can bind a target without a wire journal.
	if (!engine) return !!stream && !!target;
	if (
		engine.stage !== "answered" ||
		(engine.instance ?? undefined) !== observed.instance
	)
		return false;
	if (engine.mode === "legacy") return !target && observed.id === undefined;
	return engine.attempt === observed.id;
}
