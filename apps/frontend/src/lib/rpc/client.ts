/**
 * ORPC Client for CeraUI Frontend
 *
 * Provides type-safe RPC calls to the backend via WebSocket.
 * Uses the AppContract from @ceraui/rpc for end-to-end type safety.
 */

import type {
	AddonDescriptor,
	AddonState,
	AllowCellularOnceInput,
	AutostartAfterUpdateInput,
	AutostartAfterUpdateOutput,
	AutostartOutput,
	BitrateInput,
	BitrateOutput,
	BluetoothDeviceInput,
	BluetoothMutationOutput,
	BluetoothScanStartInput,
	BluetoothScanStopInput,
	BluetoothStatus,
	BluetoothToggleInput,
	BluetoothToggleOutput,
	BluetoothTrustInput,
	ClaimCodeOutput,
	CompletePairingInput,
	CompletePairingOutput,
	EventBootRecord,
	EventListInput,
	EventListOutput,
	FccUnlockOptionsInput,
	FccUnlockOptionsOutput,
	GetEngineOutput,
	HotspotConfigInput,
	HotspotConfigOutput,
	HotspotPrepareInput,
	HotspotPrepareOutput,
	HotspotStartInput,
	HotspotToggleInput,
	HotspotToggleOutput,
	InstallUpdatesNowInput,
	KioskConfigureInput,
	KioskConfigureOutput,
	KioskOskInput,
	KioskStatus,
	KioskToggleOutput,
	ListDevicesOutput,
	LogAroundInput,
	LogAroundOutput,
	LogBootInfo,
	LogBundleManifest,
	LogClearAllOutput,
	LogExportInput,
	LogExportOutput,
	LogFollowStartInput,
	LogFollowStartOutput,
	LogFollowStopOutput,
	LogInput,
	LoginInput,
	LoginOutput,
	LogoutOutput,
	LogQueryInput,
	LogQueryOutput,
	LogRetention,
	LogStorage,
	LogStorageOutput,
	ModemApnHelpInput,
	ModemApnHelpOutput,
	ModemBandsInput,
	ModemBandsOutput,
	ModemCapabilitiesOutput,
	ModemConfigInput,
	ModemConfigOutput,
	ModemCredentialsInput,
	ModemCredentialsOutput,
	ModemGpsInput,
	ModemGpsOutput,
	ModemMutationAckInput,
	ModemMutationAckOutput,
	ModemMutationDecommissionInput,
	ModemMutationListOutput,
	ModemMutationRebaselineInput,
	ModemScanInput,
	ModemScanOutput,
	ModemSmsInput,
	ModemSmsOutput,
	ModemUssdInput,
	ModemUssdOutput,
	NetifConfigInput,
	NetifConfigOutput,
	OpenRouterAdminInput,
	OpenRouterAdminOutput,
	PreviewTokenOutput,
	RelayValidateInput,
	RelayValidateOutput,
	ReloadAudioDelayInput,
	ReloadAudioDelayOutput,
	RemoteConfigInput,
	Revisions,
	RevokeTokenInput,
	RevokeTokenOutput,
	SetAudioMixInput,
	SetAudioMixOutput,
	SetEthernetRoleInput,
	SetEthernetRoleOutput,
	SetFccUnlockInput,
	SetFccUnlockOutput,
	SetFiveGPreferenceInput,
	SetFiveGPreferenceOutput,
	SetIngestEnabledInput,
	SetIngestEnabledOutput,
	SetModemBandsInput,
	SetModemBandsOutput,
	SetModemCapabilityInput,
	SetModemCapabilityOutput,
	SetModemCredentialsInput,
	SetModemGpsInput,
	SetModemGpsOutput,
	SetPasswordInput,
	SetRouterControlInput,
	SetRouterControlOutput,
	SetRouterNetModeInput,
	SetRouterNetModeOutput,
	SetRouterSubnetInput,
	SetRouterSubnetOutput,
	SetSourceVisibilityInput,
	SetSourceVisibilityOutput,
	SetUsbModeInput,
	SetUsbModeOutput,
	SetWifiAdapterModeInput,
	SetWifiAdapterModeOutput,
	SetWifiCountryInput,
	SetWifiCountryOutput,
	SimPin2UnlockInput,
	SimPin2UnlockOutput,
	SimPukUnlockInput,
	SimPukUnlockOutput,
	SimUnlockInput,
	SimUnlockOutput,
	SshPersistentInput,
	StreamingConfigInput,
	StreamingSetConfigInput,
	StreamingSetConfigOutput,
	StreamingStartOutputExtended,
	StreamingStopOutput,
	SuccessResponse,
	SwitchAudioInput,
	SwitchAudioOutput,
	SwitchInputInput,
	SwitchInputOutput,
	SyslogInput,
	UpdateCapabilities,
	UpdateDetails,
	UpdateOutcome,
	UpdateOutcomeInput,
	UpdateSettings,
	UsbModeOptionsInput,
	UsbModeOptionsOutput,
	UssdCancelInput,
	UssdInitiateInput,
	UssdRespondInput,
	WifiAdapterModeStatus,
	WifiConnectInput,
	WifiDisconnectInput,
	WifiForgetInput,
	WifiNewInput,
	WifiOperationOutput,
	WifiScanInput,
} from "@ceraui/rpc/schemas";
import { LOG_FOLLOW_EVENT, LOG_FOLLOW_GAP_FROM } from "@ceraui/rpc/schemas";

import { getRpcSocketUrl } from "../env";
import { nextBackoffDelay } from "./backoff";
import { parseServerPing, shouldForceCloseHalfOpen } from "./half-open";
import { createHeartbeatTracker, HEARTBEAT_THRESHOLD_MS } from "./heartbeat";
import { NotSentError, RpcError, type RpcErrorEnvelope } from "./rpc-error";
import { CallTimeoutError, RPC_CALL_TIMEOUT_MS } from "./rpc-timeouts";
import { nextSocketEpoch } from "./socket-epoch.svelte";

export class ConnectionResetError extends Error {
	override readonly name = "ConnectionResetError";

	constructor(readonly path: readonly string[]) {
		super(`Connection reset while awaiting RPC: ${path.join(".")}`);
	}
}

/**
 * WebSocket connection state
 */
type ConnectionState = "connecting" | "connected" | "disconnected" | "error";

/**
 * RPC message types
 */
interface RPCRequest {
	id: string;
	path: string[];
	input?: unknown;
	composition_write?: unknown;
}

interface RPCResponse {
	id: string;
	result?: unknown;
	error?: RpcErrorEnvelope;
}

/**
 * Pending request tracker
 */
interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timeout: ReturnType<typeof setTimeout>;
	path: readonly string[];
}

/**
 * Event handler types
 */
type MessageHandler = (type: string, data: unknown, seq?: number) => void;
type ConnectionHandler = (state: ConnectionState) => void;

/**
 * RPC Client class
 */
class RPCClient {
	private socket: WebSocket | null = null;
	private connectionState: ConnectionState = "disconnected";
	private pendingRequests = new Map<string, PendingRequest>();
	private messageHandlers = new Set<MessageHandler>();
	private connectionHandlers = new Set<ConnectionHandler>();
	private requestIdCounter = 0;
	private reconnectAttempts = 0;
	/** Base reconnect delay (ms) — first retry waits ~this, jittered. */
	private reconnectDelay = 1000;
	/** Hard ceiling (ms ≈ 30s) for the exponential term before jitter. */
	private reconnectCap = 30000;
	private keepAliveInterval: ReturnType<typeof setInterval> | null = null;
	/** Pending auto-reconnect timer; cancelled by connect()/disconnect() so a manual
	 *  retry winning the backoff race supersedes the scheduled reconnect (a stale
	 *  timer firing against an already-open socket would falsely trip the invariant). */
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	/** Tracks last inbound frame time; drives half-open force-close (Task 14). */
	private heartbeatTracker = createHeartbeatTracker();

	/**
	 * Get WebSocket URL
	 */
	private getUrl(): string {
		return getRpcSocketUrl();
	}

	/**
	 * Generate unique request ID
	 */
	private generateId(): string {
		return `req_${++this.requestIdCounter}_${Date.now()}`;
	}

	/**
	 * Connect to WebSocket server
	 */
	connect(): void {
		// A connect() supersedes any scheduled auto-reconnect: cancel it first so a
		// stale backoff timer can't later fire against the socket this call opens.
		this.clearReconnectTimer();

		if (
			this.socket?.readyState === WebSocket.OPEN ||
			this.socket?.readyState === WebSocket.CONNECTING
		) {
			this.assertSingleSocketInvariant();
			return;
		}

		// NON_BROWSER_SOCKET_URL is "" — skip connecting outside a real browser
		// (SSR, vitest jsdom). Attempting new WebSocket("") throws Invalid URL.
		const url = this.getUrl();
		if (!url) {
			return;
		}

		this.setConnectionState("connecting");

		try {
			if (this.socket !== null) {
				this.stopKeepAlive();
				this.socket = null;
				this.rejectPendingRequests();
			}

			const socket = new WebSocket(url);
			this.socket = socket;

			socket.onopen = () => {
				if (this.socket !== socket) return;
				nextSocketEpoch();
				this.setConnectionState("connected");
				this.reconnectAttempts = 0;
				this.heartbeatTracker.recordTraffic(Date.now());
				this.startKeepAlive();
			};

			socket.onclose = () => {
				if (this.socket !== socket) return;
				this.socket = null;
				this.rejectPendingRequests();
				this.setConnectionState("disconnected");
				this.stopKeepAlive();
				this.handleReconnect();
			};

			socket.onerror = () => {
				if (this.socket !== socket) return;
				this.setConnectionState("error");
			};

			socket.onmessage = (event) => {
				if (this.socket !== socket) return;
				this.handleMessage(event.data);
			};
		} catch (error) {
			console.error("WebSocket connection error:", error);
			this.setConnectionState("error");
		}
	}

	/**
	 * Dev-only single-socket invariant guard. connect() reaching this point means a
	 * socket is already OPEN/CONNECTING, so a second caller is attempting a
	 * concurrent socket. Exactly one owner (initSubscriptions) may open the socket;
	 * a second owner is a connection-ownership bug this catches loudly. Inert
	 * in production — the folded-out branch keeps the idempotent early-return.
	 */
	private assertSingleSocketInvariant(): void {
		if (!import.meta.env.DEV) return;
		const message =
			"RPCClient single-socket invariant violated: connect() called while a socket is already open/connecting. Only initSubscriptions() may open the socket.";
		console.error(message);
		throw new Error(message);
	}

	/**
	 * Disconnect from WebSocket server
	 */
	disconnect(): void {
		this.clearReconnectTimer();
		this.stopKeepAlive();
		const socket = this.socket;
		this.socket = null;
		this.rejectPendingRequests();
		socket?.close();
		this.setConnectionState("disconnected");
	}

	private rejectPendingRequests(): void {
		for (const pending of this.pendingRequests.values()) {
			clearTimeout(pending.timeout);
			pending.reject(new ConnectionResetError(pending.path));
		}
		this.pendingRequests.clear();
	}

	/**
	 * Set connection state and notify handlers
	 */
	private setConnectionState(state: ConnectionState): void {
		this.connectionState = state;
		for (const handler of this.connectionHandlers) {
			handler(state);
		}
	}

	/**
	 * Handle reconnection.
	 *
	 * The transport retries FOREVER with jittered, capped exponential backoff —
	 * it never permanently gives up, so a device reboot or transient network blip
	 * always self-heals once connectivity returns. The "failed" banner is purely a
	 * UI affordance (connection-ux.svelte.ts) and does NOT halt this loop.
	 */
	private handleReconnect(): void {
		const delay = nextBackoffDelay(
			this.reconnectAttempts,
			this.reconnectDelay,
			this.reconnectCap,
		);
		this.reconnectAttempts++;

		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			console.warn(`Reconnecting... attempt ${this.reconnectAttempts}`);
			this.connect();
		}, delay);
	}

	/**
	 * Cancel a pending auto-reconnect timer, if any. Idempotent.
	 */
	private clearReconnectTimer(): void {
		if (this.reconnectTimer !== null) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
	}

	/**
	 * Start keep-alive interval
	 */
	private startKeepAlive(): void {
		this.keepAliveInterval = setInterval(() => {
			if (
				shouldForceCloseHalfOpen(
					this.heartbeatTracker,
					Date.now(),
					this.socket?.readyState,
				)
			) {
				console.warn(
					`Half-open socket: no inbound traffic for >${HEARTBEAT_THRESHOLD_MS}ms, forcing reconnect`,
				);
				this.socket?.close();
				return;
			}
			this.sendLegacy("keepalive", null);
		}, 10000);
	}

	/**
	 * Stop keep-alive interval
	 */
	private stopKeepAlive(): void {
		if (this.keepAliveInterval) {
			clearInterval(this.keepAliveInterval);
			this.keepAliveInterval = null;
		}
	}

	/**
	 * Handle incoming message
	 */
	private handleMessage(data: string): void {
		try {
			const parsed = JSON.parse(data);

			// Any inbound frame proves liveness, refuting half-open (Task 14).
			this.heartbeatTracker.recordTraffic(Date.now());

			// Server→client heartbeat ping: ack with a pong, never echo a ping.
			if (parsed && typeof parsed === "object" && "ping" in parsed) {
				if (parseServerPing((parsed as { ping: unknown }).ping)) {
					this.sendLegacy("pong", true);
					return;
				}
			}

			// Check if it's an RPC response
			if (parsed.id && (parsed.result !== undefined || parsed.error)) {
				this.handleRPCResponse(parsed as RPCResponse);
				return;
			}

			// Handle as legacy message. The broadcast envelope is
			// `{ [type]: data, seq?: N }` — `seq` is transport metadata, not a
			// message type, so it is lifted out and forwarded alongside each
			// type→data pair. Per-type drop-stale lives in the subscription layer
			// (subscriptions.svelte.ts → seq-guard); messages without `seq`
			// forward `undefined` and bypass the guard (backward-additive).
			const seq =
				typeof (parsed as { seq?: unknown }).seq === "number"
					? (parsed as { seq: number }).seq
					: undefined;
			for (const [type, value] of Object.entries(parsed)) {
				if (type === "id" || type === "seq" || type === LOG_FOLLOW_GAP_FROM)
					continue;
				// Private mode refusals are call replies; only sequenced terminals
				// belong to the transaction shared by all subscribed clients.
				if (
					seq === undefined &&
					type === "wifi" &&
					typeof value === "object" &&
					value !== null &&
					"adapter_mode" in value &&
					typeof value.adapter_mode === "object" &&
					value.adapter_mode !== null &&
					"error" in value.adapter_mode &&
					typeof value.adapter_mode.error === "string"
				)
					continue;
				const payload =
					type === LOG_FOLLOW_EVENT &&
					typeof value === "object" &&
					value !== null &&
					Object.hasOwn(parsed, LOG_FOLLOW_GAP_FROM)
						? { ...value, gapFrom: parsed[LOG_FOLLOW_GAP_FROM] }
						: value;
				for (const handler of this.messageHandlers) {
					handler(type, payload, seq);
				}
			}
		} catch (error) {
			console.error("Failed to parse message:", error);
		}
	}

	/**
	 * Handle RPC response
	 */
	private handleRPCResponse(response: RPCResponse): void {
		const pending = this.pendingRequests.get(response.id);
		if (!pending) {
			console.warn("Received response for unknown request:", response.id);
			return;
		}

		clearTimeout(pending.timeout);
		this.pendingRequests.delete(response.id);

		if (response.error) {
			pending.reject(new RpcError(response.error));
		} else {
			pending.resolve(response.result);
		}
	}

	/**
	 * Call an RPC procedure
	 */
	async call<T>(
		path: string[],
		input?: unknown,
		timeout = RPC_CALL_TIMEOUT_MS,
		onSent?: () => void,
	): Promise<T> {
		if (this.socket?.readyState !== WebSocket.OPEN) {
			throw new NotSentError();
		}

		const id = this.generateId();
		let request: RPCRequest = { id, path, input };
		if (
			path.join(".") === "streaming.setConfig" &&
			typeof input === "object" &&
			input !== null &&
			"composition_write" in input
		) {
			const { composition_write, ...config } = input;
			request = { id, path, input: config, composition_write };
		}

		return new Promise<T>((resolve, reject) => {
			const timeoutHandle = setTimeout(() => {
				this.pendingRequests.delete(id);
				reject(new CallTimeoutError(`Request timeout: ${path.join(".")}`));
			}, timeout);

			this.pendingRequests.set(id, {
				resolve: resolve as (value: unknown) => void,
				reject,
				timeout: timeoutHandle,
				path,
			});

			try {
				this.socket?.send(JSON.stringify(request));
			} catch (error) {
				clearTimeout(timeoutHandle);
				this.pendingRequests.delete(id);
				reject(error);
				return;
			}
			onSent?.();
		});
	}

	/**
	 * Send a legacy-style message
	 */
	sendLegacy(type: string, data: unknown): void {
		if (this.socket?.readyState !== WebSocket.OPEN) {
			console.warn("WebSocket not connected, message not sent:", type);
			return;
		}

		const message = { [type]: data };
		this.socket.send(JSON.stringify(message));
	}

	/**
	 * Add message handler
	 */
	onMessage(handler: MessageHandler): () => void {
		this.messageHandlers.add(handler);
		return () => this.messageHandlers.delete(handler);
	}

	/**
	 * Add connection state handler
	 */
	onConnectionChange(handler: ConnectionHandler): () => void {
		this.connectionHandlers.add(handler);
		return () => this.connectionHandlers.delete(handler);
	}

	/**
	 * Get current connection state
	 */
	getConnectionState(): ConnectionState {
		return this.connectionState;
	}

	/**
	 * Check if connected
	 */
	isConnected(): boolean {
		return this.connectionState === "connected";
	}

	/**
	 * Get raw socket (for backward compatibility)
	 */
	getSocket(): WebSocket | null {
		return this.socket;
	}
}

/**
 * Create a type-safe RPC proxy
 *
 * Creates a proxy that allows both property access (for nested routers)
 * and function calls (for procedures).
 *
 * Example:
 *   rpc.auth.login({ password: "xxx" }) - calls ['auth', 'login'] procedure
 *   rpc.system.reboot() - calls ['system', 'reboot'] procedure
 */
/**
 * Per-procedure client-call timeout overrides (dotted path → ms). Absent paths
 * use `RPCClient.call`'s 30s default.
 *
 * `streaming.start` awaits the backend's transactional launch AND its bounded
 * connect-retry (DEFAULT_START_RETRY_POLICY — up to a 60s total budget). The 30s
 * default would reject a still-valid in-flight start and drop the terminal typed
 * `failure` payload, so it is raised above the retry budget (and kept below the
 * 90s optimism start-watchdog, so the awaited reply stays the primary signal and
 * the watchdog is only the lost-signal backstop).
 *
 * `logs.previewBundle` and `logs.createBundle` run the support-bundle pipeline
 * up to its 60s device deadline before they reply.
 *
 * Storage and cleanup add 15s to the device bound and round up to 5s.
 * A regular command allows 30.25s including retirement; Rotate allows 30s.
 * Each journal scan, filesystem readout or legacy deletion allows 3.1s.
 * getStorage: disk usage + 4 readouts = 42.65s.
 * setRetention: 10s admission + 3 commands + 5 readouts = 116.25s.
 * deleteLegacyDebug: 10s admission + deletion + getStorage = 55.75s.
 * clearAll: 10s admission + 15s drain + 4 commands + Rotate + deletion
 *           + 4 readouts = 191.5s. Late settlement is not on the reply path.
 */
const PROCEDURE_TIMEOUT_MS: Readonly<Record<string, number>> = {
	"streaming.start": 75_000,
	"logs.previewBundle": 75_000,
	"logs.createBundle": 75_000,
	"logs.getStorage": 60_000,
	"logs.setRetention": 135_000,
	"logs.deleteLegacyDebug": 75_000,
	"logs.clearAll": 210_000,
};

/**
 * A live Apply answers once the engine settled it: at most 82 s on the device,
 * then a few more to look up its receipt. Giving up earlier would report a
 * change as failed that still goes through.
 */
const LIVE_APPLY_TIMEOUT_MS = 95_000;

function callTimeout(path: string[], input: unknown): number | undefined {
	const procedure = path.join(".");
	if (
		procedure === "streaming.setConfig" &&
		typeof input === "object" &&
		input !== null &&
		"apply_now" in input &&
		input.apply_now === true &&
		// The layout lane counts on the usual limit: at it, a waiting Stop goes
		// first (compositionWrites.svelte.ts).
		!Object.keys(input).some((field) => field.startsWith("composition"))
	)
		return LIVE_APPLY_TIMEOUT_MS;
	return PROCEDURE_TIMEOUT_MS[procedure];
}

function createRPCProxy<T extends object>(
	client: RPCClient,
	path: string[] = [],
): T {
	// Create a callable function that also supports property access
	const handler: ProxyHandler<(...args: unknown[]) => Promise<unknown>> = {
		// Handle function calls: rpc.auth.login(input)
		apply(_target, _thisArg, args) {
			const [input, onSent] = args;
			return client.call(
				path,
				input,
				callTimeout(path, input),
				typeof onSent === "function" ? () => onSent() : undefined,
			);
		},

		// Handle property access: rpc.auth or rpc.auth.login
		get(_target, prop: string | symbol) {
			if (typeof prop === "symbol") {
				return undefined;
			}

			// Special properties that shouldn't be proxied
			if (prop === "then" || prop === "catch" || prop === "finally") {
				return undefined;
			}

			// Create a nested proxy for the new path
			return createRPCProxy<object>(client, [...path, prop]);
		},
	};

	// Use a function as the proxy target so it can be called
	// biome-ignore lint/complexity/useArrowFunction: needs to be function for proxy apply
	const target = function () {
		/* proxy target only; never invoked directly */
	} as unknown as T;
	return new Proxy(target, handler as unknown as ProxyHandler<T>);
}

// Singleton client instance
export const rpcClient = new RPCClient();

// Mirrors the backend AddonManagerPhase union (modules/addons/manager.ts). No
// shared schema source exists for it, so it is kept in lockstep by hand.
export type AddonManagerPhase =
	| "disabled"
	| "pending"
	| "enabling"
	| "enabled"
	| "disabling"
	| "failed"
	| "auto_disabled";

export interface AddonListItem {
	descriptor: AddonDescriptor;
	state: AddonState;
	managerPhase: AddonManagerPhase;
}

export type AddonOpResult =
	| { success: true; phase: AddonManagerPhase }
	| { success: false; error: string };

/**
 * Type-safe RPC interface definition
 * Maps contract structure to callable async functions
 */
export interface TypedRPC {
	events: {
		list: (input: EventListInput) => Promise<EventListOutput>;
		boots: () => Promise<EventBootRecord[]>;
		clear: () => Promise<SuccessResponse>;
	};
	auth: {
		login: (input: LoginInput) => Promise<LoginOutput>;
		setPassword: (input: SetPasswordInput) => Promise<SuccessResponse>;
		logout: () => Promise<LogoutOutput>;
		revokeToken: (input: RevokeTokenInput) => Promise<RevokeTokenOutput>;
	};
	streaming: {
		start: (
			input: StreamingConfigInput,
			onSent?: () => void,
		) => Promise<StreamingStartOutputExtended>;
		stop: (
			input?: undefined,
			onSent?: () => void,
		) => Promise<StreamingStopOutput>;
		setBitrate: (input: BitrateInput) => Promise<BitrateOutput>;
		getPipelines: () => Promise<unknown>;
		getAudioCodecs: () => Promise<unknown>;
		getConfig: () => Promise<unknown>;
		setConfig: (
			input: StreamingSetConfigInput,
		) => Promise<StreamingSetConfigOutput>;
		setSourceVisibility: (
			input: SetSourceVisibilityInput,
		) => Promise<SetSourceVisibilityOutput>;
		// Dev-only mock hardware switcher
		setMockHardware: (input: {
			hardware: "jetson" | "n100" | "rk3588" | "generic";
		}) => Promise<{
			success: boolean;
			hardware?: "jetson" | "n100" | "rk3588" | "generic";
			error?: string;
		}>;
		getMockHardware: () => Promise<{
			hardware: "jetson" | "n100" | "rk3588" | "generic" | null;
			effectiveHardware: string;
			availableHardware: ("jetson" | "n100" | "rk3588" | "generic")[];
		}>;
		getEngine: () => Promise<GetEngineOutput>;
		listDevices: () => Promise<ListDevicesOutput>;
		switchInput: (input: SwitchInputInput) => Promise<SwitchInputOutput>;
		switchAudio: (input: SwitchAudioInput) => Promise<SwitchAudioOutput>;
		setAudioMix: (input: SetAudioMixInput) => Promise<SetAudioMixOutput>;
		reloadAudioDelay: (
			input: ReloadAudioDelayInput,
		) => Promise<ReloadAudioDelayOutput>;
	};
	modems: {
		getAll: () => Promise<unknown>;
		getApnHelp: (input: ModemApnHelpInput) => Promise<ModemApnHelpOutput>;
		getRadioHealth: () => Promise<
			Record<string, import("@ceraui/rpc/schemas").RadioHealth>
		>;
		configure: (input: ModemConfigInput) => Promise<ModemConfigOutput>;
		scan: (input: ModemScanInput) => Promise<ModemScanOutput>;
		unlockSim: (input: SimUnlockInput) => Promise<SimUnlockOutput>;
		unlockSimPin2: (input: SimPin2UnlockInput) => Promise<SimPin2UnlockOutput>;
		unlockSimPuk: (input: SimPukUnlockInput) => Promise<SimPukUnlockOutput>;
		setUsbMode: (input: SetUsbModeInput) => Promise<SetUsbModeOutput>;
		getUsbModeOptions: (
			input: UsbModeOptionsInput,
		) => Promise<UsbModeOptionsOutput>;
		/**
		 * The band surface. `getBands` is a pure read; `setBands` is the ONE
		 * mutation, and `bands: ['any']` is its reset — ModemManager offers no
		 * separate release verb, so there is deliberately no `resetBands` sibling
		 * to keep in agreement with it.
		 */
		getBands: (input: ModemBandsInput) => Promise<ModemBandsOutput>;
		setBands: (input: SetModemBandsInput) => Promise<SetModemBandsOutput>;
		/**
		 * The device-wide capability-module gates. `getCapabilities` also reports
		 * which modules this build ships, which is the only way a surface can tell
		 * "not implemented here" from "this hardware lacks it" — a modem row
		 * resolves both to `unavailable`.
		 *
		 * `setCapabilities` arms a PRECONDITION, never a capability: it cannot
		 * promote a module past `enabled` on an unprobed modem and cannot reach
		 * `certified` at all, so it bypasses no evidence gate.
		 */
		getCapabilities: () => Promise<ModemCapabilitiesOutput>;
		setCapabilities: (
			input: SetModemCapabilityInput,
		) => Promise<SetModemCapabilityOutput>;
		/**
		 * The router-WebUI login surface. All three answer the RESOLVED lock state
		 * and never the request, and none of them ever echoes a password back.
		 *
		 * `verifyCredentials` presents the stored login EXACTLY ONCE — there is no
		 * retry, because every dialect here counts a failed attempt toward a
		 * lockout the operator cannot clear.
		 */
		setCredentials: (
			input: SetModemCredentialsInput,
		) => Promise<ModemCredentialsOutput>;
		clearCredentials: (
			input: ModemCredentialsInput,
		) => Promise<ModemCredentialsOutput>;
		verifyCredentials: (
			input: ModemCredentialsInput,
		) => Promise<ModemCredentialsOutput>;
		/**
		 * Whether ModemManager ships an FCC-unlock procedure for this MODEL, and
		 * whether the operator opted in. A pure read of the same catalog the write
		 * gates on, so a toggle is never offered for a model the device refuses.
		 */
		getFccUnlock: (
			input: FccUnlockOptionsInput,
		) => Promise<FccUnlockOptionsOutput>;
		/**
		 * Opt this MODEL in or out. PER-MODEL, not per-unit: the mechanism is a
		 * `<vid>:<pid>` symlink, so it applies to every attached device matching it.
		 */
		setFccUnlock: (input: SetFccUnlockInput) => Promise<SetFccUnlockOutput>;
		/**
		 * Rank 5G against LTE. `applied` is the posture the device READ BACK, never
		 * the request — a radio is entitled to clamp a mode set it cannot honour,
		 * so a UI locks its selection to `applied` and to nothing else.
		 */
		setFiveGPreference: (
			input: SetFiveGPreferenceInput,
		) => Promise<SetFiveGPreferenceOutput>;
		/**
		 * Read the GNSS module's state and its CURRENT fix. There is no history and
		 * no upload: a fix exists only while it is on screen.
		 */
		getGps: (input: ModemGpsInput) => Promise<ModemGpsOutput>;
		setGps: (input: SetModemGpsInput) => Promise<SetModemGpsOutput>;
		/**
		 * Open a CeraUI-hosted session onto this dongle's OWN admin web UI.
		 *
		 * Answers a SAME-ORIGIN PATH, never the dongle's address — the operator's
		 * browser is not on the dongle's LAN, which is why the proxy exists. The
		 * device is named by its wire id, which the backend resolves to an
		 * INTERFACE; two identical units sharing one factory address are therefore
		 * told apart by the binding rather than by a destination nobody can
		 * disambiguate.
		 */
		openRouterAdmin: (
			input: OpenRouterAdminInput,
		) => Promise<OpenRouterAdminOutput>;
		setRouterControl: (
			input: SetRouterControlInput,
		) => Promise<SetRouterControlOutput>;
		/**
		 * Select one of the radio modes the dongle's OWN firmware advertised.
		 *
		 * Capability-gated on the device: a firmware that will not name a catalog
		 * is refused before any request document is built, and answers with the
		 * vendor's own error code rather than a generic failure.
		 */
		setRouterNetMode: (
			input: SetRouterNetModeInput,
		) => Promise<SetRouterNetModeOutput>;
		/**
		 * Move the dongle's LAN subnet. OPTIONAL HYGIENE, never a prerequisite —
		 * two same-model dongles sharing one factory subnet already bond. The
		 * device arms a durable rollback before the write and auto-restores when
		 * it cannot be reached at its new address.
		 */
		setRouterSubnet: (
			input: SetRouterSubnetInput,
		) => Promise<SetRouterSubnetOutput>;
		/**
		 * Read-only. This entry has no `sendSms`/`deleteSms` sibling and is not
		 * going to grow one — the backend grep-gates every such verb out of the
		 * modem surface, so a type here would be the only place the promise
		 * could quietly break.
		 */
		getSms: (input: ModemSmsInput) => Promise<ModemSmsOutput>;
		/**
		 * The gated USSD module. The three verbs are ONE session state machine:
		 * a verb that is illegal for the session's current state answers a typed
		 * refusal and dispatches nothing, and an LTE-only carrier refusal is
		 * reported as `lte-only-unsupported` rather than as a device limit.
		 */
		getUssd: (input: ModemUssdInput) => Promise<ModemUssdOutput>;
		ussdInitiate: (input: UssdInitiateInput) => Promise<ModemUssdOutput>;
		ussdRespond: (input: UssdRespondInput) => Promise<ModemUssdOutput>;
		ussdCancel: (input: UssdCancelInput) => Promise<ModemUssdOutput>;
		/** The modems an unconfirmed change holds, and the operator's three ways out. */
		listMutationBlocks: () => Promise<ModemMutationListOutput>;
		acknowledgeMutation: (
			input: ModemMutationAckInput,
		) => Promise<ModemMutationAckOutput>;
		decommissionMutation: (
			input: ModemMutationDecommissionInput,
		) => Promise<ModemMutationAckOutput>;
		rebaselineMutation: (
			input: ModemMutationRebaselineInput,
		) => Promise<ModemMutationAckOutput>;
	};
	wifi: {
		getStatus: () => Promise<unknown>;
		connect: (input: WifiConnectInput) => Promise<WifiOperationOutput>;
		disconnect: (input: WifiDisconnectInput) => Promise<WifiOperationOutput>;
		connectNew: (input: WifiNewInput) => Promise<WifiOperationOutput>;
		forget: (input: WifiForgetInput) => Promise<SuccessResponse>;
		scan: (input: WifiScanInput) => Promise<SuccessResponse>;
		hotspotStart: (input: HotspotStartInput) => Promise<HotspotToggleOutput>;
		hotspotStop: (input: HotspotToggleInput) => Promise<SuccessResponse>;
		hotspotPrepare: (
			input: HotspotPrepareInput,
		) => Promise<HotspotPrepareOutput>;
		hotspotConfigure: (
			input: HotspotConfigInput,
		) => Promise<HotspotConfigOutput>;
		setCountry: (input: SetWifiCountryInput) => Promise<SetWifiCountryOutput>;
		getAdapterModes: () => Promise<WifiAdapterModeStatus>;
		/**
		 * `accepted: true` promises a TERMINAL `wifi` → `adapter_mode` frame
		 * follows — never that the radio reached the mode.
		 */
		setAdapterMode: (
			input: SetWifiAdapterModeInput,
		) => Promise<SetWifiAdapterModeOutput>;
	};
	network: {
		getInterfaces: () => Promise<unknown>;
		configure: (input: NetifConfigInput) => Promise<NetifConfigOutput>;
		/**
		 * Declare a wired port's role. `{success:true}` means NetworkManager
		 * answered; the operator-visible settlement is the `eth_role` TERMINAL
		 * frame the device broadcasts (todo 8's contract), which is why the
		 * caller must NOT `confirmOnResolve` on this reply.
		 */
		setEthernetRole: (
			input: SetEthernetRoleInput,
		) => Promise<SetEthernetRoleOutput>;
		setIngestEnabled: (
			input: SetIngestEnabledInput,
		) => Promise<SetIngestEnabledOutput>;
	};
	/**
	 * The BlueZ operator surface. Every mutation answers the ONE shared
	 * `bluetoothMutationRefusalSchema` enum, so a surface renders a refusal the
	 * same way whichever verb produced it — there is deliberately no
	 * per-procedure error vocabulary to special-case.
	 */
	bluetooth: {
		getStatus: () => Promise<BluetoothStatus>;
		enable: (input: BluetoothToggleInput) => Promise<BluetoothToggleOutput>;
		disable: (input: BluetoothToggleInput) => Promise<BluetoothToggleOutput>;
		scanStart: (
			input: BluetoothScanStartInput,
		) => Promise<BluetoothMutationOutput>;
		scanStop: (
			input: BluetoothScanStopInput,
		) => Promise<BluetoothMutationOutput>;
		pair: (input: BluetoothDeviceInput) => Promise<BluetoothMutationOutput>;
		trust: (input: BluetoothTrustInput) => Promise<BluetoothMutationOutput>;
		forget: (input: BluetoothDeviceInput) => Promise<BluetoothMutationOutput>;
		connect: (input: BluetoothDeviceInput) => Promise<BluetoothMutationOutput>;
		disconnect: (
			input: BluetoothDeviceInput,
		) => Promise<BluetoothMutationOutput>;
	};
	system: {
		getRevisions: () => Promise<Revisions>;
		getSensors: () => Promise<unknown>;
		getLog: (input?: LogInput) => Promise<unknown>;
		getSyslog: (input?: SyslogInput) => Promise<unknown>;
		poweroff: () => Promise<SuccessResponse>;
		reboot: () => Promise<SuccessResponse>;
		startUpdate: () => Promise<SuccessResponse>;
		updateOutcome: (input: UpdateOutcomeInput) => Promise<UpdateOutcome>;
		checkForUpdates: () => Promise<SuccessResponse>;
		sshStart: () => Promise<SuccessResponse>;
		sshStop: () => Promise<SuccessResponse>;
		sshSetPersistent: (input: SshPersistentInput) => Promise<SuccessResponse>;
		sshResetPassword: () => Promise<{ success: boolean; password?: string }>;
		getCloudProviders: () => Promise<unknown>;
		setRemoteConfig: (input: RemoteConfigInput) => Promise<SuccessResponse>;
		setAutostart: (input: { autostart: boolean }) => Promise<AutostartOutput>;
		setAutostartAfterUpdate: (
			input: AutostartAfterUpdateInput,
		) => Promise<AutostartAfterUpdateOutput>;
		kioskStatus: () => Promise<KioskStatus>;
		kioskStart: () => Promise<KioskToggleOutput>;
		kioskStop: () => Promise<KioskToggleOutput>;
		kioskConfigure: (
			input: KioskConfigureInput,
		) => Promise<KioskConfigureOutput>;
		kioskOsk: (input: KioskOskInput) => Promise<SuccessResponse>;
		mintPreviewToken: () => Promise<PreviewTokenOutput>;
		getUpdateSettings: () => Promise<UpdateSettings>;
		setUpdateSettings: (input: UpdateSettings) => Promise<UpdateSettings>;
		getUpdateCapabilities: () => Promise<UpdateCapabilities>;
		getUpdateDetails: () => Promise<UpdateDetails>;
		checkUpdatesNow: () => Promise<SuccessResponse>;
		installUpdatesNow: (
			input?: InstallUpdatesNowInput,
		) => Promise<SuccessResponse>;
		allowCellularOnce: (
			input: AllowCellularOnceInput,
		) => Promise<SuccessResponse>;
	};
	ui: {
		heartbeat: () => Promise<SuccessResponse>;
	};
	status: {
		getStatus: () => Promise<unknown>;
		getRelays: () => Promise<unknown>;
	};
	relay: {
		validate: (input: RelayValidateInput) => Promise<RelayValidateOutput>;
	};
	notifications: {
		getPersistent: () => Promise<unknown>;
		dismiss: (input: { name: string }) => Promise<SuccessResponse>;
	};
	logs: {
		query: (input: LogQueryInput) => Promise<LogQueryOutput>;
		around: (input: LogAroundInput) => Promise<LogAroundOutput>;
		boots: () => Promise<LogBootInfo[]>;
		followStart: (input: LogFollowStartInput) => Promise<LogFollowStartOutput>;
		followStop: () => Promise<LogFollowStopOutput>;
		getStorage: () => Promise<LogStorage>;
		setRetention: (input: LogRetention) => Promise<LogStorageOutput>;
		deleteLegacyDebug: () => Promise<LogStorageOutput>;
		clearAll: () => Promise<LogClearAllOutput>;
		createExport: (input: LogExportInput) => Promise<LogExportOutput>;
		previewBundle: () => Promise<LogBundleManifest>;
		createBundle: () => Promise<LogExportOutput>;
	};
	pairing: {
		generateClaimCode: () => Promise<ClaimCodeOutput>;
		completePairing: (
			input: CompletePairingInput,
		) => Promise<CompletePairingOutput>;
	};
	addons: {
		list: () => Promise<{ addons: AddonListItem[] }>;
		install: (input: {
			id: string;
			userConfig?: Record<string, unknown>;
		}) => Promise<AddonOpResult>;
		uninstall: (input: { id: string }) => Promise<AddonOpResult>;
		getStatus: (input: { id: string }) => Promise<AddonListItem | null>;
	};
	// Dev-only: registered on the backend ONLY when NODE_ENV !== "production".
	// Absent in production builds — guard usage with the optional chain.
	dev?: {
		emit: (input: {
			type: string;
			payload: unknown;
		}) => Promise<{ success: boolean }>;
	};
}

/**
 * Type-safe RPC interface
 * Usage: await rpc.auth.login({ password: "xxx" })
 */
export const rpc: TypedRPC = createRPCProxy<TypedRPC>(rpcClient);

/**
 * Initialize the RPC client
 */
export function initRPC(): void {
	rpcClient.connect();
}

/**
 * Export types
 */
export type { ConnectionHandler, ConnectionState, MessageHandler };
