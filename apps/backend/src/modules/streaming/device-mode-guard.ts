/**
 * Device-truth guards for the encode target (device-quality-wave3 todo 11).
 *
 * cerastream ADR-0008 §10 settles the contract this module enforces: a device's
 * per-`media_type` mode ladder is the ONLY truth, the engine reports it VERBATIM,
 * and "the UI and the save path may never invent or union". The RULE itself lives
 * once in `@ceraui/rpc` (`capabilities/device-mode-truth.ts`) and is shared with
 * the frontend `ValidationAdapter` — an offering the save path would reject is a
 * lie told to the operator, and a save the offering would have disabled is a
 * bypass of the very rule. This module is only the BACKEND BINDING of that rule:
 * it resolves which source is governing and hands its ladder to the shared
 * evaluator.
 *
 * Two entry points, one rule:
 *
 *   - {@link verifySaveDeviceMode} — the SAVE-TIME refusal (11a). It runs at the
 *     RPC procedure, not the dialog, because the guarantee has to hold for a
 *     direct RPC call too.
 *   - {@link clampPersistedDeviceMode} — the LOAD-TIME clamp (11b), for a config
 *     persisted against different hardware before the save guard existed.
 *
 * NONE-CAP POLICY, inherited from the shared rule: an unknown never subtracts. A
 * source with no reported ladder, a coarse/virtual/network source, and an
 * un-normalizable payload all pass. Refusing on an unknown would block a save the
 * hardware can honour, which is the same dishonesty in the other direction.
 */

import { SOURCE_ORIENTATION_FEATURE } from "@ceraui/cerastream";
import {
	type CaptureStreamSource,
	type DeviceMode,
	type DeviceModeVerdict,
	evaluateDeviceMode,
	type Framerate,
	type InputMode,
	nearestDeliverableMode,
	nearestOrientedOutput,
	type OrientedOutput,
	orientedOutputCaps,
	orientedOutputSupport,
	type Resolution,
	type SourceModeCeiling,
	type SourceOrientation,
	type StreamSource,
} from "@ceraui/rpc";

import type { LastSeenDevice } from "../../helpers/config-schemas.ts";
import { getLastCapabilities } from "./capabilities.ts";
import { getSourcesMessage, resolveSourceIdentity } from "./sources.ts";

/**
 * The typed refusal `streaming.setConfig` returns for an encode target the
 * SELECTED source cannot deliver. It is a stable wire value — the frontend keys
 * its honest rejection copy on it.
 */
export const DEVICE_MODE_UNSUPPORTED_ERROR = "device_mode_unsupported";

/** The governing ladder for a source id, or `undefined` when there is none. */
interface GoverningLadder {
	modes: readonly DeviceMode[];
	kind: string | undefined;
}

/** Match the producer's automatic UVC choice without persisting an explicit pick. */
export function captureMode(
	camera: CaptureStreamSource,
	pipeline: string | undefined,
	pick: InputMode | undefined,
	codec: string | undefined,
) {
	const modes = camera.inputModes?.filter((row) => row.pipelineId === pipeline);
	if (pick) return modes?.find((row) => row.inputMode === pick);
	if (!modes || modes.length < 2) return modes?.[0];
	const match = codec === "x264" ? "h264" : codec;
	return modes.find((row) => row.inputMode === `uvc_${match}`);
}

/**
 * The source whose ladder governs an encode target, resolved through the SAME
 * stable-identity rule the routing seam uses — so a persisted id that went stale
 * across a replug still finds its device instead of silently failing open.
 */
function governingLadder(
	{ sourceId, inputMode, orientation, pipeline, videoCodec }: DeviceModeTarget,
	sources: readonly StreamSource[],
	lastSeenDevices: readonly LastSeenDevice[] | undefined,
): GoverningLadder | OrientedOutput | undefined {
	if (sourceId === undefined) return undefined;
	const effectiveId = resolveSourceIdentity(sourceId, sources, lastSeenDevices);
	const source = sources.find((entry) => entry.id === effectiveId);
	if (source === undefined) return undefined;
	const caps = getLastCapabilities();
	const family =
		source.origin === "capture"
			? captureMode(
					source,
					pipeline,
					inputMode,
					videoCodec ?? caps?.encoder.default_codec,
				)
			: undefined;
	if (caps && orientation !== undefined) {
		const output = orientedOutputCaps(orientation, {
			source,
			inputMode: family?.inputMode ?? inputMode,
			platform: caps.platform,
			pipelines: caps.sources,
			takesOrientation:
				caps.features?.includes(SOURCE_ORIENTATION_FEATURE) === true,
		});
		if (output) return output;
	}
	// The flat list can end before the selected family. Only older rows
	// without a resolved family need the legacy media-type filter.
	if (family) return { modes: family.modes, kind: family.inputMode };
	if (source.modes.length === 0) return undefined;
	return {
		modes: source.modes,
		kind: governingKind(source, inputMode),
	};
}

/**
 * The kind whose media type governs, honouring the operator's mode pick.
 *
 * The pick is only trusted while the device still ADVERTISES it: a mode carried
 * over from other hardware must not narrow a ladder it has nothing to do with.
 * A non-capture source has no mode to speak of, so it keeps answering
 * `undefined` and nothing narrows — the unchanged none-cap policy.
 */
function governingKind(
	source: StreamSource,
	inputMode: InputMode | undefined,
): string | undefined {
	if (source.origin !== "capture") return undefined;
	const selected = inputMode ?? source.selectedInputMode;
	if (
		selected !== undefined &&
		source.inputModes?.some((mode) => mode.inputMode === selected) === true
	) {
		return selected;
	}
	return source.kind;
}

/** The encode target being checked, as the caller knows it. */
export interface DeviceModeTarget {
	/** The source the target applies to — the one being SAVED, not the persisted one. */
	sourceId: string | undefined;
	resolution: Resolution | undefined;
	framerate: Framerate | undefined;
	pipeline: string | undefined;
	videoCodec: string | null | undefined;
	/** Only an explicit mode overrides the automatic output codec match. */
	inputMode?: InputMode | undefined;
	orientation?: SourceOrientation | undefined;
}

/** Injected state, so the load-time clamp can be driven without the singletons. */
export interface DeviceModeGuardDeps {
	sources?: readonly StreamSource[];
	lastSeenDevices?: readonly LastSeenDevice[] | undefined;
}

function resolveDeps(deps: DeviceModeGuardDeps | undefined): {
	sources: readonly StreamSource[];
	lastSeenDevices: readonly LastSeenDevice[] | undefined;
} {
	return {
		sources: deps?.sources ?? getSourcesMessage().sources,
		lastSeenDevices: deps?.lastSeenDevices,
	};
}

/**
 * Whether an encode target is one the SELECTED source can actually deliver.
 *
 * The caller MUST pass the source being saved (`sourceOfSave`: none while another
 * camera has the number of the saved one) and the EFFECTIVE axes
 * (`input.resolution ?? config.resolution`, same for framerate) — a half-save that
 * changes only the framerate is still a full {resolution, framerate} pairing
 * against the device, and checking the axes independently is precisely the
 * cross-product lie the contract forbids.
 */
export function verifySaveDeviceMode(
	target: DeviceModeTarget,
	deps?: DeviceModeGuardDeps,
): DeviceModeVerdict {
	const { sources, lastSeenDevices } = resolveDeps(deps);
	const ladder = governingLadder(target, sources, lastSeenDevices);
	if (ladder === undefined) return { supported: true };
	if ("turned" in ladder) {
		const supported = orientedOutputSupport(
			ladder,
			target.resolution,
			target.framerate,
		);
		if (!supported.resolution)
			return { supported: false, reason: "resolution_above_source_signal" };
		if (!supported.framerate)
			return { supported: false, reason: "framerate_above_source_signal" };
		return { supported: true };
	}
	return evaluateDeviceMode({
		modes: ladder.modes,
		kind: ladder.kind,
		resolution: target.resolution,
		framerate: target.framerate,
	});
}

/** Whether a Start of the target opens the camera in the orientation it names. */
export function opensTurned(
	target: DeviceModeTarget,
	deps?: DeviceModeGuardDeps,
): boolean {
	const { sources, lastSeenDevices } = resolveDeps(deps);
	const ladder = governingLadder(target, sources, lastSeenDevices);
	return ladder !== undefined && "turned" in ladder;
}

/**
 * The nearest mode the selected source CAN deliver, for a persisted target it
 * cannot. `undefined` when the target is already deliverable, when no ladder is
 * reported, or when nothing truthful exists to clamp TO — in every one of those
 * cases the persisted value must be left exactly as it is.
 */
export function clampPersistedDeviceMode(
	target: DeviceModeTarget,
	deps?: DeviceModeGuardDeps,
): SourceModeCeiling | undefined {
	const { sources, lastSeenDevices } = resolveDeps(deps);
	const ladder = governingLadder(target, sources, lastSeenDevices);
	if (ladder === undefined || verifySaveDeviceMode(target, deps).supported)
		return undefined;
	const { resolution, framerate } = target;
	const nearest =
		"turned" in ladder
			? nearestOrientedOutput(ladder, resolution, framerate)
			: nearestDeliverableMode({ ...ladder, resolution, framerate });
	if (nearest === undefined) return undefined;
	// A "clamp" that changes nothing is not a clamp — never notify on a no-op.
	if (
		nearest.resolution === target.resolution &&
		nearest.framerate === target.framerate
	) {
		return undefined;
	}
	return nearest;
}
