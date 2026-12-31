/**
 * RPC Subscriptions - Svelte 5 Runes Implementation
 *
 * This module manages real-time data subscriptions using Svelte 5 runes.
 * It provides reactive getters for all server-pushed data.
 */

import type {
	AddonState,
	AudioLevelMessage,
	BluetoothStatus,
	CapabilitiesMessage,
	CaptureDevice,
	ConfigMessage,
	CpuInfo,
	DeviceEvent,
	DeviceStats,
	DevicesMessage,
	EncoderLoad,
	FanReading,
	KioskStatus,
	LinkTelemetryMessage,
	LogFollowMessage,
	ModemList,
	NetifEntry,
	NetifMessage,
	NotificationsMessage,
	PipelinesMessage,
	RelayMessage,
	Revisions,
	SensorsStatus,
	SharingDiag,
	SourcesMessage,
	StatusResponse,
	UpdateOrchestratorWireState,
	UpdateState,
	UplinkShaperStatus,
	UplinkSteeringStatus,
	UplinksMessage,
	WifiMessage,
	WifiStatus,
} from "@ceraui/rpc/schemas";
import {
	CONFIG_CHANGE_EVENT,
	CONFIG_CLEAR_EVENT,
	configChangeStateSchema,
	configClearMessageSchema,
	deviceEventSchema,
	EVENT_PUSH,
	ethernetRoleMessageSchema,
	GET_CONFIG_KEYS,
	hardwareTypeSchema,
	LOG_FOLLOW_EVENT,
	logFollowMessageSchema,
	notificationsMessageSchema,
	pipelineSchema,
	setEthernetRoleInputSchema,
	uplinkFlowsResetEventSchema,
} from "@ceraui/rpc/schemas";
import { deliverLegacyLog } from "$lib/device-logs/download-gate.svelte";
import { wifiFailureReason } from "$lib/helpers/wifi-mode-outcome";
import { isSameWireValue, preserveWireIdentity } from "$lib/rpc/value-identity";
import {
	wifiHotspotConfigOpKey,
	wifiModeOpKey,
} from "$lib/rpc/wifi-operation-keys";
import { authStatusStore } from "$lib/stores/auth-status.svelte";
import { ingestBuffering } from "$lib/stores/buffering.svelte";
import { markSessionExpired } from "$lib/stores/connection-ux.svelte";
import {
	dismiss as dismissNotification,
	endEarlier as endEarlierNotifications,
	push as pushNotification,
	replay as replayNotifications,
} from "$lib/stores/notifications.svelte";
import {
	resetPairingState,
	setControlChannelConnected,
} from "$lib/stores/pairing.svelte";
import { ingestStreamHealth } from "$lib/stores/stream-health.svelte";
import { endAutomaticWait } from "$lib/streaming/automatic-start-stop.svelte";
import {
	type ConfigChangeView,
	reduceConfigChange,
} from "$lib/streaming/configChangePhase";
import { isNewPick } from "$lib/streaming/effective-source";
import {
	type ManagedIngestAccount,
	parseIngestSlots,
} from "$lib/streaming/receiver-experience";
import {
	noteStopHandbackEvidence,
	settleStartRecoveryEvidence,
} from "$lib/streaming/unresolved-stream-actions.svelte";
import {
	beginOperation,
	confirmOperation,
	destroyAsyncOperations,
	failOperation,
	getOperationPhase,
	getOperationTarget,
	isOperationPending,
	reconcileOperationsOnReconnect,
} from "./async-operation.svelte";
import type { ConnectionState } from "./client";
import { rpc, rpcClient } from "./client";
import {
	clearIsShownReactive,
	expireReactive,
	holdsValueReactive,
	isPending,
	markPending,
	onRpcResolved,
	reconcileClearReactive,
	reconcileReactive,
	shouldIgnoreEchoReactive,
} from "./dirty-registry.svelte";
import { isModemDescriptor, mergeModemList } from "./modem-list-merge";
import { pullStatusEvidence } from "./pulled-status";
import { reauthenticateAndHydrate } from "./reconnect";
import { createSeqTracker } from "./seq-guard";
import {
	getAdmissionEpoch,
	getLifecycleDelivery,
	getLinkEpoch,
	getStreamSessionEpoch,
	noteAuthenticatedLink,
	noteCompositionRevision,
	noteLifecycleDelivered,
	noteLinkState,
	noteSessionRestored,
	noteStreamActivity,
	noteStreamSessionBoundary,
	type Receipt,
	type RequestDispatch,
	receiveEvidence,
} from "./session-epoch.svelte";
import { selectStatusFields } from "./status-field-order";
import {
	invalidateConfirmedStop,
	reconcileStreamingOptimism,
	supersedeStartingOptimism,
} from "./streaming-optimism.svelte";
import {
	observeWifiModes,
	resetWifiAdapterModes,
} from "./wifi-adapter-modes.svelte";
import { wifiModeAttempt } from "./wifi-mode-attempt";
import {
	noteWifiConfig,
	noteWifiStart,
	noteWifiStatus,
} from "./wifi-status-receipt";

export { getSessionReady } from "./session-epoch.svelte";
export { mergeModemList };

let eventFeedListener: ((events: DeviceEvent[]) => void) | undefined;

export function setEventFeedListener(
	listener: ((events: DeviceEvent[]) => void) | undefined,
): void {
	eventFeedListener = listener;
}

let logFollowListener: ((message: LogFollowMessage) => void) | undefined;

export function setLogFollowListener(
	listener: ((message: LogFollowMessage) => void) | undefined,
): void {
	logFollowListener = listener;
}

// ============================================
// Svelte 5 Reactive State ($state)
// ============================================

// Auth state
let authState = $state.raw<
	{ success: boolean; auth_token?: string } | undefined
>(undefined);

// Config state
let configState = $state.raw<ConfigMessage | undefined>(undefined);

// Who last spoke for the config since this link was admitted: a pull speaks for
// `GET_CONFIG_KEYS`, the first push (the login snapshot) for every key.
let configHeard:
	| {
			readonly link: number;
			readonly admission: number;
			readonly by: "pull" | "push";
	  }
	| undefined;

// What the device last said about a key its field lock kept out of the store
// (`undefined`: absent). Nothing repeats it, so it is applied when the lock lets go.
let deferredConfig: Record<string, unknown> = {};
let audioPick: { asrc: string; echoed: boolean } | undefined;
let startConfigGeneration = 0;

// Status state (aggregated)
// A replacement stream or link must not inherit an earlier launch's Auto result.
const unknownLaunchAudio = {
	active_audio: undefined,
	audio_off_active: undefined,
	audio_mix_active: undefined,
	resolved_asrc: undefined,
	resolved_asrc_reason: undefined,
	resolved_asrc_candidates: undefined,
	pending_audio_follow_asrc: undefined,
} satisfies StatusResponse;

let statusState = $state.raw<
	| (StatusResponse & {
			is_streaming: boolean;
			wifi: WifiStatus;
			modems: ModemList;
	  })
	| undefined
>(undefined);

// Individual status components
let isStreamingState = $state<boolean>(false);
let streamingStatusReceipt = $state.raw<Receipt>();
let pendingStopBoundary = $state(0);
let sshState = $state.raw<StatusResponse["ssh"] | undefined>(undefined);
let availableUpdatesState = $state.raw<
	StatusResponse["available_updates"] | undefined
>(undefined);
// An update in flight OUTLIVES the socket that reported it: the device keeps
// applying packages across a backend restart, so the full-screen overlay must
// survive the drop and be REPLACED by the post-login initial push, never
// retracted by the gap in between. Two properties hold that today and are both
// load-bearing — the status merge preserves a field an incoming frame omits, so
// the reconnect safety hydrate cannot clear it by silence, and `resetState()`
// (which DOES clear this slot) is a test/logout seam that is deliberately NOT
// wired to `handleConnectionChange`. Do not call `resetState()` — or clear this
// slot piecemeal — on a socket close: an operator would watch the overlay
// vanish mid-update and read it as a failed or abandoned update.
// Locked by `main/Layout.updating-overlay.test.ts`.
let updatingState = $state.raw<StatusResponse["updating"]>(null);
let updateStateState = $state.raw<UpdateState | undefined>(undefined);
// `undefined` means no frame has carried the orchestrator block (an older
// backend), which is NOT the same fact as `phase: 'idle'`.
let updateOrchestratorState = $state.raw<
	UpdateOrchestratorWireState | undefined
>(undefined);

// Network state
let netifState = $state.raw<NetifMessage | undefined>(undefined);
let ethernetRoleOpPorts: readonly string[] = [];

/** Support is connection-scoped, never inherited from the cached netif merge. */
export function supportsEthernetRoleOp(name: string): boolean {
	return ethernetRoleOpPorts.includes(name);
}
let uplinksState = $state.raw<UplinksMessage | undefined>(undefined);
let uplinkDelivery = $state.raw<{
	readonly link: number;
	readonly rows: ReadonlyMap<
		string,
		{ readonly at: number; readonly observedAt: number }
	>;
}>();
// The read-only sharing-coexistence verdict. REPLACED wholesale, never merged:
// every check is an EXPLICIT tri-state, so a field-preserving merge would
// re-create the raise-but-never-lower latch those explicit values exist to
// prevent. `undefined` means no snapshot has arrived, which is distinct from a
// delivered payload whose checks read `unknown`.
let sharingDiagState = $state.raw<SharingDiag | undefined>(undefined);
// Replaced wholesale; re-served by the post-login push. `undefined` means no
// snapshot has arrived and must never render as available/healthy.
let uplinkSteeringState = $state.raw<UplinkSteeringStatus | undefined>(
	undefined,
);
let uplinkShaperState = $state.raw<UplinkShaperStatus | undefined>(undefined);
let wifiState = $state.raw<WifiStatus | undefined>(undefined);
let modemsState = $state.raw<ModemList | undefined>(undefined);
let previousLinkModems = $state.raw<string[]>([]);

// The whole BlueZ surface in one payload. `undefined` means no snapshot has
// arrived — distinct from a delivered `{available:false}`, which is the device
// positively naming a cause. The payload is REPLACED wholesale rather than
// merged: `paired`/`trusted`/`connected` are required booleans precisely so a
// device that disconnects can say so, and a field-preserving merge would
// re-create the latch those required fields exist to prevent.
let bluetoothState = $state.raw<BluetoothStatus | undefined>(undefined);

// Per-uplink srtla_send telemetry, folded into the `status` flow. `null` while
// srtla_send is not running or no fresh snapshot has arrived; `undefined` before
// the first status push. Links carry their own `stale` flag.
let linkTelemetryState = $state.raw<LinkTelemetryMessage | null | undefined>(
	undefined,
);

// Always-on audio level (device-quality-wave2 Todo 22). Fed by the main-WS
// `audio-level` broadcast the backend audio-meter bridge re-emits from the engine
// sidecar — drives the LiveView meter OUTSIDE a preview. `undefined` before the
// first event; an `unavailable` variant renders the meter's unavailable state.
let audioLevelState = $state.raw<AudioLevelMessage | undefined>(undefined);

// Live config-change transaction phase (wave-3 todo 12). Fed by the
// `config-change` broadcast; folded through the pure attempt-id fence so a
// phase from a superseded transaction can never render.
let configChangeState = $state.raw<ConfigChangeView>(undefined);

// System state
let deviceStatsState = $state.raw<DeviceStats | undefined>(undefined);
// Per-core encoder load, from the device's own privileged collector. `undefined`
// means no frame has arrived yet (a dev host never publishes this at all) — it is
// NOT the same as a delivered reading whose cores are all unavailable, which is a
// real device saying it has no readable interface.
let encoderLoadState = $state.raw<EncoderLoad | undefined>(undefined);
// Fan presence + PWM duty cycle, on its OWN broadcast (the `device-stats`
// payload is frozen by the S1 lock). `undefined` is the honest `unknown` state —
// a dev host is `isRealDevice()`-gated silent, and that silence IS the
// real-vs-mock seam, exactly as it is for `encoder-load`.
let fanState = $state.raw<FanReading | undefined>(undefined);
// CPU topology — the denominator `deviceStats.cpuLoad1` is unreadable without.
// A boot fact rather than a sample, so it arrives once and is re-served by the
// post-auth initial-state push. `undefined` and a delivered `cores: null` mean
// the same thing to a consumer (no denominator), which is why the derivation
// takes `number | null | undefined` and degrades to the raw load average.
let cpuInfoState = $state.raw<CpuInfo | undefined>(undefined);
let sensorsState = $state.raw<SensorsStatus | undefined>(undefined);
let revisionsState = $state.raw<Revisions | undefined>(undefined);
let pipelinesState = $state.raw<PipelinesMessage | undefined>(undefined);

// A pre-`{hardware, pipelines}` backend broadcasts the bare pipeline record, so
// the wrapper is rebuilt here. Each entry is parsed rather than asserted: an
// entry the schema rejects is dropped instead of being handed to consumers as a
// well-typed value it is not.
export function parseLegacyPipelines(data: unknown): PipelinesMessage {
	const hardware = hardwareTypeSchema.safeParse(
		(data as { hardware?: unknown } | null | undefined)?.hardware,
	);
	const pipelines: PipelinesMessage["pipelines"] = {};
	if (data && typeof data === "object") {
		for (const [id, entry] of Object.entries(data)) {
			const parsed = pipelineSchema.safeParse(entry);
			if (parsed.success) pipelines[id] = parsed.data;
		}
	}
	return {
		hardware: hardware.success ? hardware.data : "generic",
		pipelines,
	};
}
let capabilitiesState = $state.raw<CapabilitiesMessage | undefined>(undefined);
// Device-first unified source list (Wave 2, T6). Fed by the `sources` broadcast
// (backend T2) — the SAME seq/post-login-snapshot machinery as `pipelines`.
let sourcesState = $state.raw<SourcesMessage | undefined>(undefined);
let audioCodecsState = $state.raw<Record<string, { name: string }> | undefined>(
	undefined,
);

// Hotplug input picker (Task 34). `devices` is the live list; `activeInput` is
// the engine's current source (cerastream is the only engine).
let devicesState = $state.raw<CaptureDevice[]>([]);
let activeInputState = $state<string | undefined>(undefined);

// Relay state
let relaysState = $state.raw<RelayMessage | undefined>(undefined);

// Managed ingest slots (T18/T19): platform-pushed ingest endpoints mapped to
// selectable managed accounts, delivered via the `ingest.slots` broadcast. The
// operator's selection is persisted as `config.selected_ingest_endpoint`.
let managedIngestState = $state.raw<ManagedIngestAccount[]>([]);

type StartEvidenceKind =
	"config" | "netif" | "sources" | "capabilities" | "ingest.slots";
let startEvidenceLink = $state<Partial<Record<StartEvidenceKind, number>>>({});

function currentStartEvidence(kind: StartEvidenceKind): boolean {
	return startEvidenceLink[kind] === getLinkEpoch();
}

// Notifications state
let notificationsState = $state.raw<NotificationsMessage | undefined>(
	undefined,
);

// Kiosk state (DC-2). Persisted toggle + live polled state, pushed by the
// backend `kiosk` broadcast on every transition. The settings UI reads the
// live `state` field, not just `enabled`, so it never shows "running" on a
// failed unit.
let kioskState = $state.raw<KioskStatus | undefined>(undefined);

// Live per-add-on runtime state, keyed by id. The `addons` broadcast carries a
// PARTIAL map of only the changed add-ons, so it is merged per id, never replaced
// wholesale. Descriptors come from rpc.addons.list(); this tracks state only.
let addonsState = $state.raw<Record<string, AddonState>>({});

// Connection state
let connectionState = $state<ConnectionState>("disconnected");
let isConnectedState = $state<boolean>(false);

// Boot gate: latches true on first "connected" event OR first inbound message,
// then never reverts. Event-driven with NO timeout — remote first-connect is
// legitimately slow and must never be failed by a clock (Oracle Q7).
let connectionReadyState = $state<boolean>(false);

// ============================================
// Reactive Getters (Svelte 5 Pattern)
// ============================================

export function getAuth() {
	return authState;
}

export function getConfig(currentLinkOnly = false) {
	return !currentLinkOnly || currentStartEvidence("config")
		? configState
		: undefined;
}

/** Changes accepted by this tab, not identical echoes of its saved settings. */
export function getStartConfigGeneration(): number {
	return startConfigGeneration;
}

export function getStatus(currentLifecycleOnly = false) {
	return !currentLifecycleOnly || getLifecycleDelivery().link === getLinkEpoch()
		? statusState
		: undefined;
}

let stopProgressLink = $state<number | undefined>();
export function getDeviceStopProgress(): boolean {
	return (
		stopProgressLink === getLinkEpoch() &&
		getStatus(true)?.stream_lifecycle === "stopping"
	);
}

export function clearPasswordSetup(): void {
	if (statusState?.set_password) {
		statusState = { ...statusState, set_password: false };
	}
}

/**
 * Pending Stop pairs an admitted explicit true and a stopping phase only if
 * both are from the current link and follow the last false, idle or starting
 * receipt. An earlier false does not retire a later stopping observation; a
 * later false does. Superseded replies never supply either fact.
 */
export function getIsStreaming(confirmedForPendingStop = false): boolean {
	if (!confirmedForPendingStop) return isStreamingState;
	const link = getLinkEpoch();
	const lifecycle = getLifecycleDelivery();
	return (
		isStreamingState === true &&
		streamingStatusReceipt?.link === link &&
		streamingStatusReceipt.at > pendingStopBoundary &&
		lifecycle.link === link &&
		lifecycle.seq > pendingStopBoundary
	);
}

/** Only this socket's admitted stream facts can authorize a Live-bar Stop. */
export function getConfirmedLiveStopEpoch(): number | undefined {
	const link = getLinkEpoch();
	if (
		!isConnectedState ||
		isStreamingState !== true ||
		streamingStatusReceipt?.link !== link
	)
		return undefined;
	const delivery = getLifecycleDelivery();
	const lifecycle =
		delivery.link === link ? statusState?.stream_lifecycle : undefined;
	switch (lifecycle) {
		// Even with uncertain liveness, the current link's true flag allows asking.
		case "stop_failed":
		case "reconciling":
		case undefined:
		case "streaming":
		case "reconfiguring":
			break;
		// A newer live flag can precede the lifecycle update at the start edge.
		case "idle":
		case "starting":
			if (delivery.seq >= streamingStatusReceipt.at) return undefined;
			break;
		// A Stop is under way; the true flag is only retained.
		case "stopping":
			return undefined;
		default:
			// A new lifecycle must decide here whether it authorizes Stop.
			lifecycle satisfies never;
			return undefined;
	}
	return getStreamSessionEpoch();
}

export function getSsh() {
	return sshState;
}

export function getAvailableUpdates() {
	return availableUpdatesState;
}

export function getUpdating() {
	return updatingState;
}

export function getUpdateState() {
	return updateStateState;
}

export function getUpdateOrchestratorState():
	| UpdateOrchestratorWireState
	| undefined {
	return updateOrchestratorState;
}

export function getNetif(currentLinkOnly = false) {
	return !currentLinkOnly || currentStartEvidence("netif")
		? netifState
		: undefined;
}

export function getUplinks(): UplinksMessage | undefined {
	return uplinksState;
}

export function getSharingDiag(): SharingDiag | undefined {
	return sharingDiagState;
}

export function getUplinkSteering(): UplinkSteeringStatus | undefined {
	return uplinkSteeringState;
}

export function getUplinkShaper(): UplinkShaperStatus | undefined {
	return uplinkShaperState;
}

export function getWifi() {
	return wifiState;
}

function receiveModems(incoming: ModemList): void {
	modemsState = mergeModemList(modemsState, incoming);
	// A status-only update can inherit the last socket's path. Only a
	// descriptor confirms it again, even when the merged object is unchanged.
	if (previousLinkModems.length) {
		const pending = previousLinkModems.filter((id) => {
			const row = incoming[id];
			return row && !isModemDescriptor(row);
		});
		if (pending.length !== previousLinkModems.length)
			previousLinkModems = pending;
	}
}

export function getModems(currentOnly = false) {
	if (!currentOnly || !previousLinkModems.length || !modemsState)
		return modemsState;
	return Object.fromEntries(
		Object.entries(modemsState).filter(
			([id]) => !previousLinkModems.includes(id),
		),
	);
}

export function getBluetooth(): BluetoothStatus | undefined {
	return bluetoothState;
}

// Existing diagnostics can retain last-known data. A current reading must have
// arrived over this socket, not merely survived from before it reconnected.
let telemetryDelivery = $state.raw<Receipt>();

export function getLinkTelemetry(currentOnly = false) {
	if (currentOnly && telemetryDelivery?.link !== getLinkEpoch())
		return undefined;
	return linkTelemetryState;
}

/** Live admits only current-socket measurements and health observations. */
export function getLiveUplinkEvidence() {
	const link = getLinkEpoch();
	return {
		sender: telemetryDelivery?.link === link ? telemetryDelivery : undefined,
		health: uplinkDelivery?.link === link ? uplinksState : undefined,
		deliveries: uplinkDelivery?.link === link ? uplinkDelivery.rows : undefined,
	};
}

export function getAudioLevel() {
	return audioLevelState;
}

export function getConfigChange() {
	return configChangeState;
}

export function clearConfigChange(): void {
	configChangeState = undefined;
}

export function getSensors() {
	return sensorsState;
}

export function getDeviceStats() {
	return deviceStatsState;
}

export function getEncoderLoadSnapshot() {
	return encoderLoadState;
}

export function getFanSnapshot() {
	return fanState;
}

export function getCpuInfo() {
	return cpuInfoState;
}

export function getRevisions() {
	return revisionsState;
}

export function getPipelines() {
	return pipelinesState;
}

export function getCapabilities(currentLinkOnly = false) {
	return !currentLinkOnly || currentStartEvidence("capabilities")
		? capabilitiesState
		: undefined;
}

export function getSources(
	currentLinkOnly = false,
): SourcesMessage | undefined {
	return !currentLinkOnly || currentStartEvidence("sources")
		? sourcesState
		: undefined;
}

export function getAudioCodecs() {
	return audioCodecsState;
}

export function getDevices() {
	return devicesState;
}

export function getActiveInput() {
	return activeInputState;
}

export function getRelays() {
	return relaysState;
}

export function getManagedIngestAccounts(): readonly ManagedIngestAccount[];
export function getManagedIngestAccounts(
	currentLinkOnly: true,
): readonly ManagedIngestAccount[] | undefined;
export function getManagedIngestAccounts(
	currentLinkOnly = false,
): readonly ManagedIngestAccount[] | undefined {
	return !currentLinkOnly || currentStartEvidence("ingest.slots")
		? managedIngestState
		: undefined;
}

export function getSelectedIngestEndpoint(): string | undefined {
	return configState?.selected_ingest_endpoint;
}

export function getNotifications() {
	return notificationsState;
}

export function getKiosk() {
	return kioskState;
}

export function getAddons() {
	return addonsState;
}

export function getConnectionState() {
	return connectionState;
}

export function getIsConnected() {
	return isConnectedState;
}

/**
 * Whether the device has spoken to us at least once this page-load (first
 * "connected" event or first inbound message). Drives the boot shell's
 * "Connecting to device…" → live flip. Latches once; never reverts.
 */
export function getConnectionReady() {
	return connectionReadyState;
}

// ============================================
// Message Handlers
// ============================================

// Per-type drop-stale guard. The backend tags broadcasts with a top-level
// `seq` (lifted out in client.ts and forwarded here). Out-of-order or duplicate
// frames are ignored; lastSeen is reset on reconnect so a restarted server
// (seq back to 0) is accepted. Messages without `seq` bypass the guard.
const seqTracker = createSeqTracker();

/**
 * Handle incoming messages and update state
 */
function handleMessage(
	type: string,
	data: unknown,
	seq?: number,
	receipt?: Receipt,
): void {
	// Drop out-of-order/duplicate broadcasts for this type before applying.
	// Messages without `seq` (local/legacy, or reconnect safety-hydrate
	// dispatches) bypass the guard.
	if (seq !== undefined && seqTracker.shouldDrop(type, seq)) {
		return;
	}

	if (!connectionReadyState) connectionReadyState = true;

	switch (type) {
		case EVENT_PUSH: {
			if (
				!eventFeedListener ||
				!data ||
				typeof data !== "object" ||
				!("append" in data) ||
				!Array.isArray(data.append)
			)
				break;
			const events: DeviceEvent[] = [];
			for (const record of data.append) {
				const parsed = deviceEventSchema.safeParse(record);
				if (parsed.success) events.push(parsed.data);
			}
			if (events.length) eventFeedListener(events);
			break;
		}
		case "auth":
			authState = data as typeof authState;
			break;

		case "config": {
			// Lock-aware ingestion. The dirty-field registry is keyed on
			// ConfigMessage field names (max_br, acodec, delay, srtla_addr,
			// srt_latency, bitrate_overlay, resolution, framerate, ...). For each
			// field the server echoes: skip it if a stale optimistic lock guards
			// it (shouldIgnoreEchoReactive), otherwise apply it and reconcile the
			// lock (release once its RPC resolved and the server echoed the field).
			mergeConfig(data as ConfigMessage, "push");
			break;
		}

		case CONFIG_CLEAR_EVENT: {
			// The keys the device's last `config` write cleared. JSON dropped them
			// from that frame, so the merge above kept their old values.
			const parsed = configClearMessageSchema.safeParse(data);
			if (parsed.success) clearConfigKeys(parsed.data.keys);
			break;
		}

		case "status": {
			// Status fields are not currently registry-guarded: the dirty-field
			// registry only covers ConfigMessage fields (see the "config" case).
			// Status-owned toggles (BondToggle / AsyncSwitch) register their own
			// fields in T14, so this merge is left untouched to avoid double-guarding.
			// A push is received right here; a pulled answer carries its receipt.
			const received = receipt ?? receiveEvidence();
			const statusData = selectStatusFields(
				data as StatusResponse,
				received,
				isStreamingState,
			);
			if (statusData === undefined) break;
			const streamingChanged =
				statusData.is_streaming !== undefined &&
				statusData.is_streaming !== isStreamingState;
			const lifecycle = statusData.stream_lifecycle;
			if (
				statusData.is_streaming === false ||
				lifecycle === "idle" ||
				lifecycle === "starting"
			)
				pendingStopBoundary = received.at;
			const repeatedUncertainPhase =
				(lifecycle === "reconciling" || lifecycle === "stop_failed") &&
				lifecycle === getStatus(true)?.stream_lifecycle;
			if (
				streamingChanged ||
				("stream_lifecycle" in statusData &&
					lifecycle !== statusState?.stream_lifecycle)
			)
				noteStreamActivity();

			// Update individual states
			if (statusData.is_streaming !== undefined) {
				if (streamingChanged) noteStreamSessionBoundary();
				isStreamingState = statusData.is_streaming;
				// Admission proves provenance; connectivity is checked when Stop is used.
				streamingStatusReceipt = received;
			}
			if (statusData.ssh !== undefined) {
				sshState = preserveWireIdentity(sshState, statusData.ssh);
			}
			if (statusData.available_updates !== undefined) {
				availableUpdatesState = preserveWireIdentity(
					availableUpdatesState,
					statusData.available_updates,
				);
			}
			if (statusData.updating !== undefined) {
				updatingState = preserveWireIdentity(
					updatingState,
					statusData.updating,
				);
			}
			if (statusData.update_state !== undefined) {
				updateStateState = preserveWireIdentity(
					updateStateState,
					statusData.update_state,
				);
			}
			if (statusData.update_orchestrator !== undefined) {
				updateOrchestratorState = preserveWireIdentity(
					updateOrchestratorState,
					statusData.update_orchestrator,
				);
			}
			if (statusData.wifi !== undefined) {
				observeWifiModes({ status: statusData.wifi, previous: wifiState });
				wifiState = preserveWireIdentity(wifiState, statusData.wifi);
				noteWifiStatus(statusData.wifi);
			}
			if (statusData.modems !== undefined) {
				receiveModems(statusData.modems);
			}
			if (statusData.linkTelemetry !== undefined) {
				const next = preserveWireIdentity(
					linkTelemetryState,
					statusData.linkTelemetry,
				);
				if (
					next !== linkTelemetryState ||
					telemetryDelivery?.link !== received.link
				)
					telemetryDelivery = received;
				linkTelemetryState = next;
			}
			// Stop-edge retractions are selected above, with the same field provenance.
			// Store-and-forward buffering rides the engine `status` event bus (NOT
			// device-stats). undefined = no buffering field this frame (no-op).
			ingestBuffering(statusData.buffering);

			// Update aggregated status
			const nextStatus = {
				...statusState,
				// A new attempt can replace the previous one without an intervening
				// idle flag. Ordinary telemetry omits the launch snapshot.
				...(streamingChanged || lifecycle === "starting" || lifecycle === "idle"
					? unknownLaunchAudio
					: {}),
				// The engine's audio/encode sample always reports a known off mode.
				...("active_encode" in statusData && "audio_mix_active" in statusData
					? { audio_off_active: undefined }
					: {}),
				...statusData,
				// Stop authority travels with its lifecycle: a lifecycle frame without it has none.
				...("stream_lifecycle" in statusData &&
				!("stop_authority" in statusData)
					? { stop_authority: undefined }
					: {}),
				is_streaming: isStreamingState,
				wifi: wifiState ?? {},
				modems: modemsState ?? {},
			} as Exclude<typeof statusState, undefined>;
			if (
				statusState?.automatic_start_pending === true &&
				nextStatus.automatic_start_pending !== true
			)
				endAutomaticWait();
			statusState = preserveWireIdentity(statusState, nextStatus);
			noteStopHandbackEvidence(statusData, received);
			if ("stream_lifecycle" in statusData) {
				noteLifecycleDelivered(received);
				const flag = (data as StatusResponse).is_streaming;
				stopProgressLink =
					lifecycle === "stopping" &&
					(flag === undefined || typeof flag === "boolean")
						? received.link
						: undefined;
				// Invalidate even if a replacement live frame arrives before render
				// or the device has not published is_streaming=false yet. A live
				// apply-now edit, by contrast, keeps the same stream and Stop intent.
				if (
					lifecycle !== undefined &&
					lifecycle !== "streaming" &&
					lifecycle !== "reconfiguring" &&
					!repeatedUncertainPhase
				)
					noteStreamSessionBoundary();
			}
			const recoveredStart = settleStartRecoveryEvidence(statusData, received);
			if (recoveredStart !== undefined)
				supersedeStartingOptimism(recoveredStart);
			// Unlike the open confirmation, a confirmed Stop survives the
			// same stream's transition into stopping. Revoke on the admitted
			// boundary itself, even if Live is unmounted or has not rendered.
			if (
				statusData.is_streaming === false ||
				lifecycle === "idle" ||
				lifecycle === "starting" ||
				(lifecycle === "reconciling" && !repeatedUncertainPhase)
			)
				invalidateConfirmedStop();
			if (statusData.is_streaming === true) reconcileStreamingOptimism(true);
			break;
		}

		case "netif": {
			const previousLinkNetif = currentStartEvidence("netif")
				? netifState
				: undefined;
			startEvidenceLink.netif = getLinkEpoch();
			// Lock-aware ingestion for the `enabled` field only.
			// BondToggle registers per-interface locks as `enabled_${name}` via
			// markPending/onRpcResolved. Guard only `enabled` — all other fields
			// (tp, ip, error, mac, same_subnet_group,
			// tx_bps, rx_bps, dongle, router_cellular) flow through live without
			// registry interaction.
			//
			// This rebuilds each entry from an EXPLICIT allowlist rather than
			// spreading `entry`, so a field added to `netifEntrySchema` reaches the
			// store ONLY if it is added below too — omitting the measured rates is
			// why Bonded Links read `0 kbps` on a board pushing ~95 Mbit/s.
			//
			// The key set is AUTHORITATIVE on every frame. `netIfBuildMsg()` is the
			// only producer and it walks the whole interface map, so an ifname the
			// frame omits is an interface the kernel no longer reports as RUNNING.
			// Starting from the previous map preserved it forever instead: proven on
			// the bench by downing `eth1`, which vanished from the wire while the UI
			// went on rendering it at `192.168.8.100`. Per-FIELD merging is still
			// required (an entry legitimately omits optional fields), so the previous
			// value is read per key rather than seeded wholesale.
			const incoming = data as NetifMessage;
			ethernetRoleOpPorts = Object.entries(incoming)
				.filter(([, entry]) => entry?.ethRoleOp === true)
				.map(([name]) => name);
			const merged: NetifMessage = {};
			let netifChanged = false;
			for (const [ifname, entry] of Object.entries(incoming)) {
				if (!entry) continue;
				// An explicit `dongle: null` is the backend RETRACTING a dongle claim,
				// and it is the row's final frame — so the row goes NOW rather than
				// surviving until the interface itself stops being reported.
				if (entry.dongle === null) continue;
				const existing = previousLinkNetif?.[ifname] ?? ({} as NetifEntry);
				// Each optional field is spread ONLY when present so a tick that omits
				// it keeps the prior value via `...existing` (same as ip/error/mac).
				// same_subnet_group MUST be here or CollisionBands
				// never sees live data.
				const live: Partial<NetifEntry> = {
					tp: entry.tp,
					...(entry.ip !== undefined ? { ip: entry.ip } : {}),
					...(entry.error !== undefined ? { error: entry.error } : {}),
					...(entry.mac !== undefined ? { mac: entry.mac } : {}),
					...(entry.same_subnet_group !== undefined
						? { same_subnet_group: entry.same_subnet_group }
						: {}),
					...(entry.tx_bps !== undefined ? { tx_bps: entry.tx_bps } : {}),
					...(entry.rx_bps !== undefined ? { rx_bps: entry.rx_bps } : {}),
					...(entry.dongle ? { dongle: entry.dongle } : {}),
					...(entry.router_cellular
						? { router_cellular: entry.router_cellular }
						: {}),
					...(entry.usb_modem_net
						? { usb_modem_net: entry.usb_modem_net }
						: {}),
					// The backend states this on EVERY ethernet row, `uplink`
					// included, so the ordinary spread-when-present rule carries the
					// retraction too — absence means "not an ethernet row".
					...(entry.ethRole !== undefined ? { ethRole: entry.ethRole } : {}),
				};
				// An explicit `router_cellular: null` retracts the classification
				// WITHOUT retiring the row — the interface is still enumerated, it
				// merely stopped classifying. Deleting the key is what makes the
				// marker retractable at all: `...existing` would otherwise preserve
				// it forever, the `policy_route_missing` latch again.
				const retractRouterCellular = entry.router_cellular === null;
				const retractModemNet = entry.usb_modem_net === null;
				// Guard the `enabled` field through the dirty-field registry.
				const field = `enabled_${ifname}`;
				let nextEnabled = existing.enabled ?? entry.enabled;
				if (!shouldIgnoreEchoReactive(field, entry.enabled)) {
					reconcileReactive(field, entry.enabled, undefined, { strict: true });
					nextEnabled = entry.enabled;
				}
				const next: NetifEntry = {
					...existing,
					...live,
					enabled: nextEnabled,
				};
				if (retractRouterCellular) delete next.router_cellular;
				if (retractModemNet) delete next.usb_modem_net;
				if (entry.sampledAt !== undefined) next.sampledAt = entry.sampledAt;
				else delete next.sampledAt;
				// Restated on every frame: absent means no IPv6 use right now.
				if (entry.ipv6Eligible) next.ipv6Eligible = true;
				else delete next.ipv6Eligible;
				const previous = previousLinkNetif?.[ifname];
				const kept = preserveWireIdentity(previous, next);
				if (kept !== previous) netifChanged = true;
				merged[ifname] = kept;
			}
			// Same key-set authority as the modem merge: an interface the frame
			// dropped is a change even when every survivor is byte-identical.
			netifState =
				!netifChanged &&
				previousLinkNetif !== undefined &&
				Object.keys(merged).length === Object.keys(previousLinkNetif).length
					? previousLinkNetif
					: merged;
			break;
		}

		case "eth_role": {
			// An admitted role transition publishes ONE pending frame then ONE
			// terminal; the already-applied branch publishes its terminal DIRECTLY,
			// because nothing was dispatched and no NetworkManager answer will ever
			// settle. Both shapes land on a pending op — `osCommand` begins it before
			// the dispatch — so a terminal with no pending frame still settles here.
			// The key is built INLINE to match the sibling arms rather than importing
			// `main/network/` into `lib/rpc/`; the two spellings are pinned together
			// by a test that drives this handler and asserts through
			// `ethernetRoleOpKey`.
			const parsed = ethernetRoleMessageSchema.safeParse(data);
			if (parsed.success) {
				const outcome = parsed.data.eth_role;
				const key = `eth-role:${outcome.name}`;
				const current = getOperationTarget(key);
				const request = setEthernetRoleInputSchema.safeParse(current);
				if (outcome.op !== undefined) {
					if (!request.success || request.data.op !== outcome.op) break;
					// Matching echoes never replace the dispatch's attempt or deadline.
					if (outcome.pending === true) break;
				}
				if (outcome.pending === true) {
					// A same-target (or untargeted) echo must not restart the pending
					// entry; a different role is a new transition and replaces the target.
					const currentRole = request.success ? request.data.role : current;
					if (
						!isOperationPending(key) ||
						(currentRole !== undefined && currentRole !== outcome.role)
					)
						beginOperation(key, outcome.role);
				} else if (outcome.error !== undefined) {
					failOperation(key, outcome.error);
				} else if (outcome.success === true) {
					confirmOperation(key);
				}
			}
			break;
		}

		case "uplinks": {
			const records = data as UplinksMessage;
			const received = receiveEvidence();
			const previous =
				uplinkDelivery?.link === received.link
					? uplinkDelivery.rows
					: undefined;
			uplinkDelivery = {
				link: received.link,
				rows: new Map(
					records.flatMap(({ iface, signals }) => {
						const observedAt = Math.max(
							signals.activeAt ?? -1,
							signals.passiveAt ?? -1,
						);
						if (observedAt < 0) return [];
						const prior = previous?.get(iface);
						return [
							[
								iface,
								prior?.observedAt === observedAt
									? prior
									: { at: received.at, observedAt },
							],
						];
					}),
				),
			};
			uplinksState = records;
			break;
		}

		case "sharing_diag":
			sharingDiagState = data as SharingDiag;
			break;

		case "uplink-steering":
			uplinkSteeringState = data as UplinkSteeringStatus;
			break;

		case "uplink-shaper":
			uplinkShaperState = data as UplinkShaperStatus;
			break;

		case "uplink-flows-reset": {
			// TRANSIENT: the hard-down drain already happened, so it is never
			// hydrated and must never become a lingering slot. It is pushed as a
			// non-persistent notification — deduped by `name`, so a re-broadcast
			// for the same interface replaces the notice rather than stacking one.
			const reset = uplinkFlowsResetEventSchema.safeParse(data);
			if (!reset.success) break;
			pushNotification({
				name: `uplink-flows-reset:${reset.data.iface}`,
				type: "info",
				key: "notifications.uplinkFlowsReset",
				params: { iface: reset.data.iface },
				msg: `Client connections were reset on ${reset.data.iface}`,
				is_dismissable: true,
				is_persistent: false,
				duration: 8,
			});
			break;
		}

		case "audio-level":
			audioLevelState = data as AudioLevelMessage;
			break;

		case CONFIG_CHANGE_EVENT: {
			const parsed = configChangeStateSchema.safeParse(data);
			if (parsed.success) {
				configChangeState = reduceConfigChange(configChangeState, parsed.data);
			}
			break;
		}

		case "wifi": {
			// WiFi responses carry several shapes. The connect/new RESULT frames are
			// routed into the keyed async-operation store (the single feedback path
			// for the WifiSelectorDialog) — never a hardcoded toast here.
			const wifiData = data as {
				connect?: boolean | string[];
				device?: string | number;
				disconnect?: string;
				new?: { error?: string; success?: boolean; device?: string | number };
				hotspot?: WifiMessage["hotspot"];
				adapter_mode?: WifiMessage["adapter_mode"];
			};

			// Boolean connect result (saved network). The array ack (connect:
			// string[]) is a dispatch echo and is intentionally ignored.
			if (
				typeof wifiData.connect === "boolean" &&
				wifiData.device !== undefined
			) {
				const key = `wifi:${wifiData.device}`;
				if (wifiData.connect) {
					confirmOperation(key);
				} else {
					failOperation(key, "connect_failed");
				}
			}
			// New-network result.
			if (wifiData.new?.device !== undefined) {
				const key = `wifi:${wifiData.new.device}`;
				if (wifiData.new.success) {
					confirmOperation(key);
				} else if (wifiData.new.error) {
					failOperation(key, wifiData.new.error);
				}
			}
			observeWifiModes({ wifi: wifiData });
			if (wifiData.hotspot?.start) noteWifiStart(wifiData.hotspot.start);
			// Deferred hotspot reconfigure result. `hotspotConfigure` only acks the
			// dispatch; the real outcome arrives here and resolves the separate
			// `hotspot-config:${device}` key the HotspotDialog save op stays pending on.
			if (wifiData.hotspot?.config?.device !== undefined) {
				const config = wifiData.hotspot.config;
				const ownsDispatch = noteWifiConfig(config);
				// Entry-only missing tokens settle by RPC; transient refusals stay
				// pending while the same owner performs its one bounded retry.
				const shownToken = wifiState?.[String(config.device)]?.incarnation;
				// The key carries the dispatched token, so a withheld display token
				// cannot make this settle another radio's operation.
				if (
					ownsDispatch &&
					(shownToken === undefined || config.incarnation === shownToken) &&
					config.error !== "binding-required" &&
					!(
						config.error === "radio-changed" &&
						config.reason === "current-unobserved"
					)
				) {
					const key = wifiHotspotConfigOpKey(
						String(config.device),
						config.incarnation,
					);
					if (config.success) {
						confirmOperation(key);
					} else {
						failOperation(key, wifiFailureReason(config) ?? "failed");
					}
				}
			}
			const shownToken =
				wifiState?.[String(wifiData.adapter_mode?.device)]?.incarnation;
			// `begin` on the pending frame is deliberate: it re-arms the TTL and
			// makes a transition dispatched from ANOTHER client visible here too.
			if (
				wifiData.adapter_mode?.device !== undefined &&
				// Legacy call-only binding replies are not broadcast terminals.
				(seq !== undefined ||
					(wifiData.adapter_mode.error !== "binding-required" &&
						wifiData.adapter_mode.error !== "radio-changed")) &&
				(shownToken === undefined ||
					wifiData.adapter_mode.incarnation === shownToken)
			) {
				const key = wifiModeOpKey(
					String(wifiData.adapter_mode.device),
					wifiData.adapter_mode.incarnation,
				);
				const phase = getOperationPhase(key);
				const rearm =
					phase === "idle" || (phase !== "pending" && seq !== undefined);
				const call = wifiModeAttempt(key);
				const echo = call?.observe(wifiData.adapter_mode);
				const held = phase === "pending" ? getOperationTarget(key) : undefined;
				const target =
					typeof held === "object" && held && "mode" in held ? held.mode : held;
				if (wifiData.adapter_mode.pending === true) {
					beginOperation(
						key,
						call
							? echo
							: target === wifiData.adapter_mode.mode
								? held
								: wifiData.adapter_mode.mode,
						90_000, // Allow for admission and the device's 30 s activation watchdog.
					);
				} else if (wifiData.adapter_mode.error !== undefined) {
					if (rearm) beginOperation(key);
					failOperation(
						key,
						wifiFailureReason(wifiData.adapter_mode) ?? "failed",
					);
				} else if (wifiData.adapter_mode.success === true) {
					const mode = wifiData.adapter_mode.mode;
					if (rearm) beginOperation(key, mode);
					if (mode === undefined || target === undefined || target === mode)
						confirmOperation(key);
				}
			}
			break;
		}

		case "modems":
			// Modems data is usually part of status, but can come separately
			if (data && typeof data === "object") {
				receiveModems(data as ModemList);
			}
			break;

		case "bluetooth":
			if (data && typeof data === "object") {
				bluetoothState = data as BluetoothStatus;
			}
			break;

		case "sensors":
			sensorsState = preserveWireIdentity(sensorsState, data as SensorsStatus);
			break;

		case "device-stats":
			deviceStatsState = preserveWireIdentity(
				deviceStatsState,
				data as DeviceStats,
			);
			break;

		case "encoder-load":
			encoderLoadState = preserveWireIdentity(
				encoderLoadState,
				data as EncoderLoad,
			);
			break;

		case "fan":
			fanState = data as FanReading;
			break;

		case "cpu":
			cpuInfoState = data as CpuInfo;
			break;

		case "revisions":
			revisionsState = data as Revisions;
			break;

		case "pipelines":
			if (
				data &&
				typeof data === "object" &&
				"pipelines" in (data as Record<string, unknown>)
			) {
				pipelinesState = data as PipelinesMessage;
			} else {
				pipelinesState = parseLegacyPipelines(data);
			}
			break;

		case "capabilities":
			if (data && typeof data === "object") {
				capabilitiesState = data as CapabilitiesMessage;
				startEvidenceLink.capabilities = getLinkEpoch();
			}
			break;

		case "sources":
			if (data && typeof data === "object") {
				sourcesState = data as SourcesMessage;
				startEvidenceLink.sources = getLinkEpoch();
			}
			break;

		case "acodecs":
			audioCodecsState = data as Record<string, { name: string }>;
			break;

		case "devices": {
			// A device that drops out of a fresh broadcast was unplugged: retain it
			// flagged `lost` so the picker shows a disabled entry (and a switch to it
			// surfaces SOURCE_LOST) instead of silently vanishing.
			const msg = data as DevicesMessage;
			const incoming = msg.devices ?? [];
			const incomingIds = new Set(incoming.map((d) => d.input_id));
			const retainedLost: CaptureDevice[] = devicesState
				.filter((d) => !incomingIds.has(d.input_id))
				.map((d) => ({ ...d, lost: true }));
			devicesState = [...incoming, ...retainedLost];
			activeInputState = msg.active_input;
			break;
		}

		case "relays":
			relaysState = data as RelayMessage;
			break;

		case "ingest.slots": {
			// An authoritative array push (even empty) replaces the set; a non-array
			// payload is ignored so the store is never clobbered. parseIngestSlots
			// maps the wire payload, carrying the OBS-instance metadata (T17).
			const rawSlots = (data as { slots?: unknown })?.slots ?? data;
			if (Array.isArray(rawSlots)) {
				managedIngestState = parseIngestSlots(data);
				startEvidenceLink["ingest.slots"] = getLinkEpoch();
			}
			break;
		}

		// SINGULAR: the backend broadcasts `buildMsg("notification", …)`; the plural never hits the wire.
		case "notification": {
			// `show` adds/updates, and a replay naming its publisher is the whole list
			// of that process; typed `remove` drops by id. A malformed frame is skipped
			// rather than cast blindly into the store.
			const parsed = notificationsMessageSchema.safeParse(data);
			if (!parsed.success) break;
			const message = parsed.data;
			notificationsState = message;
			if (message.replay)
				replayNotifications(message.show ?? [], message.publisher);
			else
				for (const notification of message.show ?? [])
					pushNotification(notification);
			for (const entry of message.remove ?? []) {
				dismissNotification(entry.id);
			}
			if (message.settled && message.publisher)
				endEarlierNotifications(message.settled, message.publisher);
			break;
		}

		case "kiosk":
			// DC-2 live state. The backend pushes the full status on every kiosk
			// transition (toggle, start resolve, crash-loop auto-disable). Replace
			// wholesale — each broadcast carries the complete, authoritative status.
			if (data && typeof data === "object") {
				kioskState = data as KioskStatus;
			}
			break;

		case "addons":
			// Partial map of changed add-ons: merge per id so an untouched add-on's
			// state is preserved (mirrors the modem per-id merge above).
			if (data && typeof data === "object") {
				const merged = { ...addonsState };
				let changed = false;
				for (const [id, state] of Object.entries(
					data as Record<string, AddonState>,
				)) {
					if (isSameWireValue(addonsState[id], state)) continue;
					merged[id] = state;
					changed = true;
				}
				if (changed) addonsState = merged;
			}
			break;

		case "remote-control":
			// Device-control channel up/down (the second outbound WS to the cloud
			// hub). Pairing comes from `config.remote_key`, never this frame; read
			// defensively so a partial frame can't throw.
			if (data && typeof data === "object") {
				setControlChannelConnected(
					(data as { connected?: unknown }).connected === true,
				);
			}
			break;

		case "health":
			// Tri-state stream-liveness rollup (Task 13). Read-only: feeds the HUD
			// indicator + raises a transition toast; never drives restart logic.
			ingestStreamHealth(data);
			break;

		case "bitrate":
			// Bitrate updates during streaming
			if (configState && (data as { max_br?: number }).max_br) {
				if ((data as { max_br: number }).max_br !== configState.max_br)
					startConfigGeneration += 1;
				delete deferredConfig.max_br;
				configState = {
					...configState,
					max_br: (data as { max_br: number }).max_br,
				};
			}
			break;

		case LOG_FOLLOW_EVENT: {
			const parsed = logFollowMessageSchema.safeParse(data);
			if (parsed.success) {
				try {
					logFollowListener?.(parsed.data);
				} catch (error) {
					console.error("Log follow listener failed:", error);
				}
			}
			break;
		}

		case "log":
			// A legacy log file System Logs asked for: saved only while that open is still live.
			if (typeof data === "object" && data !== null) {
				deliverLegacyLog(
					data as { name: string; contents: string; request?: string },
				);
			}
			break;

		case "device.activeProfile":
			// Platform status-relay frame (TD-active-profile-ui-fanout). The device
			// broadcasts this to the platform hub for remote-control profile tracking,
			// and it fans out to all authenticated UI clients via subscriptions. The UI
			// has no consumer for this frame — it drives nothing in the frontend — so
			// we explicitly ignore it here with a no-op case to avoid the default
			// console.warn.
			break;

		default:
			console.warn("Unhandled message type:", type, data);
	}

	// Advance lastSeen after applying so the next stale/duplicate is dropped.
	if (seq !== undefined) {
		seqTracker.advance(type, seq);
	}
}

/** Test seam: the device-loop harness hands decoded socket frames to this handler. */
export const handleMessageForTest = handleMessage;

/**
 * Merge one config frame. The first one since this link was admitted starts
 * from nothing (do not carry an omitted source or server from the previous
 * socket into it), except what a pending field lock guards: a value whose write
 * is still in flight, or one whose differing echo the lock ignores here. The
 * pull also keeps the keys it never speaks for. Any later frame is partial.
 */
function mergeConfig(incoming: ConfigMessage, by: "pull" | "push"): void {
	const link = getLinkEpoch();
	const admission = getAdmissionEpoch();
	const heard =
		configHeard?.link === link && configHeard.admission === admission
			? configHeard.by
			: undefined;
	const partial = heard === "push" || heard === by;
	if (incoming.composition_revision !== undefined || !partial)
		noteCompositionRevision(incoming.composition_revision);
	const spokenFor = (key: string) =>
		!partial &&
		(by === "push" || GET_CONFIG_KEYS.some((listed) => listed === key));
	for (const key of Object.keys(deferredConfig))
		if (spokenFor(key)) delete deferredConfig[key];
	const merged: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(configState ?? {})) {
		// A revision describes the composition in this same snapshot, including off.
		if (
			key === "composition" &&
			incoming.composition_revision !== undefined &&
			incoming.composition === undefined
		)
			continue;
		const listed = Object.hasOwn(incoming, key);
		if (!spokenFor(key)) merged[key] = value;
		else if (listed ? isPending(key) : holdsValueReactive(key)) {
			merged[key] = value;
			if (!listed) deferredConfig[key] = undefined;
		}
	}
	let changed = Object.keys(configState ?? {}).some(
		(key) => !Object.hasOwn(merged, key),
	);
	for (const [field, value] of Object.entries(incoming)) {
		if (value === undefined) continue;
		if (
			shouldIgnoreEchoReactive(field, value) &&
			!clearIsShownReactive(field, merged[field])
		) {
			deferredConfig[field] = value;
			continue;
		}
		delete deferredConfig[field];
		if (field === "asrc" && audioPick && value === audioPick.asrc)
			audioPick.echoed = true;
		if (!Object.is(merged[field], value)) changed = true;
		merged[field] = value;
		reconcileReactive(field, value);
	}
	// Identity and orientation belong to one camera. Don't carry them into a new pick
	// while waiting for config_clear, but keep an explicitly repeated choice.
	if (by === "push") {
		const before = configState ?? {};
		const sourceChanged = merged.source !== before.source;
		if (sourceChanged && incoming.source_stable_id === undefined)
			delete merged.source_stable_id;
		if (
			(sourceChanged || isNewPick(before, merged)) &&
			incoming.source_orientation === undefined
		)
			delete merged.source_orientation;
	}
	if (changed) startConfigGeneration += 1;
	configState = merged as ConfigMessage;
	startEvidenceLink.config = link;
	configHeard = { link, admission, by: heard === "push" ? heard : by };
}

/**
 * Apply the device's last word on every key whose field lock has let go. A
 * clear needs no more than a lock that guards nothing; a value waits for the
 * lock itself, which is what keeps a stale echo out.
 */
function settleDeferredConfig(): void {
	for (const [key, value] of Object.entries(deferredConfig)) {
		if (value === undefined ? holdsValueReactive(key) : isPending(key))
			continue;
		delete deferredConfig[key];
		if (value === undefined) clearConfigKeys([key]);
		else if (!Object.is(Reflect.get(configState ?? {}, key), value)) {
			configState = { ...configState, [key]: value };
			startConfigGeneration += 1;
		}
	}
}

// The picker echo can precede its reply. Once both have arrived (or the
// device refused the pick), a later save must not wait for the lock timeout.
export function beginAudioPick(asrc: string) {
	const pick = { asrc, echoed: false };
	audioPick = pick;
	markPending("asrc", asrc);
	return (accepted: boolean) => {
		if (audioPick !== pick) return;
		audioPick = undefined;
		onRpcResolved("asrc");
		if (!accepted || pick.echoed) {
			reconcileReactive("asrc", configState?.asrc);
			settleDeferredConfig();
		}
	};
}

/**
 * Delete `keys` from the config store, releasing each one's field lock unless
 * a newer write for a value still holds it (see `reconcileClear`).
 */
function clearConfigKeys(keys: readonly string[]): void {
	for (const key of keys) {
		delete deferredConfig[key];
		reconcileClearReactive(key);
	}
	const current = configState;
	if (current === undefined || !keys.some((key) => Object.hasOwn(current, key)))
		return;
	const next = { ...current };
	for (const key of keys) Reflect.deleteProperty(next, key);
	configState = next;
	startConfigGeneration += 1;
}

/**
 * Apply a PULLED config (`streaming.getConfig`, the reconnect safety hydrate)
 * as a snapshot of the keys that procedure returns. The keys it carries merge
 * like a pushed `config`. A listed key it omits is absent on the device now, a
 * clear this tab may have missed while offline, so it is cleared unless a
 * pending field lock guards this tab's newer value, which then yields when that
 * lock lets go. A key the procedure never returns, such as `autostart`, is left
 * as it is.
 */
export function ingestPulledConfig(config: unknown): void {
	if (typeof config !== "object" || config === null) return;
	connectionReadyState = true;
	mergeConfig(config as ConfigMessage, "pull");
	const omitted = GET_CONFIG_KEYS.filter(
		(key) => (config as Record<string, unknown>)[key] === undefined,
	);
	for (const key of omitted)
		if (holdsValueReactive(key)) deferredConfig[key] = undefined;
	clearConfigKeys(omitted.filter((key) => !holdsValueReactive(key)));
}

/**
 * Apply a PULLED status snapshot (`rpc.status.getStatus()`) seq-less, so it
 * bypasses the per-type drop-stale guard. INVARIANT: a pull is authoritative and
 * must never be gated by push seq bookkeeping. Recovery seam for the stopping
 * watchdog and the reconnect hydrate.
 *
 * A pull is a FULL snapshot, so omitted lifecycle, active audio evidence and
 * automatic wait are unknown now, not unchanged. Partial pushes keep their
 * omitted fields.
 *
 * Real RPC producers carry dispatch and receipt through `pullStatusEvidence`.
 * Omitting provenance is only the synchronous snapshot/test ingestion seam;
 * it must never be used to ingest an awaited RPC answer.
 */
export function ingestPulledStatus(status: unknown, receipt?: Receipt): void {
	const snapshot =
		typeof status === "object" && status !== null
			? {
					stream_lifecycle: undefined,
					...unknownLaunchAudio,
					automatic_start_pending: undefined,
					stop_restart_required: undefined,
					stop_restart_recovered: undefined,
					stop_outcome_id: undefined,
					...status,
				}
			: status;
	handleMessage("status", snapshot, undefined, receipt);
}

export interface ReceivedStatus<T = unknown> {
	readonly status: T;
	readonly receipt: Receipt;
}

/** Stamp a pulled status answer at its receipt, before anyone holds it. */
export function receivePulledStatus<T>(
	status: T,
	dispatch?: RequestDispatch,
): ReceivedStatus<T> {
	return { status, receipt: receiveEvidence(dispatch) };
}

const AUTH_STORAGE_KEY = "auth";

function readStoredToken(): string | null {
	return typeof localStorage !== "undefined"
		? localStorage.getItem(AUTH_STORAGE_KEY)
		: null;
}

function clearStoredToken(rejectedToken: string): void {
	if (readStoredToken() === rejectedToken) {
		localStorage.removeItem(AUTH_STORAGE_KEY);
	}
}

async function runReconnectReauth(link: number): Promise<void> {
	const isCurrent = () => getLinkEpoch() === link && authStatusStore.value;
	const outcome = await reauthenticateAndHydrate({
		isCurrent,
		getStoredToken: readStoredToken,
		clearStoredToken,
		login: (token) => rpc.auth.login({ token, persistent_token: true }),
		onAuthenticated: () => {
			noteAuthenticatedLink(link);
			observeWifiModes("reconnected");
			pushNotification({
				name: "connection-recovered",
				type: "success",
				key: "notifications.connectionRecovered",
				msg: "Connection restored",
				is_dismissable: true,
				is_persistent: false,
				duration: 3,
			});
		},
		getConfig: () => rpc.streaming.getConfig(),
		getStatus: () => pullStatusEvidence(isCurrent),
		dispatch: (type, data) => {
			if (type === "status") {
				const answer = data as ReceivedStatus | undefined;
				if (answer !== undefined)
					ingestPulledStatus(answer.status, answer.receipt);
			} else if (type === "config") {
				ingestPulledConfig(data);
			} else {
				handleMessage(type, data);
			}
		},
		routeToLogin: markSessionExpired,
		onError: (error) => console.error("Reconnect re-auth failed:", error),
	});
	if (!isCurrent()) return;
	if (outcome === "hydrated") noteSessionRestored();
	if (outcome === "no-token") markSessionExpired();
	if (outcome === "unreachable") {
		// Keep the stored token; a transport failure is not a credential verdict.
		authStatusStore.set(false);
	}
}

/**
 * Handle connection state changes
 */
function handleConnectionChange(state: ConnectionState): void {
	const previous = connectionState;
	if (state !== "connected" || previous !== "connected") {
		ethernetRoleOpPorts = [];
	}
	connectionState = state;
	isConnectedState = state === "connected";

	// On the reconnect edge drop every still-pending OS-operation latch: the
	// post-reconnect getStatus hydrate (kicked by runReconnectReauth below) is
	// authoritative. Steady connected→connected ticks reconcile nothing.
	const link = getLinkEpoch();
	noteLinkState(state);
	if (getLinkEpoch() !== link) {
		previousLinkModems = Object.keys(modemsState ?? {});
		invalidateConfirmedStop();
		if (statusState?.automatic_start_pending === true) endAutomaticWait();
		// An unseen replacement must not inherit the previous link's audio fact or
		// automatic wait; its first frame omits a wait that is over.
		if (statusState)
			statusState = {
				...statusState,
				...unknownLaunchAudio,
				automatic_start_pending: undefined,
				// A replacement backend may not have finished its first USB scan.
				usb_devices: undefined,
				usb_events: undefined,
			};
	}
	reconcileOperationsOnReconnect(previous, state);

	if (state === "connected") {
		if (!connectionReadyState) connectionReadyState = true;
		// Reconnect edge: a server that restarted resets its seq to 0, so clear
		// all per-type lastSeen to accept the fresh sequence. Guarding on
		// `previous !== "connected"` keeps steady connected ticks inert.
		if (previous !== "connected") {
			seqTracker.resetOnReconnect();
			// Only an unconfigured device sends a setup prompt on socket open.
			// The previous socket's prompt is not evidence about this one.
			clearPasswordSetup();
			// The existing shell is the replay owner; initial sign-in is Layout's.
			if (authStatusStore.value) void runReconnectReauth(getLinkEpoch());
		}
	}
}

// ============================================
// Initialization
// ============================================

let isInitialized = false;

const LOCK_EXPIRY_TICK_MS = 1_000;
let lockExpiryTick: ReturnType<typeof setInterval> | undefined;

/**
 * Initialize subscriptions
 */
export function initSubscriptions(): void {
	if (isInitialized) return;
	isInitialized = true;

	// Set up message handler
	rpcClient.onMessage(handleMessage);

	// Set up connection handler
	rpcClient.onConnectionChange(handleConnectionChange);

	// Drive the dirty-field registry's TTL safety valve from the ingestion layer
	// so optimistic locks can never outlive FIELD_LOCK_TTL_MS even if a field is
	// never echoed back by the server.
	lockExpiryTick ??= setInterval(() => {
		expireReactive();
		settleDeferredConfig();
	}, LOCK_EXPIRY_TICK_MS);

	// Connect to server
	rpcClient.connect();
}

/**
 * Reset all state (for testing or logout)
 */
export function resetState(): void {
	invalidateConfirmedStop();
	if (statusState?.automatic_start_pending === true) endAutomaticWait();
	eventFeedListener = undefined;
	logFollowListener = undefined;
	authState = undefined;
	configState = undefined;
	noteCompositionRevision(undefined);
	configHeard = undefined;
	audioPick = undefined;
	deferredConfig = {};
	startConfigGeneration += 1;
	statusState = undefined;
	if (isStreamingState) noteStreamSessionBoundary();
	isStreamingState = false;
	streamingStatusReceipt = undefined;
	sshState = undefined;
	availableUpdatesState = undefined;
	updatingState = null;
	updateOrchestratorState = undefined;
	netifState = undefined;
	ethernetRoleOpPorts = [];
	uplinksState = undefined;
	uplinkDelivery = undefined;
	sharingDiagState = undefined;
	uplinkSteeringState = undefined;
	uplinkShaperState = undefined;
	wifiState = undefined;
	modemsState = undefined;
	previousLinkModems = [];
	linkTelemetryState = undefined;
	telemetryDelivery = undefined;
	audioLevelState = undefined;
	configChangeState = undefined;
	sensorsState = undefined;
	deviceStatsState = undefined;
	encoderLoadState = undefined;
	fanState = undefined;
	cpuInfoState = undefined;
	revisionsState = undefined;
	pipelinesState = undefined;
	capabilitiesState = undefined;
	sourcesState = undefined;
	audioCodecsState = undefined;
	relaysState = undefined;
	managedIngestState = [];
	startEvidenceLink = {};
	notificationsState = undefined;
	kioskState = undefined;
	addonsState = {};
	devicesState = [];
	activeInputState = undefined;
	connectionReadyState = false;
	resetPairingState();
	resetWifiAdapterModes();

	if (lockExpiryTick !== undefined) {
		clearInterval(lockExpiryTick);
		lockExpiryTick = undefined;
	}

	// Tear down the keyed async-operation store (sweep timer + effect root) for
	// test/logout symmetry — mirrors the per-field sync-state lifecycle.
	destroyAsyncOperations();
}

// ============================================
// Legacy API Compatibility
// ============================================

/**
 * Send a message (legacy API)
 * @deprecated Use rpc.* methods directly
 */
export function sendMessage(message: string): void {
	const parsed = JSON.parse(message);
	for (const [type, data] of Object.entries(parsed)) {
		rpcClient.sendLegacy(type, data);
	}
}

/**
 * Get the raw socket (legacy API)
 * @deprecated Use rpcClient directly
 */
export function getSocket(): WebSocket | null {
	return rpcClient.getSocket();
}

/**
 * Alias for backwards compatibility
 */
export const socket = {
	get send() {
		return (message: string) => {
			const ws = rpcClient.getSocket();
			if (ws?.readyState === WebSocket.OPEN) {
				ws.send(message);
			}
		};
	},
	get readyState() {
		return rpcClient.getSocket()?.readyState ?? WebSocket.CLOSED;
	},
};
