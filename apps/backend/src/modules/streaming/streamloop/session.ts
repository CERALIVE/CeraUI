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
import {
	adapterReleaseHook,
	currentPublication,
	retainPublicationResource,
	withPublication,
} from "../adapter-leases.ts";
import { keepRunningSize, type runningSize } from "../armed-stream-marker.ts";
import { clearAsrcProbeReject, isAsrcProbeRejectResolved } from "../audio.ts";
import { LocalStopCleanupFailed, type StopRequest } from "../authority-stop.ts";
import { setPendingAudioFollowAsrc } from "../auto-audio.ts";
import { clearBindMapReport } from "../bind-map-disposition.ts";
import { announceBindMapReport } from "../bind-map-notification.ts";
import { retireLinkTelemetry } from "../link-telemetry.ts";
import { restartSrtla } from "../srtla.ts";
import { acceptStartAudio } from "../start-audio.ts";
import {
	classifyStartFailure,
	StreamStartFailure,
} from "../start-failure-taxonomy.ts";
import {
	assertStreamDispatch,
	captureSenderReload,
	currentManagedLaunch,
	currentStreamLaunchOwner,
	registerBondRetirement,
	rejectStreamPreparation,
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
import { goesOnWithoutSecondCamera } from "./launch-config.ts";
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
	readonly retained: boolean;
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
	retained = false,
): void {
	const ownsLaunch = currentStreamLaunchOwner();
	const published = currentPublication();
	const reload = captureSenderReload();
	const managed = currentManagedLaunch();
	const bond = managed?.bond;
	sessionResources?.removeNetworkInterfacesChangeListener();
	let refreshing = Promise.resolve();
	let started = false;
	let reloadOwed = false;
	let usable = true;
	// A retry can install new listeners in the same public generation.
	const current = () =>
		sessionResources === resources && published() && ownsLaunch();
	const enqueue = (work: () => void | Promise<void>) => {
		refreshing = refreshing.then(async () => {
			if (!current()) return;
			try {
				await withPublication(current, work);
			} catch (error) {
				logger.warn("Failed to refresh SRTLA IP addresses", { error });
			}
		});
		return refreshing;
	};
	const reloadIfOwed = () => {
		if (!reloadOwed || !usable || !(started || getIsStreaming())) return;
		// Failed submission follows the same path as a stale bond: the queue
		// reports it, and even an unchanged publication must try again.
		restartSrtla(() => {
			if (!reload()) throw new Error("Sender reload was not submitted");
		});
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
			current,
		);
		if (!current()) return;
		// The next publication reports no change, so a reload that cannot go out
		// yet has to be remembered: the sender may still be starting, and a pair
		// never runs without its map.
		reloadOwed ||= publication.changed;
		usable = publication.ok || managed?.bond === undefined;
		reloadIfOwed();
	};
	const refreshSrtlaIpAddresses = () => enqueue(refreshBond);
	const removers = new Set<() => void>();
	const detach = () => {
		if (sessionResources === resources) sessionResources = undefined;
		if (bond?.refresh === refreshSrtlaIpAddresses) bond.refresh = undefined;
	};
	const retain = (remove: () => void) => {
		removers.add(remove);
		if (retained)
			retainPublicationResource(async () => {
				if (!removers.has(remove)) return;
				await remove();
				removers.delete(remove);
			});
	};
	const resources: SessionResources = {
		generation,
		retained,
		senderStarted: () => {
			started = true;
			void enqueue(reloadIfOwed);
		},
		removeNetworkInterfacesChangeListener: () => {
			detach();
			for (const remove of removers) {
				remove();
				removers.delete(remove);
			}
		},
	};
	if (retained) {
		retainPublicationResource(detach);
		retainPublicationResource(() => refreshing);
	}
	sessionResources = resources;
	retain(onNetworkInterfacesChange(refreshSrtlaIpAddresses));
	retain(onUsbNetScanCommitted(refreshSrtlaIpAddresses));
	if (bond) {
		retain(
			onIpv6AddressChange(() =>
				enqueue(async () => {
					// A sender downgrade leaves an IPv4 bond behind.
					if (managed.bond) await refreshBond();
				}),
			),
		);
		bond.refresh = refreshSrtlaIpAddresses;
	}
}

/** Hand the sender, now running, whatever changed while it was starting. */
export function noteSenderStarted(generation: number): void {
	if (sessionResources?.generation === generation)
		sessionResources.senderStarted();
}

export function stopFollowingNetworkChanges(generation: number): void {
	if (sessionResources?.generation !== generation) return;
	sessionResources.removeNetworkInterfacesChangeListener();
}

/**
 * Publish the links, follow network changes and launch the sender on them. A
 * launch that fails releases everything it took, unless a newer one owns it. One
 * nobody tapped is launched again without its second camera if the engine refuses
 * only that.
 */
export async function launchOnBond(
	...launch: Parameters<typeof launchOnce>
): Promise<StartStreamResult> {
	try {
		return await launchOnce(...launch);
	} catch (error) {
		if (!(await goesOnWithoutSecondCamera(error))) throw error;
		return launchOnce(...launch);
	}
}

async function launchOnce(
	srtlaAddr: string,
	generation: number,
	attemptId: string,
	launch: () => Promise<StartStreamResult>,
	prepare: () => Promise<unknown> = () => prepareSrtlaIpAddresses(srtlaAddr),
): Promise<StartStreamResult> {
	assertStreamDispatch();
	const published = currentPublication();
	const retire = registerBondRetirement(adapterReleaseHook());
	let launched = false;
	try {
		try {
			await withPublication(published, prepare);
			assertStreamDispatch();
			followNetworkChanges(srtlaAddr, generation, true);
		} catch (error) {
			if (error instanceof StreamStartFailure) throw error;
			assertStreamDispatch();
			throw new StreamStartFailure(
				classifyStartFailure("params", error, attemptId, {
					warn: (message, meta) => logger.warn(message, meta),
				}),
			);
		}
		const resources = sessionResources;
		const result = await withPublication(published, launch);
		if (!result.success) assertStreamDispatch();
		launched = result.success;
		if (launched && sessionResources === resources)
			noteSenderStarted(generation);
		return result;
	} catch (error) {
		rejectStreamPreparation(error);
	} finally {
		if (!launched) await retire();
	}
}

export async function start(
	conn: WebSocket,
	params: ConfigParameters,
	generation = 0,
	attemptId = "legacy-start",
	startAudio = acceptStartAudio(params),
	video?: StartVideo,
	/** The stream this Start brings back, which keeps its shape and size. */
	running?: ReturnType<typeof runningSize>,
): Promise<StartStreamResult> {
	assertStreamDispatch();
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
		assertStreamDispatch();
	} catch (err) {
		// A cut launch reports the cut, never the lookup or save it interrupted.
		if (err instanceof StreamStartFailure) throw err;
		assertStreamDispatch();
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
				running === undefined
					? c.snapshot
					: keepRunningSize(c.snapshot, running),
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
	if (sessionResources && sessionResources.generation !== generation) return;
	// A deferred auto-audio follow (T7) only applies at the NEXT start; a stop
	// cancels it so the picker never keeps a stale "follows on restart" hint.
	setPendingAudioFollowAsrc(null);
	// Capture every local obligation before yielding. A listener fault must
	// neither strand a sender nor cause a later sweep of another generation.
	const processes = getStreamingProcesses().map(stopProcessAndWait);
	if (sessionResources && !sessionResources.retained)
		processes.push((async () => stopFollowingNetworkChanges(generation))());
	const retired = await Promise.allSettled([
		...processes,
		retireLinkTelemetry(),
	]);
	for (const result of retired)
		if (result.status === "rejected") throw result.reason;
	if (sessionResources !== undefined) return;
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
	const sweep =
		request.facts?.retireLaunch ??
		(() => retireGenerationResources(generation));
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
				// A veto is not an engine failure: the original sender can still be live.
				if (!outcome.ok && request.facts?.legacyProfile?.submitted === false)
					throw outcome.error;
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
				// The session owner publishes only after all local evidence clears.
				if (!request.facts) updateStatus(false);
			})();
			void finishPromise.then(resolve, reject);
			return finishPromise;
		};

		if (!request.facts?.legacyProfile && isAsrcProbeRejectResolved()) {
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
			if (request.facts?.retireLaunch) {
				// Losing the launch client does not authorize a probe-and-Stop
				// against whatever is running on a replacement engine.
				void finish({ ok: false, error: new Error("engine_stop_unknown") });
				return;
			}
			if (
				!request.facts?.legacyProfile &&
				(sessionResources?.generation === generation ||
					getStreamingProcesses().length > 0)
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
