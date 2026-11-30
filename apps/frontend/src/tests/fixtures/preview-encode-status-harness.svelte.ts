/**
 * Reactive status harness for PreviewEncodeFallbackNote.test.ts: a plain mock of
 * `getStatus()` cannot re-render a mounted component, so the realized preview
 * encoder and the capabilities live in `$state` here and the mocked getters
 * read them.
 */
import type {
	CapabilitiesMessage,
	PreviewEncoderRealized,
} from "@ceraui/rpc/schemas";

let realized = $state<PreviewEncoderRealized | null | undefined>(undefined);
let capabilities = $state<CapabilitiesMessage | undefined>(undefined);

export function setHarnessCapabilities(
	next: CapabilitiesMessage | undefined,
): void {
	capabilities = next;
}

export function getHarnessCapabilities(): CapabilitiesMessage | undefined {
	return capabilities;
}

export function setHarnessRealized(
	next: PreviewEncoderRealized | null | undefined,
): void {
	realized = next;
}

export function getHarnessStatus(): {
	preview_encoder_realized?: PreviewEncoderRealized | null;
} {
	return { preview_encoder_realized: realized };
}
