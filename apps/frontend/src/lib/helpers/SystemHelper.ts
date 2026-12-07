import { m } from "@ceraui/i18n/svelte";
import {
	type AudioCodecs,
	type ConfigMessage,
	type CustomProviderInput,
	type ProviderSelection,
	STOP_LOCAL_CLEANUP_FAILED,
	type StreamingConfigInput,
} from "@ceraui/rpc/schemas";
import { toast } from "svelte-sonner";

import { rpc } from "$lib/rpc/client";
import { createPassword } from "$lib/stores/auth-status.svelte";
import { sendSessionTransition } from "$lib/streaming/compositionWrites.svelte";

// Re-export type for backward compatibility
export type { AudioCodecs };

// Alias for backward compatibility
type CustomProvider = CustomProviderInput;

export type Config = {
	pipeline: string;
	acodec: AudioCodecs;
	delay: number;
	max_br: number;
	srt_latency: number;
	bitrate_overlay: boolean;
	srtla_addr: string;
	srtla_port: string;
	srt_streamid: string;
};

export const reboot = async () => {
	try {
		await rpc.system.reboot();
	} catch (error) {
		console.error("Failed to reboot:", error);
		throw error;
	}
};

export const powerOff = async () => {
	try {
		await rpc.system.poweroff();
	} catch (error) {
		console.error("Failed to power off:", error);
		throw error;
	}
};

export const resetSSHPasword = async () => {
	try {
		const result = await rpc.system.sshResetPassword();
		return result.password;
	} catch (error) {
		console.error("Failed to reset SSH password:", error);
		throw error;
	}
};

export const getSystemLog = async (request?: string) => {
	try {
		await rpc.system.getSyslog({ request });
	} catch (error) {
		console.error("Failed to get system log:", error);
		throw error;
	}
};

export const getDeviceLog = async (request?: string) => {
	try {
		await rpc.system.getLog({ request });
	} catch (error) {
		console.error("Failed to get device log:", error);
		throw error;
	}
};

export type RemoteConfigParams = {
	remote_key: string;
	provider?: ProviderSelection;
	custom_provider?: CustomProvider;
};

export const saveRemoteKey = async (key: string) => {
	try {
		await rpc.system.setRemoteConfig({
			remote_key: key,
			provider: "ceralive",
		});
	} catch (error) {
		console.error("Failed to save remote key:", error);
		throw error;
	}
};

export const saveRemoteConfig = async (params: RemoteConfigParams) => {
	try {
		await rpc.system.setRemoteConfig({
			remote_key: params.remote_key,
			provider: params.provider ?? "ceralive",
			custom_provider: params.custom_provider,
		});
	} catch (error) {
		console.error("Failed to save remote config:", error);
		throw error;
	}
};

export const savePassword = async (password: string): Promise<boolean> => {
	try {
		return await createPassword(password);
	} catch (error) {
		console.error("Failed to save password:", error);
		throw error;
	}
};

export const setBitrate = async (bitrate: number) => {
	try {
		await rpc.streaming.setBitrate({ max_br: bitrate });
	} catch (error) {
		console.error("Failed to set bitrate:", error);
		throw error;
	}
};

/** Call prepareDispatch only at the wire boundary; it may arm the Stop watchdog. */
export const stopStreaming = async (
	prepareDispatch?: () => boolean,
	onSent?: () => void,
) => {
	try {
		const result = await sendSessionTransition("idle", () =>
			prepareDispatch?.() === false
				? undefined
				: rpc.streaming.stop(undefined, onSent),
		);
		if (
			result?.result === "stop_failed" &&
			result.reason === STOP_LOCAL_CLEANUP_FAILED
		)
			toast.error(m["live.stopLocalCleanupFailed"]());
	} catch (error) {
		console.error("Failed to stop streaming:", error);
		throw error;
	}
};

export const startStreaming = async (
	readmit: () => ConfigMessage | undefined,
	onSent?: () => void,
) => {
	try {
		// Rebuild from current evidence at the wire boundary, after any earlier
		// composition write is saved. No payload means no transition.
		return await sendSessionTransition("live", () => {
			const config = readmit();
			if (config === undefined) return undefined;
			// Forward EVERY field present in both ConfigMessage and
			// StreamingConfigInput: an incomplete allowlist silently drops persisted
			// state at Start (dropping `source` lost the implicit sole-camera source).
			const input: StreamingConfigInput = {
				pipeline: config.pipeline,
				acodec: config.acodec,
				delay: config.delay,
				max_br: config.max_br,
				srt_latency: config.srt_latency,
				bitrate_overlay: config.bitrate_overlay,
				srtla_addr: config.srtla_addr,
				srtla_port: config.srtla_port,
				srt_streamid: config.srt_streamid,
				asrc: config.asrc,
				relay_server: config.relay_server,
				relay_account: config.relay_account,
				relay_streamid_override: config.relay_streamid_override,
				relay_protocol: config.relay_protocol,
				source: config.source,
				selected_video_input: config.selected_video_input,
				video_codec: config.video_codec,
				resolution: config.resolution,
				framerate: config.framerate,
				fec_enabled: config.fec_enabled,
				recovery_mode: config.recovery_mode,
				selected_ingest_endpoint: config.selected_ingest_endpoint,
				autostart: config.autostart,
			};
			return rpc.streaming.start(input, onSent);
		});
	} catch (error) {
		console.error("Failed to start streaming:", error);
		throw error;
	}
};

export const updateConfig = async (_config: {
	[key: string]: string | number;
}) => {
	// Config updates are handled via specific RPC methods now
	// This function is kept for backward compatibility
	console.warn("updateConfig is deprecated, use specific RPC methods instead");
};

export const updateBitrate = async (bitrate: number) => {
	try {
		await rpc.streaming.setBitrate({ max_br: bitrate });
	} catch (error) {
		console.error("Failed to update bitrate:", error);
		throw error;
	}
};
