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
import {
	AUTOSTART_CAMERA_TIMEOUT,
	AUTOSTART_RETRY_DELAY,
} from "../../../helpers/timing-constants.ts";
import { broadcastConfig } from "../../../rpc/config-broadcast.ts";
import { getConfig, saveConfigChoice } from "../../config.ts";
import { emitEvent } from "../../events/emit.ts";
import { isUpdating } from "../../system/software-updates.ts";
import { takeUpdateReboot } from "../../system/update-reboot-note.ts";
import { notificationBroadcast } from "../../ui/notifications.ts";
import { savedSizeChoice } from "../armed-stream-marker.ts";
import {
	beginAutomaticStartWait,
	captureOperatorStopIntent,
	onOperatorStop,
	untilOperatorStop,
} from "../operator-stop-intent.ts";
import { sourceOptions } from "../paired-bond.ts";
import { awaitStartRecovery, isRecoveryPending } from "../recovery-barrier.ts";
import {
	mainCameraListed,
	onDeviceList,
	refreshAndBroadcastSources,
} from "../sources.ts";
import { genSrtlaIpList, resolveSrtla } from "../srtla.ts";
import { acceptStartAudio } from "../start-audio.ts";
import { managedSlot } from "../start-config-merge.ts";
import {
	classifyStartFailure,
	newAttemptId,
	StreamStartFailure,
	typedStartFailure,
} from "../start-failure-taxonomy.ts";
import { assertStreamDispatch } from "../stream-launch-ownership.ts";
import {
	getStreamSessionSnapshot,
	startStreamSession,
} from "../stream-session-orchestrator.ts";
import { getIsStreaming, validateConfig } from "../streaming.ts";
import { launchOnBond } from "./session.ts";
import { startStream } from "./start-stream.ts";

export const AUTOSTART_CHECK_FILE = "/tmp/ceralive_restarted";
export const AUTOSTART_MAX_LINK_ATTEMPTS = 5;

// One boot decision, independent of restoration and the operator Stop epoch.
let refreshBootPreference: (() => void) | undefined;

export function setAutostart(value: boolean): boolean {
	saveConfigChoice({ autostart: value });
	refreshBootPreference?.();
	broadcastConfig(getConfig());
	return value;
}

export function setAutostartAfterUpdate(value: boolean): boolean {
	saveConfigChoice({ autostart_after_update: value });
	refreshBootPreference?.();
	broadcastConfig(getConfig());
	return value;
}

function recordBootDecision(): boolean {
	try {
		fs.writeFileSync(AUTOSTART_CHECK_FILE, "");
		return true;
	} catch (error) {
		logger.warn("autostart refused: cannot record boot decision", { error });
		return false;
	}
}

/** Stop can arrive while the control server is binding or config is unavailable. */
export function protectEarlyBootStop() {
	return onOperatorStop(recordBootDecision);
}

export function prepareBootAutostart(current: () => boolean) {
	const restarted = fs.existsSync(AUTOSTART_CHECK_FILE);
	// An ordinary boot may still be retried if init dies before the trigger.
	// Consuming the persistent update note, however, is already a decision.
	let guarded = restarted;
	const guard = () => {
		guarded ||= recordBootDecision();
		return guarded;
	};
	const afterUpdate = takeUpdateReboot(guard);
	const controller = new AbortController();
	const { signal } = controller;
	const eligible = () => {
		const config = getConfig();
		return (
			current() &&
			!signal.aborted &&
			!!config.autostart &&
			(!afterUpdate || !!config.autostart_after_update)
		);
	};
	let release: (() => void) | undefined;
	let triggered = false;
	const finish = () => {
		if (refreshBootPreference === refresh) refreshBootPreference = undefined;
		removeStop();
		release?.();
	};
	const disarm = () => {
		guard();
		controller.abort();
		finish();
	};
	const refresh = () => {
		if (eligible()) {
			if (!triggered) release ??= beginAutomaticStartWait(eligible, signal);
		} else if (release) disarm();
	};
	const removeStop = onOperatorStop(disarm);
	if (restarted || !current() || (afterUpdate && !guarded)) finish();
	else {
		refreshBootPreference = refresh;
		refresh();
	}
	return {
		afterUpdate,
		release() {
			triggered = true;
			finish();
		},
		trigger() {
			if (triggered) return;
			triggered = true;
			removeStop();
			if (restarted || !current() || (afterUpdate && !guarded)) return finish();
			const seen = fs.existsSync(AUTOSTART_CHECK_FILE);
			if (seen && !guarded) return finish();
			if (!seen && !recordBootDecision()) return finish();
			guarded = true;
			if (eligible()) {
				void autoStartStream(1, eligible, newAttemptId(), { signal, finish });
				release?.();
				return;
			}
			finish();
			const config = getConfig();
			if (afterUpdate && config.autostart && !config.autostart_after_update)
				reportUpdateSkip();
		},
	};
}

export async function checkAutoStartStream(
	current: () => boolean,
	boot = prepareBootAutostart(current),
) {
	if (current()) boot.trigger();
	else boot.release();
}

function reportUpdateSkip() {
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
}

/** IPv6 alone is enough only once the sender and the hub both confirmed pairs. */
export async function ipv6AloneIsEnough(slot: string): Promise<boolean> {
	if (sourceOptions().length === 0) return false;
	const { pairedRelayReady } = await import("../../remote-control/channel.ts");
	return pairedRelayReady(slot);
}

export async function autoStartStream(
	linkAttempt = 1,
	eligible = captureOperatorStopIntent(),
	attemptId = newAttemptId(),
	boot?: { signal: AbortSignal; finish: () => void },
): Promise<void> {
	const operator = captureOperatorStopIntent();
	const current = () => operator() && eligible();
	if (!current()) return boot?.finish();
	const signal = boot?.signal;
	const release = beginAutomaticStartWait(current, signal);
	let scheduled = false;
	try {
		let links: boolean | undefined;
		do {
			links = await checkLinks(current, signal);
		} while (current() && isRecoveryPending());
		if (links && (await waitForMainCamera(current, signal)))
			links = await checkLinks(current, signal);
		if (!current() || links === undefined) return;
		if (links) {
			await launchAutomatic({
				attemptId,
				current,
				release,
				linkAttempt,
				signal,
			});
		} else if (linkAttempt < AUTOSTART_MAX_LINK_ATTEMPTS) {
			const timer = setTimeout(() => {
				remove();
				const retry = autoStartStream(
					linkAttempt + 1,
					current,
					attemptId,
					boot,
				);
				release();
				return retry;
			}, AUTOSTART_RETRY_DELAY);
			const remove = onOperatorStop(() => {
				clearTimeout(timer);
				boot?.finish();
			}, signal);
			scheduled = true;
		} else reportNoLinks(linkAttempt);
	} finally {
		if (!scheduled) {
			release();
			boot?.finish();
		}
	}
}

async function checkLinks(current: () => boolean, signal?: AbortSignal) {
	while (current()) {
		await awaitStartRecovery(signal);
		if (!current() || getIsStreaming() || isUpdating()) return undefined;
		if (isRecoveryPending()) continue;
		const slot = managedSlot(getConfig());
		const ready =
			genSrtlaIpList().length > 0 ||
			!!(
				slot &&
				(await untilOperatorStop(ipv6AloneIsEnough(slot), current, signal))
			);
		if (!isRecoveryPending()) return current() ? ready : undefined;
	}
	return undefined;
}

/**
 * A USB camera can come up after CeraUI at boot, and nobody is there to tap Start
 * again. When it does not come in time the launch goes ahead, which refuses to run
 * without it and tells the operator. Returns whether there was a wait.
 */
async function waitForMainCamera(
	current: () => boolean,
	signal?: AbortSignal,
): Promise<boolean> {
	if (mainCameraListed()) return false;
	logger.info("autostart: waiting for the main camera");
	const over = Promise.withResolvers<void>();
	const removeListener = onDeviceList(() => {
		if (mainCameraListed()) over.resolve();
	});
	const timer = setTimeout(over.resolve, AUTOSTART_CAMERA_TIMEOUT);
	try {
		void refreshAndBroadcastSources();
		await untilOperatorStop(over.promise, current, signal);
	} finally {
		removeListener();
		clearTimeout(timer);
	}
	return true;
}

function reportNoLinks(linkAttempt: number) {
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
}

async function launchAutomatic(boot: {
	readonly signal: AbortSignal | undefined;
	readonly attemptId: string;
	readonly current: () => boolean;
	readonly release: () => void;
	readonly linkAttempt: number;
}) {
	const { current } = boot;
	if (!current()) return;
	let checks = boot.linkAttempt;
	const startAudio = acceptStartAudio();
	let prepared:
		| {
				readonly config: ReturnType<typeof getConfig>;
				readonly endpoint: Awaited<ReturnType<typeof validateConfig>>;
		  }
		| undefined;
	// Match the feed found no picture, and nobody is there to pick another shape:
	// this start runs widescreen instead. The saved choice is not touched.
	let notMatched = false;
	const starting = startStreamSession({
		origin: "autostart",
		...(boot.signal && { autostartSignal: boot.signal }),
		automaticAttemptId: boot.attemptId,
		onAdmitted: boot.release,
		resumeAutomatic: async () => {
			while (current()) {
				const ready = await checkLinks(current, boot.signal);
				if (!current()) return false;
				if (isRecoveryPending()) continue;
				if (ready !== false) return ready === true;
				if (checks >= AUTOSTART_MAX_LINK_ATTEMPTS) {
					reportNoLinks(checks);
					return false;
				}
				checks++;
				await new Promise<void>((resolve) => {
					const timer = setTimeout(() => {
						remove();
						resolve();
					}, AUTOSTART_RETRY_DELAY);
					const remove = onOperatorStop(() => {
						clearTimeout(timer);
						resolve();
					}, boot.signal);
				});
			}
			return false;
		},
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
		launch: async ({
			attemptId,
			generation,
			managed,
			limit,
			releaseBeforeRetry,
		}) => {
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
			const send = () =>
				launchOnBond(srtlaAddr, generation, attemptId, () =>
					startStream(
						c.pipeline,
						srtlaAddr,
						managed?.endpoint.srtlaPort ?? c.srtlaPort,
						managed?.streamid ?? c.streamid,
						{},
						attemptId,
						undefined,
						startAudio,
						notMatched
							? {
									...config,
									...savedSizeChoice(config),
									picture_shape: "widescreen",
								}
							: config,
						managed?.current ?? c.relaySelectionCurrent,
					),
				);
			const launched = await send().catch(async (error: unknown) => {
				if (
					notMatched ||
					!(error instanceof StreamStartFailure) ||
					error.failure.class !== "no_picture_to_match"
				)
					throw error;
				limit?.renew();
				const release = releaseBeforeRetry?.();
				if (release && !(await release)) throw error;
				assertStreamDispatch();
				notMatched = true;
				return send();
			});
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
