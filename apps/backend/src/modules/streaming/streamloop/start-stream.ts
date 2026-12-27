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

// Core stream launch: spawns srtla_send under the process-runner supervisor,
// wires srtla per-uplink telemetry, then starts the engine session over the
// StreamingBackend seam.

import { AUDIO_SOURCE_AUTO, type StartFailureClass } from "@ceraui/rpc/schemas";
import {
	buildSrtlaSendArgs,
	controlSocketPath,
} from "@ceraui/srtla-send/sender";
import type { RuntimeConfig } from "../../../helpers/config-schemas.ts";
import { logger } from "../../../helpers/logger.ts";
import { getConfig } from "../../config.ts";
import { setup } from "../../setup.ts";
import { notificationBroadcast } from "../../ui/notifications.ts";
import {
	resetActiveEncodeLiveness,
	resetActivePassthrough,
} from "../active-passthrough.ts";
import {
	type ArmedStreamConfig,
	type HeldSize,
	launchSize,
	pinLaunchedAudio,
} from "../armed-stream-marker.ts";
import {
	type AudioIdentityEvidence,
	asrcProbe,
	audioIdentitySuccessor,
	isPseudoAudioSource,
	liveAudioIdentityEvidence,
	NO_AUDIO_ID,
	refreshBluetoothAudioDevices,
} from "../audio.ts";
import { setResolvedAsrcFromStart } from "../auto-audio.ts";
import {
	defaultBindMapSpawnDeps,
	resolveBindMapArgs,
} from "../bind-map-spawn.ts";
import { getLastCapabilities } from "../capabilities.ts";
import { noteSecondCameraLeftOut } from "../capture-resilience.ts";
import { SRTLA_LISTEN_PORT } from "../constants.ts";
import {
	embeddedAudioActive,
	isEmbeddedAudioPipeline,
} from "../embedded-audio.ts";
import { clearStreamProcessExit } from "../health.ts";
import { createLaunchTransaction } from "../launch-transaction.ts";
import {
	retireLinkTelemetry,
	srtlaStatsFile,
	startLinkTelemetry,
} from "../link-telemetry.ts";
import type { Pipeline } from "../pipelines.ts";
import { replayPreviewEncodeMode } from "../preview-encode-replay.ts";
import { getLastPublishedBond, runWithCurrentBond } from "../srtla.ts";
import { resolvePinnedLaunchAudio, type StartAudio } from "../start-audio.ts";
import {
	StreamStartFailure,
	typedStartFailure,
} from "../start-failure-taxonomy.ts";
import {
	assertStreamDispatch,
	beginSenderLaunch,
	currentBondRetirement,
	currentManagedLaunch,
	currentProfileRestart,
	noteConfirmedLaunchSource,
	recordAcceptedStreamProfile,
} from "../stream-launch-ownership.ts";
import { streamProfileOf } from "../stream-profile.ts";
import { getStreamingBackend } from "../streaming-engine.ts";
import { srtlaSendExec } from "./exec-paths.ts";
import {
	camerasMoved,
	resolveLaunchComposition,
	resolveLaunchConfig,
	resolveLaunchSource,
	withLateIdentities,
} from "./launch-config.ts";
import { resolveProcessError } from "./process-error-patterns.ts";
import { spawnStreamingLoop, stopProcessAndWait } from "./process-runner.ts";
import { prepareSrtlaIpAddresses } from "./srtla-ip-preparation.ts";

interface StartStreamBackend {
	start: ReturnType<typeof getStreamingBackend>["start"];
}

export interface StartStreamDeps {
	readonly getStreamingBackend: () => StartStreamBackend;
	readonly spawnStreamingLoop: typeof spawnStreamingLoop;
	readonly startLinkTelemetry: typeof startLinkTelemetry;
	readonly stopLinkTelemetry: () => void | Promise<void>;
	readonly stopProcessAndWait: typeof stopProcessAndWait;
}

const defaultStartStreamDeps: StartStreamDeps = {
	getStreamingBackend,
	spawnStreamingLoop,
	startLinkTelemetry,
	stopLinkTelemetry: retireLinkTelemetry,
	stopProcessAndWait,
};

let startStreamDeps = defaultStartStreamDeps;

export function setStartStreamDepsForTest(
	overrides: Partial<StartStreamDeps> | null,
): void {
	startStreamDeps =
		overrides === null
			? defaultStartStreamDeps
			: { ...defaultStartStreamDeps, ...overrides };
}

export interface AudioProbeDeps {
	probe?: (asrc: string) => Promise<string>;
	networkEmbeddedAudio?: boolean;
}

export const AUDIO_SOURCE_PROBE_FAILED = "audio_source_probe_failed";
export const IP_LIST_READ_FAILED = "ip_list_read_failed";
export const PREVIEW_ENCODE_REPLAY_FAILED = "preview_encode_replay_failed";

export type StartStreamResult =
	| { success: true }
	| {
			success: false;
			error: string;
			reason: string;
			/**
			 * `connect` is reachable from the preview-encode fence alone: it is the
			 * only gate here that actually dials the engine, and it does so before
			 * any start is accepted — which is precisely the phase's meaning, and
			 * what makes a mid-restart engine a retriable boot race rather than a
			 * hard refusal.
			 */
			phase: "params" | "connect" | "spawn-sender";
			/**
			 * Set when this site already knows the taxonomy class. The launch
			 * wrappers use it verbatim instead of re-deriving a class from the
			 * opaque `error` string.
			 */
			failureClass?: StartFailureClass;
	  };

export async function maybeProbeAudioSource(
	pipeline: Pipeline,
	config: RuntimeConfig,
	deps: AudioProbeDeps = {},
	evidence?: AudioIdentityEvidence,
): Promise<boolean> {
	if (!pipeline.supportsAudio || !config.asrc) return true;
	// A pipeline pseudo-source is not a device — never probe (nor probe-fail) it.
	if (isPseudoAudioSource(config.asrc)) return true;
	const networkEmbeddedAudio =
		deps.networkEmbeddedAudio ?? getLastCapabilities()?.network_embedded_audio;
	if (embeddedAudioActive(pipeline.audio_kind, networkEmbeddedAudio)) {
		return true;
	}
	try {
		if (deps.probe !== undefined) await deps.probe(config.asrc);
		else if (evidence === undefined) await asrcProbe(config.asrc);
		else await asrcProbe(config.asrc, evidence);
		return true;
	} catch (_err) {
		// asrcProbe rejects when the operator stops the stream before the audio
		// interface is found; the stream is already stopped, so signal abort.
		return false;
	}
}

/**
 * `configOverride` exists for ONE caller: the engine-death restoration, which
 * must relaunch the configuration the engine was actually RUNNING. `config.json`
 * is not that — a save with no `apply_now` persists a restart-requiring field
 * while the live session keeps encoding the previous one, so restoring from disk
 * would apply an edit the operator deferred to their next start. Absent (every
 * other caller), the live config is read exactly as before.
 *
 * `startAudio` is the audio configuration the Start was pressed with. Nothing here
 * reads the saved one: a save made meanwhile counts for the next Start. It has no
 * default, so no caller can launch without taking one.
 */
export async function startStream(
	pipeline: Pipeline,
	srtlaAddr: string,
	srtlaPort: number,
	streamid: string,
	audioDeps: AudioProbeDeps = {},
	attemptId = "legacy-start",
	configOverride:
		| (Partial<RuntimeConfig> &
				HeldSize &
				Pick<ArmedStreamConfig, "auto_audio">)
		| undefined,
	startAudio: StartAudio,
	snapshot?: RuntimeConfig & HeldSize,
	relaySelectionCurrent?: () => boolean,
): Promise<StartStreamResult> {
	assertStreamDispatch();
	// The preview-encoder fence, and the reason it lives HERE. The engine fixes
	// the preview encoder when it builds the main graph, so the operator's mode
	// has to be in the engine's config BEFORE the `start` below — not racing it.
	// This function is the single point every start origin funnels through (UI,
	// autostart, set-profile, and all three restoration sites), and the engine
	// `start` has exactly one dispatch site, further down this same function. So
	// awaiting the replay here is what makes "no start of any origin outruns the
	// replay" true for ALL of them, instead of four call-site checks that the
	// fifth origin would silently miss.
	//
	// It runs before every other side effect on purpose: a refused mode must cost
	// nothing — no sender spawned and no audio probed.
	const previewEncode = await replayPreviewEncodeMode();
	assertStreamDispatch();
	if (!previewEncode.ok) {
		return {
			success: false,
			error: PREVIEW_ENCODE_REPLAY_FAILED,
			reason: PREVIEW_ENCODE_REPLAY_FAILED,
			phase: "connect",
			failureClass:
				previewEncode.failure === "unreachable"
					? "engine_unavailable"
					: "engine_internal",
		};
	}

	const saved = getConfig();
	if (saved.audio_backend !== startAudio.config.audio_backend) {
		// The Bluetooth microphones may be listed for the backend saved since.
		await refreshBluetoothAudioDevices();
		assertStreamDispatch();
	}
	const config = await resolveLaunchSource<RuntimeConfig & HeldSize>(
		{
			...(snapshot ?? saved),
			...(configOverride && {
				...configOverride,
				composition: configOverride.composition,
			}),
			...startAudio.config,
		},
		attemptId,
	);
	assertStreamDispatch();
	const second = config.composition;
	if (second !== undefined) {
		// A pressed Start was refused at the press. A launch nobody pressed keeps the
		// main camera, as a restoration does, and never another camera beside it.
		config.composition = resolveLaunchComposition(second, config.source);
		if (config.composition === undefined)
			logger.warn(
				"startStream: the second camera is away; starting the main camera alone",
			);
	}
	// When the engine has kept to its list all the time the lookup waits, that counts.
	const camerasFound = !camerasMoved(config);
	const { launchConfig, lookup, resolution } = await resolveLaunchConfig(
		config,
		pipeline.supportsAudio && configOverride === undefined
			? startAudio.cameraAudioDeadline
			: undefined,
		configOverride?.auto_audio,
	);
	assertStreamDispatch();
	const size = launchSize(config);
	const chosen = launchConfig.asrc;
	const wasAuto = config.asrc === AUDIO_SOURCE_AUTO;
	const autoEvidence =
		wasAuto && chosen !== undefined && configOverride === undefined
			? liveAudioIdentityEvidence().get(chosen)
			: undefined;
	const audioEvidence =
		// Auto's later lookup cannot clear uncertainty frozen for a saved mix leg.
		autoEvidence !== undefined &&
		chosen !== undefined &&
		startAudio.audioEvidence.get(chosen)?.kind !== "unavailable"
			? new Map(startAudio.audioEvidence).set(chosen, autoEvidence)
			: startAudio.audioEvidence;
	const audioOff = config.asrc === NO_AUDIO_ID;

	// A fresh stream start clears any prior unexpected-exit health flag so the
	// health rollup tracks this new session (ADR-0005 observe-and-notify). The
	// raw-bridge caches are dropped for the same reason: they describe the
	// PREVIOUS session, and the bridge holds its connection across a stop/start,
	// so nothing else would retire them. A new session must read as a genuine
	// cold start until its own first heartbeat lands.
	clearStreamProcessExit();
	resetActiveEncodeLiveness();
	resetActivePassthrough();

	const audioReady = await maybeProbeAudioSource(
		pipeline,
		launchConfig,
		audioDeps,
		chosen === undefined ? undefined : audioEvidence.get(chosen),
	);
	assertStreamDispatch();
	if (!audioReady) {
		logger.warn("startStream: audio source probe failed; aborting start", {
			asrc: launchConfig.asrc,
		});
		return {
			success: false,
			error: AUDIO_SOURCE_PROBE_FAILED,
			reason: AUDIO_SOURCE_PROBE_FAILED,
			phase: "params",
			failureClass: "audio_source_unavailable",
		};
	}
	const statsFile = srtlaStatsFile();
	// ADR-001 control socket: telemetry rides the JSON-RPC subscription when the
	// sender advertises it, with --stats-file as the airtight fallback poll.
	const controlSocket = controlSocketPath(SRTLA_LISTEN_PORT);
	const managed = currentManagedLaunch();
	let admittedBond = getLastPublishedBond();
	const bindDeps = defaultBindMapSpawnDeps(() => admittedBond);
	// Only a managed launch needs the answer this early. For any other one the
	// wait would leave time for a network change to refuse the bond it holds.
	const probe = managed && (await bindDeps.probe(srtlaSendExec));
	if (managed) assertStreamDispatch();
	// Only a sender that had pairs gets a managed launch, so this one lost them.
	if (probe?.bindMap && !probe.receiverPair) {
		const { withdrawPair } = await import("../../remote-control/channel.ts");
		assertStreamDispatch();
		withdrawPair();
	}
	if (
		managed?.bond &&
		(!probe?.bindMap || !probe.receiverPair || !admittedBond?.publication.ok)
	) {
		logger.info("Managed SRTLA: rebuilding IPv4 sources", {
			reason: !probe?.bindMap
				? probe?.reason
				: !probe.receiverPair
					? "sender_pair_unavailable"
					: "bind_map_unavailable",
		});
		// Keep the confirmed IPv4 destination. The mixed IP file must never reach a legacy sender.
		delete managed.bond;
		const publication = await prepareSrtlaIpAddresses(srtlaAddr);
		assertStreamDispatch();
		admittedBond = getLastPublishedBond();
		if (!admittedBond || admittedBond.publication !== publication)
			throw new StreamStartFailure(
				typedStartFailure(
					attemptId,
					"params",
					"start_invalid",
					"relay_family_unavailable",
				),
			);
	}
	let ipsContent: string;
	try {
		ipsContent = await Bun.file(setup.ips_file ?? "").text();
	} catch (error) {
		assertStreamDispatch();
		logger.warn("startStream: IP list read failed; aborting start", { error });
		return {
			success: false,
			error: IP_LIST_READ_FAILED,
			reason: IP_LIST_READ_FAILED,
			phase: "params",
		};
	}
	assertStreamDispatch();
	// ADR-003 §7: the capability probe runs BEFORE the argument vector is built,
	// so a new CeraUI against an OLD sender emits the byte-identical legacy vector.
	const pair = managed?.bond;
	const bindMapArgs = await resolveBindMapArgs(
		srtlaSendExec,
		probe ? { ...bindDeps, probe: async () => probe } : bindDeps,
	);
	assertStreamDispatch();
	if (
		pair &&
		(!managed.endpoint.hostIpv6 ||
			!probe?.bindMap ||
			!probe.receiverPair ||
			!bindMapArgs.length)
	)
		throw new StreamStartFailure(
			typedStartFailure(
				attemptId,
				"params",
				"start_invalid",
				"relay_family_unavailable",
			),
		);
	const assertRelaySelection = () => {
		if (
			relaySelectionCurrent?.() === false ||
			(managed &&
				(!managed.current() ||
					managed.endpoint.host !== srtlaAddr ||
					managed.endpoint.srtlaPort !== srtlaPort ||
					managed.streamid !== streamid))
		)
			throw new StreamStartFailure(
				typedStartFailure(attemptId, "params", "start_invalid"),
			);
	};
	assertRelaySelection();
	const transaction = createLaunchTransaction(attemptId, {
		warn: (message, meta) => logger.warn(message, meta),
	});
	const retireBond = currentBondRetirement();
	if (retireBond) transaction.register(retireBond, "telemetry");
	try {
		const sender = runWithCurrentBond(admittedBond, () => {
			const args = [
				...buildSrtlaSendArgs({
					listenPort: SRTLA_LISTEN_PORT,
					srtlaHost: srtlaAddr,
					...(pair &&
						managed.endpoint.hostIpv6 && {
							srtlaHostIpv6: managed.endpoint.hostIpv6,
						}),
					srtlaPort,
					ipsFile: setup.ips_file,
					statsFile,
					controlSocket,
					execPath: setup.srtla_path,
				}),
				...bindMapArgs,
			];
			const launch = beginSenderLaunch();
			const child = startStreamDeps.spawnStreamingLoop(
				{ command: srtlaSendExec, role: "srtla_send" },
				args,
				(err) => {
					const resolved = resolveProcessError("srtla", err);
					if (resolved) {
						notificationBroadcast(
							"srtla",
							"error",
							resolved.message,
							5,
							true,
							false,
						);
					}
				},
			);
			const retire = startStreamDeps.stopProcessAndWait;
			transaction.register(() => retire(child), "sender");
			launch?.observe(child.proc);
			assertStreamDispatch();
			return child;
		});

		// Begin ingesting srtla_send's per-uplink telemetry. Seed the conn_id->iface
		// registry from the exact file srtla_send reads at spawn so tlm_id (file
		// order) maps back to interface names.
		pair?.spawned();
		const stopTelemetry = startStreamDeps.stopLinkTelemetry;
		transaction.register(stopTelemetry, "telemetry");
		startStreamDeps.startLinkTelemetry(statsFile, ipsContent.split("\n"), {
			controlSocket,
			senderPid: sender.proc.pid,
			senderExecutable: srtlaSendExec,
			...(pair && { receiverBond: pair }),
		});

		// Live bitrate is read for ordinary dispatch; restoration uses the marker.
		const dispatched =
			configOverride === undefined
				? { ...launchConfig, max_br: getConfig().max_br }
				: launchConfig;
		const profileRestart = currentProfileRestart();
		let dispatchedProfile = streamProfileOf(dispatched);
		assertStreamDispatch();
		await startStreamDeps.getStreamingBackend().start(
			dispatched,
			{
				pipeline: pipeline.source,
				host: "127.0.0.1",
				port: SRTLA_LISTEN_PORT,
				streamid,
				// Auto's launch copy can read "No audio" without the operator picking it.
				audioOff,
				pinVideoInput: snapshot !== undefined || configOverride !== undefined,
				size,
				...(relaySelectionCurrent !== undefined && { assertRelaySelection }),
				assertCamerasStay: () => {
					// A camera that a stream or a preview had open can get its new number
					// after the lookup. The start retry looks again.
					if (camerasFound && camerasMoved(dispatched))
						throw new StreamStartFailure({
							...typedStartFailure(
								attemptId,
								"start-rpc",
								"capture_source_unavailable",
							),
							captureCause: "source-changed",
							retriable: true,
						});
				},
				...(profileRestart !== undefined && {
					latencyAtDispatch: () => {
						dispatchedProfile =
							profileRestart.firstWritten ?? streamProfileOf(getConfig());
						return dispatchedProfile.latencyMs;
					},
					onStartWritten: () => {
						profileRestart.firstWritten ??= dispatchedProfile;
					},
				}),
				audioAtDispatch: () => {
					const audio = startAudio.config;
					const asrc = wasAuto
						? chosen &&
							(audioEvidence.has(chosen)
								? chosen
								: (audioIdentitySuccessor(chosen) ?? chosen))
						: audio.asrc;
					const resolved = resolvePinnedLaunchAudio(
						{ ...launchConfig, ...audio, asrc },
						audioEvidence,
						{
							audioOff,
							embedded: isEmbeddedAudioPipeline(
								launchConfig.pipeline ?? pipeline.source,
							),
						},
					);
					if (!resolved.ok || lookup?.stillMatches?.(resolved.asrc) === false)
						throw new StreamStartFailure(
							typedStartFailure(
								attemptId,
								"params",
								"audio_source_unavailable",
								AUDIO_SOURCE_PROBE_FAILED,
							),
						);
					// Auto can add a primary outside the saved mix. Report it only
					// if it survived projection, using its final dispatch address.
					const mix = getLastCapabilities()?.audio_mix && resolved.audio_inputs;
					const auto =
						audioOff ||
						(mix?.length && !mix.some(({ id }) => id === resolved.asrc))
							? undefined
							: resolution;
					// Remember an absent primary even for a mix: re-running Auto
					// on restore would add a newly listed microphone to its legs.
					const cameraAudio =
						resolution?.reason === "usb-same-device" ||
						resolution?.reason === "no-same-device-audio" ||
						resolution?.reason === "ambiguous-same-device-audio"
							? { reason: resolution.reason, candidates: resolution.candidates }
							: undefined;
					const absentPrimary = cameraAudio && resolved.asrc === undefined;
					pinLaunchedAudio({
						...withLateIdentities(dispatched),
						...size,
						...(profileRestart !== undefined && {
							srt_latency: dispatchedProfile.latencyMs,
						}),
						...audio,
						auto_audio: cameraAudio,
						asrc:
							wasAuto && !absentPrimary && autoEvidence === undefined
								? audio.asrc
								: resolved.asrc,
						audio_inputs: resolved.audio_inputs,
						audio_physical_ids: resolved.audio_physical_ids,
						audio_unverified_ids: resolved.audio_unverified_ids,
					});
					setResolvedAsrcFromStart(
						auto ? (resolved.asrc ?? auto.asrcKey) : null,
						auto?.reason ?? null,
						auto?.candidates,
					);
					return { asrc: resolved.asrc, audio_inputs: resolved.audio_inputs };
				},
			},
			transaction,
		);
		noteConfirmedLaunchSource(dispatched);
		if (second !== undefined && config.composition === undefined)
			noteSecondCameraLeftOut(second, config.source);
		recordAcceptedStreamProfile(dispatchedProfile);
	} catch (error) {
		await transaction.rollback();
		throw error;
	}

	return { success: true };
}
