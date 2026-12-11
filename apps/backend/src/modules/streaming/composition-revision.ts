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

export function compositionRevision(config: Snapshot): string {
	if (config.composition !== saved) noteCompositionWrite(config);
	return `${layoutRevision}/${revision}`;
}

export function noteCompositionWrite(config: Snapshot, next?: string): void {
	const composition = config.composition;
	if (
		saved?.layout !== composition?.layout ||
		saved?.secondary_input_id !== composition?.secondary_input_id ||
		!Bun.deepEquals(saved?.rect, composition?.rect)
	) {
		layoutRevision = crypto.randomUUID();
		layoutPredecessor = next;
	}
	saved = composition;
	revision = crypto.randomUUID();
	predecessor = next;
}

export function acceptsCompositionWrite(
	config: Snapshot,
	input: StreamingSetConfigInput,
): boolean {
	const write: Write | undefined = input.composition_write;
	const current = compositionRevision(config);
	if (write === undefined || write.expected === current) return true;
	const patch = input.composition_patch;
	const geometryOnly =
		input.composition === undefined &&
		(input.composition_rect !== undefined || patch?.layout !== undefined) &&
		patch?.alpha === undefined &&
		patch?.secondary_input_id === undefined;
	return (
		(geometryOnly && write.expected.split("/")[0] === layoutRevision) ||
		(write.after !== undefined &&
			write.after === (geometryOnly ? layoutPredecessor : predecessor))
	);
}
