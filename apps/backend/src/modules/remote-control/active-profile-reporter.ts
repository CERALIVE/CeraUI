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

/**
 * Remote Control Plane v2.0 — device-side active-profile reporter
 * (remote-relay-support spec §8, cloud Todo 15).
 *
 * The platform pushes a RESOLVED SRT-receive profile via `device.setProfile`
 * (`set-profile.ts`) and needs to know the EFFECTIVE profile the device actually
 * streams under so it can surface per-device DRIFT (`lib/profiles/reconcile.ts`).
 * This module emits the observed StreamConfig as a `device.activeProfile`
 * status frame through the standard `broadcastMsg` relay path.
 *
 * Wire shape (verified against ceralive-platform `StreamConfigSchema` /
 * `ActiveProfilePayloadSchema`): the payload NESTS the four StreamConfig fields
 * under a `config` key — `{ config: { presetId, latencyMs, fecEnabled,
 * recoveryMode } }`. A bare-config payload (no nesting) or `profileId` instead of
 * `presetId` is silently ignored platform-side (drift never fires), so the shape
 * is pinned by the emitter test.
 *
 * De-dup contract (spec §8, no spam): a report is emitted only when the config
 * DIFFERS from the last one emitted — a config-change or apply that leaves the
 * four fields unchanged emits nothing. A (re)connect forces a re-emit (the hub
 * loses the snapshot on disconnect) via `force`. Every effectful collaborator is
 * injected ({@link ActiveProfileReporterDeps}) so the report is unit-testable
 * without disk, config, or a live channel — mirroring `set-profile.ts`.
 */

import type { StreamRecoveryPreference } from "@ceraui/rpc/schemas";

import { ACTIVE_PROFILE_STATUS } from "./protocol.ts";

/**
 * The four StreamConfig fields the device reports as its EFFECTIVE active profile.
 * Field names + types mirror the platform's `StreamConfigSchema` exactly:
 * `presetId` (non-empty string, incl. `'custom'`), `latencyMs` (non-negative int),
 * `fecEnabled` (boolean), `recoveryMode` (`'standard' | 'bandwidth-saver'`).
 */
export interface ActiveProfileReport {
	presetId: string;
	latencyMs: number;
	fecEnabled: boolean;
	recoveryMode: StreamRecoveryPreference;
}

/** Injected collaborators so the report runs without config/channel in tests. */
export interface ActiveProfileReporterDeps {
	/**
	 * Read accepted live settings or the saved next Start in confirmed idle.
	 * `undefined` means neither claim is known.
	 */
	readActiveProfile: () => ActiveProfileReport | undefined;
	/**
	 * Emit a status broadcast (local clients + control-channel relay). Defaults to
	 * an inert no-op until {@link wireActiveProfileReporter} binds `broadcastMsg`.
	 */
	broadcast: (type: string, data: unknown) => boolean | Promise<boolean>;
}

interface ReporterState {
	deps: ActiveProfileReporterDeps;
	/** The last config emitted, so an unchanged report is a no-op (no spam). */
	last: ActiveProfileReport | null;
	pending?: true;
	retry?: ReturnType<typeof setImmediate>;
}

function defaultDeps(): ActiveProfileReporterDeps {
	return {
		readActiveProfile: () => undefined,
		broadcast: () => false,
	};
}

let state: ReporterState = { deps: defaultDeps(), last: null };

/** Whether two reports carry the same four StreamConfig fields (de-dup key). */
function sameProfile(a: ActiveProfileReport, b: ActiveProfileReport): boolean {
	return (
		a.presetId === b.presetId &&
		a.latencyMs === b.latencyMs &&
		a.fecEnabled === b.fecEnabled &&
		a.recoveryMode === b.recoveryMode
	);
}

/**
 * Read the device's EFFECTIVE active StreamConfig and emit a `device.activeProfile`
 * status frame (nested under `payload.config`) — but only when it DIFFERS from the
 * last report, so an unchanged config never spams the hub. `force` is a
 * (re)connect: the hub has lost the snapshot, so what it was told is forgotten
 * and the next report re-seeds it even though the config did not change. While
 * the device cannot vouch for a profile nothing is claimed, and the hub shows
 * its waiting state. Returns whether a frame was emitted.
 */
export function reportActiveProfile(
	options: { force?: boolean } = {},
): boolean {
	if (options.force === true) {
		if (state.retry !== undefined) clearImmediate(state.retry);
		// Completion from the previous connection cannot seed this one.
		state = { deps: state.deps, last: null };
	}
	if (state.pending || state.retry !== undefined) return false;
	return sendActiveProfile(state);
}

function sendActiveProfile(
	owner: ReporterState,
	retryOf?: ActiveProfileReport,
): boolean {
	const config = owner.deps.readActiveProfile();
	if (config === undefined) return false;
	if (owner.last !== null && sameProfile(owner.last, config)) return false;
	const complete = (sent: boolean) => {
		if (state !== owner) return;
		delete owner.pending;
		if (sent) owner.last = config;
		const latest = owner.deps.readActiveProfile();
		if (latest === undefined) return;
		if (
			sameProfile(latest, config) &&
			(sent || (retryOf !== undefined && sameProfile(retryOf, config)))
		)
			return;
		owner.retry = setImmediate(() => {
			delete owner.retry;
			sendActiveProfile(owner, sent ? undefined : config);
		});
	};
	const sent = owner.deps.broadcast(ACTIVE_PROFILE_STATUS, { config });
	if (typeof sent === "boolean") {
		complete(sent);
		return sent;
	}
	owner.pending = true;
	void sent.then(complete);
	return false;
}

/** Bind (or override) the injected collaborators. */
export function configureActiveProfileReporter(
	overrides: Partial<ActiveProfileReporterDeps>,
): void {
	state.deps = { ...state.deps, ...overrides };
}

/** Test seam: reset deps + the de-dup cache to a clean floor. */
export function resetActiveProfileReporter(): void {
	if (state.retry !== undefined) clearImmediate(state.retry);
	state = { deps: defaultDeps(), last: null };
}
