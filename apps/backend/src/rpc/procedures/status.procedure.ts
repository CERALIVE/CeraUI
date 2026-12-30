/**
 * Status Procedures
 * Provides aggregated status information
 */

import {
	modemListSchema,
	relayMessageSchema,
	statusResponseSchema,
} from "@ceraui/rpc/schemas";
import { os } from "@orpc/server";
import { getCellularStack } from "../../modules/cellular/cellular-stack.ts";
import { getConfig } from "../../modules/config.ts";
import { buildModemsWireMessage } from "../../modules/modems/modem-status.ts";
import { getNetworkIngestInfo } from "../../modules/network/network-ingest.ts";
import { netIfBuildMsg } from "../../modules/network/network-interfaces.ts";
import { getSharingDiag } from "../../modules/network/sharing-diag/status.ts";
import { getUnclaimedAdapters } from "../../modules/network/unclaimed-adapters.ts";
import { getUplinksMessage } from "../../modules/network/uplink-health/state.ts";
import { getUplinkShaperStatus } from "../../modules/network/uplink-shaper/status.ts";
import { getUplinkSteeringStatus } from "../../modules/network/uplink-steering/status.ts";
import {
	buildRelaysMsg,
	getRelays,
} from "../../modules/remote/remote-relays.ts";
import {
	getActiveEncodeStatus,
	getProgramSession,
} from "../../modules/streaming/active-encode-status.ts";
import {
	deriveAudioSources,
	getAudioDevices,
} from "../../modules/streaming/audio.ts";
import { excludedAudioInputs } from "../../modules/streaming/audio-inputs.ts";
import {
	getActiveAudio,
	getAudioMixActive,
	getAudioOffActive,
} from "../../modules/streaming/audio-mix-status.ts";
import {
	getPendingAudioFollowAsrc,
	getResolvedAsrc,
	getResolvedAsrcCandidates,
	getResolvedAsrcReason,
} from "../../modules/streaming/auto-audio.ts";
import { getLastCapabilities } from "../../modules/streaming/capabilities.ts";
import { getDevicesMessage } from "../../modules/streaming/devices.ts";
import { getEngineBitrateStatus } from "../../modules/streaming/engine-bitrate-status.ts";
import { getLayoutSwapInput } from "../../modules/streaming/layout-swap.ts";
import { buildBondMapping } from "../../modules/streaming/link-mapping-report.ts";
import { linkTelemetryStatus } from "../../modules/streaming/link-telemetry.ts";
import { automaticStartPending } from "../../modules/streaming/operator-stop-intent.ts";
import { AUDIO_CODECS } from "../../modules/streaming/pipeline-sources.ts";
import { getPipelinesMessage } from "../../modules/streaming/pipelines.ts";
import { getPreviewEncoderRealizedStatus } from "../../modules/streaming/preview-encoder-status.ts";
import { getSourcesMessage } from "../../modules/streaming/sources.ts";
import {
	getStreamLifecycleState,
	getStreamStopAuthority,
	streamStopRestartStatus,
} from "../../modules/streaming/stream-lifecycle-status.ts";
import { getIsStreaming } from "../../modules/streaming/streaming.ts";
import { getCpuInfo } from "../../modules/system/cpu.ts";
import { getEncoderLoad } from "../../modules/system/encoder-load.ts";
import { getRevisions } from "../../modules/system/revisions.ts";
import { getSensors } from "../../modules/system/sensors.ts";
import {
	getAvailableUpdates,
	getSoftUpdateStatus,
	getUpdateState,
} from "../../modules/system/software-updates.ts";
import { getCachedSshStatus, getSshStatus } from "../../modules/system/ssh.ts";
import { getOrchestratorWireState } from "../../modules/system/update-orchestrator/runtime.ts";
import { buildNotificationReplay } from "../../modules/ui/notifications.ts";
import { wifiBuildMsg } from "../../modules/wifi/wifi.ts";
import { authMiddleware } from "../middleware/auth.middleware.ts";
import type { RPCContext } from "../types.ts";

// Base procedure with context
const baseProcedure = os.$context<RPCContext>();

// Authenticated procedure
const authedProcedure = baseProcedure.use(authMiddleware);

/**
 * Get full status procedure
 *
 * The wifi/modems/netif snapshots are produced by `wifiBuildMsg`,
 * `buildModemsWireMessage` and `netIfBuildMsg`. These builders read the legacy
 * source-of-truth maps that the synchronized state caches (getNetifState /
 * getWifiState / getModemsState, T9/T10/T11) are kept in step with by the
 * event-driven loops (T14/T15/T17), so the snapshot reflects the synchronized
 * state while keeping the exact, frozen wire shapes.
 */
export const getStatusProcedure = authedProcedure
	.output(statusResponseSchema)
	.handler(() => {
		void getSshStatus();
		return {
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
			wifi: wifiBuildMsg(),
			modems: modemListSchema.parse(buildModemsWireMessage()),
			asrcs: Object.keys(getAudioDevices()),
			audio_sources: deriveAudioSources(),
			resolved_asrc: getResolvedAsrc(),
			resolved_asrc_reason: getResolvedAsrcReason(),
			resolved_asrc_candidates: getResolvedAsrcCandidates(),
			pending_audio_follow_asrc: getPendingAudioFollowAsrc(),
			bond_mapping: buildBondMapping(),
			...linkTelemetryStatus(),
			network_ingest: getNetworkIngestInfo(),
			active_encode: getActiveEncodeStatus(),
			program_session: getProgramSession(),
			layout_swap_input: getLayoutSwapInput(),
			engine_bitrate: getEngineBitrateStatus(),
			preview_encoder_realized: getPreviewEncoderRealizedStatus(),
			cellular_initializing: !getCellularStack().ready,
			unclaimed_adapters: getUnclaimedAdapters(),
		};
	});

/**
 * Get relays procedure
 */
export const getRelaysProcedure = authedProcedure
	.output(relayMessageSchema.nullable())
	.handler(() => {
		const relays = getRelays();
		if (relays) {
			return buildRelaysMsg();
		}
		return null;
	});

/**
 * Build initial status message for new connections.
 *
 * The USB tree is not in this object and not in `getStatus`. The authenticated
 * adapter replays the cached tree onto the browser status push, because a
 * later unchanged poll does not broadcast it again.
 */
export function buildInitialStatus() {
	const config = getConfig();
	void getSshStatus();
	return {
		config,
		pipelines: getPipelinesMessage(),
		relays: getRelays() ? buildRelaysMsg() : null,
		status: {
			is_streaming: getIsStreaming(),
			audio_mix_active: getAudioMixActive(),
			audio_mix_excluded: excludedAudioInputs(config),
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
			wifi: wifiBuildMsg(),
			modems: modemListSchema.parse(buildModemsWireMessage()),
			asrcs: Object.keys(getAudioDevices()),
			audio_sources: deriveAudioSources(),
			resolved_asrc: getResolvedAsrc(),
			resolved_asrc_reason: getResolvedAsrcReason(),
			resolved_asrc_candidates: getResolvedAsrcCandidates(),
			pending_audio_follow_asrc: getPendingAudioFollowAsrc(),
			bond_mapping: buildBondMapping(),
			network_ingest: getNetworkIngestInfo(),
			active_encode: getActiveEncodeStatus(),
			program_session: getProgramSession(),
			layout_swap_input: getLayoutSwapInput(),
			engine_bitrate: getEngineBitrateStatus(),
			preview_encoder_realized: getPreviewEncoderRealizedStatus(),
			cellular_initializing: !getCellularStack().ready,
			unclaimed_adapters: getUnclaimedAdapters(),
		},
		netif: netIfBuildMsg(),
		uplinks: getUplinksMessage(),
		uplinkSteering: getUplinkSteeringStatus(),
		uplinkShaper: getUplinkShaperStatus(),
		// Read-only coexistence verdict. It broadcasts on CHANGE and its slowest
		// input is a 30 s poll, so without this hydration a fresh client sits on
		// the pre-check all-`unknown` state until something moves.
		sharingDiag: getSharingDiag(),
		sensors: getSensors(),
		encoderLoad: getEncoderLoad(),
		// A BOOT FACT with no periodic loop behind it, so the initial push is the
		// ONLY way a client ever learns the core count `cpuLoad1` is divided by.
		cpu: getCpuInfo(),
		revisions: getRevisions(),
		acodecs: AUDIO_CODECS,
		devices: getDevicesMessage(),
		sources: getSourcesMessage(),
		capabilities: getLastCapabilities(),
	};
}

/**
 * The persistent notification set, for the post-auth initial push.
 *
 * A notification raised ONCE at boot — the load-time encoder-mode clamp is the
 * only one today — fires strictly before any browser can be connected, so
 * without this replay it is stored, returned by `notifications.getPersistent`,
 * and never rendered: the panel reads the push cache. Every other persistent
 * notification is raised by a loop that re-evaluates, which is why the gap went
 * unnoticed until a board proof used a genuinely one-shot one.
 */
export function buildInitialNotifications() {
	return buildNotificationReplay(true);
}
