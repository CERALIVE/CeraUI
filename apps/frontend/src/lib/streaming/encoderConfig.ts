/**
 * Encoder draft → setConfig payload mapper — SINGLE SOURCE OF TRUTH (Task 14).
 *
 * Maps the EncoderDialog draft (owned by LiveView) onto the streaming
 * `setConfig` RPC input, mirroring how the Audio/Server dialogs assemble their
 * own `StreamingConfigInput` before persisting.
 *
 * Field mapping:
 *   draft.source         → pipeline
 *   draft.bitrateOverlay → bitrate_overlay
 *   draft.bitrate        → max_br
 *   draft.codec          → video_codec  (h264/h265, or null to clear it; absent omits it)
 *   draft.balancer       → balancer     (only when the operator flipped the adaptive switch)
 *   draft.passthrough    → video_passthrough (only when the operator flipped the camera-stream switch)
 *   draft.failoverRatePolicy → failover_rate_policy (only when the dialog offered it)
 *   draft.pictureShape   → picture_shape (only when offered and changed; never pipeline-gated)
 *   draft.resolution     → resolution  (CAPABILITY-GATED)
 *   draft.framerate      → framerate   (CAPABILITY-GATED)
 *
 * The dialog puts `codec` and `balancer` on the draft only when the operator
 * changed them, so a save never rewrites a saved value it did not touch. `codec:
 * null` is the return to the engine's automatic format and clears `video_codec`;
 * the FE never guesses the engine default onto the wire. The saved-passthrough
 * notice resets `video_passthrough` with its own save.
 *
 * Resolution/framerate are only forwarded when the selected pipeline advertises
 * the matching override support (`supportsResolutionOverride` /
 * `supportsFramerateOverride`). Sending them for a pipeline that cannot honour
 * the override would push invalid hardware state to the encoder.
 *
 * Pure (no runes, no RPC, no Svelte) so it can be imported by the view and
 * unit-tested without side effects.
 */
import type {
	CapabilitiesMessage,
	ConfigMessage,
	Pipeline,
	StreamingSetConfigInput,
	StreamingSetConfigOutput,
	StreamSource,
} from "@ceraui/rpc/schemas";

import type { EncoderConfig } from "$main/dialogs/EncoderDialog.svelte";

/**
 * Per-field capability verdict for the two pipeline-gated override fields.
 * `true` means the selected pipeline advertises the capability and the FE may
 * let the operator set it; `false` means the field must be marked
 * disabled/invalid and dropped before it reaches the encoder.
 */
export type OverrideGate = {
	resolution: boolean;
	framerate: boolean;
};

type OverrideSupport = Pick<
	Pipeline,
	"supportsResolutionOverride" | "supportsFramerateOverride"
>;

// The scalar registry has one row per device. The saved family can use
// another pipeline, whose override flags come from negotiated capabilities.
export function savedFamilyOverrides(
	config: ConfigMessage | undefined,
	source: StreamSource | undefined,
	caps: CapabilitiesMessage | undefined,
): OverrideSupport | undefined {
	if (source?.origin !== "capture" || !config?.pipeline) return undefined;
	const mode = config.input_mode ?? source.selectedInputMode;
	const family = source.inputModes?.find((row) => row.inputMode === mode);
	if (family?.pipelineId !== config.pipeline) return undefined;
	const cap = caps?.sources.find((row) => row.id === family.pipelineId);
	if (!cap || caps?.engineStarting || caps?.engineUnavailable) return undefined;
	return {
		supportsResolutionOverride: cap.supports_resolution_override,
		supportsFramerateOverride: cap.supports_framerate_override,
	};
}

/** A saved receipt cannot establish that a temporary change went live. */
export function confirmsTemporaryOutput(
	input: StreamingSetConfigInput,
	reply: StreamingSetConfigOutput,
): boolean {
	return (
		reply.success &&
		reply.configChange?.result === "applied" &&
		reply.configChange.confirmation === undefined &&
		reply.applied?.resolution === input.resolution &&
		reply.applied?.framerate === input.framerate
	);
}

/**
 * SINGLE SOURCE OF TRUTH for override capability gating (Task 28).
 *
 * Both the EncoderDialog UI (to disable/mark-invalid the resolution/framerate
 * controls) and {@link buildEncoderSetConfig} (to drop unsupported overrides)
 * derive their verdict from this one predicate, so the visual gate and the
 * payload gate can never drift apart. A missing/unknown pipeline gates both
 * fields off — an unrecognised source supports no overrides.
 */
export function getOverrideGate(
	pipeline: OverrideSupport | undefined,
): OverrideGate {
	return {
		resolution: Boolean(pipeline?.supportsResolutionOverride),
		framerate: Boolean(pipeline?.supportsFramerateOverride),
	};
}

/**
 * Assemble the `setConfig` payload from an encoder draft and the selected
 * pipeline's capability metadata. Undefined draft fields are omitted so the
 * backend only persists what the operator actually set.
 */
export function buildEncoderSetConfig(
	draft: EncoderConfig,
	pipeline: OverrideSupport | undefined,
): StreamingSetConfigInput {
	const input: StreamingSetConfigInput = {};

	if (draft.source !== undefined) input.pipeline = draft.source;
	if (draft.bitrateOverlay !== undefined) {
		input.bitrate_overlay = draft.bitrateOverlay;
	}
	if (draft.bitrate !== undefined) input.max_br = draft.bitrate;
	if (draft.codec !== undefined) input.video_codec = draft.codec;
	if (draft.balancer !== undefined) input.balancer = draft.balancer;
	if (draft.passthrough !== undefined) {
		input.video_passthrough = draft.passthrough;
	}
	// Backup-camera rate policy: present on the draft only when the engine
	// advertised the feature, so forwarding it verbatim is already gated.
	if (draft.failoverRatePolicy !== undefined) {
		input.failover_rate_policy = draft.failoverRatePolicy;
	}
	// The output's shape, not a camera mode: every source takes it, network
	// inputs included, so it is not gated on the pipeline's override support.
	if (draft.pictureShape !== undefined) {
		input.picture_shape = draft.pictureShape;
	}

	// Capability-gated overrides: only forward when the pipeline supports them.
	const gate = getOverrideGate(pipeline);
	if (gate.resolution && draft.resolution !== undefined) {
		input.resolution = draft.resolution;
	}
	if (gate.framerate && draft.framerate !== undefined) {
		input.framerate = draft.framerate;
	}

	// The apply-now directive rides the same payload but is NEVER persisted —
	// it only chooses whether the already-validated save restarts the stream now
	// or waits for the next start. Omitted unless the operator explicitly chose it.
	if (draft.applyNow === true) input.apply_now = true;
	if (draft.temporaryOutputFor !== undefined)
		input.temporary_output_for = draft.temporaryOutputFor;

	return input;
}

/**
 * A live picture-shape change is judged by the device before anything moves, so
 * a bitrate edited in the same save waits for that verdict instead of going
 * live ahead of it: a refused or reverted change then leaves the bitrate as it
 * was. Every other save keeps applying its bitrate at once.
 */
export function bitrateAwaitsShapeApply(draft: EncoderConfig): boolean {
	return (
		draft.applyNow === true &&
		draft.pictureShape !== undefined &&
		draft.bitrate !== undefined
	);
}
