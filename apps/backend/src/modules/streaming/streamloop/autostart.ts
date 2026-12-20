/*
    CeraUI - web UI for the CERALIVE project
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

// Autostart lifecycle: the boot-time "resume stream if configured" path with its
// retry/backoff (no network links yet, transient resolver failures) plus the
// `setAutostart` config toggle.

import fs from "node:fs";
import { logger } from "../../../helpers/logger.ts";
import { AUTOSTART_RETRY_DELAY } from "../../../helpers/timing-constants.ts";
import { broadcastConfig } from "../../../rpc/config-broadcast.ts";
import { getConfig, saveConfigChoice } from "../../config.ts";
import { emitEvent } from "../../events/emit.ts";
import { isUpdating } from "../../system/software-updates.ts";
import { takeUpdateReboot } from "../../system/update-reboot-note.ts";
import { notificationBroadcast } from "../../ui/notifications.ts";
import { captureOperatorStopIntent } from "../operator-stop-intent.ts";
import { sourceOptions } from "../paired-bond.ts";
import { awaitRecoveryBarrier } from "../recovery-barrier.ts";
import { genSrtlaIpList, resolveSrtla } from "../srtla.ts";
import { acceptStartAudio } from "../start-audio.ts";
import { managedSlot } from "../start-config-merge.ts";
import {
	classifyStartFailure,
	StreamStartFailure,
	typedStartFailure,
} from "../start-failure-taxonomy.ts";
import {
	getStreamSessionSnapshot,
	startStreamSession,
} from "../stream-session-orchestrator.ts";
import { getIsStreaming, validateConfig } from "../streaming.ts";
import { launchOnBond } from "./session.ts";
import { startStream } from "./start-stream.ts";

export const AUTOSTART_CHECK_FILE = "/tmp/ceralive_restarted";
export const AUTOSTART_MAX_LINK_ATTEMPTS = 5;

export function setAutostart(value: boolean): boolean {
	saveConfigChoice({ autostart: value });

	broadcastConfig(getConfig());
	return value;
}

export function setAutostartAfterUpdate(value: boolean): boolean {
	saveConfigChoice({ autostart_after_update: value });

	broadcastConfig(getConfig());
	return value;
}

export async function checkAutoStartStream(current: () => boolean) {
	const afterUpdate = takeUpdateReboot();
	const { autostart, autostart_after_update } = getConfig();
	// Don't autostart when restarting CeraLive after a software update or after a crash
	if (autostart && !fs.existsSync(AUTOSTART_CHECK_FILE)) {
		if (afterUpdate && !autostart_after_update) {
			logger.info("autostart skipped: the box restarted to finish an update");
			notificationBroadcast(
				"stream_autostart_skipped",
				"warning",
				"The device restarted to finish an update, so your stream did not start on its own. Press Start Stream when you're ready.",
				0,
				true,
				true,
				true,
				"notifications.streamAutostartAfterUpdate",
			);
		} else void autoStartStream(1, current);
	}
	fs.writeFileSync(AUTOSTART_CHECK_FILE, "");
}

/** IPv6 alone is enough only once the sender and the hub both confirmed pairs. */
export async function ipv6AloneIsEnough(slot: string): Promise<boolean> {
	if (sourceOptions().length === 0) return false;
	const { pairedRelayReady } = await import("../../remote-control/channel.ts");
	return pairedRelayReady(slot);
}

export async function autoStartStream(
	linkAttempt = 1,
	current = captureOperatorStopIntent(),
): Promise<void> {
	// Autostart records a failed result and never retries, so it is invoked only
	// once modem-mutation replay has finished — a refusal here is not a deferral,
	// it is the whole boot intent being discarded.
	await awaitRecoveryBarrier();

	if (!current() || getIsStreaming() || isUpdating()) {
		logger.info("autostart aborted");
		return;
	}

	// If no interfaces are available, retry later as we won't be able to stream yet
	const slot = managedSlot(getConfig());
	if (
		genSrtlaIpList().length < 1 &&
		!(slot && (await ipv6AloneIsEnough(slot)))
	) {
		if (linkAttempt < AUTOSTART_MAX_LINK_ATTEMPTS) {
			setTimeout(
				() => void autoStartStream(linkAttempt + 1, current),
				AUTOSTART_RETRY_DELAY,
			);
			return;
		}
		logger.error("autostart failed", {
			class: "network_links_unavailable",
			attempt: linkAttempt,
			maxAttempts: AUTOSTART_MAX_LINK_ATTEMPTS,
			retryState: "exhausted",
		});
		try {
			emitEvent("stream_autostart_failed", {
				reason: "network_links_unavailable",
			});
		} catch {
			// Event history must not alter stream control.
		}
		notificationBroadcast(
			"stream_autostart_failed",
			"error",
			`Automatic stream start failed: no network links became available after ${linkAttempt}/${AUTOSTART_MAX_LINK_ATTEMPTS} checks. Open Settings → System Logs for details.`,
			0,
			false,
			true,
			true,
			"notifications.streamAutostartNoLinksFailed",
			{
				attempt: linkAttempt,
				maxAttempts: AUTOSTART_MAX_LINK_ATTEMPTS,
				class: "network_links_unavailable",
				retryState: "exhausted",
			},
		);
		return;
	}

	const startAudio = acceptStartAudio();
	let prepared:
		| {
				readonly config: ReturnType<typeof getConfig>;
				readonly endpoint: Awaited<ReturnType<typeof validateConfig>>;
		  }
		| undefined;
	const starting = startStreamSession({
		origin: "autostart",
		admissionCurrent: current,
		prepare: async (attemptId) => {
			const config = { ...structuredClone(getConfig()), ...startAudio.config };
			try {
				prepared = {
					config,
					endpoint: await validateConfig(config, startAudio),
				};
			} catch {
				return typedStartFailure(attemptId, "params", "start_invalid");
			}
			return undefined;
		},
		launch: async ({ attemptId, generation, managed }) => {
			if (prepared === undefined)
				throw new Error("Autostart launched without validated config");
			const { config, endpoint: c } = prepared;
			if (
				managed &&
				(config.selected_ingest_endpoint !== managed.id || !managed.current())
			)
				throw new StreamStartFailure(
					typedStartFailure(
						attemptId,
						"params",
						"start_invalid",
						"relay_prepare_failed",
					),
				);
			const srtlaAddr =
				managed?.endpoint.host ?? (await resolveSrtla(c.srtlaAddr));
			const launched = await launchOnBond(
				srtlaAddr,
				generation,
				attemptId,
				() =>
					startStream(
						c.pipeline,
						srtlaAddr,
						managed?.endpoint.srtlaPort ?? c.srtlaPort,
						managed?.streamid ?? c.streamid,
						{},
						attemptId,
						undefined,
						startAudio,
						config,
						managed?.current ?? c.relaySelectionCurrent,
					),
			);
			if (!launched.success) {
				throw new StreamStartFailure(
					launched.failureClass !== undefined
						? typedStartFailure(
								attemptId,
								launched.phase,
								launched.failureClass,
								launched.error,
							)
						: classifyStartFailure(launched.phase, launched.error, attemptId),
				);
			}
		},
	});
	const result = await startAudio.whileInFlight(starting);
	if (
		result.result === "failed" &&
		result.failure.class === "start_invalid" &&
		current()
	) {
		try {
			emitEvent("stream_autostart_failed", { reason: "start_invalid" });
		} catch {
			// Event history must not alter stream control.
		}
		notificationBroadcast(
			"stream_autostart_failed",
			"error",
			"Automatic stream start failed: configuration or device is invalid. Open Settings → System Logs for details.",
			0,
			false,
			true,
			true,
			"notifications.streamStartInvalidFailed",
			{
				phase: "params",
				class: "start_invalid",
				retryState: "not_retriable",
			},
		);
	}
	if (result.result === "failed") {
		logger.error("autostart failed", {
			attemptId: result.attemptId,
			phase: result.failure.phase,
			class: result.failure.class,
			...(result.failure.code !== undefined
				? { code: result.failure.code }
				: {}),
			retryState: result.failure.retriable ? "exhausted" : "not_retriable",
		});
		return;
	}
	if (result.result === "busy") {
		logger.info("autostart aborted", { result });
		// Busy with a stream is the right answer; busy without one left the box idle.
		if (getStreamSessionSnapshot().state === "idle") {
			try {
				emitEvent("stream_autostart_failed", { reason: "busy" });
			} catch {
				// Event history must not alter stream control.
			}
		}
		return;
	}
	if (result.result === "cancelled") {
		logger.info("autostart cancelled", { result });
		return;
	}

	logger.info("autostart complete");
}
