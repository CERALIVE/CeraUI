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

/*
    TRANSITIONAL — superseded by cerastream structured IPC (plan Task 32).

    srtla_send link telemetry ingestion (ADR-001 consumer side).

    srtla_send publishes a per-uplink JSON snapshot to its --stats-file every
    1000 ms (atomic rename, never torn). This module consumes that file via the
    binding's `watchTelemetry` and folds it into the WebSocket `status` flow as a
    `linkTelemetry` field. It owns three responsibilities:

      1. Watch lifecycle. `startLinkTelemetry` begins polling when srtla_send
         spawns; `stopLinkTelemetry` halts it (and clears the registries,
         mirroring the process-restart id reset) when the stream stops.

      2. State derivation. Three observable states, matching the task contract:
           - srtla_send not running         -> linkTelemetry: null
           - running, last read failed/stale -> links flagged `stale: true`
           - running, fresh read             -> values populated, `stale: false`

      3. Carrying the ONE normalized bind-map disposition to the UI, and feeding
         the sender's own verdict back into the producer boundary.

    WHO A ROW BELONGS TO is `link-telemetry-rows.ts` (the identity ladder) over
    `link-registry.ts` (what the writer published). Those live apart from the
    lifecycle deliberately: "which physical modem is this" is the question this
    file kept answering wrong when it answered it from a file position.
*/

import {
	type ControlClient,
	type ControlClientOptions,
	createControlClient,
	type SenderStats,
	supportsStatsSubscription,
	type TelemetryControlClient,
} from "@ceraui/srtla-send/control";
import {
	SENDER_TELEMETRY_STALE_MS,
	senderTelemetryPath,
	type Telemetry,
	type WatchTelemetryHandle,
	watchTelemetry,
} from "@ceraui/srtla-send/telemetry";
import { logger } from "../../helpers/logger.ts";
import { setIpv6LinkUser } from "../network/network-interfaces.ts";
import { projectRemoteStatus } from "../remote/remote-status.ts";
import { broadcastMsg, broadcastMsgLocal } from "../ui/websocket-server.ts";
import {
	bindAdapterLeasesToSender,
	closeAdapterLeases,
	confirmAdapterLeases,
	retainPublicationResource,
	wireLinkPresentation,
} from "./adapter-leases.ts";
import type { BondEntry } from "./bind-map.ts";
import { onBindMapReportChange } from "./bind-map-disposition.ts";
import { announceBindMapReport } from "./bind-map-notification.ts";
import {
	SRTLA_CONTROL_CONNECT_TIMEOUT_MS,
	SRTLA_LISTEN_PORT,
	SRTLA_REGISTRATION_GRACE_MS,
} from "./constants.ts";
import {
	buildBondMapping,
	ingestSenderBindMapReport,
	isBondMappingActive,
	resetSenderBindMapReport,
} from "./link-mapping-report.ts";
import {
	registerBondIdentities,
	resetBondIdentities,
} from "./link-registry.ts";
import {
	buildLinkRows,
	hasIfaceResolverOverride,
	type LinkTelemetryMessage,
	loadDefaultIfaceResolverWithRetry,
	registerSrtlaIpList,
	resetConnIdRegistry,
} from "./link-telemetry-rows.ts";
import type { PairedBond } from "./paired-bond.ts";
import { probeLegacyWifiSender } from "./srtla-capabilities.ts";

export type {
	LinkTelemetryEntry,
	LinkTelemetryMessage,
} from "./link-telemetry-rows.ts";
export {
	ipForConnId,
	loadDefaultIfaceResolverWithRetry,
	registerSrtlaIpList,
	setIfaceResolverForTest,
	setResolverLoaderForTest,
} from "./link-telemetry-rows.ts";

// srtla_send listens for the local SRT encoder on this port; the stats file path
// is derived from it (mirrors the receiver's /tmp/srtla-group-<PORT> convention).

/** Canonical stats-file path passed to srtla_send `--stats-file` and read back. */
export function srtlaStatsFile(listenPort: number = SRTLA_LISTEN_PORT): string {
	return senderTelemetryPath(listenPort);
}

/**
 * Adopt the bond the writer just published.
 *
 * ONE call site (`publishSrtlaBond`) keeps both registries in step with the
 * exact file the sender is about to re-read: the identity registry so a row can
 * be keyed on its device, and the legacy conn_id registry so a launch with no
 * mapping still resolves an interface name.
 */
export function registerSrtlaBond(entries: readonly BondEntry[]): void {
	registerBondIdentities(entries);
	registerSrtlaIpList(entries.map((entry) => entry.ip));
}

// Dev/e2e seam: with no real srtla_send process the real sources never activate,
// so a registered mock provider surfaces plausible per-link telemetry through the
// EXISTING status flow while the mock stream is active (it owns the mock gate and
// the active/idle decision; a non-null return short-circuits the real path).
type MockLinkTelemetryProvider = () => LinkTelemetryMessage | null;

let mockLinkTelemetryProvider: MockLinkTelemetryProvider | null = null;

/** Register (or clear with null) the dev/e2e mock link-telemetry provider. */
export function setMockLinkTelemetryProvider(
	fn: MockLinkTelemetryProvider | null,
): void {
	mockLinkTelemetryProvider = fn;
}

// ---------------------------------------------------------------------------
// Watch lifecycle + snapshot state
// ---------------------------------------------------------------------------

let handle: WatchTelemetryHandle | null = null;
// Last FRESH (non-null) snapshot, retained so a subsequent stale/absent read can
// still surface the known links flagged `stale: true`.
let lastSnapshot: Telemetry | null = null;
// Stats-file snapshots don't carry the sender's connection state.
let observedActiveLinks: number | undefined;
let observedTimedOutLinks: number | undefined;
// Until then, links still registering do not make the bond degraded.
let registrationEndsAt = 0;
// stats.update is nominally 1 Hz. After a gap, allow one missed push but
// require two timely all-up observations before returning to Healthy.
const HEALTHY_BOND_REACQUIRE_GAP_MS = 2_000;
let healthyBond: { at: number | null; confirmed: boolean } | undefined;
// Whether the most recent watch tick delivered fresh data. False => stale/absent.
let lastTickFresh = false;
// CeraUI-side wall-clock ms of the last successful (non-null) read; 0 until one.
let lastReadMs = 0;

let nowFn: () => number = Date.now;

/** Test seam: pin the staleness clock (null restores Date.now). */
export function setTelemetryClockForTest(fn: (() => number) | null): void {
	nowFn = fn ?? Date.now;
}

export interface StartLinkTelemetryOptions {
	receiverBond?: PairedBond;
	intervalMs?: number;
	/** Test seam: inject a fake watch implementation. */
	watch?: typeof watchTelemetry;
	/**
	 * srtla_send JSON-RPC control-socket path. When set, the telemetry source
	 * attempts to cut over from the --stats-file poll to the control-socket
	 * stats subscription; any failure leaves the file-poll running untouched.
	 */
	controlSocket?: string;
	/** The launched sender; only it may confirm a held adapter's class. */
	senderPid?: number;
	/** The launched executable, used only for a read-only legacy version check. */
	senderExecutable?: string;
}

// Cleanup for the active stats subscription (control-socket cutover). Non-null
// only while telemetry is sourced from the subscription rather than the poll.
let subscriptionCleanup: (() => void) | null = null;
const CONTROL_RETRY_MS = 1_000;
let controlRetry: ReturnType<typeof setTimeout> | undefined;
let controlSession = 0;
let receiverBond: PairedBond | undefined;
let wifiProofRequired = false;
// The live subscription's own connection, for a fresh adapter confirmation.
let liveGetStats: ControlClient["getStats"] | undefined;

/** A dial can return a client after Stop, and a disposer can throw. Keep
 * both with the publication that issued them, never the next watcher. */
type TelemetryRelease = () => void | Promise<void>;

class TelemetryResources {
	private readonly pending = new Set<Promise<void>>();
	private readonly failed = new Map<TelemetryRelease, unknown>();
	private readonly clients = new Set<() => void>();

	track(work: Promise<void>) {
		this.pending.add(work);
		void work.then(
			() => this.pending.delete(work),
			(error: unknown) => {
				// No release witness for an unexpected failure in cutover.
				logger.warn("telemetry cutover unconfirmed", { error });
			},
		);
	}

	acquire(close: () => void) {
		this.clients.add(close);
		return (subscribed: boolean) => {
			if (this.clients.delete(close) && !subscribed) this.release(close);
		};
	}

	release(close: TelemetryRelease) {
		const failed = (error: unknown) => {
			this.failed.set(close, error);
			logger.warn("telemetry cleanup failed", { error });
		};
		try {
			const result = close();
			this.failed.delete(close);
			if (result instanceof Promise) this.track(result.catch(failed));
		} catch (error) {
			failed(error);
		}
	}

	retire() {
		for (const close of this.clients) this.release(close);
		this.clients.clear();
		if (!this.pending.size && !this.failed.size) return;
		let retry = false;
		retainPublicationResource(async () => {
			if (retry) {
				for (const close of this.failed.keys()) this.release(close);
			}
			retry = true;
			// A late client can itself submit an asynchronous close.
			while (this.pending.size) await Promise.all(this.pending);
			if (this.failed.size) throw this.failed.values().next().value;
		});
	}
}

let telemetryResources = new TelemetryResources();

function setReceiverBond(bond: PairedBond | undefined): void {
	receiverBond = bond;
	setIpv6LinkUser("stream", bond !== undefined);
}

function retireControlSession(): TelemetryResources {
	controlSession++;
	const prior = telemetryResources;
	telemetryResources = new TelemetryResources();
	clearTimeout(controlRetry);
	controlRetry = undefined;
	liveGetStats = undefined;
	const cleanup = subscriptionCleanup;
	subscriptionCleanup = null;
	if (cleanup) prior.release(cleanup);
	prior.release(() => setReceiverBond(undefined));
	return prior;
}
// Cleanup for the disposition subscription: the operator band follows the ONE
// normalized stream for the whole session rather than being re-announced per tick.
let bindMapReportCleanup: (() => void) | null = null;

// Only the three calls the cutover makes, so a test double is three members
// rather than the sender's whole method table. `createControlClient` is
// assignable to this.
type ControlClientFactory = (
	options: ControlClientOptions,
) => Promise<
	(TelemetryControlClient & Partial<Pick<ControlClient, "getStats">>) | null
>;
let controlClientFactoryOverride: ControlClientFactory | null = null;

/** Test seam: inject a fake control-client factory (null restores the real one). */
export function setControlClientFactoryForTest(
	fn: ControlClientFactory | null,
): void {
	controlClientFactoryOverride = fn;
}

// The sender reports about once a second; the heartbeat only every 5 s.
const snapshotListeners = new Set<() => void>();

/** Run `listener` after each fresh sender snapshot is ingested. */
export function onLinkTelemetrySnapshot(listener: () => void): () => void {
	snapshotListeners.add(listener);
	return () => {
		snapshotListeners.delete(listener);
	};
}

/**
 * Ingest one watch tick. `watchTelemetry` already collapses absent / unparseable
 * / stale (> 5000 ms) reads to `null`, so a `null` here while watching means the
 * snapshot went stale or vanished.
 */
function ingestTelemetry(
	telemetry: Telemetry | null,
	activeLinks?: number,
	timedOutLinks?: number,
): void {
	if (telemetry) {
		const now = nowFn();
		if (
			lastSnapshot &&
			now - Math.min(lastReadMs, lastSnapshot.last_updated_ms) >
				SENDER_TELEMETRY_STALE_MS
		)
			void confirmAdapterLeases([], undefined);
		lastSnapshot = telemetry;
		observedActiveLinks = activeLinks;
		observedTimedOutLinks = timedOutLinks;
		lastTickFresh = true;
		lastReadMs = now;
		if (activeLinks === undefined) {
			if (healthyBond) healthyBond = { at: null, confirmed: false };
		} else if (
			activeLinks > 0 &&
			activeLinks === telemetry.connections.length
		) {
			const gapLimit = healthyBond?.confirmed
				? SENDER_TELEMETRY_STALE_MS
				: HEALTHY_BOND_REACQUIRE_GAP_MS;
			const at = Math.min(lastReadMs, telemetry.last_updated_ms);
			if (healthyBond?.at !== at) {
				healthyBond = {
					at,
					confirmed:
						!healthyBond ||
						(healthyBond.at !== null &&
							at > healthyBond.at &&
							at - healthyBond.at <= gapLimit),
				};
			}
		} else {
			healthyBond = undefined;
		}
		// The sender's own verdict REPLACES the writer's synthesized one, and it
		// is the only half that can observe a degraded reload.
		ingestSenderBindMapReport(telemetry);
		void confirmAdapterLeases(telemetry.connections, liveGetStats).catch(
			(error: unknown) => logger.warn("adapter confirmation failed", { error }),
		);
		for (const listener of snapshotListeners) {
			try {
				listener();
			} catch (error) {
				logger.error("link-telemetry: snapshot listener failed", {
					err: error,
				});
			}
		}
	} else {
		lastTickFresh = false;
		void confirmAdapterLeases([], undefined);
		if (healthyBond) healthyBond = { at: null, confirmed: false };
	}
}

/** Test seam: feed a snapshot as if a watch tick fired. */
export function ingestTelemetryForTest(telemetry: Telemetry | null): void {
	ingestTelemetry(telemetry);
}

/**
 * Begin consuming the stats file. Re-seeds the conn_id registry from the IP list
 * srtla_send will read at spawn (file order == tlm_id order), then polls the
 * stats file. Idempotent: an existing watcher is stopped first.
 */
export function startLinkTelemetry(
	statsFile: string,
	initialIps: Array<string>,
	opts: StartLinkTelemetryOptions = {},
): void {
	const prior = retireControlSession();
	if (handle) {
		const old = handle;
		handle = null;
		prior.release(() => old.stop());
	}
	prior.retire();

	// Fresh process == fresh tlm_id sequence; seed from the spawn-time IP list.
	// The identity registry is NOT reset here: `publishSrtlaBond` filled it with
	// the exact rows this sender is about to read, and it outlives the watcher.
	resetConnIdRegistry();
	registerSrtlaIpList(initialIps);
	resetSenderBindMapReport();

	lastSnapshot = null;
	observedActiveLinks = undefined;
	observedTimedOutLinks = undefined;
	registrationEndsAt = nowFn() + SRTLA_REGISTRATION_GRACE_MS;
	healthyBond = undefined;
	lastTickFresh = false;
	lastReadMs = 0;
	bindAdapterLeasesToSender(opts.senderPid);
	setReceiverBond(opts.receiverBond);
	wifiProofRequired =
		opts.senderPid !== undefined || opts.senderExecutable !== undefined;
	if (opts.senderExecutable !== undefined) {
		const session = controlSession;
		const probePath =
			process.platform === "linux" && opts.senderPid !== undefined
				? `/proc/${opts.senderPid}/exe`
				: opts.senderExecutable;
		void probeLegacyWifiSender(probePath).then((legacy) => {
			if (legacy && session === controlSession) wifiProofRequired = false;
		});
	}

	if (bindMapReportCleanup) bindMapReportCleanup();
	bindMapReportCleanup = onBindMapReportChange(() => {
		announceBindMapReport();
	});

	// Resolve the default interface resolver eagerly (best-effort) so live reads
	// can map conn_id -> iface without awaiting inside the broadcast path. Skip
	// when a test override is active to avoid pulling the network graph.
	if (!hasIfaceResolverOverride()) {
		void loadDefaultIfaceResolverWithRetry();
	}

	const watch = opts.watch ?? watchTelemetry;
	const watchOpts =
		opts.intervalMs !== undefined ? { intervalMs: opts.intervalMs } : {};
	// File-poll is the always-on baseline; the subscription cutover (below) only
	// ever replaces it once the sender confirms the capability, and any failure
	// leaves this watcher running — the airtight fallback.
	startFilePollWatcher(watch, statsFile, watchOpts);

	if (opts.controlSocket) {
		const session = controlSession;
		const resources = telemetryResources;
		const socketPath = opts.controlSocket;
		const current = () => session === controlSession;
		const scheduleRetry = () => {
			if (!current() || controlRetry !== undefined) return;
			controlRetry = setTimeout(() => {
				controlRetry = undefined;
				if (current()) connect();
			}, CONTROL_RETRY_MS).unref();
		};
		const connect = () => {
			resources.track(
				attemptSubscriptionCutover(socketPath, {
					current,
					resources,
					opts,
					scheduleRetry,
					resumePoll: () => {
						if (current() && !handle)
							startFilePollWatcher(watch, statsFile, watchOpts);
					},
				}),
			);
		};
		connect();
	}
}

type WatchOpts = { intervalMs?: number };

function startFilePollWatcher(
	watch: typeof watchTelemetry,
	statsFile: string,
	watchOpts: WatchOpts,
): void {
	// watchTelemetry's callback gets a TelemetryUpdate ({ data, stale }), not a raw
	// snapshot — collapse stale ticks to null so ingestTelemetry caches correctly.
	const session = controlSession;
	const watcher = watch(
		statsFile,
		(update) => {
			if (session === controlSession && handle === watcher)
				ingestTelemetry(update.stale ? null : update.data);
		},
		watchOpts,
	);
	handle = watcher;
}

/**
 * Best-effort cutover from file-poll to the control-socket stats subscription.
 *
 * Every exit that is not a confirmed, live subscription leaves the file-poll
 * watcher running (connect failure, probe timeout, capability absent, subscribe
 * error). A transient failure or mid-stream null retries in the same session.
 * A sender without subscription support stays on the file poll.
 *
 * FEATURE DETECTION IS `get_capabilities`, NOT `hello`. `hello` belonged to the
 * retired npm binding's dialect and does not exist on the hard-forked sender;
 * `get_capabilities` is the same document the pre-spawn `--capabilities-json`
 * probe returns, plus the live `methods` array. A binary that predates the fork
 * answers `-32601`, which the client reports as `null` rather than throwing —
 * "no capability support" is an answer, and this runs on the start path.
 */
async function attemptSubscriptionCutover(
	socketPath: string,
	session: {
		opts: StartLinkTelemetryOptions;
		resources: TelemetryResources;
		current: () => boolean;
		scheduleRetry: () => void;
		resumePoll: () => void;
	},
): Promise<void> {
	let client: Awaited<ReturnType<ControlClientFactory>> = null;
	let surrender: ((subscribed: boolean) => void) | undefined;
	let retained = false;
	try {
		const factory = controlClientFactoryOverride ?? createControlClient;
		client = await factory({
			socketPath,
			timeoutMs: SRTLA_CONTROL_CONNECT_TIMEOUT_MS,
		});
		if (!session.current()) {
			if (client) session.resources.release(client.close.bind(client));
			return;
		}
		if (!client) {
			session.scheduleRetry();
			return;
		}

		surrender = session.resources.acquire(client.close.bind(client));
		const capabilities = await client.getCapabilities();
		if (!session.current()) return;
		if (!capabilities) {
			logger.debug(
				"link-telemetry: sender reports no capabilities support, staying on file-poll",
			);
			return;
		}
		if (!supportsStatsSubscription(capabilities)) {
			logger.debug(
				"link-telemetry: sender advertises no stats subscription, staying on file-poll",
				{ version: capabilities.version },
			);
			return;
		}

		// Updates never name their process, and the socket path is reused across
		// launches. `get_stats` does, and one answer covers this connection.
		let sender: "unknown" | "asked" | "ours" | "other" = "unknown";
		const observeBond = (stats: SenderStats) => {
			const { receiverBond: bond, senderPid } = session.opts;
			if (!bond || !client?.getStats) return;
			if (sender === "ours") bond.observe(stats);
			if (sender !== "unknown") return;
			sender = "asked";
			void client.getStats().then(
				(answer) => {
					if (!answer) sender = "unknown";
					else if (answer.sender_pid === undefined) sender = "other";
					else sender = answer.sender_pid === senderPid ? "ours" : "other";
				},
				() => {
					sender = "unknown";
				},
			);
		};

		let disconnected = false;
		let cleanup: (() => void) | undefined;
		const disconnect = () => {
			logger.warn(
				"link-telemetry: subscription disconnected, falling back to file-poll",
			);
			if (subscriptionCleanup === cleanup) {
				subscriptionCleanup = null;
				liveGetStats = undefined;
			}
			if (cleanup) session.resources.release(cleanup);
			if (!session.current()) return;
			ingestTelemetry(null);
			session.resumePoll();
			session.scheduleRetry();
		};
		cleanup = client.subscribeStats(
			(snapshot, activeLinks, timedOutLinks, stats) => {
				if (!session.current() || disconnected) return;
				if (snapshot === null) {
					disconnected = true;
					if (cleanup) disconnect();
					return;
				}
				if (stats) observeBond(stats);
				ingestTelemetry(snapshot, activeLinks, timedOutLinks);
			},
		);
		retained = true;
		if (!session.current()) {
			session.resources.release(cleanup);
			return;
		}
		if (disconnected) {
			disconnect();
			return;
		}
		subscriptionCleanup = cleanup;
		liveGetStats = client.getStats?.bind(client);

		// Subscription confirmed live — retire the redundant file-poll.
		if (handle) {
			const old = handle;
			handle = null;
			session.resources.release(() => old.stop());
		}
		logger.debug("link-telemetry: switched to JSON-RPC subscription path");
	} catch (err) {
		if (!session.current()) return;
		logger.debug(
			"link-telemetry: subscription cutover failed, staying on file-poll",
			{ err },
		);
		session.scheduleRetry();
	} finally {
		surrender?.(retained);
	}
}

/** Stop consuming telemetry (poll + subscription) and clear both registries. */
export function stopLinkTelemetry(): void {
	void retireLinkTelemetry().catch((error: unknown) =>
		logger.warn("link telemetry retirement unconfirmed", { error }),
	);
}

/** Launch rollback and Stop must include the old adapter handles in their wait. */
export async function retireLinkTelemetry(): Promise<void> {
	const prior = retireControlSession();
	if (bindMapReportCleanup) {
		const unsubscribe = bindMapReportCleanup;
		bindMapReportCleanup = null;
		prior.release(unsubscribe);
	}
	if (handle) {
		const old = handle;
		handle = null;
		prior.release(() => old.stop());
	}
	lastSnapshot = null;
	observedActiveLinks = undefined;
	observedTimedOutLinks = undefined;
	healthyBond = undefined;
	lastTickFresh = false;
	lastReadMs = 0;
	prior.release(resetConnIdRegistry);
	prior.release(resetBondIdentities);
	prior.release(resetSenderBindMapReport);
	prior.retire();
	await closeAdapterLeases(true);
}

// Telemetry is live while EITHER source feeds it: the file-poll watcher or the
// control-socket subscription (which retires the watcher on cutover).
export function isLinkTelemetryActive(): boolean {
	return handle !== null || subscriptionCleanup !== null;
}

/**
 * Derive the WS `linkTelemetry` payload.
 *
 *   - not watching (srtla_send not running)      -> null
 *   - watching, never received a fresh snapshot   -> null (telemetry unavailable)
 *   - watching, last tick stale/absent (cached)   -> cached links, stale: true
 *   - watching, fresh snapshot                    -> live links, stale: false
 */
export function buildLinkTelemetry(): LinkTelemetryMessage | null {
	const mock = mockLinkTelemetryProvider?.();
	if (mock) return mock;

	if (!isLinkTelemetryActive()) return null;
	if (lastSnapshot === null) return null;

	// A silent open socket never supplies the null tick which expires a file read.
	// Check both the delivery and the file timestamp, so rereading a file can't
	// buy extra lifetime past the sender's freshness window.
	const stale =
		!lastTickFresh ||
		nowFn() - Math.min(lastReadMs, lastSnapshot.last_updated_ms) >
			SENDER_TELEMETRY_STALE_MS;
	const links = buildLinkRows(
		lastSnapshot,
		stale,
		isBondMappingActive(),
		(conn) => wireLinkPresentation(conn, stale),
		receiverBond,
	);
	// Forwarded verbatim, never summed from `links`: the sender's accumulator is
	// what stays monotonic across a reconnect or an IP-list reload.
	const bondBytesSentTotal = lastSnapshot.bytes_sent_total;
	// If every missing link is still registering, there is no outage yet.
	// A link lost after connecting is timed out at once.
	const registering =
		observedActiveLinks !== undefined &&
		observedActiveLinks < lastSnapshot.connections.length &&
		observedTimedOutLinks === 0 &&
		nowFn() < registrationEndsAt;
	return {
		links,
		...(wifiProofRequired ? { wifi_proof_required: true } : {}),
		...(stale
			? { stale: true }
			: observedActiveLinks === undefined ||
					healthyBond?.confirmed === false ||
					registering
				? {}
				: { active_links: observedActiveLinks }),
		...(links.every((link) => link.bitrate_bps !== undefined)
			? {
					measured_bps: links.reduce(
						(total, link) => total + (link.bitrate_bps ?? 0),
						0,
					),
				}
			: {}),
		...(bondBytesSentTotal === undefined
			? {}
			: { bytes_sent_total: bondBytesSentTotal }),
		lastReadMs,
	};
}

/** One status projection for initial, pulled and heartbeat delivery. */
export function linkTelemetryStatus() {
	const linkTelemetry = buildLinkTelemetry();
	return {
		linkTelemetry,
		link_telemetry_waiting: linkTelemetry === null && isLinkTelemetryActive(),
	};
}

let lastBroadcastJson: string | null = null;
let lastSharedJson: string | null = null;

export function resetLinkTelemetryBroadcastState(): void {
	lastBroadcastJson = null;
	lastSharedJson = null;
}

/**
 * Push a `status` message carrying the latest `linkTelemetry` only when it
 * changes, on the shared heartbeat tick (mirrors broadcastHealthIfChanged).
 * Folds into the existing status flow — no new endpoint.
 */
export function broadcastLinkTelemetryIfChanged(): LinkTelemetryMessage | null {
	const telemetry = linkTelemetryStatus();
	const payload = { ...telemetry, bond_mapping: buildBondMapping() };
	const json = JSON.stringify(payload);
	if (json !== lastBroadcastJson) {
		lastBroadcastJson = json;
		const shared = JSON.stringify(projectRemoteStatus(payload));
		if (shared === lastSharedJson) broadcastMsgLocal("status", payload);
		else broadcastMsg("status", payload);
		lastSharedJson = shared;
	}
	return telemetry.linkTelemetry;
}
