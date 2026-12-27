/*
CeraUI - Streaming Mock Provider
Simulates cerastream/srtla streaming statistics for development mode
*/

import {
	AUDIO_DELAY_MAX_MS,
	AUDIO_GAIN_DB_MAX,
	AUDIO_GAIN_DB_MIN,
	AUDIO_MIX_FEATURE,
	AUDIO_MIX_MAX_INPUTS,
	AUDIO_MIX_MAX_TRACKS,
	type AudioConfig,
	type AudioInputLevel,
	type CaptureDeviceKind,
	CerastreamConnectionError,
	CerastreamRpcError,
	type ChangeConfigResult,
	COMPOSITION_FEATURE,
	COMPOSITION_GEOMETRY_FEATURE,
	type CompositionConfig,
	compositionConfigSchema,
	type GetCapabilitiesResult,
	type ListDevicesResult,
	NO_PICTURE_TO_MATCH,
	PICTURE_SHAPE_FEATURE,
	type ProcessErrorCode,
	type ProcessErrorSource,
	RPC_ERROR_NUMERIC,
	type RuntimeErrorEvent,
	SCHEMA_VERSION,
	type SetAudioMixParams,
	type SetAudioMixResult,
	SOURCE_ORIENTATION_FEATURE,
	SOURCE_ORIENTATION_UNAVAILABLE,
	type StartParams,
	setAudioMixParamsSchema,
	startParamsSchema,
} from "@ceraui/cerastream";
import {
	effectivePictureShape,
	mediaTypeToSourceKind,
	type OrientedCapture,
	resolveOrientedCapture,
} from "@ceraui/rpc";
import type {
	ActiveEncode,
	CaptureMode,
	DeviceMode,
	PreviewEncoderRealized,
	RequiresGateway,
} from "@ceraui/rpc/schemas";
import { fromEngineResolution, inputModeSchema } from "@ceraui/rpc/schemas";
import { getConfig } from "../../modules/config.ts";
import { readIngestDesired } from "../../modules/network/network-ingest-control.ts";
import { followLiveAudio } from "../../modules/streaming/armed-stream-marker.ts";
import {
	deriveAudioSources,
	getAudioDevices,
} from "../../modules/streaming/audio.ts";
import {
	excludedAudioInputs,
	type LaunchedAudioSources,
	launchedAudioSources,
} from "../../modules/streaming/audio-inputs.ts";
import { clearAutoAudioStatus } from "../../modules/streaming/auto-audio.ts";
import {
	type EngineCapabilitiesSnapshot,
	getCapabilities,
	getLastCapabilities,
	groupDeviceCaps,
	MINIMAL_SAFE_CAPABILITIES,
} from "../../modules/streaming/capabilities.ts";
import { fromEngineDevice } from "../../modules/streaming/devices.ts";
import type { LinkTelemetryMessage } from "../../modules/streaming/link-telemetry.ts";
import {
	applyObservedDevicesAndBroadcast,
	getSourcesMessage,
} from "../../modules/streaming/sources.ts";
import { broadcastMsg } from "../../modules/ui/websocket-server.ts";
import {
	ENGINE_AUDIO_TOKENS,
	type EngineAudioToken,
	engineAudioMixRefusal,
} from "../engine-audio-tokens.ts";
import {
	buildMockAudioDevices,
	buildMockCapsFullDeviceModes,
	buildMockDeviceModes,
	buildMockDualUsbAudioDevices,
	buildMockFeed4x3DeviceModes,
	buildMockPocket3DeviceModes,
	CAPS_FULL_DEVICE_DISPLAY_NAMES,
	DEFAULT_DEVICE_DISPLAY_NAMES,
	POCKET3_DEVICE_DISPLAY_NAMES,
} from "../fixture-factory.ts";
import { mockWifiRadios, type ScenarioCapabilities } from "../mock-config.ts";
import type { MockAudioDevices, MockDeviceModes } from "../mock-schemas.ts";
import {
	getActiveScenario,
	getMockHealth,
	getMockState,
	getScenarioConfig,
	getStreamingStats,
	setMockStreamError,
	setStreamingState,
	shouldUseMocks,
	updateMockState,
} from "../mock-service.ts";
import { mockParamsInvalid, validateMockComposition } from "./composition.ts";

// The caps-full hardware profile: H265 + hardware acceleration and an
// audio-capable HDMI source alongside the always-present TestPattern.
// Deliberately distinct from MINIMAL_SAFE_CAPABILITIES so a resolved snapshot is
// never mistaken for the floor.
const FULL_PROFILE_CAPABILITIES: GetCapabilitiesResult = {
	platform: {
		supports_h265: true,
		hardware_accelerated: true,
		max_resolution: "3840x2160",
	},
	encoder: {
		codecs: ["H264", "H265"],
		default_codec: "h265",
		bitrate_range: { min: 1000, max: 12000, unit: "kbps" },
	},
	encoders: ["h265", "h264"].map((codec) => ({
		codec,
		max_resolution: "3840x2160",
		max_framerate: 60,
		formats: ["NV12"],
		gates: {
			"4k60": "untested" as const,
			reason: "board drill todo 36 pending",
		},
	})),
	// Production-realistic offering (mirrors the on-device pipeline registry): an
	// HDMI-RX + a UVC/USB (libuvch264) capture source, the two LAN network-ingest
	// sources (rtmp/srt), and the test pattern. libuvch264 is required so a uvc_h264
	// device bridges to a coarse entry (else buildSources drops it); rtmp/srt are the
	// source-kind advertisement network-ingest.ts reads to emit non-null LAN slots.
	sources: [
		{
			id: "hdmi",
			supports_audio: true,
			supports_resolution_override: true,
			supports_framerate_override: true,
			default_resolution: "1920x1080",
			default_framerate: 60,
		},
		{
			id: "libuvch264",
			supports_audio: true,
			supports_resolution_override: true,
			supports_framerate_override: true,
			default_resolution: "1920x1080",
			default_framerate: 30,
		},
		{
			// The SECOND pipeline a dual-format UVC camera routes through: the same
			// hardware is `libuvch264` in H.264 mode and `usb_mjpeg` in MJPEG mode, so
			// without this entry `buildInputModes` gates the MJPEG family out and the
			// mock can never exercise mode selection. It adds NO row of its own —
			// `usb_mjpeg` is a suppressed coarse placeholder in every state (todo 21).
			id: "usb_mjpeg",
			supports_audio: true,
			supports_resolution_override: true,
			supports_framerate_override: true,
			default_resolution: "1280x720",
			default_framerate: 30,
		},
		{
			id: "rtmp",
			supports_audio: true,
			supports_resolution_override: false,
			supports_framerate_override: false,
			default_resolution: "1920x1080",
			default_framerate: 30,
		},
		{
			id: "srt",
			supports_audio: true,
			supports_resolution_override: false,
			supports_framerate_override: false,
			default_resolution: "1920x1080",
			default_framerate: 30,
		},
		{
			id: "test",
			// supports_audio is truthful from cerastream >= 2026.7.1: the test
			// pattern now carries a muted audiotestsrc tone leg (coherence-contract-
			// pass C2 / todo 4), reachable via the "Pipeline default" pseudo-source.
			// Exercises the new-engine supports_audio branch of deriveAudioKind in dev.
			supports_audio: true,
			supports_resolution_override: false,
			supports_framerate_override: false,
			default_resolution: "1920x1080",
			default_framerate: 30,
		},
	],
	// A full-profile board publishes a hardware PREVIEW encoder alongside its
	// hardware egress encoder, which is what makes the CeraUI hardware-preview
	// control reachable in dev/e2e at all. The minimal floor deliberately omits
	// the whole `preview` block, so the two profiles cover both readings of the
	// gate: an explicit capability, and an engine that stated none.
	preview: { enabled: true, bound: true, preview_hw_capability: true },
};

// The element a full-profile board's HAL descriptor publishes for preview, and
// the software encoder every fallback lands on. Named here so the realized-status
// mock and the capability above cannot drift apart.
const MOCK_PREVIEW_HW_ELEMENT = "mpph264enc";
const MOCK_PREVIEW_SW_ELEMENT = "x264enc";

// caps-full advertises its bitrate range in the engine's native bps units so the
// getCapabilities() normalizer converts 500_000-20_000_000 bps → 500-20000 kbps.
const FULL_PROFILE_BITRATE_BPS = {
	min: 500_000,
	max: 20_000_000,
	unit: "bps",
} as const;

const DEFAULT_MOCK_TRANSPORTS = ["srtla", "rist"] as const;

// The full-profile scenario's RESOLVED runtime encode, mirroring the engine's
// active_encode status field (cerastream 0.4.0): H265 egress off the audio-capable
// HDMI source. Reported only while the mock stream is active — an idle engine emits
// no active_encode, so the mock returns null when not streaming.
const FULL_PROFILE_ACTIVE_ENCODE: ActiveEncode = {
	codec: "h265",
	route_reason: "not-compressed",
	resolution: "1920x1080",
	framerate: 30,
	active_input: "hdmi",
};

// The scenarios that run today's full engine: every feature, the engine's native
// bitrate units and the audio mix. pocket3 and feed-4x3 are caps-full with other
// cameras.
const FULL_ENGINE_SCENARIOS: ReadonlySet<string> = new Set([
	"caps-full",
	"pocket3",
	"feed-4x3",
]);

// Active scenario's capabilities sub-config with any TEST-ONLY override
// (setMockEngineCapabilities) layered on top. Pure read of seeded state.
function resolveScenarioCapabilities(): ScenarioCapabilities {
	const scenario = getScenarioConfig().capabilities ?? {};
	const override = getMockState().capabilityOverride ?? {};
	return { ...scenario, ...override };
}

/**
 * Mock engine capability snapshot for dev/e2e, seeded by the active MOCK_SCENARIO
 * at boot (main.ts wires it as initPipelines' fetchEngineCapabilities). Resolvable
 * scenarios return a snapshot; the engine-starting / engine-unavailable profiles
 * THROW, so the real getCapabilities() fallback ladder produces the engineStarting
 * / engineUnavailable flags exactly as it does for a down engine on device.
 * Default scenarios keep the historical snapshot (MINIMAL_SAFE_CAPABILITIES +
 * ["srtla", "rist"]).
 */
export function getMockEngineCapabilities(): EngineCapabilitiesSnapshot {
	const profile = resolveScenarioCapabilities();

	if (profile.engineStarting) {
		throw new CerastreamConnectionError(
			"mock: engine starting — no live snapshot yet (scenario)",
		);
	}
	if (profile.engineUnavailable) {
		throw new CerastreamConnectionError("mock: engine unavailable (scenario)");
	}

	const caps = structuredClone(
		profile.fullProfile ? FULL_PROFILE_CAPABILITIES : MINIMAL_SAFE_CAPABILITIES,
	);
	if (profile.audioLiveSwitch) {
		caps.audio_live_switch = true;
	}
	if (profile.features !== undefined) {
		caps.features = [...profile.features];
	}
	if (FULL_ENGINE_SCENARIOS.has(getActiveScenario())) {
		// The engine's native bps units — routed through normalizeBitrateRangeToKbps
		// in getCapabilities() so caps-full exercises the bps→kbps conversion seam.
		caps.encoder = { ...caps.encoder, bitrate_range: FULL_PROFILE_BITRATE_BPS };
		caps.audio_mix = {
			max_inputs: AUDIO_MIX_MAX_INPUTS,
			max_tracks: AUDIO_MIX_MAX_TRACKS,
			gain_db_min: AUDIO_GAIN_DB_MIN,
			gain_db_max: AUDIO_GAIN_DB_MAX,
			delay_ms_max: AUDIO_DELAY_MAX_MS,
		};
		caps.features = [
			...(caps.features ?? []),
			AUDIO_MIX_FEATURE,
			COMPOSITION_FEATURE,
			COMPOSITION_GEOMETRY_FEATURE,
			PICTURE_SHAPE_FEATURE,
			SOURCE_ORIENTATION_FEATURE,
		];
	}
	const transports = [...(profile.transports ?? DEFAULT_MOCK_TRANSPORTS)];
	const schemaVersion = profile.schemaVersionMismatch
		? `${SCHEMA_VERSION}-mock-skew`
		: SCHEMA_VERSION;

	return { caps, schemaVersion, transports };
}

// A normalized rung fps back to the engine's string fraction, so a fixture built
// from folded (numeric) framerates round-trips through the getCapabilities() fold.
const NTSC_FRACTIONS: Record<number, string> = {
	23.976: "24000/1001",
	29.97: "30000/1001",
	59.94: "60000/1001",
};

function framerateToFraction(fps: number): string {
	return NTSC_FRACTIONS[fps] ?? `${fps}/1`;
}

// Expand a folded `device_modes` map back into a `list-devices` result: each mode's
// {width,height} × its rung framerates becomes the CaptureCap cross-product the
// engine emits, so the capability service's fold reproduces the exact source map.
// A fixture mode's media type back to the engine `InputKind` whose pipeline that
// family routes through. `mediaTypeToSourceKind` is the shared table and stays the
// single source of truth for the three it classifies; `image/jpeg` is the one token
// it deliberately leaves unclassified (see `@ceraui/rpc` intersect-caps), so MJPEG
// is named here rather than by widening a shared helper for a test fixture.
function pipelineKindForMediaType(
	mediaType: string | undefined,
	inputId: string,
): string | undefined {
	if (mediaType === "image/jpeg") return "mjpeg";
	return mediaTypeToSourceKind(mediaType, inputId);
}

// Group a fixture's flat rungs into the per-`media_type` FAMILIES cerastream emits
// as `captureDevice.modes[]` (schema 0.11.0), each carrying its own ladder. Never
// union two families: which formats a device offers, and what each one can drive,
// are separate answers (ADR-0008 §10).
function buildCaptureModeFamilies(
	inputId: string,
	group: { modes: readonly DeviceMode[] },
): CaptureMode[] {
	const families = new Map<string, CaptureMode>();
	for (const mode of group.modes) {
		const mediaType = mode.media_type;
		if (mediaType === undefined) continue;
		const pipelineKind = pipelineKindForMediaType(mediaType, inputId);
		const parsed = inputModeSchema.safeParse(pipelineKind);
		if (!parsed.success) continue;
		let family = families.get(mediaType);
		if (family === undefined) {
			family = { media_type: mediaType, pipeline_kind: parsed.data, caps: [] };
			families.set(mediaType, family);
		}
		for (const fps of mode.framerates) {
			family.caps.push({
				width: mode.width,
				height: mode.height,
				framerate: framerateToFraction(fps),
				media_type: mediaType,
			});
		}
	}
	return [...families.values()];
}

// The engine registry id the mock gives each ALSA card.
const mockAudioInputId = (cardId: string) => `audio_${cardId}`;

function expandDeviceModes(
	modes: MockDeviceModes,
	displayNames: Record<string, string> = {},
	audioDevices: Record<string, string> = {},
): ListDevicesResult {
	const devices = Object.entries(modes).map(([inputId, group], index) => {
		const families = buildCaptureModeFamilies(inputId, group);
		return {
			input_id: inputId,
			device_path: `/dev/video${index}`,
			display_name: displayNames[inputId] ?? `${inputId} capture`,
			media_class: "video" as const,
			...(group.kind !== undefined
				? { kind: group.kind as CaptureDeviceKind }
				: {}),
			// Only a device with a real split carries `modes[]`; a single-family
			// device stays byte-identical to the pre-0.11.0 payload, so the
			// old-engine fallback path is still the one every other fixture drives.
			...(families.length >= 2 ? { modes: families } : {}),
			caps: group.modes.flatMap((mode) =>
				mode.framerates.map((fps) => ({
					width: mode.width,
					height: mode.height,
					framerate: framerateToFraction(fps),
					...(mode.media_type !== undefined
						? { media_type: mode.media_type }
						: {}),
				})),
			),
		};
	});

	// Add audio entries for each ALSA card in the fixture. Each audio device
	// carries alsa_card_id (the join key for T4's engine-join tier) and
	// display_name (the human-readable label). This exercises the dedupe and
	// auto-follow paths end-to-end in mock mode.
	const audioEntries = Object.entries(audioDevices).map(
		([displayName, cardId]) => ({
			input_id: mockAudioInputId(cardId),
			device_path: `/dev/snd/pcmC${cardId}D0c`,
			display_name: displayName,
			media_class: "audio" as const,
			alsa_card_id: cardId,
			caps: [],
		}),
	);

	return { devices: [...devices, ...audioEntries] };
}

interface ScenarioDeviceFixtures {
	modes: MockDeviceModes;
	displayNames: Record<string, string>;
}

// Per-scenario device fixtures: a setMockEngineCapabilities({ deviceModes }) override
// wins (auto-generated names — no realistic labels supplied); otherwise caps-full
// advertises the two-dongle disambiguation set, every other full-engine-profile
// scenario advertises the default HDMI + RØDE fixture, and every non-full scenario
// reports none (coarse caps).
function resolveScenarioDeviceFixtures(): ScenarioDeviceFixtures {
	const profile = resolveScenarioCapabilities();
	if (profile.deviceModes) {
		return { modes: profile.deviceModes, displayNames: {} };
	}
	if (!profile.fullProfile) {
		return { modes: {}, displayNames: {} };
	}
	if (getActiveScenario() === "caps-full") {
		return {
			modes: buildMockCapsFullDeviceModes(),
			displayNames: CAPS_FULL_DEVICE_DISPLAY_NAMES,
		};
	}
	if (getActiveScenario() === "pocket3") {
		return {
			modes: buildMockPocket3DeviceModes(),
			displayNames: POCKET3_DEVICE_DISPLAY_NAMES,
		};
	}
	if (getActiveScenario() === "feed-4x3") {
		return {
			modes: buildMockFeed4x3DeviceModes(),
			displayNames: DEFAULT_DEVICE_DISPLAY_NAMES,
		};
	}
	return {
		modes: buildMockDeviceModes(),
		displayNames: DEFAULT_DEVICE_DISPLAY_NAMES,
	};
}

/**
 * Mock `list-devices` result for dev/e2e, wired into `getCapabilities()` as the
 * `fetchEngineDevices` collaborator at boot. Full-engine-profile scenarios
 * (caps-full / multi-modem-wifi / streaming-active) expand their seeded
 * `device_modes` into per-device caps (folded back into `device_modes`); every
 * other scenario returns no devices so `device_modes` is omitted and the UI falls
 * back to coarse caps. Empty in production (`shouldUseMocks()` false).
 */
export function getMockEngineDevices(): ListDevicesResult {
	if (!shouldUseMocks()) {
		return { devices: [] };
	}
	const { modes, displayNames } = resolveScenarioDeviceFixtures();
	const detached = getMockState().detachedSources;
	const attachedModes: MockDeviceModes = {};
	for (const [id, group] of Object.entries(modes)) {
		if (detached[id] === true) continue;
		attachedModes[id] = group;
	}
	const audioDevices = getMockAudioDevices();
	const expanded = expandDeviceModes(attachedModes, displayNames, audioDevices);
	const pipewireNode = resolveScenarioCapabilities().pipewireBluetoothNode;
	if (pipewireNode === undefined || pipewireNode === null) return expanded;
	const device = {
		input_id: pipewireNode.nodeName,
		device_path: pipewireNode.nodeName,
		display_name: pipewireNode.displayName,
		media_class: "audio" as const,
		device_address: pipewireNode.deviceAddress,
	};
	return {
		devices: [...expanded.devices, device],
	};
}

/**
 * Scenario-seeded ALSA audio devices for dev/e2e, wired into `getAudioDevices()`
 * (audio.ts) via `setMockAudioDevicesProvider` at boot. Seeds the realistic
 * dual-dongle map (RØDE AI-Micro + Elgato Wave:3) IN ADDITION to the two
 * pseudo-sources, so `status.asrcs` contains the configured `asrc` without a real
 * `/sys/class/sound` scan. Empty (no seed) for the minimal/engine-down scenarios
 * and in production (`shouldUseMocks()` false).
 *
 * multi-modem-wifi, caps-full, and streaming-active all seed the same two USB audio
 * cards to exercise T4's engine-join tier (alsa_card_id match + human-name heuristic)
 * and dedupe/auto-follow paths end-to-end in mock mode. A card unplugged through
 * setMockDeviceAttached is left out until it is plugged back.
 */
export function getMockAudioDevices(): MockAudioDevices {
	if (!shouldUseMocks()) {
		return {};
	}
	const detached = getMockState().detachedSources;
	return Object.fromEntries(
		Object.entries(scenarioAudioDevices()).filter(
			([, cardId]) => detached[mockAudioInputId(cardId)] !== true,
		),
	);
}

function scenarioAudioDevices(): MockAudioDevices {
	switch (getActiveScenario()) {
		case "caps-full":
		case "pocket3":
		case "feed-4x3":
			return buildMockDualUsbAudioDevices({ "HDMI Input": "rockchiphdmiin" });
		case "streaming-active":
			return buildMockDualUsbAudioDevices();
		case "multi-modem-wifi":
			return buildMockAudioDevices();
		default:
			return {};
	}
}

/**
 * Dev/e2e seam: mark ONE scenario capture device attached/detached by its
 * list-devices input_id, then re-fold the fresh device list into the
 * engine-device cache and rebroadcast BOTH the `sources` and legacy `devices`
 * snapshots in one combined transition (the SAME hotplug path the real registry
 * uses — no second list-devices fetch). A detached id is filtered out of
 * getMockEngineDevices(), so a device the session already observed surfaces as a
 * `lost` row (todo 11) and the shared start/setConfig gate refuses it with
 * `source_lost` (todo 12 parity), with NO mock-specific gate. An audio card's id
 * (`audio_<card>`) also drops it from getMockAudioDevices(), so it leaves the
 * audio sources and the engine registry together. Cleared by
 * resetMockState() (detachedSources resets with the scenario). No-op unless the
 * mock service is active (shouldUseMocks()), so production never invokes it.
 */
export function setMockDeviceAttached(
	inputId: string,
	attached: boolean,
): void {
	if (!shouldUseMocks()) {
		return;
	}
	const detached = { ...getMockState().detachedSources };
	if (attached) {
		delete detached[inputId];
	} else {
		detached[inputId] = true;
	}
	updateMockState({ detachedSources: detached });
	const observed = getMockEngineDevices().devices.map((d) =>
		fromEngineDevice({
			input_id: d.input_id,
			device_path: d.device_path,
			display_name: d.display_name,
			media_class: d.media_class,
			kind: d.kind,
			caps: d.caps,
		}),
	);
	applyObservedDevicesAndBroadcast(observed);
	// Clients hear an audio card leave or return on `status`, as on an ALSA hotplug.
	if (
		Object.values(scenarioAudioDevices()).some(
			(cardId) => mockAudioInputId(cardId) === inputId,
		)
	) {
		const audio_sources = deriveAudioSources();
		broadcastMsg("status", {
			asrcs: Object.keys(getAudioDevices()),
			audio_sources,
			audio_mix_excluded: excludedAudioInputs(getConfig(), audio_sources),
		});
	}
}

/**
 * TEST-ONLY seam: layer a capability-profile override onto the active scenario,
 * then re-resolve through the real getCapabilities() path and rebroadcast the
 * `capabilities` event — mirroring the boot injection so unit/e2e fixtures can
 * drive engine-gated UI without a runtime mutator.
 *
 * INTENDED FOR IDLE STATE ONLY: the rebroadcast is reliable when the device is
 * not actively streaming. Do NOT assert its mid-active-stream rebroadcast
 * semantics — a live stream owns the engine and its own capability lifecycle.
 * No-op unless the mock service is active (shouldUseMocks()), so production never
 * invokes the mock fetcher or this rebroadcast.
 */
export async function setMockEngineCapabilities(
	partial: Partial<ScenarioCapabilities>,
): Promise<void> {
	if (!shouldUseMocks()) {
		return;
	}
	const current = getMockState().capabilityOverride ?? {};
	updateMockState({ capabilityOverride: { ...current, ...partial } });
	await getCapabilities({
		fetchEngineCapabilities: async () => getMockEngineCapabilities(),
		fetchEngineDevices: async () => getMockEngineDevices(),
	});
	broadcastMsg("capabilities", getLastCapabilities());
}

/**
 * Mock per-link srtla_send telemetry for the status flow. Emits one row per
 * active bonded iface (eth0 + usbN modems + wifi radios) ONLY while the mock
 * stream is active — idle returns null, matching real srtla_send behavior. The
 * `iface` values EXACTLY equal the FE-derived `link.id` set so every bonded-link
 * card joins a real RTT/NAK/weight instead of a "--" placeholder.
 */
export function buildMockLinkTelemetry(): LinkTelemetryMessage | null {
	if (!shouldUseMocks()) {
		return null;
	}
	if (!getStreamingStats().isActive) {
		return null;
	}

	const config = getScenarioConfig();
	const ifaces: string[] = ["eth0"];
	for (let i = 0; i < config.modems; i++) {
		ifaces.push(`usb${i}`);
	}
	if (config.wifi) {
		for (const radio of mockWifiRadios) {
			ifaces.push(radio.ifname);
		}
	}

	const now = Date.now();

	// `weight_percent` is each active link's NORMALIZED share of the total
	// selection weight (base_score × quality), summing to ~100 across links — NOT
	// a per-link constant. Source of truth: the srtla sender's
	// `src/telemetry_file.rs` `conns_from_stats` + `weight_share_percent`
	// (a lone link → 100, two equal → 50/50). Varied per-index bases + a gentle
	// drift simulate a rebalancing bond; strictly positive so the total is never 0.
	const rawLinks = ifaces.map((iface, index) => {
		// Deterministic per-link base plus a gentle bounded drift so the HUD shows
		// live movement across ticks, kept inside the 20-60 ms plausible window.
		const rttBase = 25 + index * 6;
		const rttDrift = Math.round(8 * Math.sin(now / 4000 + index));
		const rawWeight = Math.max(
			1,
			40 + index * 18 + 8 * Math.sin(now / 5000 + index),
		);
		return {
			conn_id: String(index),
			iface,
			rtt_ms: Math.min(60, Math.max(20, rttBase + rttDrift)),
			nak_count: index % 3,
			rawWeight,
			stale: false,
		};
	});
	const totalWeight = rawLinks.reduce((sum, link) => sum + link.rawWeight, 0);

	// Split by weight share, so per-link rows sum to the aggregate as they do on
	// real srtla_send telemetry.
	const bondBps = Math.round(4_000_000 + 400_000 * Math.sin(now / 7000));

	const links = rawLinks.map(({ rawWeight, ...entry }) => ({
		...entry,
		weight_percent: Math.round((rawWeight / totalWeight) * 100),
		bitrate_bps: Math.round((rawWeight / totalWeight) * bondBps),
	}));

	return {
		links,
		measured_bps: links.reduce((sum, link) => sum + link.bitrate_bps, 0),
		lastReadMs: now,
	};
}

/**
 * Check if streaming scenario is active
 */
export function isStreamingScenario(): boolean {
	if (!shouldUseMocks()) {
		return false;
	}
	const config = getScenarioConfig();
	return config.streaming;
}

/**
 * Get mock bitrate data (legacy compatibility; now uses the encoder config)
 */
export function getMockBitrateData(): string {
	if (!shouldUseMocks()) {
		return "";
	}

	const stats = getStreamingStats();
	if (!stats.isActive) {
		return "";
	}

	// Format: bitrate in kbps
	return Math.round(stats.bitrate).toString();
}

/**
 * Get mock SRT statistics
 */
export function getMockSrtStats() {
	if (!shouldUseMocks()) {
		return null;
	}

	const stats = getStreamingStats();
	if (!stats.isActive) {
		return null;
	}

	return {
		bitrate: stats.bitrate,
		latency: stats.srtLatency,
		packetLoss: stats.packetLoss,
		rtt: 50 + Math.random() * 30, // Round-trip time in ms
		bandwidth: stats.bitrate * 1.2, // Available bandwidth
	};
}

/**
 * Get mock SRTLA connection stats per interface
 */
export function getMockSrtlaStats() {
	if (!shouldUseMocks()) {
		return null;
	}

	const config = getScenarioConfig();
	const stats = getStreamingStats();

	if (!stats.isActive) {
		return null;
	}

	// Generate stats for each connected modem
	const interfaceStats: Record<
		string,
		{
			sent: number;
			lost: number;
			retransmitted: number;
			rtt: number;
		}
	> = {};

	for (let i = 0; i < config.modems; i++) {
		const ifname = `usb${i}`;
		interfaceStats[ifname] = {
			sent: Math.floor(Math.random() * 10000) + 5000,
			lost: Math.floor(Math.random() * 10),
			retransmitted: Math.floor(Math.random() * 50),
			rtt: 40 + Math.random() * 60,
		};
	}

	return interfaceStats;
}

/**
 * Get mock BCRP relay status
 */
export function getMockBcrpStatus() {
	if (!shouldUseMocks()) {
		return null;
	}

	const stats = getStreamingStats();
	if (!stats.isActive || stats.connectedRelays === 0) {
		return null;
	}

	return {
		connected: true,
		relayCount: stats.connectedRelays,
		serverIps: ["relay1.example.com", "relay2.example.com"].slice(
			0,
			stats.connectedRelays,
		),
	};
}

/**
 * Start mock streaming (for testing). The request is recorded first, so a
 * refused start is readable too (getMockLastStartParams).
 */
export function startMockStreaming(
	params?: StartParams,
	selection?: Parameters<typeof launchedAudioSources>[0],
): void {
	if (!shouldUseMocks()) {
		return;
	}
	updateMockState({
		lastStartParams: params === undefined ? null : structuredClone(params),
	});
	admitMockStart(params, (admitted) => {
		const sources = launchedAudioSources(
			selection ?? { pipeline: admitted.pipeline },
			admitted.audio,
		);
		// Wire-only fixtures identify the gateway, not the operator's pick.
		if (!selection && sources) delete sources.embeddedPrimaryId;
		return sources;
	});
}

/** The engine's admission of a start; a composition rebuild re-enters it without being a start request. */
function admitMockStart(
	params: StartParams | undefined,
	sources: (admitted: StartParams) => LaunchedAudioSources,
): void {
	if (params !== undefined) {
		validateMockAudioMix(
			params.audio,
			params.pipeline === "rtmp" || params.pipeline === "srt",
		);
		for (const input of params.audio?.inputs ?? []) {
			if (
				input.input_id !== "embedded" &&
				!getMockEngineDevices().devices.some(
					(device) =>
						device.media_class === "audio" &&
						device.input_id === input.input_id,
				)
			) {
				throw new CerastreamRpcError(
					RPC_ERROR_NUMERIC["cerastream.audio.device_not_found"],
					`audio device not found: ${input.input_id}`,
					"cerastream.audio.device_not_found",
					null,
					{ code: "cerastream.audio.device_not_found" },
				);
			}
		}
		const compositionPrimary = validateMockComposition(
			params,
			getMockEngineCapabilities().caps,
			getMockEngineDevices().devices,
		);
		if (params.composition && params.video_passthrough === "force")
			throw mockParamsInvalid(
				"video_passthrough=force cannot be combined with composition",
			);
		if (params.audio?.inputs && !getMockEngineCapabilities().caps.audio_mix) {
			throw mockAudioMixInvalid("audio-mix-unsupported");
		}
		const parsed = startParamsSchema.safeParse(params);
		if (!parsed.success) throw mockParamsInvalid(parsed.error.message);
		if (
			parsed.data.source_orientation !== undefined &&
			mockOrientedCapture(parsed.data) === undefined
		)
			throw mockStartRefusal(SOURCE_ORIENTATION_UNAVAILABLE);
		const admitted = structuredClone(parsed.data);
		if (admitted.picture_shape === "match-feed") {
			admitted.locked_size ??= mockMatchedSize(admitted);
			if (admitted.locked_size === undefined)
				throw mockStartRefusal(NO_PICTURE_TO_MATCH);
		}
		const healthOverride = getMockState().mockHealthOverride;
		updateMockState({
			engineStart: admitted,
			engineAudioSources: sources(admitted),
			engineCompositionPrimaryInputId: compositionPrimary,
			engineKnownGoodCandidate: structuredClone(admitted),
			...(healthOverride === null
				? {}
				: { mockHealthOverride: { ...healthOverride, frameCount: 0 } }),
		});
	} else {
		updateMockState({
			engineStart: null,
			engineAudioSources: undefined,
			engineCompositionPrimaryInputId: null,
			engineKnownGoodCandidate: null,
		});
	}
	setStreamingState(true);
}

/** The engine's refusal of a Start's values, by its machine-stable reason. */
function mockStartRefusal(reason: string): CerastreamRpcError {
	return new CerastreamRpcError(
		RPC_ERROR_NUMERIC["cerastream.params.invalid"],
		`invalid params: ${reason}`,
		"cerastream.params.invalid",
		null,
		{ code: "cerastream.params.invalid", reason },
	);
}

function mockAudioMixInvalid(token: EngineAudioToken): CerastreamRpcError {
	const refusal = engineAudioMixRefusal(token);
	return new CerastreamRpcError(
		refusal.code,
		refusal.message,
		refusal.dataCode,
		null,
		{ code: refusal.dataCode },
	);
}

function validateMockAudioMix(
	audio: AudioConfig | undefined,
	isNetwork: boolean,
): void {
	if (audio?.inputs === undefined) return;
	const inputs = audio.inputs;
	if (inputs.length === 0) throw mockAudioMixInvalid("audio-mix-empty");
	if (inputs.length > AUDIO_MIX_MAX_INPUTS)
		throw mockAudioMixInvalid("audio-mix-too-many-inputs");
	if (audio.device !== undefined)
		throw mockAudioMixInvalid("audio-mix-with-device");
	if (audio.mode === "none")
		throw mockAudioMixInvalid("audio-mix-with-mode-none");
	const ids = new Set<string>();
	const tracks = new Set<number>();
	for (const input of inputs) {
		if (ids.has(input.input_id))
			throw mockAudioMixInvalid("audio-mix-duplicate-input");
		ids.add(input.input_id);
		if (input.input_id === "embedded" && !isNetwork) {
			throw mockAudioMixInvalid("audio-mix-embedded-without-network-source");
		}
		if (
			input.tracks.length === 0 ||
			new Set(input.tracks).size !== input.tracks.length ||
			input.tracks.some((track) => track < 1 || track > AUDIO_MIX_MAX_TRACKS)
		) {
			throw mockAudioMixInvalid("audio-tracks-invalid");
		}
		for (const track of input.tracks) tracks.add(track);
		const gain = input.gain_db ?? 0;
		if (
			!Number.isFinite(gain) ||
			gain < AUDIO_GAIN_DB_MIN ||
			gain > AUDIO_GAIN_DB_MAX
		) {
			throw mockAudioMixInvalid("audio-gain-range");
		}
		if ((input.delay_ms ?? 0) > AUDIO_DELAY_MAX_MS)
			throw mockAudioMixInvalid("audio-delay-range");
	}
	if (
		Array.from({ length: tracks.size }, (_, i) => i + 1).some(
			(track) => !tracks.has(track),
		)
	) {
		throw mockAudioMixInvalid("audio-tracks-gap");
	}
}

/** The same admitted batch is echoed and retained for subsequent reads/rebuilds. */
export function setMockAudioMix(params: SetAudioMixParams): SetAudioMixResult {
	const current = getMockState().engineStart;
	if (
		!shouldUseMocks() ||
		!getStreamingStats().isActive ||
		!current?.audio?.inputs
	) {
		throw mockAudioMixInvalid("audio-mix-inactive");
	}
	const parsed = setAudioMixParamsSchema.safeParse(params);
	if (!parsed.success) throw mockParamsInvalid(parsed.error.message);
	const audio = {
		...current.audio,
		inputs: structuredClone(current.audio.inputs),
	};
	const next = { ...current, audio };
	const inputs = audio.inputs;
	const applied: SetAudioMixResult["inputs"] = [];
	for (const update of parsed.data.inputs) {
		const input = inputs.find((input) => input.input_id === update.input_id);
		if (!input)
			throw new CerastreamRpcError(
				RPC_ERROR_NUMERIC["cerastream.audio.device_not_found"],
				`audio device not found: ${update.input_id}`,
				"cerastream.audio.device_not_found",
				null,
				{ code: "cerastream.audio.device_not_found" },
			);
		if (update.gain_db !== undefined) input.gain_db = update.gain_db;
		if (update.mute !== undefined) input.mute = update.mute;
		if (update.delay_ms !== undefined) input.delay_ms = update.delay_ms;
		validateMockAudioMix(next.audio, true);
		applied.push({
			input_id: input.input_id,
			gain_db: input.gain_db ?? 0,
			mute: input.mute ?? false,
			delay_ms: input.delay_ms ?? 0,
		});
	}
	updateMockState({ engineStart: next });
	return { inputs: applied };
}

// Held `set-audio-mix` replies, oldest first. Functions cannot ride in the
// cloned mock state, so the resets release them instead (no call hangs).
const heldAudioMixReplies: Array<() => void> = [];

/**
 * `set-audio-mix` as the engine answers it: refused with the armed token before
 * anything applies, or applied on arrival, with the reply held while a test
 * holds replies. Backend tests call it in-process; no production path does.
 */
export async function replyMockAudioMix(
	params: SetAudioMixParams,
): Promise<SetAudioMixResult> {
	const refusal = getMockState().audioMixRefusal;
	let reply: () => SetAudioMixResult;
	try {
		if (refusal !== null) throw mockAudioMixInvalid(refusal);
		const result = setMockAudioMix(params);
		reply = () => result;
	} catch (error) {
		reply = () => {
			throw error;
		};
	}
	if (getMockState().audioMixHold)
		await new Promise<void>((release) => heldAudioMixReplies.push(release));
	return reply();
}

/** Test control: hold every reply; releasing the hold delivers the held ones in arrival order. */
export function holdMockAudioMixReplies(hold: boolean): void {
	updateMockState({ audioMixHold: hold });
	if (!hold) releaseHeldMockAudioMixReplies();
}

/** Test control: deliver the held reply at `index` (0 = oldest); false when there is none. */
export function releaseMockAudioMixReply(index = 0): boolean {
	const release = heldAudioMixReplies.splice(index, 1)[0];
	release?.();
	return release !== undefined;
}

export function releaseHeldMockAudioMixReplies(): void {
	for (const release of heldAudioMixReplies.splice(0)) release();
}

/** Test control: refuse every `set-audio-mix` with this engine token until cleared with null. */
export function refuseMockAudioMix(token: EngineAudioToken | null): void {
	if (token !== null && !ENGINE_AUDIO_TOKENS.includes(token))
		throw new Error(`not a cerastream audio refusal token: ${token}`);
	updateMockState({ audioMixRefusal: token });
}

/** The params of the last `start` request the mock engine received, admitted or refused. */
export function getMockLastStartParams(): StartParams | null {
	return getMockState().lastStartParams;
}

export function switchMockAudio(inputId: string): {
	active_audio_input: string;
} {
	const { streaming, engineStart } = getMockState();
	if (streaming.isActive && engineStart?.audio?.inputs) {
		throw new CerastreamRpcError(
			-32602,
			"invalid params: audio-mix-active: switch-audio is unavailable while mixing inputs",
			"cerastream.params.invalid",
			null,
			{ code: "cerastream.params.invalid" },
		);
	}
	if (streaming.isActive && engineStart) {
		// A switch invalidates the picker binding, not the launch-time off flag.
		updateMockState({ engineAudioSources: undefined });
		followLiveAudio({
			audio_silenced: inputId === "silence",
			auto_audio: undefined,
		});
		broadcastMsg("status", { active_audio: null, ...clearAutoAudioStatus() });
	}
	return { active_audio_input: inputId };
}

export function changeMockComposition(
	composition: CompositionConfig,
): ChangeConfigResult {
	const state = getMockState();
	const current = state.engineStart;
	if (!shouldUseMocks() || !getStreamingStats().isActive || !current) {
		throw new CerastreamRpcError(
			RPC_ERROR_NUMERIC["cerastream.state.not_streaming"],
			"no active stream",
			"cerastream.state.not_streaming",
			null,
			{ code: "cerastream.state.not_streaming" },
		);
	}
	const attempt = state.engineChangeCounter + 1;
	const attemptId = `cc-${attempt}`;
	updateMockState({ engineChangeCounter: attempt });
	const health = getMockHealth();
	if (
		state.engineKnownGoodCandidate &&
		health.processAlive &&
		health.framesAdvancing &&
		health.frameCount >= 2 &&
		health.activeLinks === 0
	) {
		// With no egress counter, only the native links-down gate is provable.
		updateMockState({
			engineKnownGood: structuredClone(state.engineKnownGoodCandidate),
			engineKnownGoodAudioSources: state.engineAudioSources,
			engineKnownGoodCandidate: null,
		});
	}
	const compositionPrimary = validateMockComposition(
		{
			...current,
			composition,
			input_id: current.composition
				? (getMockState().engineCompositionPrimaryInputId ?? undefined)
				: current.input_id,
		},
		getMockEngineCapabilities().caps,
		getMockEngineDevices().devices,
	);
	const parsed = compositionConfigSchema.safeParse(composition);
	if (!parsed.success) throw mockParamsInvalid(parsed.error.message);
	const next = { ...current, composition: structuredClone(parsed.data) };
	if (current.composition) {
		updateMockState({
			engineStart: next,
			engineCompositionPrimaryInputId: compositionPrimary,
		});
		return { attempt_id: attemptId, phase: "applied", state: "streaming" };
	}
	const good = state.engineKnownGood;
	const currentSources = state.engineAudioSources;
	setStreamingState(false);
	try {
		admitMockStart(next, () => currentSources);
		updateMockState({
			engineKnownGood: structuredClone(next),
			engineKnownGoodAudioSources: currentSources,
			engineKnownGoodCandidate: null,
		});
		return { attempt_id: attemptId, phase: "applied", state: "streaming" };
	} catch (error) {
		if (!(error instanceof CerastreamRpcError)) throw error;
		const cause = error.message;
		if (!good) {
			return {
				attempt_id: attemptId,
				phase: "rollback_failed",
				state: "idle",
				reason: `${cause}; no_known_good`,
			};
		}
		try {
			admitMockStart(good, () => state.engineKnownGoodAudioSources);
		} catch (rollbackError) {
			if (!(rollbackError instanceof CerastreamRpcError)) throw rollbackError;
			return {
				attempt_id: attemptId,
				phase: "rollback_failed",
				state: "idle",
				reason: `${cause}; rollback: ${rollbackError.message}`,
			};
		}
		updateMockState({ engineKnownGoodCandidate: null });
		return {
			attempt_id: attemptId,
			phase: "reverted",
			state: "streaming",
			reason: cause,
		};
	}
}

// shortcut: the in-repo @ceraui/cerastream does not export this feature token
// yet; import it from the bindings once a pinned release does.
const AUDIO_IDLE_INPUT_METERS_FEATURE = "audio-idle-input-meters";

/**
 * Synthetic readings follow the real post-gain/post-mute meter placement. Idle,
 * every attached audio input reads at unity, but only when the scenario
 * advertises idle input meters; otherwise none, as today's engine reports.
 */
export function getMockAudioInputLevels(
	rms: number[],
	peak: number[],
): AudioInputLevel[] {
	if (!shouldUseMocks()) return [];
	if (!getStreamingStats().isActive) {
		if (
			!resolveScenarioCapabilities().features?.includes(
				AUDIO_IDLE_INPUT_METERS_FEATURE,
			)
		)
			return [];
		return getMockEngineDevices()
			.devices.filter((device) => device.media_class === "audio")
			.map((device) => ({
				input_id: device.input_id,
				channels: rms.length,
				rms_db: [...rms],
				peak_db: [...peak],
			}));
	}
	return (getMockState().engineStart?.audio?.inputs ?? []).map((input) => {
		const level = (db: number) =>
			input.mute ? -1_000_000 : db + (input.gain_db ?? 0);
		return {
			input_id: input.input_id,
			channels: rms.length,
			rms_db: rms.map(level),
			peak_db: peak.map(level),
		};
	});
}

/**
 * Stop mock streaming (for testing)
 */
export function stopMockStreaming(): void {
	if (!shouldUseMocks()) {
		return;
	}
	setStreamingState(false);
}

/**
 * Check if we should mock streaming
 */
export function shouldMockStreaming(): boolean {
	return shouldUseMocks();
}

/**
 * Mock RESOLVED runtime encode (cerastream `active_encode` status field), null
 * when idle. A NETWORK-ingest source (rtmp/srt) reports `input_codec` (RTMP=h264,
 * SRT=h265) since the engine always transcodes it — driving the Live transcode
 * chip in dev; a capture source omits it (older-engine degradation, no chip).
 * Every source then reports the picture shape that runs ({@link withMockPictureShape}).
 */
export function getMockActiveEncode(): ActiveEncode | null {
	if (!shouldUseMocks()) {
		return null;
	}
	if (!getStreamingStats().isActive) {
		return null;
	}
	const sourceId = getConfig().source;
	const origin = sourceId
		? getSourcesMessage().sources.find((s) => s.id === sourceId)?.origin
		: undefined;
	const encode: ActiveEncode =
		origin === "network"
			? {
					codec: "h265",
					resolution: "1920x1080",
					framerate: 30,
					active_input: sourceId,
					input_codec: sourceId === "srt" ? "h265" : "h264",
					route_reason: "adaptive-active",
				}
			: { ...FULL_PROFILE_ACTIVE_ENCODE };
	return withMockPictureShape(withMockOrientedCapture(encode));
}

/**
 * The camera mode a Start's orientation opens, as the engine picks it: in the
 * device's own family for the requested format, under the requested resolution
 * and frame rate. `undefined` when no mode qualifies (the engine's refusal).
 */
function mockOrientedCapture(params: StartParams): OrientedCapture | undefined {
	const orientation = params.source_orientation;
	if (orientation === undefined) return undefined;
	const device = getMockEngineDevices().devices.find(
		(entry) => entry.input_id === params.input_id,
	);
	const family = device?.modes?.find(
		(mode) => mode.pipeline_kind === (params.input_mode ?? device.kind),
	);
	const resolution =
		params.resolution === undefined
			? undefined
			: fromEngineResolution(params.resolution);
	return resolveOrientedCapture(
		groupDeviceCaps(family?.caps ?? device?.caps ?? []),
		orientation,
		// The size the engine encodes when a Start names none.
		{ resolution, framerate: params.framerate, defaultResolution: "1080p" },
	);
}

/**
 * The size a match-feed Start locks: the shape of the camera's picture, filling
 * the requested tier. `undefined` without a picture to measure, as from the mock's
 * network inputs, which nobody sends to.
 */
function mockMatchedSize(params: StartParams): string | undefined {
	if (params.pipeline === "rtmp" || params.pipeline === "srt") return undefined;
	const { width, height } = mockOrientedCapture({
		...params,
		source_orientation: params.source_orientation ?? "landscape",
	}) ?? { width: 16, height: 9 };
	const [long = 0, short = 0] = (params.resolution ?? "1920x1080")
		.split("x")
		.map(Number);
	const [maxWidth, maxHeight] = width < height ? [short, long] : [long, short];
	const scale = Math.min(maxWidth / width, maxHeight / height);
	const even = (side: number) => 2 * Math.round((side * scale) / 2);
	return `${even(width)}x${even(height)}`;
}

/**
 * A camera started with an orientation reports the mode it actually opened
 * (`capture.active_source`) beside the output the operator asked for, which the
 * orientation never changes, as the engine does. Every other start is as before.
 */
function withMockOrientedCapture(encode: ActiveEncode): ActiveEncode {
	const start = getMockState().engineStart;
	const inputId = start?.input_id;
	const capture = start === null ? undefined : mockOrientedCapture(start);
	if (
		start === null ||
		inputId === undefined ||
		inputId !== getConfig().source ||
		capture === undefined
	)
		return encode;
	const resolution = start.resolution ?? encode.resolution;
	const framerate = start.framerate ?? encode.framerate;
	return {
		...encode,
		active_input: inputId,
		resolution,
		framerate,
		capture: {
			state: "normal",
			live_inputs: [inputId],
			degraded_inputs: [],
			active_source: {
				input_id: inputId,
				width: capture.width,
				height: capture.height,
				framerate: capture.framerate,
				retimed: capture.framerate !== framerate,
				rescaled: `${capture.width}x${capture.height}` !== resolution,
			},
			failover_rate_policy: start.failover_rate_policy ?? "retime",
		},
	};
}

/**
 * A mock engine that advertises `picture-shape` was named at Start the shape
 * that runs, as CeraUI names it on every Start, so it reports that shape, its
 * tier and the size it locked: upright for vertical, measured for match-feed.
 */
function withMockPictureShape(encode: ActiveEncode): ActiveEncode {
	if (getLastCapabilities()?.features?.includes(PICTURE_SHAPE_FEATURE) !== true)
		return encode;
	const config = getConfig();
	const start = getMockState().engineStart;
	const shape =
		start?.picture_shape ??
		effectivePictureShape(config.picture_shape, {
			takesShape: true,
			twoCameras: config.composition != null,
		});
	const [width, height] = encode.resolution.split("x");
	return {
		...encode,
		picture_shape: shape,
		tier: fromEngineResolution(encode.resolution) ?? encode.resolution,
		resolution:
			start?.locked_size ??
			(shape === "vertical" ? `${height}x${width}` : encode.resolution),
	};
}

/**
 * Mock REALIZED preview encoder (cerastream `status.preview_encoder_realized`),
 * null when idle. Session-scoped by construction: the field simply stops arriving
 * once the stream stops, which is what CeraUI's stop-edge retraction relies on.
 *
 * The realization is derived from the two facts the engine derives it from — the
 * board's published capability and the persisted operator request — rather than
 * hard-coded, so dev mode stays consistent with whatever the toggle last wrote.
 * A board with no capability realizes software and reports NO `selected_element`
 * and NO `fallback_reason`: it never had a hardware encoder to fall back from,
 * and inventing a fallback there would tell an operator their board failed at
 * something it never claimed.
 */
export function getMockPreviewEncoderRealized(): PreviewEncoderRealized | null {
	if (!shouldUseMocks()) {
		return null;
	}
	if (!getStreamingStats().isActive) {
		return null;
	}
	const capable = resolveScenarioCapabilities().fullProfile === true;
	if (!capable) {
		return { realized_element: MOCK_PREVIEW_SW_ELEMENT, mode: "software" };
	}
	if (getConfig().previewEncode !== "hardware") {
		return {
			selected_element: MOCK_PREVIEW_HW_ELEMENT,
			realized_element: MOCK_PREVIEW_SW_ELEMENT,
			mode: "software",
		};
	}
	return {
		selected_element: MOCK_PREVIEW_HW_ELEMENT,
		realized_element: MOCK_PREVIEW_HW_ELEMENT,
		mode: "hardware",
	};
}

/**
 * Format streaming stats for display
 */
export function formatMockStreamingStats(): Record<string, string> {
	if (!shouldUseMocks()) {
		return {};
	}

	const stats = getStreamingStats();
	if (!stats.isActive) {
		return {};
	}

	return {
		"Stream bitrate": `${(stats.bitrate / 1000).toFixed(1)} Mbps`,
		"SRT latency": `${stats.srtLatency.toFixed(0)} ms`,
		"Packet loss": `${stats.packetLoss.toFixed(2)}%`,
		"Connected relays": stats.connectedRelays.toString(),
	};
}

// ─── cerastream Tier-2 structured-error injection (Task 16) ───────────────────

/**
 * A cerastream Tier-2 structured error class — exactly the engine's runtime
 * error codes (`RuntimeErrorEvent["code"]`), so the mock can never invent a code
 * the real engine does not emit.
 */
export type CerastreamTier2Error = ProcessErrorCode;

// Canonical emitting source per Tier-2 code, mirroring the real engine contract:
// srtla-bonding failures originate from the srtla process; capture / pipeline /
// SRT-transport (state-transition) failures originate from the engine. The
// exhaustive Record turns a binding-side code addition into a compile error here.
const TIER2_ERROR_SOURCE: Record<ProcessErrorCode, ProcessErrorSource> = {
	srtla_initial_connect_failed: "srtla",
	srtla_no_connections: "srtla",
	capture_audio_error: "engine",
	capture_video_error: "engine",
	capture_unrecoverable: "engine",
	pipeline_stall: "engine",
	srt_connect_failed: "engine",
	srt_connection_lost: "engine",
};

/**
 * Drive a cerastream Tier-2 structured error into the mock streaming state so a
 * test can exercise the backend's structured error-mapping path. Builds the real
 * `RuntimeErrorEvent` wire shape (correct source per the contract) and records it
 * as the injected error. No-op (returns null) unless the mock service is active.
 */
export function injectMockStreamError(
	errorClass: CerastreamTier2Error,
	reason?: string,
): RuntimeErrorEvent | null {
	if (!shouldUseMocks()) {
		return null;
	}
	const previous = getMockState().injectedStreamError;
	const event: RuntimeErrorEvent = {
		type: "error",
		seq: previous ? previous.seq + 1 : 0,
		code: errorClass,
		source: TIER2_ERROR_SOURCE[errorClass],
		...(reason !== undefined ? { reason } : {}),
	};
	setMockStreamError(event);
	return event;
}

/** The currently injected Tier-2 error event, or null when none / mocks inactive. */
export function getInjectedMockStreamError(): RuntimeErrorEvent | null {
	if (!shouldUseMocks()) {
		return null;
	}
	return getMockState().injectedStreamError;
}

/** Clear any injected Tier-2 error. No-op unless the mock service is active. */
export function clearMockStreamError(): void {
	if (!shouldUseMocks()) {
		return;
	}
	setMockStreamError(null);
}

// ─── Network-ingest gateway active state (Task 17) ────────────────────────────

/**
 * Drive the dev/mock active state of a network-ingest gateway (rtmp/srt) so a
 * test can exercise both sides of the streaming.start gateway gate without a real
 * ingest server. No-op unless the mock service is active.
 */
export function setMockGatewayActive(
	kind: RequiresGateway,
	active: boolean,
): void {
	if (!shouldUseMocks()) {
		return;
	}
	updateMockState({
		gatewayActive: { ...getMockState().gatewayActive, [kind]: active },
	});
}

/** Whether the given network-ingest gateway is active in dev/mock (false when mocks inactive). */
export function isMockGatewayActive(kind: RequiresGateway): boolean {
	if (!shouldUseMocks()) {
		return false;
	}
	// Operator desired-state wins over the mock unit flag, exactly as the real
	// probe (buildGatewayProbe) ANDs service_active with !operator_disabled — so a
	// protocol disabled in Settings can never pass the start-gate (Task 7).
	if (!readIngestDesired(getConfig())[kind]) {
		return false;
	}
	return getMockState().gatewayActive[kind] === true;
}
