/**
 * Streaming Procedures
 * Wraps existing streaming logic from modules/streaming/
 */

import {
	CerastreamRpcError,
	PICTURE_SHAPE_FEATURE,
	SOURCE_ORIENTATION_FEATURE,
	type SourceOrientation,
	type StartParams,
} from "@ceraui/cerastream";
import {
	effectivePictureShape,
	effectiveSourceOrientation,
	orientationDeliverable,
	unsupportedPipelineOverrides,
} from "@ceraui/rpc";
import type { CaptureStreamSource } from "@ceraui/rpc/schemas";
import {
	AUDIO_CODEC_UNSUPPORTED_TRANSPORT,
	AUDIO_SOURCE_AUTO,
	audioCodecAllowedForTransport,
	audioCodecsMessageSchema,
	bitrateInputSchema,
	bitrateOutputSchema,
	configMessageSchema,
	GATEWAY_INACTIVE_ERROR,
	getEngineOutputSchema,
	getMockHardwareOutputSchema,
	type InputMode,
	listDevicesOutputSchema,
	pipelinesMessageSchema,
	RELOAD_AUDIO_DELAY_ERRORS,
	reloadAudioDelayInputSchema,
	reloadAudioDelayOutputSchema,
	SRTLA_MIN_LATENCY_MS,
	type StartFailurePhase,
	type StartResult,
	type StreamingConfigInput,
	type StreamingSetConfigInput,
	type StreamingSetConfigOutput,
	type StreamSource,
	SWITCH_AUDIO_ERRORS,
	SWITCH_INPUT_ERRORS,
	type SwitchInputOutput,
	setMockDeviceAttachedInputSchema,
	setMockDeviceAttachedOutputSchema,
	setMockHardwareInputSchema,
	setMockHardwareOutputSchema,
	setSourceVisibilityInputSchema,
	setSourceVisibilityOutputSchema,
	streamHealthOutputSchema,
	streamingConfigInputSchema,
	streamingSetConfigInputSchema,
	streamingSetConfigOutputSchema,
	streamingStartOutputSchemaExtended,
	streamingStopOutputSchema,
	switchAudioInputSchema,
	switchAudioOutputSchema,
	switchInputInputSchema,
	switchInputOutputSchema,
	toEngineResolution,
} from "@ceraui/rpc/schemas";
import { os } from "@orpc/server";
import type { RuntimeConfig } from "../../helpers/config-schemas.ts";
import { logger } from "../../helpers/logger.ts";
import {
	getMockState,
	setMockEncoderConfig,
	setStreamingState,
	shouldUseMocks,
} from "../../mocks/mock-service.ts";
import {
	clearMockStreamError,
	getInjectedMockStreamError,
	isMockGatewayActive,
	setMockDeviceAttached,
	startMockStreaming,
	switchMockAudio,
} from "../../mocks/providers/streaming.ts";
import { getConfig, saveConfig } from "../../modules/config.ts";
import { recordReceiverSelection } from "../../modules/remote/remote-relays.ts";
import { reportActiveProfile } from "../../modules/remote-control/active-profile-reporter.ts";
import {
	followLiveVideo,
	launchedStreamToken,
	pinLaunchedAudio,
	pinnedLaunchedAudio,
	runningSize,
} from "../../modules/streaming/armed-stream-marker.ts";
import {
	getAudioDevices,
	refreshBluetoothAudioDevices,
} from "../../modules/streaming/audio.ts";
import {
	AUDIO_BACKEND_UNSUPPORTED_ERROR,
	isAudioBackendSupported,
} from "../../modules/streaming/audio-backend.ts";
import {
	canPickAudioInput,
	launchAudioPlan,
	launchPickerInputs,
	pickedAudioInputs,
	pickerAudioInputs,
	storedAudioInputs,
	validateAudioInputs,
} from "../../modules/streaming/audio-inputs.ts";
import { syncAudioMeterPreference } from "../../modules/streaming/audio-meter-bridge.ts";
import {
	getAudioMixActive,
	getAudioOffActive,
} from "../../modules/streaming/audio-mix-status.ts";
import {
	getResolvedAsrc,
	refreshResolvedAsrcPreview,
	resolveAutoAsrcFromLiveState,
	setPendingAudioFollowAsrc,
} from "../../modules/streaming/auto-audio.ts";
import { isBluetoothAudioSourceId } from "../../modules/streaming/bluetooth-audio.ts";
import { isSameCamera } from "../../modules/streaming/camera-identity.ts";
import { getLastCapabilities } from "../../modules/streaming/capabilities.ts";
import { mapCerastreamError } from "../../modules/streaming/cerastream-error-mapping.ts";
import { hasStartRpcCode } from "../../modules/streaming/cerastream-start-attempt.ts";
import {
	COMPOSITION_RUNNING_UNKNOWN_ERROR,
	COMPOSITION_SAME_CAMERA_ERROR,
	compositionResidueShouldClear,
	isCompositionSupported,
	resolveCompositionWrite,
} from "../../modules/streaming/composition.ts";
import {
	type CompositionGrant,
	compositionRevision,
	compositionWriteGrant,
	noteCompositionWrite,
	STALE_COMPOSITION,
} from "../../modules/streaming/composition-revision.ts";
import {
	getApplyNowGate,
	supportsCaptureSelectionClear,
} from "../../modules/streaming/config-change-bridge.ts";
import {
	changesRunningStream,
	STAGED_INPUT_FIELDS,
	stageApplyNowFields,
	writesStagedFields,
} from "../../modules/streaming/config-change-candidate.ts";
import { changeConfigDelta } from "../../modules/streaming/config-change-persistence.ts";
import {
	finishLiveConfigChange,
	noteIdleConfigSave,
} from "../../modules/streaming/config-change-receipt.ts";
import {
	captureWritePending,
	duringInputSwitch,
	getStagedConfigChange,
	type InflightConfigMarker,
	stageConfigChange,
} from "../../modules/streaming/config-change-staging.ts";
import { validatePersistedPipeline } from "../../modules/streaming/config-migration.ts";
import {
	DEVICE_MODE_UNSUPPORTED_ERROR,
	verifySaveDeviceMode,
} from "../../modules/streaming/device-mode-guard.ts";
import { deviceRegistry } from "../../modules/streaming/devices.ts";
import {
	clampBitrate,
	noteBitratePreferenceWrite,
} from "../../modules/streaming/encoder.ts";
import { isGatewayActive } from "../../modules/streaming/gateway-availability.ts";
import { getStreamHealth } from "../../modules/streaming/health.ts";
import {
	judgeSwitch,
	type LayoutSwitch,
} from "../../modules/streaming/layout-swap.ts";
import { liveProgramChange } from "../../modules/streaming/live-program-output.ts";
import {
	choiceAfterSwitch,
	fitDeviceModeToPick,
	fitDeviceModeToSwitch,
} from "../../modules/streaming/persisted-mode-clamp.ts";
import { AUDIO_CODECS } from "../../modules/streaming/pipeline-sources.ts";
import {
	getEffectiveHardware,
	getMockHardware,
	getPipelineList,
	getPipelinesMessage,
	initPipelines,
	PipelineOverrideError,
	searchPipelines,
	setMockHardware,
	VALID_HARDWARE_TYPES,
	validatePipelineOverrides,
} from "../../modules/streaming/pipelines.ts";
import { switchSessionInput } from "../../modules/streaming/session-switch.ts";
import {
	broadcastSources,
	configuredSelectionAnchor,
	findSavedSource,
	getSourceSelectionTokens,
	getSourcesMessage,
	identifyPick,
	identifySecondCamera,
	isPickElsewhere,
	layoutWithMain,
	locateSecondCamera,
	noteCameraInUse,
	noteSourceSelectionWrite,
	publishSourcesIfChanged,
	type ResolveSourceRoutingResult,
	resolveSelectionAnchor,
	resolveSourceIdentity,
	resolveSourceRouting,
	SOURCE_TAKEN_OVER_ERROR,
	tryRefreshEngineDeviceCache,
} from "../../modules/streaming/sources.ts";
import {
	acceptStartAudio,
	noteAudioSaved,
	noteMixRoutingSaved,
} from "../../modules/streaming/start-audio.ts";
import {
	classifyStartFailure,
	StreamStartFailure,
	typedStartFailure,
} from "../../modules/streaming/start-failure-taxonomy.ts";
import { unconfirmedRetirement } from "../../modules/streaming/stop-retirement-state.ts";
import {
	assertStreamDispatch,
	currentStreamLaunchOwner,
	noteConfirmedLaunchSource,
} from "../../modules/streaming/stream-launch-ownership.ts";
import {
	captureLiveWriteFence,
	startStreamSession,
	stopStreamSessionForCaller,
} from "../../modules/streaming/stream-session-orchestrator.ts";
import {
	getIsStreaming,
	type StartVideo,
} from "../../modules/streaming/streaming.ts";
import {
	getConfiguredEngine,
	getStreamingBackend,
} from "../../modules/streaming/streaming-engine.ts";
import {
	confirmChosenCameras,
	resolveLaunchComposition,
	withLateIdentities,
} from "../../modules/streaming/streamloop/launch-config.ts";
import { AUDIO_SOURCE_PROBE_FAILED } from "../../modules/streaming/streamloop/start-stream.ts";
import { start as startStream } from "../../modules/streaming/streamloop.ts";
import {
	INVALID_ADDRESS,
	manualAddress,
} from "../../modules/streaming/transport/manual-address.ts";
import { broadcastMsg } from "../../modules/ui/websocket-server.ts";
import { broadcastConfig } from "../config-broadcast.ts";
import { authMiddleware } from "../middleware/auth.middleware.ts";
import {
	uiBuildMiddleware,
	uiBuildStartMiddleware,
} from "../middleware/ui-build.middleware.ts";
import type { RPCContext } from "../types.ts";

export { setAudioMixProcedure } from "./audio-mix.procedure.ts";

interface StreamingProcedureDeps {
	readonly getSourcesMessage: typeof getSourcesMessage;
	readonly refreshDevices: typeof tryRefreshEngineDeviceCache;
	readonly startSession: typeof startStreamSession;
	readonly startStream: typeof startStream;
	readonly validatePersistedPipeline: typeof validatePersistedPipeline;
}

const defaultStreamingProcedureDeps: StreamingProcedureDeps = {
	getSourcesMessage,
	refreshDevices: tryRefreshEngineDeviceCache,
	startSession: startStreamSession,
	startStream,
	validatePersistedPipeline,
};

let streamingProcedureDeps = defaultStreamingProcedureDeps;

export function setStreamingProcedureDepsForTest(
	overrides: Partial<StreamingProcedureDeps> | null,
): void {
	streamingProcedureDeps =
		overrides === null
			? defaultStreamingProcedureDeps
			: { ...defaultStreamingProcedureDeps, ...overrides };
}

// Base procedure with context
const baseProcedure = os.$context<RPCContext>();

// Authenticated procedure
const authedProcedure = baseProcedure.use(authMiddleware);

// Start and the Live source, format and audio writes refuse an out-of-date page.
const liveWriteProcedure = authedProcedure.use(uiBuildMiddleware);

// A second streaming.start arriving while the first is still launching is
// rejected with this stable code (not treated as a hard failure). The launch
// spawns srtla_send AND issues the engine IPC start, so running it twice would
// double-spawn the sender and double-start the engine.
const START_IN_PROGRESS = "START_IN_PROGRESS";

function routingUnset(config: ReturnType<typeof getConfig>): boolean {
	return (
		config.source === undefined &&
		config.source_stable_id === undefined &&
		config.pipeline === undefined &&
		config.selected_video_input === undefined
	);
}

function soleCapture() {
	const cameras = streamingProcedureDeps
		.getSourcesMessage()
		.sources.filter(
			(source): source is CaptureStreamSource =>
				source.origin === "capture" &&
				source.lost !== true &&
				source.available !== false,
		);
	return cameras.length === 1 ? cameras[0] : undefined;
}

function throwStartFailure(
	phase: StartFailurePhase,
	error: unknown,
	attemptId: string,
): never {
	throw new StreamStartFailure(
		classifyStartFailure(phase, error, attemptId, {
			warn: (message, meta) => logger.warn(message, meta),
		}),
	);
}

function startResponse(
	result: StartResult,
	applied: StreamingConfigInput | undefined,
	legacyError: string | undefined,
) {
	switch (result.result) {
		case "started":
			return {
				success: true,
				is_streaming: getIsStreaming(),
				...(applied !== undefined ? { applied } : {}),
			};
		case "busy":
			return {
				...result,
				success: false,
				is_streaming: getIsStreaming(),
				error: result.reason ?? START_IN_PROGRESS,
			};
		case "cancelled":
			return {
				...result,
				success: false,
				is_streaming: getIsStreaming(),
				error: "START_CANCELLED",
			};
		case "failed":
			return {
				result: "failed" as const,
				attemptId: result.attemptId,
				failure: result.failure,
				success: false,
				is_streaming: getIsStreaming(),
				error:
					// Admission can veto a retry before its launch callback runs.
					// Never return the previous launch's error for that refusal.
					(result.failure.class === "recovery_pending" ||
					result.failure.class === "mutation_blocked"
						? undefined
						: legacyError) ??
					(typeof result.failure.code === "string"
						? result.failure.code
						: result.failure.class),
			};
	}
}

/**
 * Start streaming procedure
 */
export const streamingStartProcedure = authedProcedure
	.use(uiBuildStartMiddleware)
	.input(streamingConfigInputSchema)
	.output(streamingStartOutputSchemaExtended)
	.handler(async ({ input, context }) => {
		let appliedResponse: StreamingConfigInput | undefined;
		let legacyError: string | undefined;
		const startAudio = acceptStartAudio(input);
		const starting = streamingProcedureDeps.startSession({
			origin:
				context.ws.remoteAddress === "control-channel"
					? "remote-control"
					: "ui",
			requested: input,
			launch: async ({ attemptId, generation }) => {
				const applied: StreamingConfigInput = {
					...input,
					...(input.max_br !== undefined
						? { max_br: clampBitrate(input.max_br) }
						: {}),
					...(input.srt_latency !== undefined
						? { srt_latency: Math.max(input.srt_latency, SRTLA_MIN_LATENCY_MS) }
						: {}),
				};

				for (const field of STAGED_INPUT_FIELDS) delete applied[field];
				delete applied.video_passthrough;
				// Before the wait, so a setting saved meanwhile is for the next Start.
				const pressed = structuredClone(getConfig());
				const selection = getSourceSelectionTokens().selection;
				await confirmChosenCameras(
					pressed,
					streamingProcedureDeps.getSourcesMessage().sources,
				);
				const saved = withLateIdentities(pressed);
				const bootstrap = routingUnset(saved) ? soleCapture() : undefined;
				const effectiveSource = saved.source ?? bootstrap?.id;
				let routing: StartVideo["routing"];
				if (effectiveSource !== undefined) {
					const sources = streamingProcedureDeps.getSourcesMessage().sources;
					const routed =
						saved.source_stable_id === undefined &&
						isPickElsewhere(saved.source)
							? { ok: false as const, error: SOURCE_TAKEN_OVER_ERROR }
							: resolveSourceRouting(
									effectiveSource,
									sources,
									getConfig().last_seen_devices,
									saved.source_stable_id ?? bootstrap?.stableId,
								);
					if (!routed.ok) {
						legacyError = routed.error;
						throwStartFailure("params", new Error(routed.error), attemptId);
					}
					const source = routed.selected_video_input ?? effectiveSource;
					routing = {
						source,
						pipeline: routed.pipeline,
						selected_video_input: routed.selected_video_input,
						// The engine may not have answered above, and CeraUI's own scan has no
						// identity. With the saved one the launch asks which camera it is.
						source_stable_id:
							resolveSelectionAnchor(source, sources) ?? saved.source_stable_id,
					};
				}

				if (
					saved.composition !== undefined &&
					isCompositionSupported(getLastCapabilities())
				) {
					saved.composition = resolveLaunchComposition(
						saved.composition,
						saved.source,
					);
					// As the engine refuses a second camera that is not there, or is the main one.
					if (
						saved.composition === undefined ||
						saved.composition.secondary_input_id === bootstrap?.id
					)
						throw new StreamStartFailure({
							...typedStartFailure(
								attemptId,
								"params",
								"capture_source_unavailable",
							),
							captureCause: "secondary-unavailable",
						});
				}

				const bootstrapRouting = routing;
				const commitBootstrap =
					bootstrap === undefined || bootstrapRouting === undefined
						? undefined
						: async () => {
								const mock = shouldUseMocks();
								const authoritative = mock
									? undefined
									: await streamingProcedureDeps.refreshDevices(
											undefined,
											currentStreamLaunchOwner(),
										);
								assertStreamDispatch();
								const camera =
									mock || authoritative?.() ? soleCapture() : undefined;
								const current = getConfig();
								if (
									!routingUnset(current) ||
									getSourceSelectionTokens().selection !== selection ||
									camera?.id !== bootstrap.id ||
									camera.stableId !== bootstrap.stableId ||
									camera.pipelineId !== bootstrap.pipelineId ||
									camera.devicePath !== bootstrap.devicePath ||
									!noteSourceSelectionWrite(camera.id, {
										stableId: camera.stableId ?? null,
									})
								)
									throw new Error(
										"Start camera selection changed; retry with current settings",
									);
								Object.assign(current, bootstrapRouting);
							};
				const video: StartVideo = {
					saved,
					...(routing === undefined ? {} : { routing }),
					...(commitBootstrap === undefined ? {} : { commitBootstrap }),
				};

				// Block start when the effective pipeline is not in the offered set — a
				// persisted pipeline the current hardware no longer offers. No silent
				// reset; the client surfaces the structured code so the operator re-picks.
				const effectivePipeline = routing?.pipeline ?? saved.pipeline;
				const appliedRoute = {
					source: routing?.source ?? saved.source,
					pipeline: effectivePipeline,
					selected_video_input:
						routing === undefined
							? saved.selected_video_input
							: routing.selected_video_input,
				};
				if (effectivePipeline !== undefined) {
					const check = streamingProcedureDeps.validatePersistedPipeline(
						effectivePipeline,
						Object.keys(getPipelineList()),
					);
					if (!check.valid) {
						legacyError = check.error;
						throwStartFailure("params", new Error(check.error), attemptId);
					}

					// Network-ingest pipelines (rtmp/srt) can only encode once their
					// local ingest gateway is up. The entry stays visible in the
					// registry (disabled-with-reason); block the start with a structured
					// code when the gateway is inactive. Mock honors a test-set flag;
					// real devices consult the gateway probe (Todo 16 seam).
					const requiresGateway =
						searchPipelines(effectivePipeline)?.requires_gateway;
					if (requiresGateway !== undefined) {
						const gatewayUp = shouldUseMocks()
							? isMockGatewayActive(requiresGateway)
							: isGatewayActive(requiresGateway);
						if (!gatewayUp) {
							legacyError = GATEWAY_INACTIVE_ERROR;
							throwStartFailure(
								"params",
								new Error(GATEWAY_INACTIVE_ERROR),
								attemptId,
							);
						}
					}
				}

				// Transport × audio-codec coherence gate (C5). Every relay transport is
				// an MPEG-TS carrier, so only AAC-in-TS is proven end-to-end; refuse an
				// effective codec the effective transport can't carry at START — config
				// SAVES stay permitted (mirrors the pipeline_not_in_offered_set gate).
				const effectiveAcodec = startAudio.config.acodec;
				if (effectiveAcodec !== undefined) {
					const effectiveTransport =
						applied.relay_protocol ?? saved.relay_protocol ?? "srtla";
					if (
						!audioCodecAllowedForTransport(effectiveAcodec, effectiveTransport)
					) {
						legacyError = AUDIO_CODEC_UNSUPPORTED_TRANSPORT;
						throwStartFailure(
							"params",
							new Error(AUDIO_CODEC_UNSUPPORTED_TRANSPORT),
							attemptId,
						);
					}
				}

				if (shouldUseMocks()) {
					// A test-injected Tier-2 error stands in for the engine refusing the
					// start on device: consume it once and surface the structured reason,
					// the same shape the real catch below returns.
					const injected = getInjectedMockStreamError();
					if (injected) {
						clearMockStreamError();
						legacyError = mapCerastreamError(injected);
						// This fake refusal precedes setStreamingState: no Start effect left.
						throw new StreamStartFailure(
							classifyStartFailure("start-rpc", injected, attemptId, {
								warn: (message, meta) => logger.warn(message, meta),
							}),
							"idle",
						);
					}
					// Dev has no srtla_send/cerastream binaries: the real start() flips
					// is_streaming on then immediately errors and flips it off. Simulate
					// a sustained stream so getIsStreaming() drives the UI as on device.
					const config = {
						...saved,
						...applied,
						...routing,
						...startAudio.config,
						composition: saved.composition,
						video_codec: saved.video_codec,
					};
					if (commitBootstrap !== undefined) {
						await commitBootstrap();
						saveConfig();
						broadcastConfig(getConfig());
					}
					setMockEncoderConfig(config);
					const audio = launchAudioPlan(config, {
						attemptId,
						devices: getAudioDevices(),
					});
					// What the engine adapter hands over at a real start, after
					// `validateConfig` drops a composition the engine does not advertise.
					const composition =
						config.composition != null &&
						isCompositionSupported(getLastCapabilities())
							? config.composition
							: undefined;
					// The shape every Start names to an engine that takes one.
					const pictureShape =
						getLastCapabilities()?.features?.includes(PICTURE_SHAPE_FEATURE) ===
						true
							? effectivePictureShape(config.picture_shape, {
									takesShape: true,
									twoCameras: composition !== undefined,
								})
							: undefined;
					// What the engine adapter would send for the camera, through the same
					// rule, so the mock opens the mode the device would.
					const orientation = effectiveSourceOrientation(
						config.source_orientation,
						{
							takesOrientation:
								getLastCapabilities()?.features?.includes(
									SOURCE_ORIENTATION_FEATURE,
								) === true,
							source: streamingProcedureDeps
								.getSourcesMessage()
								.sources.find(
									(entry) => entry.id === config.selected_video_input,
								),
							inputMode: config.input_mode,
						},
					);
					const params: StartParams = {
						pipeline: config.pipeline ?? "test",
						srt: {
							host: "127.0.0.1",
							port: 9000,
							latency_ms: config.srt_latency ?? 2000,
						},
						bitrate: {
							min_bitrate: 500,
							max_bitrate: config.max_br ?? 5000,
							balancer: config.balancer ?? "adaptive",
						},
						...(audio === undefined ? {} : { audio }),
						...(composition === undefined ? {} : { composition }),
						...(pictureShape === undefined
							? {}
							: { picture_shape: pictureShape }),
						// The camera, where the mock engine reads its picture.
						...(orientation === undefined && pictureShape !== "match-feed"
							? {}
							: {
									...(config.selected_video_input === undefined
										? {}
										: { input_id: config.selected_video_input }),
									...(config.input_mode === undefined
										? {}
										: { input_mode: config.input_mode }),
									...(config.resolution === undefined
										? {}
										: { resolution: toEngineResolution(config.resolution) }),
									...(config.framerate === undefined
										? {}
										: { framerate: config.framerate }),
									...(orientation === undefined
										? {}
										: { source_orientation: orientation }),
								}),
					};
					assertStreamDispatch();
					try {
						startMockStreaming(params, config);
					} catch (error) {
						// The mock engine refuses before it starts anything.
						if (!hasStartRpcCode(error, "cerastream.audio.device_not_found"))
							throw new StreamStartFailure(
								classifyStartFailure("start-rpc", error, attemptId),
								"idle",
							);
						// The mock skips the real audio probe but reports the same refusal.
						legacyError = AUDIO_SOURCE_PROBE_FAILED;
						throw new StreamStartFailure(
							typedStartFailure(
								attemptId,
								"params",
								"audio_source_unavailable",
								legacyError,
							),
						);
					}
					// The launch record a real start keeps, so a live layout edit has one.
					pinLaunchedAudio({ ...config, composition });
					noteConfirmedLaunchSource(config);
					broadcastMsg("status", {
						is_streaming: true,
						audio_mix_active: getAudioMixActive(),
					});
					appliedResponse = { ...applied, ...appliedRoute };
					return;
				}
				// The existing start function handles validation and config saving.
				// Pass the clamped copy so the persisted config matches the applied
				// state we report back.
				const startResult = await streamingProcedureDeps.startStream(
					context.ws as unknown as import("ws").default,
					applied,
					generation,
					attemptId,
					startAudio,
					video,
				);
				if (!startResult.success) {
					legacyError = startResult.error;
					if (startResult.failureClass !== undefined) {
						throw new StreamStartFailure(
							typedStartFailure(
								attemptId,
								startResult.phase,
								startResult.failureClass,
								startResult.error,
							),
						);
					}
					throwStartFailure(
						startResult.phase,
						new Error(startResult.error),
						attemptId,
					);
				}
				appliedResponse = { ...applied, ...appliedRoute };
			},
		});
		const lifecycleResult = await startAudio.whileInFlight(starting);
		return startResponse(lifecycleResult, appliedResponse, legacyError);
	});

/**
 * Stop streaming procedure
 */
export const streamingStopProcedure = authedProcedure
	.output(streamingStopOutputSchema)
	.handler(async () => {
		if (shouldUseMocks()) {
			// A deferred auto-audio follow only applies at the NEXT start; a stop
			// cancels it (mirrors the real stop path in streamloop's stop handler)
			// so the picker never keeps a stale "follows on restart" hint (T7).
			setPendingAudioFollowAsrc(null);
			setStreamingState(false);
		}
		const result = await stopStreamSessionForCaller("operator");
		if (result.result === "stop_failed" && unconfirmedRetirement(result.reason))
			return {
				...result,
				success: false,
				confirmation: "unconfirmed" as const,
			};
		return { ...result, success: result.result !== "stop_failed" };
	});

/**
 * Set bitrate procedure
 */
export const setBitrateProcedure = authedProcedure
	.input(bitrateInputSchema)
	.output(bitrateOutputSchema)
	.handler(async ({ input }) => {
		const applied = clampBitrate(input.max_br);
		if (getIsStreaming()) {
			const newBitrate = await getStreamingBackend().setBitrate(
				{ max_br: applied },
				shouldUseMocks() ? "preference" : "live",
			);
			if (newBitrate !== undefined) {
				if (shouldUseMocks()) {
					setMockEncoderConfig({ max_br: newBitrate });
				}
				// Other clients and remounts seed their controls from this snapshot.
				broadcastConfig(getConfig());
				return { success: true, applied: newBitrate };
			}
			// The request did not produce a saved live ceiling.
			return {
				success: false,
				error: { message: "Engine rejected the bitrate change" },
			};
		}
		if (shouldUseMocks()) {
			setMockEncoderConfig({ max_br: applied });
		}
		return { success: true, applied };
	});

/**
 * Get pipelines procedure - returns pipelines with hardware info
 */
export const getPipelinesProcedure = authedProcedure
	.output(pipelinesMessageSchema)
	.handler(() => {
		return getPipelinesMessage();
	});

/**
 * Get audio codecs procedure
 */
export const getAudioCodecsProcedure = authedProcedure
	.output(audioCodecsMessageSchema)
	.handler(() => {
		return AUDIO_CODECS;
	});

/**
 * Get current config procedure
 */
export const getConfigProcedure = authedProcedure
	.output(configMessageSchema)
	.handler(() => {
		const config = getConfig();
		let max_br = config.max_br;
		let pipeline = config.pipeline;
		let bitrate_overlay = config.bitrate_overlay;
		let resolution = config.resolution;
		let framerate = config.framerate;

		// In mock mode, overlay mockEncoderConfig fields if set
		if (shouldUseMocks()) {
			const { mockEncoderConfig } = getMockState();
			if (mockEncoderConfig.max_br !== undefined)
				max_br = mockEncoderConfig.max_br;
			if (mockEncoderConfig.pipeline !== undefined)
				pipeline = mockEncoderConfig.pipeline;
			if (mockEncoderConfig.bitrate_overlay !== undefined)
				bitrate_overlay = mockEncoderConfig.bitrate_overlay;
			if (mockEncoderConfig.resolution !== undefined)
				resolution = mockEncoderConfig.resolution;
			if (mockEncoderConfig.framerate !== undefined)
				framerate = mockEncoderConfig.framerate;
		}

		return {
			asrc: config.asrc,
			audio_inputs: pickerAudioInputs(config.audio_inputs),
			max_br,
			balancer: config.balancer,
			acodec: config.acodec,
			// Travels with the audio pick it belongs to; absent means no selection
			// was ever stated, never `alsa`.
			audio_backend: config.audio_backend,
			delay: config.delay,
			pipeline,
			srt_latency: config.srt_latency,
			fec_enabled: config.fec_enabled,
			recovery_mode: config.recovery_mode,
			stream_profile: config.stream_profile,
			profile_decided_by: config.profile_decided_by,
			bitrate_overlay,
			resolution,
			framerate,
			video_codec: config.video_codec,
			video_passthrough: config.video_passthrough,
			failover_rate_policy: config.failover_rate_policy,
			picture_shape: config.picture_shape,
			source_orientation: config.source_orientation,
			selected_video_input: config.selected_video_input,
			source: config.source,
			source_stable_id: config.source_stable_id,
			// Travels with the `source` it is scoped to: `setConfig` and the
			// broadcast both carry it, and this PULL path used to omit it.
			input_mode: config.input_mode,
			previewEncode: config.previewEncode,
			composition: config.composition,
			composition_revision: compositionRevision(config),
			source_preference: config.source_preference,
			sources_visibility: config.sources_visibility,
			srtla_addr: config.srtla_addr,
			srtla_port: config.srtla_port,
			srt_streamid: config.srt_streamid,
			remote_key: config.remote_key,
			relay_account: config.relay_account,
			relay_server: config.relay_server,
			relay_streamid_override: config.relay_streamid_override,
			relay_protocol: config.relay_protocol,
			selected_ingest_endpoint: config.selected_ingest_endpoint,
			detectionMethod: config.detectionMethod,
			// Read-only echo of the USB-composition provisioning gate. Absent here
			// means the device never opted in, which the UI must NOT read as an
			// explicit `false` (see configMessageSchema).
			modem_provisioning: config.modem_provisioning,
		};
	});

/**
 * Persist streaming/server configuration without starting the stream.
 * Validates pipeline overrides at save time (QW-I) — invalid overrides reject
 * the RPC with a typed error naming the offending field.
 * Mirrors the config-write + relay/manual mutual-exclusion of streaming's
 * updateConfig, minus the DNS resolution and pipeline requirements that only
 * apply when actually launching a stream.
 */

/**
 * The typed refusal for an `input_mode` the selected device does not advertise.
 * A stable wire value — the picker keys its honest rejection copy on it.
 */
export const INPUT_MODE_UNSUPPORTED_ERROR = "input_mode_unsupported";

/** A vertical or matched picture beside a two-camera layout: the engine refuses the pair. */
export const PICTURE_SHAPE_NEEDS_ONE_CAMERA_ERROR =
	"picture_shape_needs_one_camera";
/** A live shape change the running stream's engine cannot take. Nothing was saved or stopped. */
export const PICTURE_SHAPE_UNSUPPORTED_ERROR = "picture_shape_unsupported";

/** An operator's orientation write while a stream runs: it applies at the next Start. Nothing was saved. */
export const SOURCE_ORIENTATION_STREAMING_ERROR =
	"source_orientation_streaming";
/** The selected camera's format has no mode in that orientation. Nothing was saved. */
export const SOURCE_ORIENTATION_UNAVAILABLE_ERROR =
	"source_orientation_unavailable";

type OrientationChoice =
	| { ok: true; orientation: SourceOrientation | undefined }
	| {
			ok: false;
			error:
				| typeof SOURCE_ORIENTATION_STREAMING_ERROR
				| typeof SOURCE_ORIENTATION_UNAVAILABLE_ERROR;
	  };

/** The source this save is about: the one it picks, or else the saved one. */
function sourceOfSave(
	input: StreamingSetConfigInput,
	config: RuntimeConfig,
	sources: readonly StreamSource[],
): StreamSource | undefined {
	if (input.source === undefined) return findSavedSource(config, sources);
	const id = resolveSourceIdentity(
		input.source,
		sources,
		config.last_seen_devices,
	);
	return sources.find((source) => source.id === id);
}

/**
 * The camera orientation this save leaves saved, scoped like the format: to the
 * selected camera's identity and its governing format. It is the operator's to
 * edit only between streams; another camera drops it, a replug of the same one
 * keeps it. A Portrait the format cannot open is refused when asked for, and a
 * format pick that would strand it is refused where the picker offers the choice
 * (the engine takes it); otherwise the stale choice is dropped, never blocking
 * the save that made it stale.
 */
function resolveSourceOrientationChoice(
	input: StreamingSetConfigInput,
	config: RuntimeConfig,
	sources: readonly StreamSource[],
	inputMode: InputMode | undefined,
): OrientationChoice {
	const explicit = input.source_orientation;
	if (
		explicit === undefined &&
		input.source === undefined &&
		input.input_mode === undefined
	)
		return { ok: true, orientation: config.source_orientation };
	if (explicit !== undefined && getIsStreaming())
		return { ok: false, error: SOURCE_ORIENTATION_STREAMING_ERROR };
	const requested =
		explicit !== undefined
			? (explicit ?? undefined)
			: staysOnTheSameDevice(input, config, sources)
				? config.source_orientation
				: undefined;
	if (requested === undefined) return { ok: true, orientation: undefined };
	if (
		(input.source ?? config.source) !== undefined &&
		orientationDeliverable(
			sourceOfSave(input, config, sources),
			requested,
			inputMode,
		) !== false
	)
		return { ok: true, orientation: requested };
	if (
		explicit !== undefined ||
		(input.input_mode !== undefined &&
			getLastCapabilities()?.features?.includes(SOURCE_ORIENTATION_FEATURE) ===
				true)
	)
		return { ok: false, error: SOURCE_ORIENTATION_UNAVAILABLE_ERROR };
	return { ok: true, orientation: undefined };
}

type InputModeChoice =
	| { ok: true; inputMode: InputMode | undefined }
	| { ok: false; error: typeof INPUT_MODE_UNSUPPORTED_ERROR };

/**
 * Which capture format this save lands on, and whether the device can honour it.
 *
 * Two asymmetries are load-bearing.
 *
 * A mode is scoped to the HARDWARE it was chosen for, decided by stable identity
 * rather than node path — the kernel recycles `/dev/videoN`, so a path match
 * proves nothing about which camera is being pointed at. Selecting a different
 * device therefore DROPS the mode instead of carrying it over; falling back to
 * the engine's own precedence (H.264 first) is always safe, whereas inheriting
 * MJPEG onto a camera that only does H.264 is not.
 *
 * And an EXPLICIT pick the device does not advertise is REFUSED, while a merely
 * CARRIED one is silently dropped. A refusal answers the operator's own action
 * honestly; applying the same refusal to a value they are not touching would let
 * a device that stopped advertising a mode block every unrelated save.
 */
function resolveInputModeChoice(
	input: StreamingSetConfigInput,
	config: RuntimeConfig,
	sources: readonly StreamSource[],
): InputModeChoice {
	// A layout (or other independent save) must not re-route a saved camera
	// that can be different from the one in the running graph.
	if (
		input.source === undefined &&
		input.input_mode === undefined &&
		input.resolution === undefined &&
		input.framerate === undefined
	)
		return { ok: true, inputMode: config.input_mode };
	const source = sourceOfSave(input, config, sources);
	const carried = staysOnTheSameDevice(input, config, sources)
		? config.input_mode
		: undefined;
	const requested = input.input_mode ?? carried;
	if (requested === undefined) return { ok: true, inputMode: undefined };

	const offered = source?.origin === "capture" ? source.inputModes : undefined;
	// No advertised split is an ABSENCE of truth, not evidence against the pick —
	// the same none-cap policy the device-mode rule follows.
	if (offered === undefined || offered.length === 0) {
		return { ok: true, inputMode: requested };
	}
	if (offered.some((mode) => mode.inputMode === requested)) {
		return { ok: true, inputMode: requested };
	}
	if (input.input_mode !== undefined) {
		return { ok: false, error: INPUT_MODE_UNSUPPORTED_ERROR };
	}
	return { ok: true, inputMode: undefined };
}

/** Whether this save keeps pointing at the SAME physical device as the last one. */
function staysOnTheSameDevice(
	input: StreamingSetConfigInput,
	config: RuntimeConfig,
	sources: readonly StreamSource[],
): boolean {
	if (input.source === undefined) return true;
	const anchor = resolveSelectionAnchor(input.source, sources);
	return anchor !== undefined && anchor === config.source_stable_id;
}

export const setConfigProcedure = liveWriteProcedure
	.input(streamingSetConfigInputSchema)
	.output(streamingSetConfigOutputSchema)
	.handler(async ({ input }) => {
		if (!input.relay_server && input.srtla_addr !== undefined) {
			const addr = manualAddress(input.srtla_addr);
			if (!addr) return { success: false, error: INVALID_ADDRESS };
			input.srtla_addr = addr;
		}
		const config = getConfig();

		// Device-first source selection (T3). Resolve at the PROCEDURE, BEFORE any
		// merge: an unknown source rejects with disk unchanged; a known source folds
		// its derived pipeline into `input` so the override-validation + merge below
		// see it. selected_video_input is recomputed on EVERY source write (persisted
		// further down) — the capture input_id, or cleared for a non-capture source.
		const sourcesSnapshot = streamingProcedureDeps.getSourcesMessage().sources;

		// A mode belongs to ONE device, so it is resolved BEFORE routing: the mode
		// decides which pipeline the device is opened through, and a pick carried
		// over from different hardware must be dropped rather than applied to a
		// camera that never advertised it.
		const modeChoice = resolveInputModeChoice(input, config, sourcesSnapshot);
		if (!modeChoice.ok) {
			logger.warn("setConfig: the device does not offer the requested mode", {
				module: "streaming",
				source: input.source ?? config.source,
				input_mode: input.input_mode,
			});
			return { success: false, error: modeChoice.error, applied: {} };
		}
		const effectiveInputMode = modeChoice.inputMode;
		const modeChanged = effectiveInputMode !== config.input_mode;
		const orientationChoice = resolveSourceOrientationChoice(
			input,
			config,
			sourcesSnapshot,
			effectiveInputMode,
		);
		if (!orientationChoice.ok) {
			logger.warn("setConfig: the camera orientation cannot be saved", {
				module: "streaming",
				source: input.source ?? config.source,
				source_orientation: input.source_orientation,
				error: orientationChoice.error,
			});
			return { success: false, error: orientationChoice.error, applied: {} };
		}
		const effectiveOrientation = orientationChoice.orientation;
		const orientationAsked = input.source_orientation !== undefined;

		// A fresh oriented format pick can identify a legacy selection. Never
		// infer that identity from a carried format or replace an existing anchor.
		const bindFormat =
			input.source === undefined &&
			input.input_mode !== undefined &&
			effectiveOrientation !== undefined &&
			config.source !== undefined &&
			config.source_stable_id === undefined &&
			resolveSelectionAnchor(config.source, sourcesSnapshot) !== undefined;

		let sourceRouting:
			| Extract<ResolveSourceRoutingResult, { ok: true }>
			| undefined;
		if (input.source !== undefined) {
			const routed = resolveSourceRouting(
				input.source,
				sourcesSnapshot,
				config.last_seen_devices,
				undefined,
				effectiveInputMode,
			);
			if (!routed.ok) {
				return { success: false, error: routed.error, applied: {} };
			}
			sourceRouting = routed;
			input.pipeline = routed.pipeline;
		} else if ((modeChanged || bindFormat) && config.source !== undefined) {
			// A mode-only save still moves the pipeline — a dual-format camera is
			// `libuvch264` in H.264 mode and `usb_mjpeg` in MJPEG mode — so the
			// PERSISTED selection is re-routed under the new mode. It resolves
			// through the persisted anchor, exactly as the start path does, and
			// deliberately does NOT set `sourceRouting`: nothing about the operator's
			// source SELECTION changed, so `config.source` must not be rewritten.
			const routed = resolveSourceRouting(
				config.source,
				sourcesSnapshot,
				config.last_seen_devices,
				configuredSelectionAnchor(config.source),
				effectiveInputMode,
			);
			if (!routed.ok) {
				return { success: false, error: routed.error, applied: {} };
			}
			input.pipeline = routed.pipeline;
		}

		// The pair as this save leaves it, judged before anything is written or staged. As in the
		// engine, one camera named for both is refused, and a pick changes the places on air
		// only alone. A next-start format can name the saved source as well.
		const applies = changesRunningStream(input);
		const picked = bindFormat && !applies ? config.source : input.source;
		const stableId = picked && resolveSelectionAnchor(picked, sourcesSnapshot);
		const edit = input.composition_patch ?? input.composition_rect;
		const named =
			input.composition_patch?.secondary_input_id ??
			input.composition?.secondary_input_id;
		// A layout alone leaves the saved main camera. When nothing tells which one that is, it is saved.
		const main = config.source_stable_id;
		const second = named && resolveSelectionAnchor(named, sourcesSnapshot);
		const isTwice = picked
			? named === picked
			: named !== undefined &&
				(main && second
					? isSameCamera(main, second)
					: main === second && named === config.source);
		const layout =
			!picked || named || input.composition === null
				? "keep"
				: layoutWithMain(config, { id: picked, stableId }, sourcesSnapshot);
		if (
			layout === "refuse" ||
			isTwice ||
			(typeof layout === "object" && applies && edit)
		)
			return {
				success: false,
				error: COMPOSITION_SAME_CAMERA_ERROR,
				applied: {},
			};

		const program = liveProgramChange(input, config, sourcesSnapshot, {
			target: sourceOfSave(input, config, sourcesSnapshot),
			inputMode: effectiveInputMode,
			orientation: effectiveOrientation,
		});
		if (typeof program === "object") return dispatchStagedChange(program, {});
		// A delayed temporary edit must never enter the native or idle save path.
		const refusal = program === "native" ? undefined : program;
		if (refusal || input.temporary_output_for !== undefined) {
			const reason = refusal ?? "live_session_mismatch";
			logger.warn("setConfig: live output refused before dispatch", {
				module: "streaming",
				reason,
			});
			return {
				success: false,
				error: reason,
				applied: {},
				// The UI tells the person what to change when it is the mode itself.
				...(reason !== DEVICE_MODE_UNSUPPORTED_ERROR && {
					configChange: { result: "rejected" as const, reason },
				}),
			};
		}
		delete input.source_orientation;

		// Validate pipeline overrides at save time (QW-I)
		const overridePipelineId = input.pipeline ?? config.pipeline;
		const overridePipeline = searchPipelines(overridePipelineId ?? "");
		if (
			overridePipeline &&
			(input.pipeline !== undefined ||
				input.resolution !== undefined ||
				input.framerate !== undefined)
		) {
			try {
				validatePipelineOverrides(overridePipeline, {
					...(input.resolution !== undefined
						? { resolution: input.resolution }
						: {}),
					...(input.framerate !== undefined
						? { framerate: input.framerate }
						: {}),
				});
			} catch (err) {
				if (err instanceof PipelineOverrideError) {
					return {
						success: false,
						error: `Pipeline does not support ${err.field} override`,
						applied: {},
					};
				}
				throw err;
			}
		}

		// An EXPLICIT override for such a pipeline is still refused above — that is
		// an operator action, and answering it is the point. What is cleared here is
		// the PERSISTED residue a source switch leaves behind, which no later save
		// mentions and which would otherwise sit on disk blocking every start.
		const staleOverrides = overridePipeline
			? unsupportedPipelineOverrides(overridePipeline, {
					...(input.resolution === undefined
						? { resolution: config.resolution }
						: {}),
					...(input.framerate === undefined
						? { framerate: config.framerate }
						: {}),
				})
			: [];

		// Three orderings here are load-bearing (ADR-0008 §10 / todo 11a). It runs
		// BEFORE the first config mutation, so a refusal leaves disk byte-identical
		// — the class being killed is a PERSISTED 1080p60 on a 30-fps H.264 ladder,
		// re-sent on every start. Both axes resolve input-then-persisted, because a
		// half-save is still a full pairing against the hardware. And the source is
		// the one being SAVED: checking the persisted one waves through exactly the
		// ladder switch that makes the combo illegal. A pick that only leaves the
		// format of the camera before asks for no size: the saved one is fitted below.
		if (
			program !== "native" &&
			(input.resolution !== undefined ||
				input.framerate !== undefined ||
				(modeChanged && input.input_mode !== undefined))
		) {
			const verdict = verifySaveDeviceMode(
				{
					sourceId: sourceOfSave(input, config, sourcesSnapshot)?.id,
					pipeline: overridePipelineId,
					videoCodec:
						input.video_codec === undefined
							? config.video_codec
							: input.video_codec,
					resolution: input.resolution ?? config.resolution,
					framerate: input.framerate ?? config.framerate,
					// A mode SWITCH re-validates the persisted axes against the ladder
					// they will now be negotiated on: the very point of the per-media_type
					// split is that 1080p60 on H.264 says nothing about MJPEG.
					inputMode: effectiveInputMode,
					orientation: effectiveOrientation,
				},
				{ sources: sourcesSnapshot, lastSeenDevices: config.last_seen_devices },
			);
			if (!verdict.supported) {
				logger.warn("setConfig: device cannot deliver the requested mode", {
					module: "streaming",
					source: input.source ?? config.source,
					resolution: input.resolution ?? config.resolution,
					framerate: input.framerate ?? config.framerate,
					reason: verdict.reason,
				});
				return {
					success: false,
					error: DEVICE_MODE_UNSUPPORTED_ERROR,
					applied: {},
				};
			}
		}

		// Same ordering rule as the device-mode gate above, for the same reason: it
		// runs BEFORE the first config mutation, so a refused backend leaves disk
		// byte-identical. It is only ever asked about a STATED selection — an
		// absent field is not a value and is never gated, which is what keeps the
		// engine's own default reachable on every device that has never chosen.
		if (input.audio_backend !== undefined) {
			const capability = getLastCapabilities()?.audio_backends;
			if (!isAudioBackendSupported(input.audio_backend, capability)) {
				logger.warn(
					"setConfig: engine has not advertised the requested audio backend",
					{
						module: "streaming",
						requested: input.audio_backend,
						supported: capability?.supported,
					},
				);
				return {
					success: false,
					error: AUDIO_BACKEND_UNSUPPORTED_ERROR,
					applied: {},
				};
			}
		}

		// Same pre-mutation ordering as the two gates above. Only a STATED object
		// is gated; an explicit `null` is the operator turning composition OFF and
		// must stay reachable on an engine that no longer advertises the token. A
		// placement is composed here, in this synchronous stretch, on the
		// composition the device has saved now, so placements serialize.
		const expected = compositionRevision(config);
		const compositionGrant = compositionWriteGrant(config, input);
		if (compositionGrant === undefined) return STALE_COMPOSITION;
		// A layout-only edit of the running inset (no camera named) keeps the camera
		// it runs: merged onto the composition this process launched and followed,
		// as the saved one is merged onto its own. The running stream answers
		// first, so a saved composition another client cleared cannot speak for it.
		// A stream with no launch record (adopted after CeraUI restarted) runs an
		// inset nobody here knows, so the edit is refused; a Stop and a Start
		// record one.
		const layoutOnlyLive =
			input.composition === undefined &&
			(input.composition_patch !== undefined ||
				input.composition_rect !== undefined) &&
			input.composition_patch?.secondary_input_id === undefined &&
			changesRunningStream(input);
		const launched = layoutOnlyLive ? pinnedLaunchedAudio() : undefined;
		const running =
			launched?.composition &&
			locateSecondCamera(launched.composition, sourcesSnapshot);
		const runningWrite = !layoutOnlyLive
			? undefined
			: launched === undefined
				? { error: COMPOSITION_RUNNING_UNKNOWN_ERROR }
				: launched.composition !== undefined && running === undefined
					? { error: SOURCE_TAKEN_OVER_ERROR }
					: resolveCompositionWrite(input, running, getLastCapabilities());
		if (runningWrite && "error" in runningWrite) {
			logger.warn("setConfig: the running stream cannot take this layout", {
				module: "streaming",
				error: runningWrite.error,
			});
			return { success: false, error: runningWrite.error, applied: {} };
		}
		const compositionWrite = resolveCompositionWrite(
			input,
			config.composition,
			getLastCapabilities(),
		);
		if ("error" in compositionWrite) {
			logger.warn("setConfig: engine cannot take this composition", {
				module: "streaming",
				error: compositionWrite.error,
				features: getLastCapabilities()?.features,
			});
			return { success: false, error: compositionWrite.error, applied: {} };
		}
		// A camera named here is the one that has this number now; a layout-only
		// edit keeps the saved camera, identity included.
		if (compositionWrite.composition !== undefined)
			input.composition =
				compositionWrite.composition !== null &&
				(input.composition !== undefined ||
					input.composition_patch?.secondary_input_id !== undefined)
					? identifySecondCamera(
							compositionWrite.composition,
							sourcesSnapshot,
							identifyPick,
						)
					: compositionWrite.composition;
		delete input.composition_rect;
		delete input.composition_patch;

		// Both refusals precede the first config mutation. A save is judged by the
		// shape the stream runs, never the saved one alone: a live change by the
		// running stream's own connection, any other save by the engine's last
		// capabilities (the ones that show the shape control). Where the engine takes
		// the shape, an explicit shape the layout cannot run is refused, and so is a
		// layout that would turn a running shape other than widescreen into
		// widescreen. Editing a layout that already runs widescreen, and any save on
		// an engine that cannot take the shape, goes through; Start never sends a
		// shape other than widescreen beside two cameras.
		const takesShape = changesRunningStream(input)
			? getApplyNowGate().takesPictureShape?.() === true
			: getLastCapabilities()?.features?.includes(PICTURE_SHAPE_FEATURE) ===
				true;
		const savedShape = config.picture_shape ?? "widescreen";
		const shapeAfter = input.picture_shape ?? savedShape;
		const compositionNow = launched?.composition ?? config.composition;
		const compositionAfter =
			input.composition === undefined ? config.composition : input.composition;
		const runsNow = effectivePictureShape(savedShape, {
			takesShape,
			twoCameras: compositionNow != null,
		});
		const runsAfter = effectivePictureShape(shapeAfter, {
			takesShape,
			twoCameras: compositionAfter != null,
		});
		if (
			takesShape &&
			runsAfter !== shapeAfter &&
			(input.picture_shape !== undefined || runsNow === savedShape)
		)
			return {
				success: false,
				error: PICTURE_SHAPE_NEEDS_ONE_CAMERA_ERROR,
				applied: {},
			};
		if (
			input.picture_shape !== undefined &&
			changesRunningStream(input) &&
			getApplyNowGate().takesPictureShape?.() !== true
		)
			return {
				success: false,
				error: PICTURE_SHAPE_UNSUPPORTED_ERROR,
				applied: {},
			};

		// Read and written in this synchronous stretch, so picks serialize.
		const mixBefore = {
			...config,
			audio_inputs: launchPickerInputs(config.audio_inputs),
		};
		const audioInputs =
			input.audio_inputs !== undefined
				? input.audio_inputs
				: input.audio_pick === true && input.asrc !== undefined
					? pickedAudioInputs(input.asrc, mixBefore)
					: undefined;
		const audioConfig = {
			...config,
			...input,
			audio_inputs: mixBefore.audio_inputs,
			composition: config.composition,
			video_codec: config.video_codec,
			source_orientation: config.source_orientation,
		};
		if (
			input.audio_pick === true &&
			input.asrc !== undefined &&
			!canPickAudioInput(audioConfig, input.asrc)
		)
			return { success: false, error: "audio_source_unavailable", applied: {} };
		if (audioInputs != null) {
			const error = validateAudioInputs(
				audioInputs,
				audioConfig,
				input.audio_inputs === undefined && input.asrc !== undefined
					? { id: input.asrc }
					: undefined,
			);
			if (error !== undefined) return { success: false, error, applied: {} };
		}

		// Apply-now splits the save in two: the restart-requiring fields are held
		// back (staged, never written) so `config.json` keeps describing what the
		// engine is ACTUALLY running until the transaction says `applied`. Every
		// other field in the same save persists immediately, exactly as before.
		const marker = stageApplyNowFields({
			input,
			config,
			sourceRouting,
			inputMode: effectiveInputMode,
			sourceOrientation: effectiveOrientation,
			sources: sourcesSnapshot,
			derivedClears: staleOverrides,
			runningComposition: runningWrite?.composition ?? undefined,
		});
		if (
			marker !== undefined &&
			(marker.candidate.input_mode === null ||
				marker.candidate.selected_video_input === null)
		) {
			if (!supportsCaptureSelectionClear()) {
				const prepare = getApplyNowGate().prepareCaptureSelectionClear;
				if (prepare !== undefined) await prepare();
			}
			if (!supportsCaptureSelectionClear()) {
				return {
					success: false,
					applied: {},
					configChange: {
						result: "rejected",
						reason: "change_config_unsupported",
					},
				};
			}
		}
		if (marker !== undefined) sourceRouting = undefined;
		const stagesComposition = marker?.candidate.composition !== undefined;
		if (stagesComposition && compositionRevision(getConfig()) !== expected)
			return STALE_COMPOSITION;
		// Only fence writes that happen now. The staged half has its own admission
		// check after independent immediate fields have been saved.
		if (
			(writesStagedFields(input) ||
				(marker === undefined &&
					(modeChanged || staleOverrides.length !== 0))) &&
			captureWritePending()
		)
			return { success: false, applied: {}, configChange: { result: "busy" } };

		if (input.srt_latency !== undefined)
			config.srt_latency = Math.max(input.srt_latency, SRTLA_MIN_LATENCY_MS);
		if (input.fec_enabled !== undefined) config.fec_enabled = input.fec_enabled;
		if (input.recovery_mode !== undefined)
			config.recovery_mode = input.recovery_mode;
		if (input.delay !== undefined) {
			config.delay = input.delay;
			noteAudioSaved("delay");
		}
		if (input.pipeline !== undefined) config.pipeline = input.pipeline;
		if (input.acodec !== undefined) {
			config.acodec = input.acodec;
			noteAudioSaved("acodec");
		}
		if (input.asrc !== undefined) {
			config.asrc = input.asrc;
			noteAudioSaved("asrc");
		}
		if (audioInputs !== undefined) {
			config.audio_inputs = storedAudioInputs(audioInputs, audioConfig);
			if (input.audio_inputs !== undefined) noteAudioSaved("audio_inputs");
			else noteMixRoutingSaved(mixBefore, config);
		}
		// Never staged behind `apply_now`: the engine fixes its audio backend when
		// it builds the graph and answers a live reload with `applies:
		// "next-session"`, so this can only ever take effect at the next start.
		if (input.audio_backend !== undefined)
			config.audio_backend = input.audio_backend;
		if (input.max_br !== undefined) {
			noteBitratePreferenceWrite(config);
			config.max_br = clampBitrate(input.max_br);
		}
		if (input.balancer !== undefined) config.balancer = input.balancer;
		if (input.resolution !== undefined) config.resolution = input.resolution;
		if (input.framerate !== undefined) config.framerate = input.framerate;
		for (const field of staleOverrides) {
			logger.warn(
				`setConfig: ${
					marker === undefined ? "clearing" : "staging the clear of"
				} stale ${field} override — pipeline '${overridePipeline?.name}' cannot honor it`,
				{
					module: "streaming",
					pipeline: overridePipeline?.name,
					dropped: String(config[field]),
				},
			);
			// Staged clears are owned by the candidate and written only on `applied`.
			if (marker === undefined) config[field] = undefined;
		}
		if (input.video_codec !== undefined)
			config.video_codec = input.video_codec ?? undefined;
		if (input.video_passthrough !== undefined)
			config.video_passthrough = input.video_passthrough;
		// Persist only. A live reload is intentionally deferred to the capture
		// failover apply-now work, so this update changes the next session alone.
		if (input.failover_rate_policy !== undefined)
			config.failover_rate_policy = input.failover_rate_policy;
		// A live change was staged above and leaves `input`; this is a next-start save.
		if (input.picture_shape !== undefined)
			config.picture_shape = input.picture_shape;
		// Never staged behind `apply_now`: the engine fixes the preview encoder when
		// it builds the main graph, so this can only ever take effect at the next
		// start. Persisting immediately is what lets the replay fence read it.
		if (input.previewEncode !== undefined)
			config.previewEncode = input.previewEncode;
		// Explicit `null` clears; an absent field leaves the persisted value alone.
		if (input.composition !== undefined)
			config.composition = input.composition ?? undefined;
		else if (
			config.composition !== undefined &&
			!stagesComposition &&
			getStagedConfigChange()?.candidate.composition === undefined &&
			compositionResidueShouldClear(getLastCapabilities()) &&
			!captureWritePending()
		) {
			logger.warn(
				"setConfig: clearing stale composition — engine no longer advertises the feature",
				{ module: "streaming", dropped: config.composition.layout },
			);
			config.composition = undefined;
		}
		if (input.source_preference !== undefined)
			config.source_preference = input.source_preference;
		if (input.selected_video_input !== undefined)
			config.selected_video_input = input.selected_video_input;
		// A resolved source overwrites selected_video_input verbatim (undefined
		// clears a stale capture input) and persists the operator's source id.
		if (sourceRouting !== undefined)
			config.selected_video_input = sourceRouting.selected_video_input;
		if (
			marker === undefined &&
			picked !== undefined &&
			!noteSourceSelectionWrite(picked, sourcesSnapshot)
		)
			// Judged above with the same settings and list, so this is a fault.
			throw new Error("A judged source was not saved");
		// Written even when it resolves to `undefined`: that is the CLEAR, and it is
		// what stops a mode chosen for one camera governing the next one. A staged
		// change carries any new mode in its candidate instead.
		if (marker === undefined) config.input_mode = effectiveInputMode;
		// Saved at once like the format: a clear the running stream's own change
		// carries waits in its candidate instead, so only `applied` writes it.
		if (marker?.candidate.source_orientation === undefined)
			config.source_orientation = effectiveOrientation;
		if (orientationAsked) config.oriented_output = undefined;
		if (input.bitrate_overlay !== undefined)
			config.bitrate_overlay = input.bitrate_overlay;

		if (input.relay_server) {
			config.relay_server = input.relay_server;
			config.srtla_addr = undefined;
			config.srtla_port = undefined;
		} else if (input.srtla_addr) {
			config.srtla_addr = input.srtla_addr;
			config.srtla_port = input.srtla_port;
			config.relay_server = undefined;
		}

		if (input.relay_account) {
			config.relay_account = input.relay_account;
			config.srt_streamid = undefined;
		} else if (input.srt_streamid !== undefined) {
			config.srt_streamid = input.srt_streamid;
			config.relay_account = undefined;
		}

		if (input.relay_streamid_override !== undefined)
			config.relay_streamid_override = input.relay_streamid_override;
		if (input.relay_protocol !== undefined)
			config.relay_protocol = input.relay_protocol;

		// Managed ingest-slot identity (Task 18). The slot path persists the slot's
		// endpointId; any other relay/manual save clears a stale slot (sent as '')
		// so deriveDestinationChoice re-derives correctly (round-3 mutual exclusion).
		if (input.selected_ingest_endpoint !== undefined) {
			config.selected_ingest_endpoint =
				input.selected_ingest_endpoint || undefined;
		} else if (
			input.relay_server !== undefined ||
			input.srtla_addr !== undefined
		) {
			config.selected_ingest_endpoint = undefined;
		}
		if (
			input.srtla_addr !== undefined ||
			input.relay_server !== undefined ||
			input.selected_ingest_endpoint !== undefined
		)
			recordReceiverSelection(config);

		// Reflect the post-clamp config values back for every field the input
		// touched, so the FE field-lock releases on what the server actually wrote.
		const applied: NonNullable<StreamingSetConfigOutput["applied"]> = {};
		if (input.srt_latency !== undefined)
			applied.srt_latency = config.srt_latency;
		if (input.fec_enabled !== undefined)
			applied.fec_enabled = config.fec_enabled;
		if (input.recovery_mode !== undefined)
			applied.recovery_mode = config.recovery_mode;
		if (input.delay !== undefined) applied.delay = config.delay;
		if (input.pipeline !== undefined) applied.pipeline = config.pipeline;
		if (input.acodec !== undefined) applied.acodec = config.acodec;
		if (input.asrc !== undefined) applied.asrc = config.asrc;
		if (audioInputs !== undefined)
			applied.audio_inputs = config.audio_inputs ?? null;
		if (input.audio_backend !== undefined)
			applied.audio_backend = config.audio_backend;
		if (input.max_br !== undefined) applied.max_br = config.max_br;
		if (input.balancer !== undefined) applied.balancer = config.balancer;
		if (input.resolution !== undefined) applied.resolution = config.resolution;
		if (input.framerate !== undefined) applied.framerate = config.framerate;
		if (input.video_codec !== undefined)
			applied.video_codec = config.video_codec;
		if (input.failover_rate_policy !== undefined)
			applied.failover_rate_policy = config.failover_rate_policy;
		if (input.picture_shape !== undefined)
			applied.picture_shape = config.picture_shape;
		if (input.previewEncode !== undefined)
			applied.previewEncode = config.previewEncode;
		if (input.composition !== undefined)
			applied.composition = config.composition ?? null;
		if (input.source_preference !== undefined)
			applied.source_preference = config.source_preference;
		if (input.selected_video_input !== undefined)
			applied.selected_video_input = config.selected_video_input;
		if (input.bitrate_overlay !== undefined)
			applied.bitrate_overlay = config.bitrate_overlay;
		if (input.relay_server !== undefined)
			applied.relay_server = config.relay_server;
		if (input.relay_account !== undefined)
			applied.relay_account = config.relay_account;
		if (input.srtla_addr !== undefined) applied.srtla_addr = config.srtla_addr;
		if (input.srtla_port !== undefined) applied.srtla_port = config.srtla_port;
		if (input.srt_streamid !== undefined)
			applied.srt_streamid = config.srt_streamid;
		if (input.relay_streamid_override !== undefined)
			applied.relay_streamid_override = config.relay_streamid_override;
		if (input.relay_protocol !== undefined)
			applied.relay_protocol = config.relay_protocol;
		if (input.selected_ingest_endpoint !== undefined)
			applied.selected_ingest_endpoint = config.selected_ingest_endpoint ?? "";
		if (sourceRouting !== undefined) {
			applied.source = input.source;
			applied.pipeline = config.pipeline;
			applied.selected_video_input = config.selected_video_input;
		}
		if (input.input_mode !== undefined) {
			applied.input_mode = config.input_mode;
			applied.pipeline = config.pipeline;
		}
		if (orientationAsked)
			applied.source_orientation = config.source_orientation ?? null;

		if (shouldUseMocks()) {
			setMockEncoderConfig({
				pipeline: applied.pipeline,
				bitrate_overlay: applied.bitrate_overlay,
				resolution: applied.resolution,
				framerate: applied.framerate,
				max_br: applied.max_br,
			});
		}

		saveConfig();
		if (sourceRouting !== undefined || orientationAsked)
			fitDeviceModeToPick(streamingProcedureDeps.getSourcesMessage().sources);
		if (input.composition !== undefined)
			noteCompositionWrite(config, compositionGrant);
		broadcastConfig(config);
		if (marker === undefined && (modeChanged || bindFormat))
			publishSourcesIfChanged();
		reportActiveProfile();
		if (input.audio_backend !== undefined) {
			await refreshBluetoothAudioDevices();
		}

		// A source/asrc change re-resolves the idle "Auto" preview (no-op unless
		// config.asrc is the sentinel; frozen while streaming).
		if (input.source !== undefined || input.asrc !== undefined) {
			refreshResolvedAsrcPreview();
		}
		// A new audio pick must reach the ALWAYS-IDLE level meter too, or the meter
		// keeps reporting whichever card the engine chose for itself. A VIDEO source
		// change counts: under "Auto" the audio pick is a FUNCTION of the video
		// source, so switching camera → HDMI moves the resolved card with `asrc`
		// untouched. Re-pushing an UNCHANGED pick is free — the bridge dedupes on
		// the (silenced, preference) pair — but skipping a changed one is not:
		// the engine's `set_preferred_device` early-returns on an unchanged value,
		// so nothing later corrects it.
		if (input.asrc !== undefined || input.source !== undefined) {
			syncAudioMeterPreference();
		}

		if (marker === undefined) {
			noteIdleConfigSave(input);
			return { success: true, applied };
		}

		if (stagesComposition && compositionRevision(getConfig()) !== expected)
			return STALE_COMPOSITION;
		return dispatchStagedChange(marker, applied, {
			expected,
			compositionGrant,
		});
	});

async function dispatchStagedChange(
	marker: InflightConfigMarker,
	applied: NonNullable<StreamingSetConfigOutput["applied"]>,
	composition?: { expected: string; compositionGrant: CompositionGrant },
): Promise<StreamingSetConfigOutput> {
	const stagesComposition = marker.candidate.composition !== undefined;
	const backend = shouldUseMocks() ? undefined : getStreamingBackend();
	const receiptKey = backend?.changeReceiptKey(marker.attemptId);
	if (
		(backend?.requiresChangeReceipt() && !receiptKey) ||
		!stageConfigChange(marker, undefined, receiptKey)
	)
		return { success: false, applied, configChange: { result: "busy" } };
	const staged = marker.candidate;
	const write = {
		keepSavedComposition: false,
		grant: composition?.compositionGrant ?? {},
	};
	const outcome = await finishLiveConfigChange(
		marker.attemptId,
		await getApplyNowGate()
			.dispatch(changeConfigDelta(staged), marker.attemptId)
			.catch(async (error: unknown) => {
				const kept = getStagedConfigChange()?.receipt;
				if (kept === undefined) {
					await finishLiveConfigChange(marker.attemptId, { result: "busy" });
					throw error;
				}
				return {
					result: "rollback_failed",
					attemptId: kept.key.attempt_id,
					reason: "engine_connection_lost",
				} as const;
			}),
		() => {
			write.keepSavedComposition =
				stagesComposition &&
				compositionRevision(getConfig()) !== composition?.expected;
			return write;
		},
	);

	if (outcome.result !== "applied") {
		// Only Applied can write these fields. A refusal says nothing about
		// which settings are on air or whether the stream has ended.
		return {
			success: outcome.result === "reverted",
			applied,
			configChange: outcome,
		};
	}

	if (write.keepSavedComposition) return STALE_COMPOSITION;
	if (marker.liveOutput) {
		if (staged.resolution !== undefined)
			applied.resolution = marker.liveOutput.resolution;
		if (staged.framerate !== undefined)
			applied.framerate = marker.liveOutput.framerate;
		return { success: true, applied, configChange: outcome };
	}
	const persisted = getConfig();
	if (staged.composition !== undefined)
		applied.composition = persisted.composition ?? null;
	// Post-clamp echo for the staged half, same rule as the merge above.
	if (staged.resolution !== undefined)
		applied.resolution = persisted.resolution;
	if (staged.framerate !== undefined) applied.framerate = persisted.framerate;
	if (staged.picture_shape !== undefined)
		applied.picture_shape = persisted.picture_shape;
	if (staged.video_codec !== undefined)
		applied.video_codec = persisted.video_codec;
	if (staged.input_mode !== undefined) {
		applied.input_mode = persisted.input_mode;
		applied.pipeline = persisted.pipeline;
	}
	if (staged.source !== undefined) {
		applied.source = persisted.source;
		applied.pipeline = persisted.pipeline;
		applied.selected_video_input = persisted.selected_video_input;
	}
	return { success: true, applied, configChange: outcome };
}

/**
 * Persist device-wide source visibility (test-pattern hide) — config-only, no
 * service gate. The SINGLE mutation path for `sources_visibility`: persist via
 * the atomic saveConfig, then rebroadcast BOTH the unified `sources` snapshot (so
 * the Live source list re-renders the marked-but-never-dropped row) and the
 * `config` echo (so the Sources dialog reflects the saved toggle).
 */
export const setSourceVisibilityProcedure = liveWriteProcedure
	.input(setSourceVisibilityInputSchema)
	.output(setSourceVisibilityOutputSchema)
	.handler(({ input }) => {
		const config = getConfig();
		config.sources_visibility = { hide_test_pattern: input.hide_test_pattern };
		saveConfig();
		broadcastConfig(config);
		broadcastSources();
		return {
			success: true,
			applied: { hide_test_pattern: input.hide_test_pattern },
		};
	});

/**
 * Set mock hardware procedure (dev-only)
 * Changes the active hardware type and reloads/broadcasts pipelines
 */
export const setMockHardwareProcedure = authedProcedure
	.input(setMockHardwareInputSchema)
	.output(setMockHardwareOutputSchema)
	.handler(async ({ input }) => {
		// Only allow in development/mock mode
		if (!shouldUseMocks()) {
			return {
				success: false,
				error: "Mock hardware switching only available in development mode",
			};
		}

		const success = setMockHardware(input.hardware);
		if (success) {
			// Reload pipelines and broadcast to all clients
			await initPipelines();
			broadcastMsg("pipelines", getPipelinesMessage());
			broadcastSources();
			return {
				success: true,
				hardware: input.hardware,
			};
		}

		return {
			success: false,
			error: `Invalid hardware type: ${input.hardware}`,
		};
	});

/**
 * Detach/reattach one mock capture device by input_id (dev-only). Drives the
 * single-device unplug/replug seam so e2e can exercise the lost-row grace state
 * and the shared source_lost start rejection.
 */
export const setMockDeviceAttachedProcedure = authedProcedure
	.input(setMockDeviceAttachedInputSchema)
	.output(setMockDeviceAttachedOutputSchema)
	.handler(({ input }) => {
		if (!shouldUseMocks()) {
			return {
				success: false,
				error: "Mock device attach/detach only available in development mode",
			};
		}
		setMockDeviceAttached(input.input_id, input.attached);
		return { success: true };
	});

/**
 * Stream health procedure — read-only tri-state liveness rollup
 */
export const streamHealthProcedure = authedProcedure
	.output(streamHealthOutputSchema)
	.handler(() => {
		return getStreamHealth();
	});

/**
 * Get mock hardware state procedure (dev-only)
 */
export const getMockHardwareProcedure = authedProcedure
	.output(getMockHardwareOutputSchema)
	.handler(() => {
		return {
			hardware: getMockHardware(),
			effectiveHardware: getEffectiveHardware(),
			availableHardware: [...VALID_HARDWARE_TYPES],
		};
	});

/**
 * Which engine the device runs — drives the frontend picker conditional.
 */
export const getEngineProcedure = authedProcedure
	.output(getEngineOutputSchema)
	.handler(() => {
		return { engine: getConfiguredEngine() };
	});

/**
 * List the live input sources (hotplug-aware picker). Read-only re-scan.
 */
export const listDevicesProcedure = authedProcedure
	.output(listDevicesOutputSchema)
	.handler(() => {
		return deviceRegistry.rescan();
	});

/**
 * After a SUCCESSFUL live video switchInput, make the switch DURABLE and surface a
 * deferred auto-audio follow (T7).
 *
 * (1) Persist the switched source. The device registry updates its `activeInput`
 * in memory only, so without this the next start would rehydrate the OLD source
 * from `config.source` and any "applies on next start" claim would be false.
 * `resolveSourceRouting` maps the switched id to its `{pipeline,
 * selected_video_input}`; an id that is not a known source is skipped with one
 * debug log (the live switch itself already succeeded).
 *
 * While a layout waits for its main camera, `change` has both cameras of the resulting pair
 * from before the engine was asked, and exactly those are saved. A stream that has ended or
 * been replaced since does not save them, and the switch then counts as failed.
 *
 * (2) Deferred auto-audio follow. cerastream's `switch-audio` drives only the two
 * pre-built graph legs, so a live device-keyed audio follow is not possible today
 * (TD-live-audio-follow) — the follow APPLIES AT NEXT START (T5's launch-time
 * resolution). In "Auto" mode, when the re-resolved target differs from the audio
 * the running stream is actually using (`resolved_asrc`, left untouched here), we
 * only broadcast the pending target and hint the caller. NEVER a switchAudio call.
 */
export function applySwitchInputFollow(
	requestedId: string,
	result: SwitchInputOutput,
	change?: LayoutSwitch,
): SwitchInputOutput {
	if (!result.success) return result;
	if (change !== undefined && change.stream !== launchedStreamToken())
		return { success: false, error: SWITCH_INPUT_ERRORS.SWITCH_FAILED };

	const inputId = result.active_input ?? requestedId;
	const { sources } = change ?? streamingProcedureDeps.getSourcesMessage();
	const config = getConfig();
	const stableId =
		change?.stableId ?? resolveSelectionAnchor(inputId, sources) ?? null;
	const chosen = choiceAfterSwitch(stableId ?? undefined);
	const routed = resolveSourceRouting(
		inputId,
		sources,
		undefined,
		undefined,
		chosen.input_mode,
	);
	if (!routed.ok) {
		logger.debug(
			"switchInput: switched input is not a known source; skipping durable persistence + audio follow",
			{ input_id: inputId, error: routed.error },
		);
		return { ...result, source_saved: false };
	}

	if (change !== undefined) {
		noteCameraInUse(change.stableId, change.usbPort);
		const { secondary_input_id, secondary_stable_id } = change.composition;
		if (config.composition)
			config.composition = {
				...config.composition,
				secondary_input_id,
				secondary_stable_id,
			};
	}
	const pick = { id: inputId, stableId: stableId ?? undefined };
	const layout =
		change?.composition ?? layoutWithMain(runningSize() ?? {}, pick, sources);
	// The engine acknowledged this input and nothing else of the switch: the pipeline
	// it runs stays as launched. The marker follows before config.json.
	if (getIsStreaming())
		followLiveVideo(
			{
				selected_video_input: inputId,
				...(typeof layout === "object" && { composition: layout }),
			},
			{ source: inputId, stableId },
		);
	// Refused, the saved pair stays, and only the stream's record follows.
	if (!noteSourceSelectionWrite(inputId, change ? { stableId } : sources))
		return { ...result, source_saved: false };
	config.pipeline = routed.pipeline;
	config.input_mode = chosen.input_mode;
	// This governs disk only. The running camera can differ.
	config.source_orientation = chosen.source_orientation;
	config.selected_video_input = routed.selected_video_input;
	fitDeviceModeToSwitch(streamingProcedureDeps.getSourcesMessage().sources);
	saveConfig();
	broadcastConfig(config);

	if (getConfig().asrc !== AUDIO_SOURCE_AUTO) return result;
	const next = resolveAutoAsrcFromLiveState();
	if (next.asrcKey === getResolvedAsrc()) return result;
	setPendingAudioFollowAsrc(next.asrcKey);
	return { ...result, audio_follow_pending: true };
}

/**
 * Live-switch the active input. Returns the glitch-free gap in ms, or a typed
 * error (SOURCE_LOST when the target was unplugged before the switch landed). A
 * successful switch is persisted + re-resolves the deferred Auto audio follow.
 */
export const switchInputProcedure = liveWriteProcedure
	.input(switchInputInputSchema)
	.output(switchInputOutputSchema)
	.handler(async ({ input }) => {
		const stopped = {
			success: false,
			error: SWITCH_INPUT_ERRORS.NOT_STREAMING,
		};
		// Another browser can have stopped the stream since, and picked another camera.
		if (!getIsStreaming()) return stopped;
		const backend = getStreamingBackend();
		try {
			const result = await duringInputSwitch(() =>
				switchSessionInput(input.input_id, {
					isStreaming: () => !shouldUseMocks() && getIsStreaming(),
					listTargets: () => backend.listSwitchTargets(),
					switchTarget: (id) =>
						backend.switchInput({ input_id: id, mode: "manual" }),
					legacySwitch: async (id) => {
						const switched = await deviceRegistry.switchInput(id);
						return getIsStreaming()
							? applySwitchInputFollow(id, switched)
							: stopped;
					},
					captureFollow: applySwitchInputFollow,
					judgeSwitch,
					now: () => performance.now(),
				}),
			);
			return (
				result ?? { success: false, error: SWITCH_INPUT_ERRORS.SWITCH_FAILED }
			);
		} catch (error) {
			logger.error("session input switch failed", { error });
			return { success: false, error: SWITCH_INPUT_ERRORS.SWITCH_FAILED };
		}
	});

/**
 * Live-switch the active audio source (Phase 1.5). Gated on the engine's
 * `audio_live_switch` capability (the frontend never offers this control until
 * the engine advertises it). Maps the engine's distinct
 * `cerastream.audio.device_not_found` to AUDIO_DEVICE_NOT_FOUND — never the
 * video SOURCE_LOST code.
 */
export const switchAudioProcedure = liveWriteProcedure
	.input(switchAudioInputSchema)
	.output(switchAudioOutputSchema)
	.handler(async ({ input }) => {
		if (getAudioMixActive())
			return { success: false, error: "audio_mix_active" };
		// The engine's live switch resolves a REGISTRY ID; a Bluetooth microphone
		// is addressed by an opaque BlueALSA PCM string that names no registry
		// entry, so the engine would answer `device_not_found` for a device that
		// is present and working. Refused ahead of every other gate — including
		// the mock branch, so dev and e2e render the same honest refusal a board
		// gives rather than a success the hardware cannot deliver.
		if (isBluetoothAudioSourceId(input.audio_input_id)) {
			return { success: false, error: SWITCH_AUDIO_ERRORS.NOT_LIVE_SWITCHABLE };
		}
		if (shouldUseMocks()) {
			return {
				success: true,
				...switchMockAudio(input.audio_input_id),
				gap_ms: 0,
			};
		}
		if (!getIsStreaming()) {
			return { success: false, error: SWITCH_AUDIO_ERRORS.NOT_STREAMING };
		}
		const started = performance.now();
		try {
			const { cerastreamBackend } = await import(
				"../../modules/streaming/cerastream-backend.ts"
			);
			const result = await cerastreamBackend.switchAudio({
				audio_input_id: input.audio_input_id,
				mode: input.mode ?? "manual",
			});
			const gap_ms = Math.max(0, Math.round(performance.now() - started));
			return {
				success: true,
				active_audio_input: result.active_audio_input,
				gap_ms,
			};
		} catch (err) {
			if (
				err instanceof CerastreamRpcError &&
				err.dataCode === "cerastream.audio.device_not_found"
			) {
				return {
					success: false,
					error: SWITCH_AUDIO_ERRORS.AUDIO_DEVICE_NOT_FOUND,
				};
			}
			return { success: false, error: SWITCH_AUDIO_ERRORS.SWITCH_FAILED };
		}
	});

// One writer at a time: a late receipt from one tab must not overwrite a newer one.
let liveDelayPending = false;

/** Apply and save only the receipt from the stream that owned the write. */
export const reloadAudioDelayProcedure = liveWriteProcedure
	.input(reloadAudioDelayInputSchema)
	.output(reloadAudioDelayOutputSchema)
	.handler(async ({ input }) => {
		const mock = shouldUseMocks();
		if (mock && !getIsStreaming()) {
			return { success: true, delay_ms: input.delay_ms };
		}
		const refused = {
			success: false,
			error: RELOAD_AUDIO_DELAY_ERRORS.RELOAD_FAILED,
		};
		const settled = captureLiveWriteFence("settled");
		const ownsWrite = () => settled() && getAudioOffActive() === false;
		if (liveDelayPending || !ownsWrite()) return refused;
		liveDelayPending = true;
		try {
			const outcome = mock
				? input
				: await import("../../modules/streaming/cerastream-backend.ts")
						.then(({ cerastreamBackend }) =>
							ownsWrite()
								? cerastreamBackend.reloadAudioDelay(input.delay_ms, ownsWrite)
								: refused,
						)
						.catch(() => refused);
			if (!ownsWrite()) return refused;
			if ("error" in outcome) return { success: false, error: outcome.error };
			if (!reloadAudioDelayInputSchema.safeParse(outcome).success)
				return refused;

			const config = getConfig();
			const previous = config.delay;
			config.delay = outcome.delay_ms;
			try {
				saveConfig();
			} catch (error) {
				if (previous === undefined) delete config.delay;
				else config.delay = previous;
				logger.error("live audio delay was applied but could not be saved", {
					error,
				});
				return { success: false, error: RELOAD_AUDIO_DELAY_ERRORS.SAVE_FAILED };
			}
			noteAudioSaved("delay");
			broadcastConfig(config);
			return {
				success: true,
				delay_ms: outcome.delay_ms,
				...(!mock &&
					input.confirm_persisted && { applied_and_saved: true as const }),
			};
		} finally {
			liveDelayPending = false;
		}
	});
