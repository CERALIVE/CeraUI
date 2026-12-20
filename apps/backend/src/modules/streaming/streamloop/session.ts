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

// User-driven stream session control: the WebSocket-triggered `start` (validate
// config, refresh the srtla link list, launch) and the public `stop`
// orchestration that brings the engine down first, then the rest.

import type WebSocket from "ws";
import { logger } from "../../../helpers/logger.ts";
import {
	onIpv6AddressChange,
	onNetworkInterfacesChange,
} from "../../network/network-interfaces.ts";
import { onUsbNetScanCommitted } from "../../network/router-cellular-scan.ts";
import { isUpdating } from "../../system/software-updates.ts";
import { sendStatus } from "../../ui/status.ts";
import { getSocketSenderId } from "../../ui/websocket-server.ts";
import { closeAdapterLeases } from "../adapter-leases.ts";
import { clearAsrcProbeReject, isAsrcProbeRejectResolved } from "../audio.ts";
import { LocalStopCleanupFailed, type StopRequest } from "../authority-stop.ts";
import { setPendingAudioFollowAsrc } from "../auto-audio.ts";
import { clearBindMapReport } from "../bind-map-disposition.ts";
import { announceBindMapReport } from "../bind-map-notification.ts";
import { reportStreamProcessExit } from "../health.ts";
import { stopLinkTelemetry } from "../link-telemetry.ts";
import { restartSrtla } from "../srtla.ts";
import { acceptStartAudio } from "../start-audio.ts";
import {
	classifyStartFailure,
	StreamStartFailure,
} from "../start-failure-taxonomy.ts";
import {
	assertStreamLaunchOwnership,
	currentManagedLaunch,
	currentStreamLaunchOwner,
} from "../stream-launch-ownership.ts";
import {
	type ConfigParameters,
	getIsStreaming,
	type StartVideo,
	startError,
	updateConfig,
	updateStatus,
} from "../streaming.ts";
import { getStreamingBackend } from "../streaming-engine.ts";
import { getStreamingProcesses, stopProcessAndWait } from "./process-runner.ts";
import { reportSessionInvariant } from "./resource-invariant.ts";
import { prepareSrtlaIpAddresses } from "./srtla-ip-preparation.ts";
import { type StartStreamResult, startStream } from "./start-stream.ts";
import { confirmUnownedEngineStop } from "./stop-evidence.ts";

export {
	prepareSrtlaIpAddresses,
	type SrtlaIpPreparationDeps,
} from "./srtla-ip-preparation.ts";

type SessionResources = {
	readonly generation: number;
	readonly senderStarted: () => void;
	readonly removeNetworkInterfacesChangeListener: () => void;
};

let sessionResources: SessionResources | undefined;

/**
 * Republish the link list, and reload the sender, when the networks change.
 * Lasts until `generation` is retired or its launch fails.
 */
export function followNetworkChanges(
	srtlaAddr: string,
	generation: number,
): void {
	const ownsLaunch = currentStreamLaunchOwner();
	const managed = currentManagedLaunch();
	const bond = managed?.bond;
	sessionResources?.removeNetworkInterfacesChangeListener();
	let refreshing = Promise.resolve();
	let started = false;
	let reloadOwed = false;
	let usable = true;
	const enqueue = (work: () => void | Promise<void>) => {
		refreshing = refreshing.then(async () => {
			if (sessionResources?.generation !== generation || !ownsLaunch()) return;
			try {
				await work();
			} catch (error) {
				logger.warn("Failed to refresh SRTLA IP addresses", { error });
			}
		});
		return refreshing;
	};
	const reloadIfOwed = () => {
		if (!reloadOwed || !usable || !(started || getIsStreaming())) return;
		restartSrtla();
		reloadOwed = false;
	};
	const refreshBond = async () => {
		// `changed` is true for a MAPPING-ONLY republication too — moving a link
		// from one interface to another leaves the IP bytes byte-identical, so a
		// SIGHUP keyed on the list alone would skip the very reload that carries
		// the new mapping.
		const publication = await prepareSrtlaIpAddresses(
			srtlaAddr,
			undefined,
			managed,
			() => sessionResources?.generation === generation && ownsLaunch(),
		);
		if (sessionResources?.generation !== generation || !ownsLaunch()) return;
		// The next publication reports no change, so a reload that cannot go out
		// yet has to be remembered: the sender may still be starting, and a pair
		// never runs without its map.
		reloadOwed ||= publication.changed;
		usable = publication.ok || managed?.bond === undefined;
		reloadIfOwed();
	};
	const refreshSrtlaIpAddresses = () => enqueue(refreshBond);
	const removeNetifListener = onNetworkInterfacesChange(
		refreshSrtlaIpAddresses,
	);
	const removeScanListener = onUsbNetScanCommitted(refreshSrtlaIpAddresses);
	const removeIpv6Listener =
		bond &&
		onIpv6AddressChange(() =>
			enqueue(async () => {
				// A sender downgrade leaves an IPv4 bond behind.
				if (managed.bond) await refreshBond();
			}),
		);
	if (bond) bond.refresh = refreshSrtlaIpAddresses;
	sessionResources = {
		generation,
		senderStarted: () => {
			started = true;
			void enqueue(reloadIfOwed);
		},
		removeNetworkInterfacesChangeListener: () => {
			if (bond) bond.refresh = undefined;
			removeNetifListener();
			removeScanListener();
			removeIpv6Listener?.();
		},
	};
}

/** Hand the sender, now running, whatever changed while it was starting. */
export function noteSenderStarted(generation: number): void {
	if (sessionResources?.generation === generation)
		sessionResources.senderStarted();
}

export function stopFollowingNetworkChanges(generation: number): void {
	if (sessionResources?.generation !== generation) return;
	sessionResources.removeNetworkInterfacesChangeListener();
	sessionResources = undefined;
}

/**
 * Publish the links, follow network changes and launch the sender on them. A
 * launch that fails releases everything it took, unless a newer one owns it.
 */
export async function launchOnBond(
	srtlaAddr: string,
	generation: number,
	attemptId: string,
	launch: () => Promise<StartStreamResult>,
): Promise<StartStreamResult> {
	try {
		await prepareSrtlaIpAddresses(srtlaAddr);
		assertStreamLaunchOwnership();
	} catch (error) {
		// Publication opened adapter holders that no sender will ever use.
		await closeAdapterLeases();
		if (error instanceof StreamStartFailure) throw error;
		throw new StreamStartFailure(
			classifyStartFailure("params", error, attemptId, {
				warn: (message, meta) => logger.warn(message, meta),
			}),
		);
	}
	followNetworkChanges(srtlaAddr, generation);
	let launched = false;
	try {
		const result = await launch();
		launched = result.success;
		if (launched) noteSenderStarted(generation);
		return result;
	} finally {
		if (!launched && sessionResources?.generation === generation) {
			stopFollowingNetworkChanges(generation);
			await closeAdapterLeases();
		}
	}
}

export async function start(
	conn: WebSocket,
	params: ConfigParameters,
	generation = 0,
	attemptId = "legacy-start",
	startAudio = acceptStartAudio(params),
	video?: StartVideo,
): Promise<StartStreamResult> {
	assertStreamLaunchOwnership();
	if (getIsStreaming()) {
		sendStatus(conn);
		return {
			success: false,
			error: "stream_start_unavailable",
			reason: "stream_start_unavailable",
			phase: "params",
		};
	}
	if (isUpdating()) {
		sendStatus(conn);
		throw new StreamStartFailure({
			attemptId,
			phase: "connect",
			class: "engine_restarting",
			code: "stream_start_suppressed_update",
			retriable: true,
		});
	}

	const senderId = getSocketSenderId(conn);

	let c: Awaited<ReturnType<typeof updateConfig>>;
	try {
		c = await updateConfig(params, startAudio, video);
		assertStreamLaunchOwnership();
	} catch (err) {
		// A cut launch reports the cut, never the lookup or save it interrupted.
		assertStreamLaunchOwnership();
		if (typeof err === "string") {
			startError(conn, err, senderId);
		} else {
			startError(conn, "Failed to save the config, unknown error", senderId);
			logger.error("Failed to save config", { err });
		}
		return {
			success: false,
			error: typeof err === "string" ? err : "start_invalid",
			reason: typeof err === "string" ? err : "start_invalid",
			phase: "params",
		};
	}

	if (sessionResources !== undefined) {
		reportSessionInvariant(
			generation,
			`start found resources owned by generation ${sessionResources.generation}`,
		);
		sessionResources.removeNetworkInterfacesChangeListener();
	}

	try {
		return await launchOnBond(c.srtlaAddr, generation, attemptId, () =>
			startStream(
				c.pipeline,
				c.srtlaAddr,
				c.srtlaPort,
				c.streamid,
				{},
				attemptId,
				undefined,
				startAudio,
				c.snapshot,
				c.relaySelectionCurrent,
			),
		);
	} catch (err) {
		if (err instanceof StreamStartFailure) throw err;
		if (typeof err === "string") {
			startError(conn, err, senderId);
		} else {
			startError(conn, "Failed to start, unknown error", senderId);
			logger.error("Failed to start stream", { err });
		}
		return {
			success: false,
			error: typeof err === "string" ? err : "engine_internal",
			reason: typeof err === "string" ? err : "engine_internal",
			phase: "spawn-sender",
		};
	}
}

export async function retireGenerationResources(
	generation: number,
): Promise<void> {
	// A deferred auto-audio follow (T7) only applies at the NEXT start; a stop
	// cancels it so the picker never keeps a stale "follows on restart" hint.
	setPendingAudioFollowAsrc(null);
	stopFollowingNetworkChanges(generation);
	await Promise.all(getStreamingProcesses().map(stopProcessAndWait));
	// An overlapping retirement can outlive the stopped sender, not its successor.
	if (sessionResources !== undefined) return;
	// The engine may still hold the session: nothing sends it any more.
	reportStreamProcessExit();
	stopLinkTelemetry();
	clearBindMapReport();
	announceBindMapReport();
}

export function stopGeneration(
	generation: number,
	confirmUnknown = false,
	request: StopRequest = {},
): Promise<void> {
	setPendingAudioFollowAsrc(null);
	const backend = getStreamingBackend();
	const sweep = () => retireGenerationResources(generation);
	// Authority settlement owns the sweep and publishes nothing itself.
	const settled = backend.settleStop(request, sweep);
	if (settled !== undefined) return settled;
	return new Promise((resolve, reject) => {
		let finishPromise: Promise<void> | undefined;
		const finish = (
			outcome: { ok: true } | { ok: false; error: unknown } = { ok: true },
		) => {
			if (finishPromise !== undefined) return finishPromise;
			finishPromise = (async () => {
				// A still unproved live retirement does not surrender its local sender.
				if (
					!outcome.ok &&
					request.facts?.legacy?.retirement !== undefined &&
					request.facts.legacy.settlement !== "released" &&
					!request.facts.replacement
				)
					throw outcome.error;
				try {
					await sweep();
					if (request.facts !== undefined) request.facts.swept = true;
				} catch (error) {
					logger.warn("legacy stop: local sweep failed", { error });
					throw new LocalStopCleanupFailed(error);
				}
				if (!outcome.ok) throw outcome.error;
				if (
					request.facts !== undefined &&
					(await backend.verifyLegacyStopAdmission(request.facts)) ===
						"handback"
				) {
					request.noteAdmissionHandback?.();
					return;
				}
				updateStatus(false);
			})();
			void finishPromise.then(resolve, reject);
			return finishPromise;
		};

		if (isAsrcProbeRejectResolved()) {
			clearAsrcProbeReject();

			if (getStreamingProcesses().length === 0) {
				void finish();
				return;
			}

			reportSessionInvariant(
				generation,
				"audio probe cancellation overlapped running processes",
			);
		}

		// Bring the engine down first (it owns the engine-first shutdown ordering),
		// then sweep the rest once it has exited.
		const foundEngine = backend.stop(
			() => {
				void finish();
			},
			(error) => {
				void finish({ ok: false, error });
			},
			request.noteRetiring,
			request.facts,
		);

		if (!foundEngine) {
			if (
				sessionResources?.generation === generation ||
				getStreamingProcesses().length > 0
			) {
				reportSessionInvariant(
					generation,
					"engine session missing while generation-owned resources remained",
				);
			}
			// The Stop's own facts decide when the probe answers, not a copy made before it.
			confirmUnownedEngineStop(
				finish,
				undefined,
				() => confirmUnknown || request.facts?.cause === "operator",
				request,
			);
		}
	});
}

export function stop(): void {
	setPendingAudioFollowAsrc(null);
	if (isAsrcProbeRejectResolved()) clearAsrcProbeReject();
	void import("../stream-session-orchestrator.ts").then(
		({ stopStreamSession }) => stopStreamSession("operator"),
	);
}
