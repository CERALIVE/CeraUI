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
 * Production wiring for the active-profile reporter (cloud Todo 15). Kept out of
 * `active-profile-reporter.ts` so the reporter module stays disk-/config-free and
 * unit-testable — mirroring the `set-profile.ts` / `set-profile-wiring.ts` split.
 * `main.ts` calls {@link wireActiveProfileReporter} once at boot to bind the inert
 * default deps to the real persisted config + the `broadcastMsg` relay path.
 *
 * Only confirmed idle uses saved settings. Live reports use the current
 * generation's accepted launch settings, never a later save.
 */

import { getConfig } from "../config.ts";
import {
	getLiveStreamProfile,
	getStreamLifecycleState,
} from "../streaming/stream-lifecycle-status.ts";
import {
	type StreamProfile,
	streamProfileOf,
} from "../streaming/stream-profile.ts";
import { hasStreamRuntimeObservation } from "../system/stream-reconciliation-latch.ts";
import { broadcastMsgLocal } from "../ui/websocket-server.ts";
import { configureActiveProfileReporter } from "./active-profile-reporter.ts";
import { nextRelaySeq, relayStatusToGateway } from "./status-relay.ts";

export function readActiveProfile(): StreamProfile | undefined {
	switch (getStreamLifecycleState()) {
		case "idle":
			return hasStreamRuntimeObservation()
				? streamProfileOf(getConfig())
				: undefined;
		case "streaming":
		case "reconfiguring":
			return getLiveStreamProfile();
		case "starting":
		case "stopping":
		case "reconciling":
		case "stop_failed":
			return undefined;
	}
}

export function wireActiveProfileReporter(): void {
	configureActiveProfileReporter({
		readActiveProfile,
		broadcast: (type, data) => {
			broadcastMsgLocal(type, data);
			return relayStatusToGateway(type, data, nextRelaySeq(type));
		},
	});
}
