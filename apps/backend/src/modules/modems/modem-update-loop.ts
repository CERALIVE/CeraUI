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

import { broadcastRadioHealth } from "./modem-status.ts";
import { refreshRadioHealth } from "./radio-health-runtime.ts";

/*
  Modem update loop — event-driven presence + retained status poll (T17).

  HARD CUTOVER from the old always-on 10s self-recursive `setTimeout` loop:

  - Modem ADD / REMOVE + registration changes are driven by monitor events
    (`modem-added` / `modem-removed` / `device-state`) from the shared
    `IMonitorEmitter` (T12). The monitor has no historical replay, so the
    initial state (and every monitor restart via `onResync`) is reconciled by a
    one-shot `discoverModems()` poll.
  - A RETAINED poll runs ONLY for signal-strength / status refresh, at a reduced
    cadence (30s instead of the old 10s). It never re-lists / re-registers and
    never resets gsm connections.
  - `resetGsmConnections()` is wired exclusively through the T11
    `onGsmConnectionsReset` hook and fires ONLY on modem add/remove (and on
    config change, handled in modems.ts) — never on a status poll.
  - Re-entrancy is serialized via `withModemUpdateLock` (T13); transient `mmcli`
    failures are retried via `retryWithBackoff` (T7).
  - On removal we simply broadcast the cleaned-up state — no hot-plug recovery.

  The `modems` broadcast shape is unchanged: it is still produced by
  `broadcastModems` (modem-status.ts), keyed off the legacy `modemsState`
  record (modems-state.ts). The T11 cache (`modems-state-cache.ts`) sits on top
  as the diff engine that decides WHEN to broadcast and WHEN to reset gsm.

  The "describe a single modem" concern — registration, status building, NM
  connection profile resolution and the bounded `mmcli` retry wrappers — lives
  in the sibling `modem-registration.ts`. This file owns only the presence loop:
  the monitor wiring, the reconcile/snapshot/broadcast glue and the lifecycle.
*/

import { logger } from "../../helpers/logger.ts";
import { getDbusModemCache } from "../cellular/dbus-modem-cache.ts";
import { getUdevProvisionalCache } from "../cellular/udev-provisional-cache.ts";
import { createMonitorManager } from "../network/monitor/monitor-manager.ts";
import { withModemUpdateLock } from "../network/state/device-lock.ts";
import type {
	IMonitorEmitter,
	ModemsState,
	MonitorEvent,
	StateDiff,
} from "../network/state-types.ts";
import { applyJitter } from "../streaming/constants.ts";

import { resetGsmConnections } from "./gsm-connections.ts";
import type { ModemId } from "./mmcli.ts";
import {
	armModemReadyActivation,
	forgetModemReadyActivation,
	runModemReadyActivations,
} from "./modem-ready-activation.ts";
import {
	mmListWithRetry,
	refreshModemStatus,
	registerModemSafe,
} from "./modem-registration.ts";
import { broadcastModems, copyNoticeChanged } from "./modem-status.ts";
import {
	noteAuthoritativeModemCycle,
	observeCopyRoster,
	refreshModemIdPaths,
} from "./modem-wire-producer.ts";
import { getModem, getModemIds, removeModem } from "./modems-state.ts";
import { maybeAutoUnlockSimPins } from "./sim-autounlock.ts";
import {
	type ModemDiffEntry,
	onGsmConnectionsReset,
	onModemsChange,
	setModemsState,
	triggerGsmConnectionsReset,
} from "./state/modems-state-cache.ts";
import { refreshUsagePolicies } from "./usage-policy.ts";

// Retained status poll cadence. Reduced from the old 10s self-recursive loop:
// signal/status only, no presence detection, no gsm reset.
//
// Under the D-Bus backend this is NO LONGER how an operator learns anything —
// plug/unplug, state, registration, rejection and SIM events all arrive push-
// driven from the observer. It is retained UNCHANGED, at this rate, purely as
// the reconciliation backstop that keeps `modems-state` warm so a demotion to
// mmcli has rows to serve immediately. Polling faster than the event source
// buys nothing and costs an mmcli spawn per modem per tick.
/** Interval (ms) for retained modem status poll (signal/status refresh only). */
const STATUS_POLL_INTERVAL_MS = 30_000;

/**
 * Build a value-distinct snapshot of the legacy `modemsState` record, keyed by
 * numeric id, and publish it into the T11 cache. The cache reconciles it
 * against the previous snapshot and fires `onModemsChange` only on a non-empty
 * diff — which drives both the broadcast and (for add/remove) the gsm reset.
 */
function publishModemsSnapshot(): void {
	const snapshot: ModemsState = {};
	for (const id of getModemIds()) {
		const modem = getModem(id);
		if (modem) {
			snapshot[id] = modem;
		}
	}
	setModemsState(snapshot);
	if (copyNoticeChanged()) broadcastModems();
}

/**
 * Broadcast the `modems` message in response to a reconcile diff.
 *
 * Only newly-added modems carry their full descriptor; every other modem sends
 * a status-only partial. This holds in mock mode too: the frontend merges each
 * `status.modems` frame field-by-field per modem id (subscriptions
 * `mergeModemList`), so a periodic status refresh MUST NOT re-send full state —
 * `buildModemMessage` ALWAYS includes `available_networks` (and `config`) in a
 * full descriptor, so re-sending it on every tick clobbers an operator-scan
 * list or config the client already holds (e.g. a pending modem scan would
 * false-confirm when its `available_networks` is overwritten with `{}`). This
 * mirrors the real device: a status poll refreshes signal/registration only,
 * never the operator scan list. The initial full snapshot still reaches every
 * client via the post-login `buildModemsMessage()` push and the discovery
 * diff's `added` entries. (Formerly mock mode wholesale-replaced full state on
 * every tick, a stale assumption from before the frontend merged per-field.)
 */
function broadcastFromDiff(diff: StateDiff<ModemDiffEntry>): void {
	const fullState: Record<number, true> = {};
	for (const entry of diff.added) {
		fullState[entry.id] = true;
	}
	broadcastModems(fullState);
}

function findModemIdByIfname(ifname: string): ModemId | undefined {
	for (const id of getModemIds()) {
		if (getModem(id)?.ifname === ifname) {
			return id;
		}
	}
	return undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Event-driven drivers
// ─────────────────────────────────────────────────────────────────────────────

/** A renamed interface can be the name another modem just gave up. */
async function refreshMonitorModem(id: ModemId, added: boolean) {
	const renames = new Map<ModemId, string>();
	await refreshRetained(id, refreshModemStatus, renames);
	if (renames.size) {
		for (const other of getModemIds()) {
			if (other !== id)
				await refreshRetained(other, refreshModemStatus, renames);
		}
	}
	if (added || renames.size) await refreshModemIdPaths(renames);
}

/** A `modem-added` event: register (or refresh if already known) then publish. */
async function handleModemAdded(id: ModemId): Promise<void> {
	await withModemUpdateLock(async () => {
		if (getModem(id)) {
			// Already present (e.g. discovered at startup) — refresh, don't re-register.
			await refreshMonitorModem(id, true);
		} else {
			await registerModemSafe(id);
			await refreshModemIdPaths();
		}
		// Publish: a freshly registered modem reconciles as `added`, which the
		// onModemsChange handler turns into a gsm reset + full broadcast.
		publishModemsSnapshot();
	});
}

/** A `modem-removed` event: drop the modem and publish the cleaned-up state. */
async function handleModemRemoved(id: ModemId): Promise<void> {
	await withModemUpdateLock(async () => {
		if (!getModem(id)) {
			return;
		}
		logger.warn(`Modem ${id} removed`);
		forgetModemReadyActivation(id);
		removeModem(id);
		// Publish: reconciles as `removed` → gsm reset + broadcast (no hot-plug recovery).
		publishModemsSnapshot();
	});
}

/** A `device-state` event for a modem's net interface: refresh that modem only. */
async function handleDeviceState(device: string): Promise<void> {
	await withModemUpdateLock(async () => {
		const id = findModemIdByIfname(device);
		if (id === undefined) {
			return;
		}
		await refreshMonitorModem(id, false);
		publishModemsSnapshot();
	});
}

async function handleMonitorEvent(event: MonitorEvent): Promise<void> {
	switch (event.type) {
		case "modem-added":
			await handleModemAdded(Number.parseInt(event.id, 10));
			break;
		case "modem-removed":
			await handleModemRemoved(Number.parseInt(event.id, 10));
			break;
		case "device-state":
			await handleDeviceState(event.device);
			break;
		default:
			// connection-state and any other events are handled by other layers.
			break;
	}
}

/** Effectful surface of the presence reconcile, injectable for tests. */
export interface ModemPresenceDeps {
	listModems: typeof mmListWithRetry;
	registerModem: typeof registerModemSafe;
	refreshStatus: typeof refreshModemStatus;
	refreshIdPaths: typeof refreshModemIdPaths;
}

const defaultModemPresenceDeps: ModemPresenceDeps = {
	listModems: mmListWithRetry,
	registerModem: registerModemSafe,
	refreshStatus: refreshModemStatus,
	refreshIdPaths: refreshModemIdPaths,
};

let presenceDeps: ModemPresenceDeps = defaultModemPresenceDeps;

/** Override the presence reconcile's effectful surface. `null` restores it. */
export function setModemPresenceDepsForTest(
	deps: Partial<ModemPresenceDeps> | null,
): void {
	presenceDeps =
		deps === null
			? defaultModemPresenceDeps
			: { ...defaultModemPresenceDeps, ...deps };
}

/**
 * The presence + status reconcile shared by the startup/resync discovery and
 * the retained poll. The caller MUST already hold the modem update lock.
 *
 * A `mmcli -L` that could not be read is a statement about the READ, never
 * about the hardware, so `undefined` RETAINS every modem and refreshes status
 * only. Reading it as an empty roster would evict the whole registry — and with
 * it every modem's resolved NM profile — on one transient failure, which at the
 * 30 s cadence is a live hazard rather than the rare boot-time one it was while
 * only discovery called this.
 */
async function reconcileModemPresenceLocked(
	alwaysRefreshIdPaths: boolean,
): Promise<void> {
	const modemList = await presenceDeps.listModems();
	const renames = new Map<ModemId, string>();

	if (modemList === undefined) {
		for (const id of getModemIds()) {
			await refreshRetained(id, presenceDeps.refreshStatus, renames);
		}
		if (renames.size) await presenceDeps.refreshIdPaths(renames);
		publishModemsSnapshot();
		return;
	}

	const present = new Set<ModemId>(modemList);
	let presenceChanged = false;

	for (const id of getModemIds()) {
		if (!present.has(id)) {
			logger.warn(`Modem ${id} removed`);
			forgetModemReadyActivation(id);
			removeModem(id);
			presenceChanged = true;
		}
	}

	for (const id of modemList) {
		if (getModem(id)) {
			await refreshRetained(id, presenceDeps.refreshStatus, renames);
		} else {
			await presenceDeps.registerModem(id);
			if (getModem(id)) armModemReadyActivation(id);
			presenceChanged = true;
		}
	}

	if (alwaysRefreshIdPaths || presenceChanged || renames.size) {
		await presenceDeps.refreshIdPaths(renames);
	}

	noteAuthoritativeModemCycle();
	publishModemsSnapshot();
}

async function refreshRetained(
	id: ModemId,
	refresh: typeof refreshModemStatus,
	renames: Map<ModemId, string>,
) {
	const before = getModem(id);
	await refresh(id, renames);
	const current = getModem(id);
	if (!before || !current || current.config) return;
	if (
		(before.iccid !== undefined && before.iccid !== current.iccid) ||
		(before.sim_object !== undefined &&
			before.sim_object !== current.sim_object) ||
		(before.device_identifier !== undefined &&
			before.device_identifier !== current.device_identifier)
	) {
		armModemReadyActivation(id, true);
	}
}

/**
 * Full reconcile: list the modems currently present, register the new ones,
 * drop the gone ones, refresh the survivors, then publish. Used for the initial
 * startup state and on every monitor restart (`onResync`) — the monitor has no
 * historical replay, so a full poll is the only way to close the gap.
 */
export async function discoverModems(): Promise<void> {
	await withModemUpdateLock(() => reconcileModemPresenceLocked(true));
}

/**
 * Retained poll: reconcile PRESENCE and refresh status for every modem, at the
 * reduced cadence.
 *
 * It re-lists deliberately. `modem-added`/`modem-removed` are emitted ONLY by
 * the scripted `MockMonitorEmitter`: the production monitor is
 * `NmcliMonitorManager`, whose `parseMonitorLine` can answer with nothing but
 * `connection-state` and `device-state`, because `nmcli monitor` reports
 * NetworkManager devices and has no view of the ModemManager modem lifecycle at
 * all. So on real hardware presence used to be discovered exactly ONCE, at
 * boot, and a modem that appeared afterwards was never registered — never
 * resolved an NM profile, and therefore could never be brought up.
 *
 * Board-measured on a Rock 5B+ (2026-08-19): ModemManager created modem9 at
 * 23:59:52 and modem10 (a Fibocom FM350-GL) at 00:00:21, having dropped modems
 * 3 and 5 at 23:58. An hour later CeraUI was still polling `mmcli -K -m 3` and
 * `-m 5` — two indices that no longer existed — had logged not one line about 9
 * or 10, and the FM350 sat `registered` with a real SIM, full signal and NO
 * NetworkManager profile of any kind. `nmcli connection show` carried no GSM
 * profile for its device id.
 *
 * Re-listing costs ONE `mmcli -L` spawn per tick and is the only signal on this
 * device that can see a modem arrive. Do NOT "restore" the event-driven-only
 * form without first giving the production monitor a real modem-lifecycle event
 * source (the D-Bus observer or udev), and note that the mmcli backend — still
 * the supported rollback value — has no such source at all.
 */
export async function runModemStatusPoll(): Promise<void> {
	await withModemUpdateLock(() => reconcileModemPresenceLocked(false));
	const configured = await runModemReadyActivations();
	if (configured.length > 0) {
		for (const id of configured) triggerGsmConnectionsReset(id);
		broadcastModems(Object.fromEntries(configured.map((id) => [id, true])));
	}
	// Diagnostic I/O must not hold the lock needed by hotplug and configuration,
	// so it samples the committed roster, never mutable state mid-change.
	try {
		await refreshRadioHealth();
	} catch {
		logger.warn("Radio diagnostics unavailable for this poll");
	}
	broadcastRadioHealth();
}

// ─────────────────────────────────────────────────────────────────────────────
// Lifecycle
// ─────────────────────────────────────────────────────────────────────────────

let initialized = false;
let monitorRef: IMonitorEmitter | null = null;
let monitorListener: ((event: MonitorEvent) => void) | null = null;
let statusPollTimer: ReturnType<typeof setTimeout> | null = null;
let unsubModemsChange: (() => void) | null = null;
let unsubGsmReset: (() => void) | null = null;
let unsubDbusViews: (() => void) | null = null;
let unsubProvisional: (() => void) | null = null;

// Serializes async work kicked off by sync monitor callbacks so callers (and
// tests) can await the loop reaching a quiescent state.
let pendingWork: Promise<unknown> = Promise.resolve();

function trackWork(work: Promise<unknown>): void {
	pendingWork = pendingWork.then(
		() => work,
		() => work,
	);
}

/** Resolves once all in-flight monitor-driven modem updates have settled. */
export function whenModemUpdatesSettled(): Promise<unknown> {
	return pendingWork;
}

export interface InitModemUpdateLoopOptions {
	/** Inject an emitter (tests). Defaults to the env-selected monitor manager. */
	monitor?: IMonitorEmitter;
	/** Run the initial full discovery poll. Default true. */
	autoDiscover?: boolean;
	/** Boot SIM PIN auto-unlock after the initial discovery. Default true. */
	autoUnlock?: boolean;
	/** Start the retained 30s status poll. Default true. */
	startPoll?: boolean;
}

/**
 * Wire the event-driven modem presence + retained status poll. Replaces the old
 * always-on 10s self-recursive `updateModems()` loop.
 */
export async function initModemUpdateLoop(
	options: InitModemUpdateLoopOptions = {},
): Promise<void> {
	if (initialized) {
		return;
	}
	initialized = true;

	const { autoDiscover = true, autoUnlock = true, startPoll = true } = options;

	// `resetGsmConnections()` is wired EXCLUSIVELY through the T11 hook. It fires
	// on modem add/remove (triggered from the diff below) and on config change
	// (modems.ts) — never on a status poll.
	unsubGsmReset = onGsmConnectionsReset(() => {
		resetGsmConnections();
	});

	// Reconcile diffs drive everything observable: presence changes invalidate
	// the cached NM gsm connections, and every non-empty diff broadcasts.
	unsubModemsChange = onModemsChange((diff) => {
		for (const entry of [...diff.added, ...diff.removed]) {
			triggerGsmConnectionsReset(entry.id);
		}
		broadcastFromDiff(diff);
	});

	// The push half of the cutover. The D-Bus cache serves `readDbusViews()`,
	// which the wire producer reads SYNCHRONOUSLY — so a changed observation only
	// reaches an operator if something broadcasts. The mmcli diff engine above
	// cannot see it: these rows never enter `modems-state`.
	unsubDbusViews = getDbusModemCache().subscribe(
		() => {
			try {
				broadcastModems();
			} catch (error) {
				logger.warn("dbus modem broadcast failed", { error });
			}
		},
		() => {
			observeCopyRoster();
			return copyNoticeChanged();
		},
	);

	// Same seam, same reason, for the optimistic udev rows (todo 18): the whole
	// point of an attach-time row is that it beats the 30 s poll, so it has to
	// push. The one thing that differs is the failure cost — an optimistic row is
	// a latency improvement, so a broadcast that throws must never take the
	// authoritative modem list down with it.
	unsubProvisional = getUdevProvisionalCache().subscribe(() => {
		try {
			broadcastModems();
		} catch (error) {
			logger.warn("provisional modem broadcast failed", { error });
		}
	});

	const monitor =
		options.monitor ??
		createMonitorManager(() => {
			// Monitor restarted — re-poll to close the no-replay gap.
			trackWork(discoverModems());
		});
	monitorRef = monitor;

	monitorListener = (event: MonitorEvent) => {
		trackWork(handleMonitorEvent(event));
	};
	monitor.on("monitor-event", monitorListener);
	monitor.start();

	// BEFORE the first discovery, because that discovery's broadcast is the first
	// `modems` payload a client sees and it must already carry the operator's
	// persisted meter bounds rather than reporting them unset for one frame.
	await refreshUsagePolicies();

	if (autoDiscover) {
		await discoverModems();
	}

	if (autoUnlock) {
		await maybeAutoUnlockSimPins();
	}

	if (startPoll) {
		// Self-rescheduling jittered timeout (not setInterval) so a fleet of
		// devices de-correlates its 30s polls instead of all hitting mmcli — and,
		// downstream, the modems broadcast — on the same wall-clock boundary.
		const scheduleStatusPoll = (): void => {
			statusPollTimer = setTimeout(() => {
				trackWork(runModemStatusPoll());
				scheduleStatusPoll();
			}, applyJitter(STATUS_POLL_INTERVAL_MS));
		};
		scheduleStatusPoll();
	}
}

/** Tear down the loop: clear the poll timer, unsubscribe, and stop the monitor. */
export function stopModemUpdateLoop(): void {
	if (statusPollTimer !== null) {
		clearInterval(statusPollTimer);
		statusPollTimer = null;
	}
	if (monitorRef && monitorListener) {
		monitorRef.off("monitor-event", monitorListener);
		monitorRef.stop();
	}
	monitorRef = null;
	monitorListener = null;
	unsubModemsChange?.();
	unsubGsmReset?.();
	unsubDbusViews?.();
	unsubProvisional?.();
	unsubModemsChange = null;
	unsubGsmReset = null;
	unsubDbusViews = null;
	unsubProvisional = null;
	initialized = false;
}
