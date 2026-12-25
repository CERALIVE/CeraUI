/**
 * Effective-source derivation — SINGLE SOURCE OF TRUTH for the "which source is
 * actually selected right now" question, shared by every Live surface (C1).
 *
 * Two surfaces disagreed on this before: `StreamSetupChain.svelte` folded an
 * implicit sole-camera into its Start payload, while `SourceSection.svelte` had
 * no notion of it at all. Extracting the predicate here means the two can NEVER
 * diverge — both consume `deriveEffectiveSource` and `hasEffectiveSource`.
 *
 * The rule (carried over VERBATIM from StreamSetupChain's readiness wiring):
 *   • effective = the explicit `config.source`, else the implicit sole camera.
 *   • sole camera = ONLY when `config.source` is unset AND there is EXACTLY one
 *     capture-origin source. No config is written for it — it is a derived id the
 *     readiness + Start use; the row never renders once `config.source` is set.
 *
 * Pure + rune-free (no `$state`, no RPC, no Svelte): fully unit-testable without
 * mounting a component.
 */
import type {
	CaptureStreamSource,
	ConfigMessage,
	SourcesMessage,
	StreamSource,
} from "@ceraui/rpc/schemas";

/**
 * Whether two known identities are of two cameras. A `/dev/video` number can go from one
 * camera to another, so for a saved camera the number alone does not tell.
 */
export function isAnotherCamera(
	stableId: string | undefined,
	saved: string | undefined,
): boolean {
	return stableId !== undefined && saved !== undefined && stableId !== saved;
}

/**
 * Whether the operator picked another source, by the choice saved `before` and `now`. Once
 * its identity is known, the number of a camera says nothing: it gets a new one when it is
 * plugged in again. An identity that comes later, or gets its USB port added (`@port`), is
 * no pick. One that is gone is: only a pick clears it, which can arrive after the number.
 */
export function isNewPick(
	before: Pick<ConfigMessage, "source" | "source_stable_id">,
	now: Pick<ConfigMessage, "source" | "source_stable_id">,
): boolean {
	const [was, is] = [before.source_stable_id, now.source_stable_id];
	if (was === undefined) return before.source !== now.source;
	return is !== was && !is?.startsWith(`${was}@`);
}

/**
 * Whether a row is the source the operator chose. Not a camera that has the number of the
 * chosen one while that is away: the device refuses to start it until it is picked.
 */
export function isChosenSource(
	source: StreamSource,
	config: ConfigMessage | undefined,
): boolean {
	return (
		source.id === config?.source &&
		!(
			source.origin === "capture" &&
			isAnotherCamera(source.stableId, config.source_stable_id)
		)
	);
}

export function findChosenSource(
	config: ConfigMessage | undefined,
	sources: readonly StreamSource[] | undefined,
): StreamSource | undefined {
	return sources?.find((source) => isChosenSource(source, config));
}

/** The resolved effective-source view. All fields absent-safe. */
export interface EffectiveSource {
	/** Every capture-origin source, in broadcast order. */
	readonly captureSources: readonly CaptureStreamSource[];
	/**
	 * The implicit sole camera — set ONLY when `config.source` is unset AND there
	 * is exactly one capture-origin source. `undefined` otherwise.
	 */
	readonly soleCamera: CaptureStreamSource | undefined;
	/** The explicit `config.source`, else the implicit sole camera's id. */
	readonly effectiveSourceId: string | undefined;
}

/**
 * Derive the effective source from a config + sources snapshot. Mirrors
 * `StreamSetupChain.svelte`'s `captureSources` / `soleCamera` / `effectiveSourceId`
 * derivation exactly — the ONE place that logic lives.
 */
export function deriveEffectiveSource(
	config: ConfigMessage | undefined,
	sources: SourcesMessage | undefined,
): EffectiveSource {
	const captureSources = (sources?.sources.filter(
		(source) => source.origin === "capture",
	) ?? []) as CaptureStreamSource[];

	const soleCamera =
		!config?.source && captureSources.length === 1
			? captureSources[0]
			: undefined;

	const effectiveSourceId = config?.source ?? soleCamera?.id;

	return { captureSources, soleCamera, effectiveSourceId };
}

/**
 * FAIL-OPEN visibility gate for surfaces that should only render once an
 * effective source exists.
 *
 * Returns `true` (render) when EITHER:
 *   • `sources` is `undefined` — a standalone / federation mount where the source
 *     list is genuinely unknown; the gate must never hide in that case, or the
 *     dialog would render blank outside the cockpit.
 *   • an effective source exists (`config.source` set, OR the implicit sole
 *     camera resolves).
 *
 * Returns `false` (hide) ONLY when sources are KNOWN and no source is selected
 * or implied — the empty-of-selection idle state.
 */
export function hasEffectiveSource(
	config: ConfigMessage | undefined,
	sources: SourcesMessage | undefined,
): boolean {
	if (sources === undefined) return true;
	return deriveEffectiveSource(config, sources).effectiveSourceId !== undefined;
}

/**
 * Project selection, the resolved row and Start config together so the
 * readiness source gate cannot disagree with payload assembly.
 *
 * Resolving ⇒ `source` + `pipeline` come from THAT row (a stale pipeline can never
 * reach the payload). Not resolving ⇒ `pipeline` is DROPPED, so the start refuses
 * for exactly the reason readiness blocks, and a recognized-but-unrelated
 * persisted pipeline cannot smuggle a start past an unofferable source.
 *
 * An absent `sources` snapshot is fail-open: a federation / standalone mount does
 * not know the source list, and reconciling against nothing would refuse every
 * start there.
 */
export function reconcileStartSource(
	config: ConfigMessage | undefined,
	sources: SourcesMessage | undefined,
): {
	effective: EffectiveSource;
	entry: StreamSource | undefined;
	config: ConfigMessage | undefined;
} {
	const effective = deriveEffectiveSource(config, sources);
	const entry =
		effective.soleCamera ?? findChosenSource(config, sources?.sources);
	if (config === undefined || sources === undefined)
		return { effective, entry, config };
	if (entry === undefined) {
		const { pipeline: _unresolvable, ...rest } = config;
		return { effective, entry, config: rest };
	}

	return {
		effective,
		entry,
		config: { ...config, source: entry.id, pipeline: entry.pipelineId },
	};
}
