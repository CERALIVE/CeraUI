/*
    CeraUI - web UI for the CeraLive project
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

import type {
	ActiveEncode,
	AudioMixExcludedInput,
	AudioSource,
	BondMapping,
	BufferingStatus,
	EngineBitrate,
	NetworkIngest,
	PreviewEncoderRealized,
	ResolvedAsrcReason,
	StatusResponse,
	UnclaimedAdapter,
	UsbDevicesWire,
	UsbEventsWire,
} from "@ceraui/rpc/schemas";
import type WebSocket from "ws";
import {
	configMessage,
	rememberConfigSent,
} from "../../rpc/config-broadcast.ts";
import {
	BLUETOOTH_EVENT,
	getBluetoothStatusMessage,
} from "../bluetooth/bluetooth-runtime.ts";
import { getCellularStack } from "../cellular/cellular-stack.ts";
import { getConfig } from "../config.ts";
import { getUsbDevicesWire } from "../devices/usb-devices-wire.ts";
import { usbHistoryStatus } from "../devices/usb-monitor.ts";
import { buildModemsWireMessage } from "../modems/modem-status.ts";
import { getNetworkIngestInfo } from "../network/network-ingest.ts";
import { netIfBuildMsg } from "../network/network-interfaces.ts";
import { getUnclaimedAdapters } from "../network/unclaimed-adapters.ts";
import { buildRelaysMsg, getRelays } from "../remote/remote-relays.ts";
import {
	getActiveEncodeStatus,
	getProgramSession,
} from "../streaming/active-encode-status.ts";
import { deriveAudioSources, getAudioDevices } from "../streaming/audio.ts";
import { excludedAudioInputs } from "../streaming/audio-inputs.ts";
import {
	getActiveAudio,
	getAudioMixActive,
	getAudioOffActive,
} from "../streaming/audio-mix-status.ts";
import {
	getPendingAudioFollowAsrc,
	getResolvedAsrc,
	getResolvedAsrcCandidates,
	getResolvedAsrcReason,
} from "../streaming/auto-audio.ts";
import { getEngineBitrateStatus } from "../streaming/engine-bitrate-status.ts";
import { getLayoutSwitch } from "../streaming/layout-swap.ts";
import { buildBondMapping } from "../streaming/link-mapping-report.ts";
import {
	type LinkTelemetryMessage,
	linkTelemetryStatus,
} from "../streaming/link-telemetry.ts";
import { automaticStartPending } from "../streaming/operator-stop-intent.ts";
import { AUDIO_CODECS } from "../streaming/pipeline-sources.ts";
import { getPipelinesMessage } from "../streaming/pipelines.ts";
import { getPreviewEncoderRealizedStatus } from "../streaming/preview-encoder-status.ts";
import { getSourcesMessage } from "../streaming/sources.ts";
import {
	getStreamLifecycleState,
	getStreamStopAuthority,
	streamStopRestartStatus,
} from "../streaming/stream-lifecycle-status.ts";
import { getIsStreaming } from "../streaming/streaming.ts";
import { CPU_EVENT, getCpuInfo } from "../system/cpu.ts";
import { ENCODER_LOAD_EVENT, getEncoderLoad } from "../system/encoder-load.ts";
import { FAN_EVENT, getFan } from "../system/fan.ts";
import { getRevisions } from "../system/revisions.ts";
import { getSensors } from "../system/sensors.ts";
import {
	getAvailableUpdates,
	getSoftUpdateStatus,
	getUpdateState,
} from "../system/software-updates.ts";
import { getCachedSshStatus, getSshStatus } from "../system/ssh.ts";
import { getOrchestratorWireState } from "../system/update-orchestrator/runtime.ts";
import { wifiBuildLegacyRemoteMsg, wifiBuildMsg } from "../wifi/wifi.ts";
import { notificationSendPersistent } from "./notifications.ts";
import { buildMsg } from "./websocket-server.ts";

export type StatusResponseMessage = {
	is_streaming?: ReturnType<typeof getIsStreaming>;
	audio_mix_active?: boolean;
	audio_mix_excluded?: AudioMixExcludedInput[];
	audio_off_active?: boolean | undefined;
	active_audio?: StatusResponse["active_audio"];
	stream_lifecycle?: ReturnType<typeof getStreamLifecycleState>;
	automatic_start_pending?: boolean;
	stop_authority?: boolean;
	stop_restart_required?: boolean;
	stop_restart_recovered?: boolean;
	stop_outcome_id?: string | null;
	available_updates?: ReturnType<typeof getAvailableUpdates>;
	updating?: ReturnType<typeof getSoftUpdateStatus>;
	update_state?: ReturnType<typeof getUpdateState>;
	update_orchestrator?: ReturnType<typeof getOrchestratorWireState>;
	ssh?: ReturnType<typeof getCachedSshStatus>;
	wifi?: ReturnType<typeof wifiBuildMsg>;
	modems?: ReturnType<typeof buildModemsWireMessage>;
	asrcs?: Array<keyof ReturnType<typeof getAudioDevices>>;
	audio_sources?: AudioSource[];
	resolved_asrc?: string | null;
	resolved_asrc_reason?: ResolvedAsrcReason | null;
	resolved_asrc_candidates?: string[] | null;
	pending_audio_follow_asrc?: string | null;
	set_password?: boolean;
	remote?: true | { error: string };
	linkTelemetry?: LinkTelemetryMessage | null;
	link_telemetry_waiting?: boolean;
	bond_mapping?: BondMapping | null;
	buffering?: BufferingStatus | null;
	network_ingest?: NetworkIngest | null;
	active_encode?: ActiveEncode | null;
	program_session?: string | null;
	layout_switch?: Record<string, boolean> | null;
	engine_bitrate?: EngineBitrate | null;
	preview_encoder_realized?: PreviewEncoderRealized | null;
	cellular_initializing?: boolean;
	// Explicitly `| undefined`: the field carries a THIRD state beyond present /
	// absent-because-empty — "the probe has not answered yet" — and under
	// `exactOptionalPropertyTypes` that is the only shape that can express it.
	unclaimed_adapters?: UnclaimedAdapter[] | undefined;
	usb_devices?: UsbDevicesWire;
	usb_events?: UsbEventsWire;
};

function usbDevicesStatusField(): { usb_devices?: UsbDevicesWire } {
	const wire = getUsbDevicesWire();
	return wire === undefined ? {} : { usb_devices: wire };
}

export function sendStatus(conn: WebSocket, buildWifi = wifiBuildMsg) {
	// Re-probe SSH in the background; broadcasts only if the status changed.
	void getSshStatus();
	conn.send(
		buildMsg("status", {
			is_streaming: getIsStreaming(),
			audio_mix_active: getAudioMixActive(),
			audio_mix_excluded: excludedAudioInputs(getConfig()),
			audio_off_active: getAudioOffActive(),
			active_audio: getActiveAudio(),
			stream_lifecycle: getStreamLifecycleState(),
			automatic_start_pending: automaticStartPending(),
			...(getStreamStopAuthority() ? { stop_authority: true } : {}),
			...streamStopRestartStatus(),
			available_updates: getAvailableUpdates(),
			updating: getSoftUpdateStatus(),
			update_state: getUpdateState(),
			update_orchestrator: getOrchestratorWireState(),
			ssh: getCachedSshStatus(),
			wifi: buildWifi(),
			modems: buildModemsWireMessage(),
			asrcs: Object.keys(getAudioDevices()),
			audio_sources: deriveAudioSources(),
			resolved_asrc: getResolvedAsrc(),
			resolved_asrc_reason: getResolvedAsrcReason(),
			resolved_asrc_candidates: getResolvedAsrcCandidates(),
			pending_audio_follow_asrc: getPendingAudioFollowAsrc(),
			...linkTelemetryStatus(),
			bond_mapping: buildBondMapping(),
			network_ingest: getNetworkIngestInfo(),
			active_encode: getActiveEncodeStatus(),
			program_session: getProgramSession(),
			layout_switch: getLayoutSwitch(),
			engine_bitrate: getEngineBitrateStatus(),
			preview_encoder_realized: getPreviewEncoderRealizedStatus(),
			cellular_initializing: !getCellularStack().ready,
			unclaimed_adapters: getUnclaimedAdapters(),
			...usbDevicesStatusField(),
			...usbHistoryStatus(),
		} satisfies StatusResponseMessage),
	);
}

export function sendInitialStatus(
	conn: WebSocket,
	audience: "local" | "legacy-remote" = "local",
) {
	const config = getConfig();
	conn.send(buildMsg("config", configMessage(config)));
	rememberConfigSent(config);
	conn.send(buildMsg("pipelines", getPipelinesMessage()));
	conn.send(buildMsg("sources", getSourcesMessage()));
	if (getRelays()) conn.send(buildMsg("relays", buildRelaysMsg()));
	sendStatus(
		conn,
		audience === "legacy-remote" ? wifiBuildLegacyRemoteMsg : wifiBuildMsg,
	);
	conn.send(buildMsg("netif", netIfBuildMsg()));
	conn.send(buildMsg("sensors", getSensors()));
	conn.send(buildMsg(ENCODER_LOAD_EVENT, getEncoderLoad()));
	conn.send(buildMsg(FAN_EVENT, getFan()));
	conn.send(buildMsg(CPU_EVENT, getCpuInfo()));
	conn.send(buildMsg(BLUETOOTH_EVENT, getBluetoothStatusMessage()));
	conn.send(buildMsg("revisions", getRevisions()));
	conn.send(buildMsg("acodecs", AUDIO_CODECS));
	notificationSendPersistent(conn, true);
}
