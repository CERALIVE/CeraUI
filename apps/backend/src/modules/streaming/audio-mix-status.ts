import type { AudioSource, StatusResponse } from "@ceraui/rpc/schemas";
import { getMockState, shouldUseMocks } from "../../mocks/mock-service.ts";
import { publicMixInputs } from "./audio-inputs.ts";
import { cerastreamBackend } from "./cerastream-backend.ts";
import { getStreamLifecycleState } from "./stream-lifecycle-status.ts";
import { getIsStreaming } from "./streaming.ts";
import { getStreamingBackend } from "./streaming-engine.ts";

export function getAudioMixInputs() {
	if (!shouldUseMocks()) return cerastreamBackend.getAudioMixInputs();
	const { engineStart, engineAudioSources } = getMockState();
	if (!getIsStreaming()) return undefined;
	return publicMixInputs(engineStart?.audio?.inputs, engineAudioSources);
}

export function getAudioMixActive(): boolean {
	return getIsStreaming() && getAudioMixInputs() !== undefined;
}

// Pushes bypass schema parsing. Leave PCM selectors and diagnostic strings
// on the inventory path, never on the launch snapshot.
function displaySource(row: AudioSource | undefined): AudioSource | null {
	if (!row) return null;
	const { id, kind, label, labelKey, product_name, transport, stable_id } = row;
	return {
		id,
		kind,
		...(label !== undefined && { label }),
		...(labelKey !== undefined && { labelKey }),
		...(product_name !== undefined && { product_name }),
		...(transport !== undefined && { transport }),
		...(stable_id !== undefined && { stable_id }),
	};
}

/** Only the confirmed adapter owns the route. A picker ID can be reused. */
export function getActiveAudio(): Exclude<
	StatusResponse["active_audio"],
	undefined
> {
	const state = getStreamLifecycleState();
	if (!getIsStreaming() || (state !== "streaming" && state !== "reconfiguring"))
		return null;
	const mock = shouldUseMocks() ? getMockState() : undefined;
	const sources = mock
		? mock.engineStart && mock.engineAudioSources
		: getStreamingBackend().getLaunchedAudioSources();
	if (!sources) return null;
	const inputs = getAudioMixInputs()?.map(
		({ id, tracks, gain_db = 0, mute = false, delay_ms = 0 }) => ({
			id,
			tracks: [...tracks],
			gain_db,
			mute,
			delay_ms,
			source: displaySource(sources.byId.get(id)),
		}),
	);
	const { embeddedPrimaryId } = sources;
	return {
		source: displaySource(sources.primary),
		...(embeddedPrimaryId &&
			inputs?.some(({ id }) => id === embeddedPrimaryId) && {
				embedded_primary_id: embeddedPrimaryId,
			}),
		inputs: inputs ?? null,
	};
}

/**
 * Was the running stream started without audio by choice, whatever is saved now?
 * Unknown when the adopted stream supplies neither a matching launch record nor its audio mode.
 */
export function getAudioOffActive(): boolean | undefined {
	if (!getIsStreaming()) return false;
	if (shouldUseMocks())
		return getMockState().engineStart?.audio?.mode === "none";
	return cerastreamBackend.getAudioOffActive();
}

export function audioMixSourceId(inputId: string): string {
	return (
		getAudioMixInputs()?.find((input) => input.input_id === inputId)?.id ??
		inputId
	);
}
