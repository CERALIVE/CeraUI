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
 * Production wiring for the `device.setProfile` handler (Todo 28). Kept out of
 * `set-profile.ts` so the lazily-imported handler module never pulls the streaming
 * graph onto the command-router's load path. `main.ts` calls {@link wireSetProfile}
 * once at boot to bind the inert default deps to the real config / capabilities /
 * streaming session.
 *
 * `reconnect` requests one `reconfigure` Stop for a pending Start or eligible
 * live stream. A live legacy switch needs matching engine instance IDs and
 * permission for the original run. Without both, keep the saved settings and
 * skip automatic Stop and restart. After proven release, one restart applies
 * the saved latency, which cannot change midstream. A newer switch
 * takes over that one restart; a person's Stop or an unproven release leaves the
 * saved config for the next Start, and an idle device only saves.
 */

import {
	resolverDecidedBySchema,
	type StartFailure,
} from "@ceraui/rpc/schemas";
import { logger } from "../../helpers/logger.ts";
import { broadcastConfig } from "../../rpc/config-broadcast.ts";
import { getConfig, saveConfig } from "../config.ts";
import { runningSize } from "../streaming/armed-stream-marker.ts";
import { getLastCapabilities } from "../streaming/capabilities.ts";
import { runInflightConfigChangeReconciliation } from "../streaming/config-change-reconcile-wiring.ts";
import {
	receiptRecoveryPending,
	stagedChangeSettled,
} from "../streaming/config-change-staging.ts";
import { captureOperatorStopIntent } from "../streaming/operator-stop-intent.ts";
import {
	getSourcesMessage,
	resolveSourceRouting,
} from "../streaming/sources.ts";
import { acceptStartAudio, type StartAudio } from "../streaming/start-audio.ts";
import {
	classifyStartFailure,
	StreamStartFailure,
	typedStartFailure,
} from "../streaming/start-failure-taxonomy.ts";
import {
	type StreamProfile,
	sameStreamProfile,
} from "../streaming/stream-profile.ts";
import {
	getStreamSessionSnapshot,
	type ProfileRestart,
	startStreamSession,
	stopForProfileRestart,
} from "../streaming/stream-session-orchestrator.ts";
import { reportStartTerminalFailure } from "../streaming/stream-start-retry-reporting.ts";
import { start as startStream } from "../streaming/streamloop.ts";
import { hasStreamRuntimeObservation } from "../system/stream-reconciliation-latch.ts";
import { reportActiveProfile } from "./active-profile-reporter.ts";
import { readActiveProfile } from "./active-profile-wiring.ts";
import {
	configureSetProfile,
	type ProfileReconnect,
	type SetProfileCaps,
} from "./set-profile.ts";

function projectCaps(): SetProfileCaps {
	const caps = getLastCapabilities();
	return {
		supportedProfiles: caps?.supported_profiles,
		supportsFec: caps?.fec_capable ?? false,
		latencyRange: caps?.latency_range
			? { min: caps.latency_range.min, max: caps.latency_range.max }
			: undefined,
	};
}

/** Each switch's turn: only the newest may restart; the rest are superseded. */
let turns = 0;
type RestartFlight = {
	readonly raw: ReturnType<typeof startStreamSession>;
	readonly operatorIntent: () => boolean;
	readonly launched: () => boolean;
};
let admittedRestart: RestartFlight | undefined;

/**
 * A running stream is not stopped while its last live change is unsettled. Its
 * size may still be unread, and the restart would come back in another one, or be
 * refused with the stream already off. `undefined` when the switch may go on.
 */
async function refuseUnsettledChange(
	latest: () => boolean,
): Promise<ProfileReconnect | undefined> {
	const { state } = getStreamSessionSnapshot();
	if (state !== "streaming" && state !== "reconfiguring") return undefined;
	const operatorIntent = captureOperatorStopIntent();
	await stagedChangeSettled();
	await runInflightConfigChangeReconciliation();
	if (!latest()) return "superseded";
	if (!operatorIntent()) return "saved_for_next_start";
	// As for a restart that Start answers `busy`.
	return receiptRecoveryPending() ? "restart_failed" : undefined;
}

/**
 * Whether a stream runs that could not start again now, because its chosen source is
 * away. It lives on standby or on another camera then, and a restart would only take
 * it off the air.
 */
function runsWithoutItsSource(): boolean {
	const { state } = getStreamSessionSnapshot();
	const { source, source_stable_id, last_seen_devices } = getConfig();
	if (source === undefined) return false;
	return (
		(state === "streaming" || state === "reconfiguring") &&
		!resolveSourceRouting(
			source,
			getSourcesMessage().sources,
			last_seen_devices,
			source_stable_id,
		).ok
	);
}

async function reconnect(expected: StreamProfile): Promise<ProfileReconnect> {
	const turn = ++turns;
	const latest = () => turn === turns;
	// Admission moves the lifecycle generation, not the dashboard's one restart.
	if (admittedRestart !== undefined)
		return answerRestart(admittedRestart, { latest, expected });
	if (receiptRecoveryPending()) {
		const refusal = await refuseUnsettledChange(latest);
		if (refusal !== undefined) return refusal;
	}
	if (runsWithoutItsSource()) {
		logger.warn(
			"set-profile: the chosen source is away; the stream goes on, and the saved profile applies on next start",
		);
		return "saved_for_next_start";
	}
	const startAudio = acceptStartAudio();
	const restart = stopForProfileRestart();
	if (restart === undefined) {
		if (!hasStreamRuntimeObservation()) return "restart_unconfirmed";
		reportActiveProfile();
		return "idle";
	}
	if (restart === "unconfirmed") return "restart_unconfirmed";
	try {
		return await restartOnSavedProfile(restart, {
			latest,
			expected,
			startAudio,
		});
	} finally {
		// Whatever the newest switch's restart did, the release is spent: a later
		// switch decides afresh and never starts from it.
		if (latest()) restart.retire();
	}
}

/** One restart on the saved profile after a proven release, unless overtaken. */
async function restartOnSavedProfile(
	restart: ProfileRestart,
	{
		latest,
		expected,
		startAudio,
	}: {
		readonly latest: () => boolean;
		readonly expected: StreamProfile;
		readonly startAudio: StartAudio;
	},
): Promise<ProfileReconnect> {
	const stopped = await restart.stopped;
	if (!latest()) return "superseded";
	if (stopped.result !== "stopped") {
		logger.warn(
			"set-profile: stream stop failed; persisted config applies on next start",
		);
		return "restart_unconfirmed";
	}
	if (!restart.current()) return "saved_for_next_start";
	const outcome =
		Promise.withResolvers<Awaited<ReturnType<typeof startStreamSession>>>();
	// The control channel has no UI socket; a no-op stub satisfies the session's
	// status/error sends. Empty params → the start reads the just-persisted config.
	const stubConn = {
		send: () => {
			/* no-op: control channel has no UI socket */
		},
		data: { isAuthenticated: true, lastActive: Date.now() },
	} as unknown as import("ws").default;
	let running: ReturnType<typeof runningSize>;
	let launched = false;
	const flight: RestartFlight = {
		raw: outcome.promise,
		operatorIntent: captureOperatorStopIntent(),
		launched: () => launched,
	};
	const starting = startStreamSession({
		origin: "set-profile",
		admissionCurrent: () => latest() && restart.current(),
		onAdmitted: () => {
			admittedRestart = flight;
		},
		launch: async ({ attemptId, generation }) => {
			// Viewers keep the picture they had. Read after admission, which may only
			// now have read that size from a receipt, and read once: a retry of this
			// restart must not read what its own first launch pinned.
			if (!launched && restart.endedStream) running = runningSize();
			launched = true;
			const result = await startStream(
				stubConn,
				{},
				generation,
				attemptId,
				startAudio,
				undefined,
				running,
			);
			if (!result.success) {
				throw new StreamStartFailure(
					result.failureClass !== undefined
						? typedStartFailure(
								attemptId,
								result.phase,
								result.failureClass,
								result.error,
							)
						: classifyStartFailure(result.phase, result.error, attemptId),
				);
			}
		},
	});
	const retireRaw = () => {
		// No cleanup await may retain the right to inherit this release.
		if (admittedRestart === flight) {
			admittedRestart = undefined;
			restart.retire();
		} else if (latest()) restart.retire();
	};
	void starting.then(
		(started) => {
			retireRaw();
			outcome.resolve(started);
		},
		(error: unknown) => {
			retireRaw();
			outcome.reject(error);
		},
	);
	return startAudio.whileInFlight(answerRestart(flight, { latest, expected }));
}

function answerRestart(
	flight: RestartFlight,
	{
		latest,
		expected,
	}: { readonly latest: () => boolean; readonly expected: StreamProfile },
): Promise<ProfileReconnect> {
	return flight.raw
		.then((started): ProfileReconnect => {
			if (!latest()) return "superseded";
			if (!flight.operatorIntent()) return "saved_for_next_start";
			switch (started.result) {
				case "started":
					reportActiveProfile();
					return started.acceptedProfile !== undefined &&
						sameStreamProfile(started.acceptedProfile, expected)
						? "restarted"
						: "saved_for_next_start";
				case "cancelled":
					return "saved_for_next_start";
				case "busy":
					return "restart_failed";
				case "failed":
					logger.warn("set-profile: stream restart did not complete", {
						started,
					});
					if (!flight.launched()) reportUnlaunchedRestart(started.failure);
					return "restart_failed";
			}
		})
		.catch((error: unknown) => {
			if (!latest()) return "superseded" as const;
			if (!flight.operatorIntent()) return "saved_for_next_start" as const;
			if (!flight.launched())
				reportUnlaunchedRestart(
					classifyStartFailure("params", error, crypto.randomUUID()),
				);
			throw error;
		});
}

/**
 * A restart refused or thrown before any launch: no Start reply or retry runner
 * reports it, and the person whose Start was cut must learn why nothing restarted.
 */
function reportUnlaunchedRestart(failure: StartFailure): void {
	reportStartTerminalFailure({
		attemptId: failure.attemptId,
		phase: failure.phase,
		class: failure.class,
		...(failure.code === undefined ? {} : { code: failure.code }),
		...(failure.message === undefined ? {} : { message: failure.message }),
		retry: {
			state: "not_retriable",
			attempt: 1,
			maxAttempts: 1,
			suppressed: false,
		},
	});
}

export function wireSetProfile(): void {
	configureSetProfile({
		getCaps: projectCaps,
		readActive: () => {
			const active = readActiveProfile();
			return active === undefined
				? undefined
				: {
						profile: active.presetId,
						latencyMs: active.latencyMs,
					};
		},
		persist: (resolved) => {
			const config = getConfig();
			config.stream_profile = resolved.presetId;
			config.srt_latency = resolved.latencyMs;
			config.fec_enabled = resolved.fecEnabled;
			config.recovery_mode = resolved.recoveryMode;
			const decidedBy = resolverDecidedBySchema.safeParse(resolved.decidedBy);
			if (decidedBy.success) config.profile_decided_by = decidedBy.data;
			saveConfig();
			broadcastConfig(config);
		},
		reconnect,
	});
}
