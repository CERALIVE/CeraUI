import {
	type StreamingConfigInput,
	savedCompositionSchema,
	streamingConfigInputSchema,
} from "@ceraui/rpc/schemas";

// The saved layout names its second camera; what a page may send does not.
const persistedStartConfigSchema = streamingConfigInputSchema.extend({
	composition: savedCompositionSchema.nullable().optional(),
});

function definedFields(input: StreamingConfigInput): StreamingConfigInput {
	return Object.fromEntries(
		Object.entries(input).filter(([, value]) => value !== undefined),
	) as StreamingConfigInput;
}

const DESTINATION = [
	"srtla_addr",
	"srtla_port",
	"srt_streamid",
	"relay_server",
	"relay_account",
] as const;

type Destination = Partial<
	Readonly<Record<(typeof DESTINATION)[number], unknown>>
>;

/** Whether two configs save the same place to stream to. */
export function sameDestination(a: Destination, b: Destination): boolean {
	return DESTINATION.every(
		(field) => (a[field] || undefined) === (b[field] || undefined),
	);
}

/** The platform slot a Start on this config would use. Slots are SRTLA only. */
export function managedSlot(config: {
	readonly selected_ingest_endpoint?: string | undefined;
	readonly relay_protocol?: string | undefined;
}): string | undefined {
	if (config.relay_protocol && config.relay_protocol !== "srtla") return;
	return config.selected_ingest_endpoint || undefined;
}

export function mergePersistedStartConfig(
	persistedConfig: unknown,
	requestedConfig: unknown,
): StreamingConfigInput {
	const persisted = persistedStartConfigSchema.parse(persistedConfig);
	const requested = definedFields(
		streamingConfigInputSchema.parse(requestedConfig),
	);
	const effective: StreamingConfigInput = { ...persisted, ...requested };
	// A source brings its own capture input: one that has none clears the saved.
	if (requested.source !== undefined)
		effective.selected_video_input = requested.selected_video_input;

	const requestsManualEndpoint =
		requested.srtla_addr !== undefined || requested.srtla_port !== undefined;
	if (requested.relay_server !== undefined) {
		effective.srtla_addr = undefined;
		effective.srtla_port = undefined;
	} else if (requestsManualEndpoint) {
		effective.relay_server = undefined;
		effective.relay_account = undefined;
	}

	if (!requestsManualEndpoint && requested.relay_account !== undefined) {
		effective.srt_streamid = undefined;
	} else if (requested.srt_streamid !== undefined) {
		effective.relay_account = undefined;
	}

	// The saved slot brings its own address and stream ID, so it cannot serve a
	// Start that names another one.
	if (
		requested.selected_ingest_endpoint === undefined &&
		(!sameDestination(effective, persisted) ||
			(effective.relay_streamid_override || undefined) !==
				(persisted.relay_streamid_override || undefined))
	)
		effective.selected_ingest_endpoint = undefined;

	return effective;
}
