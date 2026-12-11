import type {
	CompositionConfig,
	StreamingSetConfigInput,
} from "@ceraui/rpc/schemas";

type Snapshot = { readonly composition?: CompositionConfig | undefined };
type Write = NonNullable<StreamingSetConfigInput["composition_write"]>;

let saved: CompositionConfig | undefined;
let layoutRevision: string = crypto.randomUUID();
let revision: string = crypto.randomUUID();
let predecessor: string | undefined;
let layoutPredecessor: string | undefined;

export const STALE_COMPOSITION = {
	success: false,
	applied: {},
	error: "composition_stale",
} as const;

/** Which successors a saved write may authorize: `next` any, `layoutNext` only geometry. */
export type CompositionGrant = {
	readonly next?: string | undefined;
	readonly layoutNext?: string | undefined;
};

export function compositionRevision(config: Snapshot): string {
	if (config.composition !== saved) noteCompositionWrite(config);
	return `${layoutRevision}/${revision}`;
}

export function noteCompositionWrite(
	config: Snapshot,
	{ next, layoutNext }: CompositionGrant = {},
): void {
	const composition = config.composition;
	if (
		saved?.layout !== composition?.layout ||
		saved?.secondary_input_id !== composition?.secondary_input_id ||
		!Bun.deepEquals(saved?.rect, composition?.rect)
	) {
		layoutRevision = crypto.randomUUID();
		layoutPredecessor = layoutNext;
	}
	saved = composition;
	revision = crypto.randomUUID();
	predecessor = next;
}

/**
 * What this write may authorize once saved, or `undefined` when it is stale.
 * A write that continues the full revision vouches for any successor. A
 * geometry-only write that continues only the geometry revision still saves
 * onto a newer opacity, but vouches only for geometry: another write changed
 * the composition after its sender's view, so a successor that needed that
 * view is stale.
 */
export function compositionWriteGrant(
	config: Snapshot,
	input: StreamingSetConfigInput,
): CompositionGrant | undefined {
	const write: Write | undefined = input.composition_write;
	const current = compositionRevision(config);
	if (write === undefined) return {};
	const { expected, after, next } = write;
	if (expected === current || (after !== undefined && after === predecessor))
		return { next, layoutNext: next };
	const patch = input.composition_patch;
	const geometryOnly =
		input.composition === undefined &&
		(input.composition_rect !== undefined || patch?.layout !== undefined) &&
		patch?.alpha === undefined &&
		patch?.secondary_input_id === undefined;
	return geometryOnly &&
		(expected.split("/")[0] === layoutRevision ||
			(after !== undefined && after === layoutPredecessor))
		? { layoutNext: next }
		: undefined;
}
