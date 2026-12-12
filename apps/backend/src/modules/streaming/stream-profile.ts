import {
	DEFAULT_RECOVERY_PREFERENCE,
	SRTLA_MIN_LATENCY_MS,
	type StreamProfileId,
	type StreamRecoveryPreference,
} from "@ceraui/rpc/schemas";
import type { RuntimeConfig } from "../../helpers/config-schemas.ts";

export type StreamProfile = {
	readonly presetId: StreamProfileId;
	readonly latencyMs: number;
	readonly fecEnabled: boolean;
	readonly recoveryMode: StreamRecoveryPreference;
};

export function streamProfileOf(config: RuntimeConfig): StreamProfile {
	return {
		presetId: config.stream_profile ?? "custom",
		latencyMs: config.srt_latency ?? SRTLA_MIN_LATENCY_MS,
		fecEnabled: config.fec_enabled ?? false,
		recoveryMode: config.recovery_mode ?? DEFAULT_RECOVERY_PREFERENCE,
	};
}

export function sameStreamProfile(a: StreamProfile, b: StreamProfile): boolean {
	return (
		a.presetId === b.presetId &&
		a.latencyMs === b.latencyMs &&
		a.fecEnabled === b.fecEnabled &&
		a.recoveryMode === b.recoveryMode
	);
}
