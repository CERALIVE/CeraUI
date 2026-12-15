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

/* Remote */
/*
  A brief remote protocol version history:
  1 - initial remote release
  2 - CeraLive password setting feature
  3 - apt update feature
  4 - ssh manager
  5 - wifi manager
  6 - notification sytem
  7 - support for config.bitrate_overlay
  8 - support for netif error
  9 - support for the get_log command
  10 - support for the get_syslog command
  11 - support for the asrc and acodec settings
  12 - support for receiving relay accounts and relay servers
  13 - wifi hotspot mode
  14 - support for the modem manager
  15 - support for BCRPT
  16 - support for autostart
*/

import {
	CLOUD_PROVIDERS,
	type CloudProviderEndpoint,
	type ProviderSelection,
	type SubscriptionStatus,
} from "@ceraui/rpc/schemas";
import WebSocket, { type RawData } from "ws";

import { logger } from "../../helpers/logger.ts";
import { ACTIVE_TO } from "../../helpers/shared.ts";
import { getms } from "../../helpers/time.ts";
import { extractMessage } from "../../helpers/types.ts";
import { shouldUseMocks } from "../../mocks/mock-service.ts";
import { broadcastConfig } from "../../rpc/config-broadcast.ts";
import { getConfig, saveConfig } from "../config.ts";
import { dnsCacheResolve, dnsCacheValidate } from "../network/dns.ts";
import { queueUpdateGw } from "../network/gateways.ts";
import {
	DEVICE_TOKEN_PUBLIC_KEY_ENV,
	verifyStubDeviceToken,
} from "../pairing/device-token.ts";
import { setup } from "../setup.ts";
import { isRealDevice } from "../system/device-detection.ts";
import { addAuthedSocket } from "../ui/auth.ts";
import { type StatusResponseMessage, sendInitialStatus } from "../ui/status.ts";
import {
	broadcastMsg,
	broadcastMsgLocal,
	deleteSocketSenderId,
	getLastActive,
	handleMessage,
	type Message,
	markConnectionActive,
	setSocketSenderId,
} from "../ui/websocket-server.ts";
import {
	buildRelaysMsg,
	clearCachedRelays,
	handleRemoteRelays,
	type ValidateRemoteRelaysMessage,
} from "./remote-relays.ts";
import {
	projectRemoteConfig,
	projectRemoteStatus,
	projectRemoteWifiFrame,
} from "./remote-status.ts";
import { buildRemoteWsUrl } from "./remote-url.ts";

type RemoteAuthEncoderMessage = {
	"auth/encoder": unknown;
};

type RemoteMessage = ValidateRemoteRelaysMessage | RemoteAuthEncoderMessage;

/** Proto-v16 `auth/encoder` payload presented on every remote reconnect. */
export type AuthEncoderPayload = {
	key: string;
	version: number;
	sub_status?: SubscriptionStatus;
};

/**
 * Build the `auth/encoder` payload presented on every remote reconnect.
 *
 * The stored credential (`config.remote_key`) IS the authentication material:
 * for a paired device it is the platform-issued device token (ADR-0006); for an
 * unpaired/legacy device it is the opaque operator key. The same `key` field
 * carries either, so the channel keeps working unchanged.
 *
 * When the credential parses as a device token, its `sub_status` claim is read
 * locally (no DB round-trip, via {@link verifyStubDeviceToken}) and presented
 * alongside the key so the server learns the device's subscription standing at
 * authentication time. Whether that claim is TRUSTED is gated on
 * `PASETO_PUBLIC_KEY` (ADR-0006 D2): when the Ed25519 public key is provisioned
 * the claim is read only after a REAL `v4.public` signature check — a forged,
 * unsigned, expired, or wrong-key token is refused and presents `key` + `version`
 * alone; when no key is provisioned the MVP opaque path validates the claim shape
 * and the `iat`/`exp` window WITHOUT a signature check (key-absent fallback). A
 * legacy opaque key reads back no claims either way, so only `key` + `version`
 * are sent — backward-compatible.
 *
 * Edge E-1: `sub_status` reflects subscription standing AT TOKEN ISSUANCE, not
 * live billing state. Real-time enforcement is bounded by the token's `exp` plus
 * a re-pair: a subscription lapse mid-token is not observed on the channel until
 * the token expires and the device re-pairs. Mid-token revocation is explicitly
 * out of scope this cycle (no token refresh/revocation path).
 */
export function buildAuthEncoderPayload(
	credential: string,
	version: number,
	now: number = Date.now(),
): AuthEncoderPayload {
	const claims = verifyStubDeviceToken(credential, now);
	if (claims) {
		return { key: credential, version, sub_status: claims.sub_status };
	}
	return { key: credential, version };
}

/** `status.remote` error code telling clients the device must re-pair (D3). */
export const REMOTE_REPAIR_STATUS = "repair";

/**
 * Whether real PASETO Ed25519 verification is live — the D3 trigger. Mirrors the
 * gate in {@link ../pairing/device-token.ts}: a non-blank `PASETO_PUBLIC_KEY`
 * (presence, not any baked default) selects real verification.
 */
export function isPasetoVerificationActive(): boolean {
	return Boolean(process.env[DEVICE_TOKEN_PUBLIC_KEY_ENV]?.trim());
}

export function isProductionRuntime(): boolean {
	return process.env.NODE_ENV === "production";
}

export type RemoteRepairReason = "tokenless-on-paseto-activation";

export type RemoteAuthDecision =
	| { action: "present"; payload: AuthEncoderPayload }
	| { action: "force-repair"; reason: RemoteRepairReason };

export type RemoteAuthDecisionOptions = {
	readonly isRealDevice?: boolean;
};

function shouldFailClosedRemoteAuth(
	options: RemoteAuthDecisionOptions,
): boolean {
	return (
		isPasetoVerificationActive() ||
		isProductionRuntime() ||
		options.isRealDevice === true
	);
}

/**
 * Fork between "grant control" and "route to re-pair" for a stored credential
 * under the current PASETO gate (ADR-0006 D3). A credential that verifies as a
 * device token is presented; once real verification is live, one that does NOT
 * verify is a paired-but-tokenless device and is forced to re-pair instead of
 * presenting a dead credential the platform would silently reject (lockout).
 * Below the gate, an unverifiable credential is a legacy opaque key and is still
 * presented, so the key-less fleet keeps working (backward-compatible MVP path).
 */
export function resolveRemoteAuthDecision(
	credential: string,
	version: number,
	now: number = Date.now(),
	options: RemoteAuthDecisionOptions = {},
): RemoteAuthDecision {
	const pasetoActive = isPasetoVerificationActive();
	if (!pasetoActive && shouldFailClosedRemoteAuth(options)) {
		return { action: "force-repair", reason: "tokenless-on-paseto-activation" };
	}

	const claims = verifyStubDeviceToken(credential, now);

	if (claims === null && shouldFailClosedRemoteAuth(options)) {
		return { action: "force-repair", reason: "tokenless-on-paseto-activation" };
	}

	return {
		action: "present",
		payload: claims
			? { key: credential, version, sub_status: claims.sub_status }
			: buildAuthEncoderPayload(credential, version, now),
	};
}

const DEFAULT_PROTOCOL_VERSION = 16;
const DEFAULT_PROVIDER_ID: ProviderSelection = "ceralive";

/**
 * Get the current provider endpoint configuration
 */
function getCurrentProvider(config = getConfig()): CloudProviderEndpoint {
	const providerId = config.remote_provider ?? DEFAULT_PROVIDER_ID;

	// Handle custom provider
	if (providerId === "custom" && config.custom_provider) {
		return {
			id: "custom",
			name: config.custom_provider.name,
			host: config.custom_provider.host,
			path: config.custom_provider.path ?? "/ws/remote",
			secure: config.custom_provider.secure ?? true,
			cloudUrl: config.custom_provider.cloudUrl,
		};
	}

	// Find predefined provider
	const provider = CLOUD_PROVIDERS.find((p) => p.id === providerId);
	if (provider) {
		return provider;
	}

	// Fallback to default (CeraLive)
	const defaultProvider = CLOUD_PROVIDERS[0];
	if (!defaultProvider) {
		throw new Error("No cloud providers configured");
	}
	return defaultProvider;
}

// Setup overrides take precedence over provider config
const remoteProtocolVersion =
	setup.remote_protocol_version ?? DEFAULT_PROTOCOL_VERSION;
const remoteTimeout = 5000;
const remoteConnectTimeout = 10000;

let remoteWs: WebSocket | undefined;
let remoteStatusHandled = false;
// The newest connect attempt; an older one still awaiting DNS gives way to it.
let remoteConnectAttempt = 0;

export function getRemoteWebSocket() {
	return remoteWs;
}

function handleRemote(conn: WebSocket, msg: RemoteMessage, key: string) {
	for (const type in msg) {
		switch (type) {
			case "auth/encoder": {
				const value = extractMessage<RemoteAuthEncoderMessage, typeof type>(
					msg,
					type,
				);
				if (value === true) {
					addAuthedSocket(conn);
					sendInitialStatus(conn, "legacy-remote");
					broadcastMsgLocal(
						"status",
						{ remote: true } satisfies StatusResponseMessage,
						getms() - ACTIVE_TO,
					);
					logger.info("remote: authenticated");
				} else {
					broadcastMsgLocal(
						"status",
						{ remote: { error: "key" } } satisfies StatusResponseMessage,
						getms() - ACTIVE_TO,
					);
					remoteStatusHandled = true;
					conn.terminate();
					logger.warn("remote: invalid key");
				}
				break;
			}
			case "relays":
				if (getConfig().remote_key !== key) break;
				handleRemoteRelays(
					extractMessage<ValidateRemoteRelaysMessage, typeof type>(msg, type),
				);
				break;
		}
	}
}

function remoteHandleMsg(conn: WebSocket, msg: RawData, key: string) {
	try {
		const parsedMessage = JSON.parse(String(msg)) as {
			id: string;
		} & ({ remote?: RemoteMessage } | Message);
		if ("remote" in parsedMessage && parsedMessage.remote) {
			handleRemote(conn, parsedMessage.remote, key);
			delete parsedMessage.remote;
		}

		if (Object.keys(msg).length >= 1) {
			setSocketSenderId(conn, parsedMessage.id);
			handleMessage();
			deleteSocketSenderId(conn);
		}

		markConnectionActive(conn);
	} catch (err) {
		if (err instanceof Error) {
			logger.error(`Error handling remote message: ${err.message}`);
		}
	}
}

let remoteConnectTimer: ReturnType<typeof setTimeout> | undefined;

function remoteRetry() {
	queueUpdateGw();
	remoteConnectTimer = setTimeout(remoteConnect, 1000);
}

function remoteClose() {
	remoteRetry();

	remoteWs = undefined;

	if (!remoteStatusHandled) {
		broadcastMsgLocal(
			"status",
			{ remote: { error: "network" } },
			getms() - ACTIVE_TO,
		);
	}
}

/**
 * Execute the D3 forced re-pair (ADR-0006): clear+persist the dead credential so
 * the device drops to the unpaired floor and surfaces re-pairing locally, then
 * push the re-pair status. `remoteStatusHandled` is latched first so the
 * follow-on socket close does not also broadcast a spurious network error.
 *
 * In mock/dev mode, skip the repair — the control channel won't connect (no real
 * platform), but the pairing state must stay intact for e2e tests that exercise
 * the managed-cloud destination surface.
 */
export function forceRepairMigration(reason: RemoteRepairReason): void {
	// In mock/dev mode, never clear the mock pairing key — the control channel
	// won't connect (no real platform), but the pairing state must stay intact
	// for e2e tests that exercise the managed-cloud destination surface.
	if (shouldUseMocks()) return;

	logger.warn(
		`remote: paired device holds no valid PASETO token (${reason}); forcing re-pair (ADR-0006 D3)`,
	);

	const config = getConfig();
	const clearedRelays = clearCachedRelays();
	config.remote_key = undefined;
	config.device_id = undefined;
	saveConfig();

	remoteStatusHandled = true;
	broadcastMsgLocal(
		"status",
		{ remote: { error: REMOTE_REPAIR_STATUS } } satisfies StatusResponseMessage,
		getms() - ACTIVE_TO,
	);
	broadcastConfig(config);
	if (clearedRelays) broadcastMsg("relays", buildRelaysMsg());
}

async function remoteConnect() {
	if (remoteConnectTimer !== undefined) {
		clearTimeout(remoteConnectTimer);
		remoteConnectTimer = undefined;
	}
	const attempt = ++remoteConnectAttempt;

	const config = getConfig();
	const key = config.remote_key;
	if (!key) return;

	// Get current provider configuration
	const provider = getCurrentProvider();
	const protocol =
		setup.remote_endpoint_secure === false
			? "ws"
			: provider.secure
				? "wss"
				: "ws";
	const endpointHost = setup.remote_endpoint_host ?? provider.host;
	const endpointPath = setup.remote_endpoint_path ?? provider.path;
	const protocolVersion = provider.protocolVersion ?? remoteProtocolVersion;

	let fromCache = false;
	let host = endpointHost;
	try {
		const dnsRes = await dnsCacheResolve(endpointHost);
		if (attempt !== remoteConnectAttempt) return;
		fromCache = dnsRes.fromCache;

		if (fromCache) {
			const cachedHost =
				dnsRes.addrs[Math.floor(Math.random() * dnsRes.addrs.length)];
			if (!cachedHost) throw "No cached address";

			host = cachedHost;
			queueUpdateGw();
			logger.warn(`remote: DNS lookup failed, using cached address ${host}`);
		}
	} catch (_err) {
		if (attempt === remoteConnectAttempt) remoteRetry();
		return;
	}

	logger.info(
		`remote: trying to connect to ${provider.name} (${endpointHost})`,
	);

	const remoteWsUrl = buildRemoteWsUrl(protocol, host, endpointPath);

	remoteStatusHandled = false;
	const ws = new WebSocket(remoteWsUrl);
	remoteWs = ws;
	// Local fan-out is already serialized. Keep this JSON-text boundary remote-only.
	const send = ws.send.bind(ws);
	ws.send = (data, options?, cb?: (err?: Error) => void) => {
		const frame: Record<string, unknown> = JSON.parse(String(data));
		let projected =
			frame.status === undefined
				? frame
				: {
						...frame,
						status: projectRemoteStatus(frame.status),
					};
		const config = projectRemoteConfig(frame.config);
		if (config !== frame.config) projected = { ...projected, config };
		const wifi = projectRemoteWifiFrame(frame.wifi);
		if (wifi !== frame.wifi) projected = { ...projected, wifi };
		const message = projected === frame ? data : JSON.stringify(projected);
		if (typeof options === "function") {
			send(message, options);
		} else {
			send(message, options ?? {}, cb);
		}
	};
	markConnectionActive(ws, getms() + remoteConnectTimeout - remoteTimeout);
	// A replaced socket keeps its listeners (an unhandled "error" would throw);
	// all but this logging one act only while it is current.
	ws.on("error", (err) => {
		logger.error(`remote error: ${err.message}`);
	});
	ws.on("open", async function () {
		if (!fromCache) {
			void dnsCacheValidate(endpointHost);
		}

		const realDevice = await isRealDevice();
		if (remoteWs !== ws) return;
		if (getConfig().remote_key !== key) {
			this.terminate();
			return;
		}
		const decision = resolveRemoteAuthDecision(
			key,
			protocolVersion,
			Date.now(),
			{ isRealDevice: realDevice },
		);
		if (decision.action === "force-repair") {
			forceRepairMigration(decision.reason);
			this.terminate();
			return;
		}

		const { payload } = decision;
		if (payload.sub_status) {
			logger.info(
				`remote: presenting device token (standing=${payload.sub_status})`,
			);
		}
		const auth_msg = { remote: { "auth/encoder": payload } };
		this.send(JSON.stringify(auth_msg));
	});
	ws.on("close", () => {
		if (remoteWs === ws) remoteClose();
	});
	ws.on("message", (msg) => {
		if (remoteWs === ws) remoteHandleMsg(ws, msg, key);
	});
}

function remoteKeepalive() {
	if (remoteWs) {
		const lastActive = getLastActive(remoteWs);
		if (lastActive + remoteTimeout < getms()) {
			remoteWs.terminate();
		}
	}
}

export async function initRemote() {
	await remoteConnect();
	setInterval(remoteKeepalive, 1000);
}

export type SetRemoteConfigParams = {
	remote_key?: string;
	token?: string;
	device_id?: string;
	provider?: ProviderSelection;
	custom_provider?: {
		name: string;
		host: string;
		path?: string;
		secure?: boolean;
		cloudUrl?: string | undefined;
	};
};

/**
 * Resolve the effective remote key. A platform-issued device `token` (claim-code
 * pairing, ADR-0006) takes precedence over an operator-entered `remote_key`; the
 * channel presents whichever this returns on every reconnect.
 */
export function resolveRemoteKey(
	params: Pick<SetRemoteConfigParams, "remote_key" | "token">,
): string | undefined {
	return params.token ?? params.remote_key;
}

export async function setRemoteConfig(params: SetRemoteConfigParams) {
	const config = getConfig();
	const remoteKey = resolveRemoteKey(params);
	if (remoteKey === undefined) {
		throw new Error("setRemoteConfig requires either remote_key or token");
	}
	const next = {
		...config,
		remote_key: remoteKey,
		remote_provider: params.provider ?? config.remote_provider,
		custom_provider:
			params.custom_provider ??
			((params.provider ?? config.remote_provider) === "custom"
				? config.custom_provider
				: undefined),
		...(params.device_id !== undefined ? { device_id: params.device_id } : {}),
	};
	const before = getCurrentProvider(config);
	const after = getCurrentProvider(next);
	const ownerChanged =
		config.remote_key !== next.remote_key ||
		before.id !== after.id ||
		(setup.remote_endpoint_host === undefined && before.host !== after.host) ||
		(setup.remote_endpoint_path === undefined && before.path !== after.path) ||
		(setup.remote_endpoint_secure !== false && before.secure !== after.secure);

	// Retire the old disk cache before a restart could load the new config.
	const clearedRelays = ownerChanged && clearCachedRelays();
	if (ownerChanged) {
		next.relay_server = undefined;
		next.relay_account = undefined;
	}
	Object.assign(config, next);

	saveConfig();
	broadcastConfig(config);

	// Detach first, so the replaced socket's late close is not taken for the next one's.
	const replaced = remoteWs;
	remoteWs = undefined;
	replaced?.terminate();
	if (clearedRelays) broadcastMsg("relays", buildRelaysMsg());
	await remoteConnect();
}

/**
 * @deprecated Use setRemoteConfig instead for provider support. Retained for
 * backward compatibility: existing paired devices and operator-entered keys still
 * flow through here, writing the opaque credential as the active `remote_key`.
 *
 * D3 forced re-pair migration (ADR-0006) is now wired at the auth fork: once
 * real PASETO verification is live (`PASETO_PUBLIC_KEY` provisioned), a paired
 * device whose stored credential is not a valid device token is routed through
 * {@link forceRepairMigration} on connect rather than presenting a dead
 * credential. Forced re-pair (not a dual-auth window) is the chosen path: CeraUI
 * verifies offline against a build-time-provisioned key with no runtime CA, so
 * the lowest-friction recovery is to drop to unpaired and re-pair locally. See
 * {@link resolveRemoteAuthDecision}.
 */
export async function setRemoteKey(key: string) {
	await setRemoteConfig({ remote_key: key });
}

/**
 * Get information about available cloud providers
 */
export function getCloudProviders() {
	return {
		providers: CLOUD_PROVIDERS,
		current: getCurrentProvider(),
	};
}
