import type {
	CompositionConfig,
	StreamingSetConfigInput,
} from "@ceraui/rpc/schemas";

type Snapshot = { readonly composition?: CompositionConfig | undefined };
type Write = NonNullable<StreamingSetConfigInput["composition_write"]>;

let saved: CompositionConfig | undefined;
let revision: string = crypto.randomUUID();
let predecessor: string | undefined;

export const STALE_COMPOSITION = {
	success: false,
	applied: {},
	error: "composition_stale",
} as const;

export function compositionRevision(config: Snapshot): string {
	if (config.composition !== saved) noteCompositionWrite(config);
	return revision;
}

export function noteCompositionWrite(config: Snapshot, next?: string): void {
	saved = config.composition;
	revision = crypto.randomUUID();
	predecessor = next;
}

export function acceptsCompositionWrite(
	config: Snapshot,
	write?: Write,
): boolean {
	const current = compositionRevision(config);
	return (
		write === undefined ||
		write.expected === current ||
		(write.after !== undefined && write.after === predecessor)
	);
}
