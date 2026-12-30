import type { StatusResponse } from "@ceraui/rpc/schemas";
import { SvelteMap } from "svelte/reactivity";
import {
	admitStatusFrame,
	getLinkEpoch,
	type Receipt,
	statusFrameIsCurrent,
} from "./session-epoch.svelte";

// Settlement reads is_streaming and stream_lifecycle as ONE unit. New fields
// must acquire an explicit unrelated classification, never silently escape it.
const unrelatedFields: ReadonlySet<string> = new Set([
	"available_updates",
	"updating",
	"update_state",
	"update_orchestrator",
	"ssh",
	"wifi",
	"modems",
	"asrcs",
	"audio_sources",
	"audio_mix_excluded",
	"resolved_asrc",
	"resolved_asrc_reason",
	"resolved_asrc_candidates",
	"pending_audio_follow_asrc",
	"set_password",
	"remote",
	"linkTelemetry",
	"link_telemetry_waiting",
	"bond_mapping",
	"buffering",
	"active_encode",
	"program_session",
	"layout_swap_input",
	"engine_bitrate",
	"preview_encoder_realized",
	"network_ingest",
	"cellular_initializing",
	"unclaimed_adapters",
	"usb_devices",
	"usb_events",
] satisfies readonly (keyof StatusResponse)[]);

function isStreamFact(field: string): boolean {
	return !unrelatedFields.has(field);
}

interface FieldDelivery {
	readonly link: number;
	at: number;
	pushedAt: number;
	dispatchedAt: number;
}

/** The window event that announces a delivered `updating` or `update_state`. */
const PROGRESS_DELIVERED = "ceralive:progress-delivered";

// Page-clock ordering survives resetState; a new link ignores old-link marks.
const deliveries = new SvelteMap<string, FieldDelivery>();

export function statusFieldIsCurrent(field: keyof StatusResponse): boolean {
	return deliveries.get(field)?.link === getLinkEpoch();
}

/** Select admissible fields independently; stream facts share one horizon. */
export function selectStatusFields(
	status: StatusResponse,
	receipt: Receipt,
	wasStreaming: boolean,
): StatusResponse | undefined {
	if (
		receipt.link !== getLinkEpoch() ||
		(receipt.dispatch !== undefined && receipt.dispatch.link !== receipt.link)
	)
		return undefined;
	const streamCurrent = statusFrameIsCurrent(receipt);
	// Implicit stop retractions obey the same per-field ordering as supplied data.
	const incoming =
		streamCurrent && wasStreaming && status.is_streaming === false
			? {
					...status,
					linkTelemetry: null,
					link_telemetry_waiting: false,
					active_encode: null,
					program_session: null,
					layout_swap_input: null,
					engine_bitrate: null,
					preview_encoder_realized: null,
					bond_mapping: null,
				}
			: status;
	const fields = Object.entries(incoming).filter(([field]) => {
		if (isStreamFact(field)) return streamCurrent;
		const previous = deliveries.get(field);
		return (
			previous === undefined ||
			previous.link !== receipt.link ||
			(receipt.at >= previous.at &&
				(receipt.dispatch === undefined ||
					(receipt.dispatch.at >= previous.pushedAt &&
						receipt.dispatch.at >= previous.dispatchedAt)))
		);
	});
	if (fields.some(([field]) => isStreamFact(field))) admitStatusFrame(receipt);
	for (const [field] of fields) {
		// Every delivery of update progress, an unchanged one included: the
		// store keeps an equal value's identity, so only this says it is fresh.
		if (field === "updating" || field === "update_state")
			globalThis.dispatchEvent?.(
				new CustomEvent(PROGRESS_DELIVERED, { detail: field }),
			);
		const previous = deliveries.get(field);
		// Readers observe the link transition, not every tick of its ordering clock.
		const current =
			previous?.link === receipt.link
				? previous
				: { link: receipt.link, at: 0, pushedAt: 0, dispatchedAt: 0 };
		current.at = receipt.at;
		if (receipt.dispatch === undefined) current.pushedAt = receipt.at;
		else current.dispatchedAt = receipt.dispatch.at;
		if (current !== previous) deliveries.set(field, current);
	}
	return Object.fromEntries(fields);
}
