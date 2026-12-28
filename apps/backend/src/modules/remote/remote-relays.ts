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

import { unlinkSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import {
	type RelayProviderMeta,
	relayProviderMetaForId,
} from "@ceraui/rpc/schemas";

import {
	loadJsonConfig,
	syncParentDirectory,
} from "../../helpers/config-loader.ts";
import {
	DEFAULT_RELAY_PROVIDER_ID,
	namespacedRelayId,
	parseNamespacedRelayId,
	RELAYS_CACHE_DEFAULTS,
	type RelaysCache,
	type RuntimeConfig,
	relaysCacheSchema,
} from "../../helpers/config-schemas.ts";
import { validatePortNo } from "../../helpers/number.ts";
import { writeTextFileAtomic } from "../../helpers/text-files.ts";
import { shouldUseMocks } from "../../mocks/mock-service.ts";
import { getMockRelayRtt } from "../../mocks/providers/relays.ts";
import { broadcastConfig } from "../../rpc/config-broadcast.ts";
import { getConfig, saveConfig } from "../config.ts";
import { broadcastMsg } from "../ui/websocket-server.ts";

// Use the shared RelaysCache type from config-schemas

type RelaysResponseMessage = {
	servers: Record<
		string,
		{
			name: string;
			rtt?: number;
			default?: true;
			addr?: string;
			port?: number;
			provider?: RelayProviderMeta;
		}
	>;
	accounts: Record<
		string,
		{
			name: string;
			disabled?: true;
			provider?: RelayProviderMeta;
		}
	>;
};

export type ValidateRemoteRelaysMessage = {
	relays: {
		bcrp_key?: string;
		servers: Record<
			string,
			{
				type?: unknown;
				name?: unknown;
				addr?: unknown;
				port?: number;
				default?: unknown;
				bcrp_port?: string;
			}
		>;
		accounts: Record<
			string,
			{
				name?: unknown;
				ingest_key?: unknown;
				disabled?: unknown;
			}
		>;
	};
};

const RELAYS_CACHE_FILE = "relays_cache.json";

// Load relays cache with Zod validation. A missing cache is normal until the
// first relay list arrives, so it is not a warning.
const relaysCacheResult = await loadJsonConfig(
	RELAYS_CACHE_FILE,
	relaysCacheSchema,
	RELAYS_CACHE_DEFAULTS,
	undefined,
	{ missingFileLevel: "info" },
);
let relaysCache: RelaysCache | undefined = relaysCacheResult.loaded
	? relaysCacheResult.data
	: undefined;
let relayOwnerGeneration = 0;

export function getRelayOwnerGeneration(): number {
	return relayOwnerGeneration;
}

export function getRelays() {
	return relaysCache;
}

// Mock-only in-memory setter: no disk write (unlike updateCachedRelays), so
// the dev working dir never gets a relays_cache.json. No-op in production.
export function setRelaysCacheMock(data: RelaysCache | undefined): void {
	if (!shouldUseMocks()) return;
	relaysCache = data;
}

export function buildRelaysMsg(): RelaysResponseMessage {
	const msg: RelaysResponseMessage = { servers: {}, accounts: {} };
	if (!relaysCache) return msg;

	Object.entries(relaysCache.servers).forEach(([id, srv]) => {
		if (!srv) return;
		const rtt = shouldUseMocks() ? getMockRelayRtt(id) : undefined;
		msg.servers[id] = {
			name: srv.name,
			...(rtt !== undefined ? { rtt } : {}),
			...(srv.default !== undefined ? { default: srv.default } : {}),
			addr: srv.addr,
			port: srv.port,
			...(srv.provider !== undefined ? { provider: srv.provider } : {}),
		};
	});

	// Simplify accounts mapping with clearer variable names
	Object.entries(relaysCache.accounts).forEach(([id, relayAccount]) => {
		if (!relayAccount) return;
		const displayName = `${relayAccount.name}${relayAccount.disabled ? " [disabled]" : ""}`;
		msg.accounts[id] = {
			name: displayName,
			...(relayAccount.disabled !== undefined
				? { disabled: relayAccount.disabled }
				: {}),
			...(relayAccount.provider !== undefined
				? { provider: relayAccount.provider }
				: {}),
		};
	});

	return msg;
}

export function clearCachedRelays(): boolean {
	try {
		unlinkSync(RELAYS_CACHE_FILE);
		syncParentDirectory(RELAYS_CACHE_FILE);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
			throw error;
	}
	const hadRelays = relaysCache !== undefined;
	relaysCache = undefined;
	relayOwnerGeneration++;
	return hadRelays;
}

export function retireCachedRelays(): void {
	if (clearCachedRelays()) broadcastMsg("relays", buildRelaysMsg());
}

export function updateCachedRelays(relays: RelaysCache | undefined) {
	if (relays === undefined) return clearCachedRelays();
	if (isDeepStrictEqual(relays, relaysCache)) return false;
	relaysCache = relays;
	writeTextFileAtomic(RELAYS_CACHE_FILE, JSON.stringify(relays));
	return true;
}

export function validateRemoteRelays(
	msg: ValidateRemoteRelaysMessage["relays"],
	providerMeta?: RelayProviderMeta,
) {
	try {
		const out: RelaysCache = { servers: {}, accounts: {} };
		for (const r_id in msg.servers) {
			const r = msg.servers[r_id];
			if (!r) continue;

			if (
				r.type !== "srtla" ||
				typeof r.name !== "string" ||
				typeof r.addr !== "string"
			)
				continue;
			if (r.default && r.default !== true) continue;

			const port = validatePortNo(r.port);
			if (!port) continue;

			out.servers[r_id] = {
				type: r.type,
				name: r.name,
				addr: r.addr,
				port: port,
			};
			if (r.bcrp_port && out.servers[r_id]) {
				out.servers[r_id].bcrp_port = r.bcrp_port;
			}
			if (r.default) out.servers[r_id].default = true;
			if (providerMeta) out.servers[r_id].provider = providerMeta;
		}

		for (const a_id in msg.accounts) {
			const a = msg.accounts[a_id];
			if (!a || typeof a.name !== "string" || typeof a.ingest_key !== "string")
				continue;

			out.accounts[a_id] = { name: a.name, ingest_key: a.ingest_key };
			if (a.disabled) out.accounts[a_id].disabled = true;
			if (providerMeta) out.accounts[a_id].provider = providerMeta;
		}

		if (msg.bcrp_key !== undefined) {
			if (typeof msg.bcrp_key !== "string") return;
			out.bcrp_key = msg.bcrp_key;
		}

		if (Object.keys(out.servers).length < 1) return;

		return out;
	} catch (_err) {
		return undefined;
	}
}

/** Classify the committed selection, never a one-off Start override or a cache hit. */
export function recordReceiverSelection(config: RuntimeConfig): void {
	if (config.relay_server || config.selected_ingest_endpoint) {
		if (config.detectionMethod === "manual")
			config.detectionMethod = "subscription";
	} else if (config.srtla_addr && config.srtla_port) {
		config.detectionMethod = "manual";
	}
}

export function convertManualToRemoteRelay() {
	if (!relaysCache) return false;

	let modified = false;
	const config = getConfig();
	// Legacy, unclassified profiles may migrate. An operator's manual destination
	// stays independent even if a subscription happens to list the same key.
	if (
		config.detectionMethod === "manual" &&
		!config.relay_server &&
		!config.selected_ingest_endpoint
	)
		return false;
	const accounts = relaysCache.accounts;
	const matchingAccount =
		!config.relay_account && config.srt_streamid
			? Object.keys(accounts).find((id) => {
					const account = accounts[id];
					return (
						account &&
						!account.disabled &&
						account.ingest_key === config.srt_streamid
					);
				})
			: undefined;
	if (!config.relay_server && config.srtla_addr && config.srtla_port) {
		// A shared host and port alone do not make a manual stream a subscription.
		if (!matchingAccount) return false;
		for (const s in relaysCache.servers) {
			const server = relaysCache.servers[s];
			if (!server) continue;

			if (
				server.addr.toLowerCase() === config.srtla_addr.toLowerCase() &&
				server.port === config.srtla_port
			) {
				config.relay_server = s;
				modified = true;
				break;
			}
		}
	}

	// If not using a relay server, don't try to convert the streamid to a relay account
	if (!config.relay_server) {
		return false;
	}

	if (config.srtla_addr || config.srtla_port) {
		config.srtla_addr = undefined;
		config.srtla_port = undefined;
		modified = true;
	}

	if (matchingAccount) config.relay_account = matchingAccount;

	if (config.relay_account && config.srt_streamid) {
		config.srt_streamid = undefined;
		modified = true;
	}

	return modified;
}

function pickPreferredServerId(relays: RelaysCache): string | undefined {
	const ids = Object.keys(relays.servers);
	const defaultId = ids.find((id) => relays.servers[id]?.default === true);
	return defaultId ?? ids[0];
}

function pickPreferredAccountId(relays: RelaysCache): string | undefined {
	return Object.keys(relays.accounts).find(
		(id) => !relays.accounts[id]?.disabled,
	);
}

export function computeSubscriptionPreload(
	config: RuntimeConfig,
	relays: RelaysCache,
	providerId: string,
): boolean {
	// Preload an unconfigured device, not a replacement for a manual receiver.
	if (!config.relay_server && config.srtla_addr && config.srtla_port)
		return false;
	let modified = false;

	if (config.relay_server) {
		const { providerId: selectedProvider } = parseNamespacedRelayId(
			config.relay_server,
		);
		if (selectedProvider !== undefined && selectedProvider !== providerId) {
			config.relay_server = undefined;
			config.relay_account = undefined;
			config.relay_streamid_override = undefined;
			modified = true;
		}
	}

	if (!config.relay_server) {
		const serverId = pickPreferredServerId(relays);
		if (serverId) {
			config.relay_server = namespacedRelayId(providerId, serverId);
			modified = true;
		}
	}

	if (!config.relay_account) {
		const accountId = pickPreferredAccountId(relays);
		if (accountId) {
			config.relay_account = namespacedRelayId(providerId, accountId);
			modified = true;
		}
	}

	if (modified) config.detectionMethod = "subscription";

	return modified;
}

export function autoPreloadSubscriptionRelays(): boolean {
	if (!relaysCache) return false;

	const config = getConfig();
	if (!config.remote_key) return false;

	const providerId = config.remote_provider ?? DEFAULT_RELAY_PROVIDER_ID;
	return computeSubscriptionPreload(config, relaysCache, providerId);
}

export function handleRemoteRelays(msg: ValidateRemoteRelaysMessage["relays"]) {
	const providerId = getConfig().remote_provider ?? DEFAULT_RELAY_PROVIDER_ID;
	const validatedUpdate = validateRemoteRelays(
		msg,
		relayProviderMetaForId(providerId),
	);
	if (!validatedUpdate) return;

	const hasUpdated = updateCachedRelays(validatedUpdate);
	if (hasUpdated) {
		broadcastMsg("relays", buildRelaysMsg());
		let configModified = convertManualToRemoteRelay();
		if (autoPreloadSubscriptionRelays()) configModified = true;
		if (configModified) {
			saveConfig();
			broadcastConfig(getConfig());
		}
	}
}
