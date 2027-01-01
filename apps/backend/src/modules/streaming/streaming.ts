/*
    CeraUI - web UI for the CERALIVE project
    Copyright (C) 2024-2025 CeraLive project


    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.
    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/

/* Stream starting, stopping, management and monitoring */
import { unsupportedPipelineOverrides } from "@ceraui/rpc";
import {
	AUDIO_SOURCE_AUTO,
	type CompositionConfig,
	RIST_TRANSPORT,
	SRTLA_MIN_LATENCY_MS,
} from "@ceraui/rpc/schemas";
import type WebSocket from "ws";
import {
	type Framerate,
	parseNamespacedRelayId,
	type RelayProtocol,
	type Resolution,
	type RuntimeConfig,
	runtimeConfigSchema,
} from "../../helpers/config-schemas.ts";
import { logger } from "../../helpers/logger.ts";
import { broadcastConfig } from "../../rpc/config-broadcast.ts";
import { getConfig, saveConfig } from "../config.ts";
import {
	convertManualToRemoteRelay,
	getRelayOwnerGeneration,
	getRelays,
	recordReceiverSelection,
} from "../remote/remote-relays.ts";
import { noteStreamEnded } from "../system/idle-state.ts";
import { notificationSend } from "../ui/notifications.ts";
import type { StatusResponseMessage } from "../ui/status.ts";
import {
	broadcastMsg,
	buildMsg,
	deleteSocketSenderId,
	getSocketSenderId,
	setSocketSenderId,
} from "../ui/websocket-server.ts";
import { notifyWifiAdapterModeEdge } from "../wifi/wifi-adapter-mode-events.ts";
import { getAudioDevices } from "./audio.ts";
import {
	getActiveAudio,
	getAudioMixActive,
	getAudioOffActive,
} from "./audio-mix-status.ts";
import { autoAudioStatus } from "./auto-audio.ts";
import { getLastCapabilities, getSupportedTransports } from "./capabilities.ts";
import { isCompositionSupported } from "./composition.ts";
import { noteBitratePreferenceWrite, validateBitrate } from "./encoder.ts";
import { AUDIO_CODECS } from "./pipeline-sources.ts";
import { searchPipelines } from "./pipelines.ts";
import { resolveSrtla } from "./srtla.ts";
import { acceptStartAudio, type StartAudio } from "./start-audio.ts";
import {
	mergePersistedStartConfig,
	sameDestination,
} from "./start-config-merge.ts";
import {
	assertStreamDispatch,
	currentManagedLaunch,
	currentProfileRestart,
} from "./stream-launch-ownership.ts";
import { resolveStreamEndpoint } from "./transport/resolve-endpoint.ts";

export type StartMessage = { start: ConfigParameters };

export type ConfigParameters = {
	selected_ingest_endpoint?: string | undefined;
	delay?: number | undefined;
	srt_latency?: number | undefined;
	pipeline?: string | undefined;
	acodec?: string | undefined;
	relay_server?: string | undefined;
	relay_account?: string | undefined;
	relay_streamid_override?: string | undefined;
	relay_protocol?: RelayProtocol | undefined;
	srtla_addr?: string | undefined;
	srtla_port?: number | undefined;
	srt_streamid?: string | undefined;
	asrc?: string | undefined;
	audio_inputs?: RuntimeConfig["audio_inputs"] | null;
	bitrate_overlay?: boolean | undefined;
	max_br?: number | undefined;
	resolution?: Resolution | undefined;
	framerate?: Framerate | undefined;
	autostart?: boolean | undefined;
	source?: string | undefined;
	selected_video_input?: string | undefined;
	composition?: CompositionConfig | null | undefined;
};

let isStreaming = false;

export function getIsStreaming() {
	return isStreaming;
}

export function updateStatus(status: boolean) {
	if (status !== isStreaming) {
		if (isStreaming && !status) {
			try {
				noteStreamEnded();
			} catch (error) {
				logger.warn("idle state stream-end persistence failed", { error });
			}
		}
		isStreaming = status;
		if (!status) void notifyWifiAdapterModeEdge();
		broadcastMsg("status", {
			is_streaming: isStreaming,
			audio_mix_active: getAudioMixActive(),
			audio_off_active: getAudioOffActive(),
			active_audio: getActiveAudio(),
			...autoAudioStatus(),
		});

		return true;
	}

	return false;
}

export function startError(conn: WebSocket, msg: string, id?: string) {
	const originalId = getSocketSenderId(conn);
	if (id !== undefined) {
		setSocketSenderId(conn, id);
	}

	notificationSend(conn, "start_error", "error", msg, 10);

	if (id !== undefined) {
		if (originalId) {
			setSocketSenderId(conn, originalId);
		} else {
			deleteSocketSenderId(conn);
		}
	}

	conn.send(
		buildMsg("status", {
			is_streaming: getIsStreaming(),
		} satisfies StatusResponseMessage),
	);

	return false;
}

export async function validateConfig(
	params: Partial<ConfigParameters>,
	startAudio?: Pick<StartAudio, "savedAsrc" | "audioEvidence">,
) {
	if (typeof params !== "object") throw new Error("Invalid config");

	// `null` is setConfig's explicit CLEAR, never a start value, and the runtime
	// schema carries no null arm — so it is normalized BEFORE the parse rather
	// than dropped after it, or a start would reject an operator's "off".
	if (params.composition === null) delete params.composition;
	if (params.audio_inputs === null) delete params.audio_inputs;

	// Pre-validate with Zod schema for type safety and basic constraints
	const schemaResult = runtimeConfigSchema.partial().safeParse(params);
	if (!schemaResult.success) {
		const firstError = schemaResult.error.issues[0];
		throw new Error(
			`Invalid config: ${firstError?.path.join(".")} - ${firstError?.message}`,
		);
	}
	const validated = schemaResult.data;

	// A-V delay (schema already validates range -2000 to 2000)
	if (validated.delay === undefined) throw new Error("Invalid audio delay");
	params.delay = validated.delay;

	// pipeline
	if (typeof validated.pipeline !== "string")
		throw new Error("Invalid pipeline");
	const pipeline = searchPipelines(validated.pipeline);
	if (!pipeline) throw new Error("Pipeline not found");

	// Residue from a previous source, never an operator intent: the UI does not
	// offer the axis for such a pipeline, and the wire cannot tell a typed value
	// from an echoed one. Refusing here only ever produced a start that died
	// naming a field the operator's own source row does not display.
	for (const field of unsupportedPipelineOverrides(pipeline, validated)) {
		logger.warn(
			`start: dropping stale ${field} override — pipeline '${pipeline.name}' cannot honor it`,
			{
				module: "streaming",
				pipeline: pipeline.name,
				dropped: String(validated[field]),
			},
		);
		delete validated[field];
		delete params[field];
	}

	// Same residue rule, one capability up: a start carries the WHOLE persisted
	// config, so a `composition` saved against a board that advertised the token
	// would otherwise be re-sent forever to an engine that answers
	// `composition-unsupported`. Dropped here rather than refused, because the
	// operator cannot see the card on this engine to clear it themselves.
	if (
		validated.composition !== undefined &&
		!isCompositionSupported(getLastCapabilities())
	) {
		logger.warn(
			"start: dropping composition — engine has not advertised the feature",
			{ module: "streaming", dropped: validated.composition.layout },
		);
		delete validated.composition;
		delete params.composition;
	}

	// audio codec
	if (pipeline.supportsAudio && validated.acodec !== undefined) {
		if (!(validated.acodec in AUDIO_CODECS))
			throw new Error("Audio codec not found");
	}

	// audio source
	const config = getConfig();
	const savedAsrc =
		startAudio === undefined ? config.asrc : startAudio.savedAsrc;
	const audioDevicesMap = getAudioDevices();
	if (pipeline.supportsAudio) {
		if (typeof validated.asrc !== "string")
			throw new Error("Invalid audio source");
		// The "Auto" sentinel is always valid — it resolves to a concrete card at
		// launch (auto-audio.ts), so it is NOT required to be in getAudioDevices().
		if (
			validated.asrc !== AUDIO_SOURCE_AUTO &&
			validated.asrc !== savedAsrc &&
			!startAudio?.audioEvidence.has(validated.asrc) &&
			!audioDevicesMap[validated.asrc]
		)
			throw new Error("Selected audio source not found");
	}

	// bitrate (schema already validates range 500-50000)
	if (!validateBitrate(params))
		throw new Error(`Invalid max bitrate: '${params.max_br}'`);

	// SRT latency (schema validates range 100-10000; floored to the SRTLA
	// minimum here so a sub-2s persisted/pushed value never reaches the engine).
	if (validated.srt_latency === undefined)
		throw new Error("Invalid SRT latency");
	params.srt_latency = Math.max(validated.srt_latency, SRTLA_MIN_LATENCY_MS);
	const managed = currentManagedLaunch();
	if (managed) {
		if (params.selected_ingest_endpoint !== managed.id || !managed.current())
			throw new Error("Managed relay selection changed");
		return {
			pipeline,
			managed,
			srtlaAddr: managed.endpoint.host,
			srtlaPort: managed.endpoint.srtlaPort,
			streamid: managed.streamid,
			relaySelectionCurrent: managed.current,
		};
	}

	const relays = getRelays();
	const ownerGeneration = getRelayOwnerGeneration();
	const accountId = params.relay_account
		? parseNamespacedRelayId(params.relay_account).serverId
		: undefined;
	const { srtlaAddr, srtlaPort, streamid } = resolveStreamEndpoint(
		{
			...(params.relay_server !== undefined
				? { relay_server: params.relay_server }
				: {}),
			...(params.relay_account !== undefined
				? { relay_account: params.relay_account }
				: {}),
			...(params.srtla_addr !== undefined
				? { srtla_addr: params.srtla_addr }
				: {}),
			...(params.srtla_port !== undefined
				? { srtla_port: params.srtla_port }
				: {}),
			...(params.srt_streamid !== undefined
				? { srt_streamid: params.srt_streamid }
				: {}),
			...(params.relay_streamid_override !== undefined
				? { relay_streamid_override: params.relay_streamid_override }
				: {}),
			...(params.relay_protocol !== undefined
				? { relay_protocol: params.relay_protocol }
				: {}),
		},
		relays,
		config.relay_protocol,
		{ ristAvailable: getSupportedTransports().includes(RIST_TRANSPORT) },
	);
	const usesManualStreamId = Boolean(params.relay_streamid_override);
	const relaySelectionCurrent =
		relays && params.relay_server
			? () => {
					const current = getRelays();
					if (!current || getRelayOwnerGeneration() !== ownerGeneration)
						return false;
					if (accountId === undefined) return true;
					const account = current.accounts[accountId];
					return (
						account !== undefined &&
						!account.disabled &&
						(usesManualStreamId || account.ingest_key === streamid)
					);
				}
			: undefined;

	return { pipeline, srtlaAddr, srtlaPort, streamid, relaySelectionCurrent };
}

export async function updateConfig(
	requestedParams: ConfigParameters,
	startAudio: StartAudio = acceptStartAudio(requestedParams),
	video?: StartVideo,
) {
	// Every start is a partial update over the persisted stream config. Keep the
	// merge at this shared seam: UI starts arrive through session.start, while a
	// set-profile reconnect calls it directly with {}. Parsing through the wire
	// schema projects only stream fields, so credentials in runtime config can
	// never ride the applied start object.
	const saved = video?.saved ?? structuredClone(getConfig());
	const writtenLatency = currentProfileRestart()?.firstWritten?.latencyMs;
	const launchConfig =
		writtenLatency === undefined
			? saved
			: { ...saved, srt_latency: writtenLatency };
	const params = {
		...launchConfig,
		...mergePersistedStartConfig(launchConfig, requestedParams),
		...video?.routing,
		...startAudio.config,
	};

	const {
		pipeline,
		srtlaAddr: initialAddr,
		srtlaPort,
		streamid,
		relaySelectionCurrent,
	} = await validateConfig(params, startAudio);
	assertStreamDispatch();
	if (!params.relay_server && params.srtla_addr && !currentManagedLaunch())
		params.srtla_addr = initialAddr;

	const srtlaAddr = currentManagedLaunch()
		? initialAddr
		: await resolveSrtla(initialAddr);
	assertStreamDispatch();
	if (relaySelectionCurrent?.() === false)
		throw new Error("Relay selection changed during Start");
	if (video?.commitBootstrap !== undefined) {
		await video.commitBootstrap();
		assertStreamDispatch();
		if (relaySelectionCurrent?.() === false)
			throw new Error("Relay selection changed during Start");
	}
	const config = getConfig();
	// Save the updated config
	if (config.max_br === saved.max_br) {
		noteBitratePreferenceWrite(config);
		config.max_br = params.max_br;
	}
	if (writtenLatency === undefined && config.srt_latency === saved.srt_latency)
		config.srt_latency = params.srt_latency;
	if (config.bitrate_overlay === saved.bitrate_overlay)
		config.bitrate_overlay = params.bitrate_overlay;

	// Anything saved since the press is the next Start's and stays.
	const { asrc, acodec, ...audio } = startAudio.unsaved();
	Object.assign(config, audio);
	if (pipeline.supportsAudio && acodec) config.acodec = acodec;
	if (pipeline.supportsAudio && asrc) config.asrc = asrc;

	// The slot is saved with its destination, so the two change and stay together.
	if (
		sameDestination(config, saved) &&
		config.selected_ingest_endpoint === saved.selected_ingest_endpoint
	) {
		if (params.relay_server) {
			config.relay_server = params.relay_server;
			config.srtla_addr = undefined;
			config.srtla_port = undefined;
		} else {
			if (params.srtla_addr && params.srtla_port) {
				config.srtla_addr = params.srtla_addr;
				config.srtla_port = params.srtla_port;
			}
			config.relay_server = undefined;
		}

		if (params.relay_account) {
			config.relay_account = params.relay_account;
			config.srt_streamid = undefined;
		} else {
			if (params.srt_streamid) {
				config.srt_streamid = params.srt_streamid;
			}
			config.relay_account = undefined;
		}

		const destinationChanged = !sameDestination(params, saved);
		if (destinationChanged)
			config.selected_ingest_endpoint =
				params.selected_ingest_endpoint || undefined;

		// Inheriting an unchanged endpoint is not a receiver selection. A
		// normalized address, however, must stay manual across cache updates.
		if (
			destinationChanged ||
			requestedParams.srtla_addr !== undefined ||
			requestedParams.srtla_port !== undefined ||
			requestedParams.relay_server !== undefined
		)
			recordReceiverSelection(config);
		if (
			!currentManagedLaunch() &&
			(config.relay_server || config.selected_ingest_endpoint) &&
			(!params.relay_server || !params.relay_account)
		) {
			convertManualToRemoteRelay();
		}
	}

	saveConfig();
	broadcastConfig(config);

	const managed = currentManagedLaunch();
	const snapshot: RuntimeConfig = {
		...params,
		// A slot named without its address still carries the saved one, and a
		// recovery without the hub would go there.
		...(managed &&
			managed.id !== saved.selected_ingest_endpoint &&
			sameDestination(params, saved) && {
				srtla_addr: managed.endpoint.host,
				srtla_port: managed.endpoint.srtlaPort,
				srt_streamid: managed.streamid,
				relay_server: undefined,
				relay_account: undefined,
				relay_streamid_override: undefined,
			}),
		composition: params.composition ?? undefined,
		video_codec: params.video_codec ?? undefined,
	};
	return {
		pipeline,
		srtlaAddr,
		srtlaPort,
		streamid,
		snapshot,
		relaySelectionCurrent,
	};
}

export interface StartVideo {
	readonly saved: RuntimeConfig;
	readonly routing?: Pick<
		RuntimeConfig,
		"source" | "pipeline" | "selected_video_input" | "source_stable_id"
	>;
	readonly commitBootstrap?: () => Promise<void>;
}
