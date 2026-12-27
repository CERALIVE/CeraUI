/**
 * sourceSummary — pure helpers for the unified Source surface (Task 8).
 *
 * The Live destination's "Source" section composes the existing hotplug video
 * picker with the pipeline-reported audio sources and a compact capability
 * summary. These derivations are PURE (no runes, no RPC, no Svelte) so the
 * single-vs-multiple audio rendering decision and the capability summary can be
 * unit-tested in isolation, and the component stays presentational.
 */
import { intersectCaps, type VideoSourceCap } from "@ceraui/rpc";
import type {
	ActiveEncode,
	AudioSource,
	CapabilitiesMessage,
	ConfigMessage,
	StatusResponse,
	StreamSource,
} from "@ceraui/rpc/schemas";
import {
	AUDIO_SOURCE_AUTO,
	fromEngineResolution,
	normalizeResolutionToRung,
} from "@ceraui/rpc/schemas";

import {
	axisCeiling,
	resolveActiveMediaType,
	resolveDeviceModes,
	STREAMING_MODE,
	scopeModesToMediaType,
} from "$lib/components/streaming/ValidationAdapter";

import { captureRate, isCaptureStandby } from "./capture-failover";
import { isChosenSource } from "./effective-source";

/**
 * How the audio-source control should render:
 * - `none`     → no pipeline-reported sources; show an explanatory placeholder.
 * - `single`   → exactly one source; render READ-ONLY (no misleading dropdown).
 * - `multiple` → 2+ sources; render a selectable control (pre-start only).
 */
export type AudioSourceMode = "none" | "single" | "multiple";

export function resolveAudioSourceMode(
	sources: readonly string[],
): AudioSourceMode {
	if (sources.length === 0) return "none";
	return sources.length === 1 ? "single" : "multiple";
}

/**
 * The effective audio source to display: the explicit selection when present
 * and still reported, otherwise the lone source in single mode (which the
 * operator cannot change, so it is implicitly active).
 */
export function resolveDisplayedAudioSource(
	selected: string | undefined,
	sources: readonly string[],
): string | undefined {
	if (selected && sources.includes(selected)) return selected;
	if (sources.length === 1) return sources[0];
	return selected || undefined;
}

// The two pseudo-source wire ids (byte-equal to the backend `config.asrc`
// sentinels). Used to derive the typed model from a legacy `asrcs` string list
// when the backend does not carry `audio_sources`.
export const AUDIO_SOURCE_NO_AUDIO = "No audio";
const AUDIO_SOURCE_PIPELINE_DEFAULT = "Pipeline default";

/**
 * The typed audio-source list, from the backend `audio_sources` when present, or
 * derived from the legacy `asrcs` string list (older backend) — mirroring the
 * backend `deriveAudioSources` mapping so the frontend model is identical either
 * way. `id` stays byte-equal to the `asrcs` entry, so `config.asrc` is unchanged.
 */
export function resolveAudioSourceList(
	audioSources: readonly AudioSource[] | undefined,
	asrcs: readonly string[],
): AudioSource[] {
	if (audioSources && audioSources.length > 0) return [...audioSources];
	return asrcs.map((id): AudioSource => {
		if (id === AUDIO_SOURCE_NO_AUDIO) {
			return { id, kind: "none", labelKey: "audio.sources.noAudio" };
		}
		if (id === AUDIO_SOURCE_PIPELINE_DEFAULT) {
			return {
				id,
				kind: "pipeline_default",
				labelKey: "audio.sources.pipelineDefault",
			};
		}
		return { id, kind: "device" };
	});
}

/**
 * Split the typed list into device entries (kept in backend priority order —
 * meaningful, never reordered) and the pseudo-sources, which the picker groups at
 * the END of the list, visually muted.
 */
export function groupAudioSources(list: readonly AudioSource[]): {
	devices: AudioSource[];
	pseudo: AudioSource[];
} {
	const devices: AudioSource[] = [];
	const pseudo: AudioSource[] = [];
	for (const entry of list) {
		if (entry.kind === "device") devices.push(entry);
		else pseudo.push(entry);
	}
	return { devices, pseudo };
}

// Uppercase transport tag rendered beside the product name (`RØDE NT-USB · USB`).
// Bluetooth abbreviates to BT; onboard reads "Onboard".
const AUDIO_TRANSPORT_TAG: Record<
	NonNullable<AudioSource["transport"]>,
	string
> = {
	usb: "USB",
	hdmi: "HDMI",
	bluetooth: "BT",
	onboard: "Onboard",
};

/**
 * Physical transports that mean "pluggable external accessory" rather than an
 * onboard SoC block. Sourced from the engine's `transport` field (cerastream
 * PR #69), NEVER re-derived from bus-path string matching.
 */
const EXTERNAL_AUDIO_TRANSPORTS: ReadonlySet<
	NonNullable<AudioSource["transport"]>
> = new Set(["usb", "bluetooth"]);

/**
 * Whether an audio entry is a pluggable external accessory. Informational only —
 * it drives a read-only "External" badge, never a gate or a rename affordance.
 */
export function isExternalAudioSource(entry: AudioSource): boolean {
	return (
		entry.kind === "device" &&
		entry.transport !== undefined &&
		EXTERNAL_AUDIO_TRANSPORTS.has(entry.transport)
	);
}

/**
 * Display label for an audio-source entry. Preference order:
 *   1. `<product_name> · <TRANSPORT>` (device-quality-wave2 Todo 22) — the real
 *      engine product name + its transport tag; the transport is appended only
 *      when a product name is present (a bare tag is meaningless).
 *   2. `entry.label` — the cleaned hardware name resolved by the backend (T4);
 *      NEVER translated. Onboard cards get a static rule-based name here.
 *   3. `entry.labelKey` — the translated pseudo-source label (Auto / No audio /
 *      Pipeline default).
 *   4. `entry.id` — the raw wire id, for a legacy device entry with no label.
 *
 * There is deliberately no operator-rename tier: CeraUI exposes no way to type a
 * custom name for a device.
 */
export function audioSourceLabel(
	entry: AudioSource,
	t: (key: string) => string,
): string {
	if (entry.product_name !== undefined && entry.product_name.length > 0) {
		const tag =
			entry.transport !== undefined
				? AUDIO_TRANSPORT_TAG[entry.transport]
				: undefined;
		return tag !== undefined
			? `${entry.product_name} \u00b7 ${tag}`
			: entry.product_name;
	}
	return entry.label ?? (entry.labelKey ? t(entry.labelKey) : entry.id);
}

/**
 * The name of the device a level is a reading OF, or `undefined` when the engine
 * named nothing this device lists.
 *
 * Joined on `stable_id`, which is what the engine puts in `source.identity`. An
 * identity it publishes no source row for yields NOTHING — never the raw id,
 * which would print `card:USB Audio` at an operator.
 */
export function meteredAudioLabel(
	identity: string | undefined,
	audioSourceEntries: readonly AudioSource[],
	t: (key: string) => string,
): string | undefined {
	if (identity === undefined || identity === "") return undefined;
	const entry = audioSourceEntries.find(
		(candidate) => candidate.stable_id === identity,
	);
	return entry === undefined ? undefined : audioSourceLabel(entry, t);
}

/**
 * Resolve a SAVED audio selection (an old asrc-key OR the new `stable_id`) to the
 * matching current entry — the migration shim (device-quality-wave2 Todo 22). A
 * pre-upgrade `config.asrc` (the asrc-key id) keeps resolving after the identity
 * scheme change, and a `stable_id` resolves once the UI binds selection to it.
 * Match order: exact `stable_id` → exact `id`. Returns `undefined` when the saved
 * selection matches no current entry (a device that is no longer present).
 */
export function resolveAudioSelection(
	saved: string | undefined,
	sources: readonly AudioSource[],
): AudioSource | undefined {
	if (saved === undefined) return undefined;
	return (
		sources.find((s) => s.stable_id !== undefined && s.stable_id === saved) ??
		sources.find((s) => s.id === saved)
	);
}

/**
 * The value the audio-source `<Select>` binds to for an entry: the reboot-stable
 * `stable_id` when present (device-quality-wave2 Todo 22), else the wire `id`. The
 * persisted `config.asrc` stays the wire `id` — `audioSelectionWireId` maps a
 * selected value back to it, so the engine ALSA path is unchanged.
 */
export function audioSelectionValue(entry: AudioSource): string {
	return entry.stable_id ?? entry.id;
}

/**
 * Map an audio `<Select>` value (a `stable_id` or a wire `id`) back to the wire
 * `id` persisted as `config.asrc`. Falls back to the value itself when it matches
 * no entry (a pseudo-source or a legacy id has no `stable_id`).
 */
export function audioSelectionWireId(
	value: string,
	sources: readonly AudioSource[],
): string {
	return resolveAudioSelection(value, sources)?.id ?? value;
}

/**
 * The FE-injected "Auto" audio-source entry (plan decision 2b). The backend NEVER
 * emits an `auto`-kind entry — this is a frontend-only affordance that opts the
 * device into the T5 auto-resolution path by writing `asrc = AUDIO_SOURCE_AUTO`.
 * `id` is byte-equal to the wire sentinel so `config.asrc === AUDIO_SOURCE_AUTO`.
 */
export const AUTO_AUDIO_SOURCE_ENTRY: AudioSource = {
	id: AUDIO_SOURCE_AUTO,
	kind: "auto",
	labelKey: "audio.sources.auto",
};

/**
 * Prepend the FE-injected Auto entry so it renders FIRST in the picker, above the
 * device entries. Deduped defensively: if a (future) backend ever emitted an Auto
 * entry, the injected one still wins and there is never a duplicate.
 */
export function withAutoAudioEntry(
	entries: readonly AudioSource[],
): AudioSource[] {
	return [
		AUTO_AUDIO_SOURCE_ENTRY,
		...entries.filter((entry) => entry.id !== AUDIO_SOURCE_AUTO),
	];
}

/**
 * The three T5 resolution fields carried on the `status` broadcast. Structural
 * subset of `StatusResponse` so any status object satisfies it — the consumer
 * passes `getStatus()` verbatim. All nullable/optional: null/absent = no Auto
 * resolution yet, or an old backend that never broadcasts these fields.
 */
export type ResolvedAudioStatus = Pick<
	StatusResponse,
	| "resolved_asrc"
	| "resolved_asrc_reason"
	| "resolved_asrc_candidates"
	| "pending_audio_follow_asrc"
	| "audio_mix_active"
>;

function autoLabel(label: string, t: (key: string) => string): string {
	return `${t("live.summary.autoPrefix")} ${t("live.summary.autoResolvedSep")} ${label}`;
}

/** A picker key can be reused. Only a row from this launch can supply metadata. */
export function runningAudioSource(
	status: StatusResponse | undefined,
): AudioSource | undefined {
	const source = status?.active_audio?.source;
	if (
		!status?.is_streaming ||
		(status.stream_lifecycle && status.stream_lifecycle !== "streaming") ||
		status.audio_off_active !== false ||
		status.audio_mix_active !== false ||
		status.active_audio?.inputs !== null ||
		source?.kind !== "device"
	)
		return undefined;
	if (!status.resolved_asrc_reason) return source;
	return status.resolved_asrc === source.id &&
		(status.resolved_asrc_reason === "usb-same-device" ||
			status.resolved_asrc_reason === "hdmi" ||
			status.resolved_asrc_reason === "camlink")
		? source
		: undefined;
}

/** A reused picker key cannot establish that the launched microphone returned. */
export function runningAudioPresence(
	status: StatusResponse | undefined,
	entries: readonly AudioSource[],
) {
	const source = runningAudioSource(status);
	if (!source) return undefined;
	const listed = entries.find(
		(entry) =>
			entry.kind === "device" &&
			(source.stable_id
				? entry.stable_id === source.stable_id
				: entry.id === source.id),
	);
	// A key-only roster cannot confirm or disprove the identity at that key.
	const unknown =
		entries.length === 0 ||
		entries.some((entry) => entry.id === source.id && !entry.stable_id);
	return { source, id: listed?.id, lost: !listed && !unknown };
}

/** The running launch owns these facts. A later save only changes the next Start. */
export function runningAudioLabel(
	status: StatusResponse | undefined,
	t: (key: string) => string,
): string | undefined {
	if (!status?.is_streaming) return undefined;
	const {
		audio_off_active: off,
		audio_mix_active: mix,
		resolved_asrc: id,
		resolved_asrc_reason: reason,
	} = status;
	const unknown = () => t("settings.audioDelayLive.unconfirmedSource");
	if (status.stream_lifecycle && status.stream_lifecycle !== "streaming")
		return unknown();
	const active = status.active_audio;
	if (mix) return off ? unknown() : t("live.audioMixer.error.audio_mix_active");
	if (off) return t("audio.sources.noAudio");
	if (active === null) return unknown();
	const source = runningAudioSource(status);
	if (source) {
		const label = audioSourceLabel(source, t);
		return reason ? autoLabel(label, t) : label;
	}
	if (active?.source || active?.inputs) return unknown();
	if (!reason) return active === undefined ? undefined : unknown();
	if (off !== false || mix !== false) return unknown();
	if (reason === "embedded") return t("live.source.audioEmbedded");
	if (
		reason === "no-same-device-audio" ||
		reason === "ambiguous-same-device-audio"
	)
		return id === null ? autoLabel(t("audio.sources.noAudio"), t) : unknown();
	if (!id) return unknown();
	if (reason === "no-capture-audio")
		return autoLabel(t("audio.sources.noAudio"), t);
	if (reason === "pipeline-default")
		return autoLabel(t("audio.sources.pipelineDefault"), t);
	// A legacy Auto result proves the picker key, not its current occupant.
	return active === undefined ? autoLabel(id, t) : unknown();
}

/**
 * The typed states Auto reports INSTEAD of naming a usable device.
 *
 * `ambiguous` / `none` are the USB/UVC same-device pair: several audio devices on
 * the camera's own physical device, or none at all. Both REQUIRE a manual pick —
 * the device deliberately refuses to guess across physical devices (cerastream
 * ADR-0008 §6).
 *
 * `no-capture` is the HDMI/Cam Link refusal (`no-capture-audio`): the port's own
 * audio card is enumerated but owns no capture PCM, so there is no audio to be
 * had from it and Auto has fallen back to an explicit video-only stream. It is
 * NOT a prompt — nothing the operator picks makes that card record — so its band
 * explains rather than asks.
 *
 * All three must band. The one thing none of them may do is fall through to the
 * `current` em-dash, which reads as "still resolving".
 */
export type SameDeviceAudioState = "ambiguous" | "none" | "no-capture";

/** The single resolved-audio display model every consuming surface renders from. */
export interface ResolvedAudioDisplay {
	/**
	 * `"Auto → {label}"` when Auto is the ACTIVE selection AND the backend has
	 * resolved a concrete device (`resolved_asrc` non-null). `undefined` when Auto
	 * is not active (stale-value gate) or Auto is active but genuinely unresolved
	 * (null `resolved_asrc` WITHOUT the embedded reason — e.g. an old backend).
	 */
	current: string | undefined;
	/** The deferred live-follow target label (T7's `pending_audio_follow_asrc`). */
	pending: string | undefined;
	/** `true` when the resolution reason is `embedded` (network-ingest muxed audio). */
	embedded: boolean;
	/**
	 * The typed same-device non-resolution, when Auto reported one. `undefined`
	 * whenever Auto is not the active selection (the same stale-value gate that
	 * governs `current`), so a leftover broadcast can never band a manual pick.
	 */
	sameDeviceState: SameDeviceAudioState | undefined;
	/** Labels of the same-device candidates behind an `ambiguous` state. */
	sameDeviceCandidates: string[];
}

/**
 * The ONE owner of the resolved-audio display (Metis F12 + Oracle R5-1/R9-1). Pure;
 * every surface — SourceSection, AudioDialog's read-only line, (later)
 * LiveSummaryStrip — routes through this rather than re-deriving it.
 *
 * STALE-VALUE GATE (Oracle R11): `current` is ALWAYS `undefined` when
 * `config?.asrc !== AUDIO_SOURCE_AUTO`, REGARDLESS of what `status.resolved_asrc`
 * currently holds — a leftover broadcast value from a prior Auto session must never
 * render once the operator has picked an explicit device.
 *
 * The two null cases stay VISUALLY DISTINCT via `embedded`:
 *   • `{resolved_asrc:null, resolved_asrc_reason:'embedded'}` → `embedded:true`
 *     (surfaces the existing "Embedded audio" state).
 *   • `{resolved_asrc:null, resolved_asrc_reason:null/absent}` → `embedded:false`,
 *     `current:undefined` (the em-dash / old-backend state).
 */
export function resolvedAudioLabel(
	config: ConfigMessage | undefined,
	status: ResolvedAudioStatus | undefined,
	audioSourceEntries: readonly AudioSource[],
	t: (key: string) => string,
): ResolvedAudioDisplay {
	const embedded = status?.resolved_asrc_reason === "embedded";

	// Resolve an asrc key/id to a display label via the typed entries (the T4
	// hardware name wins through audioSourceLabel), else the raw id verbatim.
	const labelFor = (id: string): string => {
		const entry = audioSourceEntries.find((e) => e.id === id);
		return entry ? audioSourceLabel(entry, t) : id;
	};

	// The deferred live-follow target is independent of the stale gate — it is a
	// separate slot (T7's only writer; null until then, so this stays undefined).
	const pendingId = status?.pending_audio_follow_asrc;
	const pending = pendingId ? labelFor(pendingId) : undefined;

	if (config?.asrc !== AUDIO_SOURCE_AUTO) {
		return {
			current: undefined,
			pending,
			embedded,
			sameDeviceState: undefined,
			sameDeviceCandidates: [],
		};
	}

	const reason = status?.resolved_asrc_reason;
	const sameDeviceState: SameDeviceAudioState | undefined =
		reason === "ambiguous-same-device-audio"
			? "ambiguous"
			: reason === "no-same-device-audio"
				? "none"
				: reason === "no-capture-audio"
					? "no-capture"
					: undefined;
	const sameDeviceCandidates =
		sameDeviceState === "ambiguous"
			? (status?.resolved_asrc_candidates ?? []).map(labelFor)
			: [];

	const resolved = status?.resolved_asrc;
	const current = resolved ? autoLabel(labelFor(resolved), t) : undefined;
	return {
		current,
		pending,
		embedded,
		sameDeviceState,
		sameDeviceCandidates,
	};
}

/** Compact, structured capability summary for the ACTIVE source (Todo 11). */
export interface CapabilitySummary {
	/**
	 * Max resolution token (e.g. `1080p`, `2160p`) — the ACTIVE source's real
	 * ceiling (its device modes when present, else its platform-intersected
	 * override ceiling), falling back to the platform maximum only when no source
	 * resolves. Already display-ready.
	 */
	maxResolution: string | undefined;
	/** Highest framerate the ACTIVE source can drive (platform max on fallback). */
	maxFramerate: number | undefined;
	/** Engine encoder codecs (raw tokens, e.g. `h264`, `h265`) — encoder-level. */
	codecs: string[];
	/** Whether the encode path is hardware-accelerated on this board. */
	hardwareAccelerated: boolean;
	/** Whether the ACTIVE source exposes audio capture (any source on fallback). */
	audioSupported: boolean;
}

/**
 * Resolve the ACTIVE source's `VideoSourceCap` from the saved config. The
 * explicitly selected input wins (matched against the capability `sources[]` ids),
 * then the configured pipeline. Returns `undefined` when neither resolves to a
 * reported source — the summary then falls back to platform maxima.
 */
/** The rows without another camera that has the number of the chosen one. */
function withoutOtherCamera(
	rows: readonly StreamSource[] | undefined,
	config: ConfigMessage | undefined,
): readonly StreamSource[] | undefined {
	return rows?.filter(
		(row) => row.id !== config?.source || isChosenSource(row, config),
	);
}

/**
 * The ACTIVE row in the unified `sources` broadcast — the one that owns the mode
 * ladder the summary may read. Resolution order mirrors
 * {@link resolveActiveSourceCap}: the persisted `source` id, then the pinned
 * capture input, then the pipeline. Anything unmatched yields `undefined`, so the
 * caller falls back to the platform ceiling instead of inventing one.
 */
function resolveActiveStreamSource(
	rows: readonly StreamSource[] | undefined,
	config: ConfigMessage | undefined,
): StreamSource | undefined {
	const streamSources = withoutOtherCamera(rows, config);
	return (
		findSourceById(config?.source, streamSources) ??
		findSourceById(config?.selected_video_input, streamSources) ??
		findSourceById(config?.pipeline, streamSources)
	);
}

function resolveActiveSourceCap(
	sources: readonly VideoSourceCap[],
	config: ConfigMessage | undefined,
): VideoSourceCap | undefined {
	if (config?.selected_video_input) {
		const bySelected = sources.find(
			(s) => s.id === config.selected_video_input,
		);
		if (bySelected) return bySelected;
	}
	if (config?.pipeline) {
		return sources.find((s) => s.id === config.pipeline);
	}
	return undefined;
}

/**
 * Derive the compact capability summary from the engine capability broadcast and
 * the saved config. Returns `undefined` when no capabilities have been received
 * yet, so the caller can omit the summary rather than render misleading empty
 * values.
 *
 * Todo 11 — the chip ceiling is ACTIVE-SOURCE-truthful: when the configured
 * source resolves, `maxResolution`/`maxFramerate` reflect THAT source's real
 * ceiling (its `device_modes` intersected with the platform via the same
 * {@link intersectCaps}/{@link axisCeiling} path the EncoderDialog uses), and
 * `audioSupported` reflects THAT source's `supports_audio` — never "any source".
 * When no source resolves, it preserves the original platform-maxima behavior as
 * the fallback branch. Codecs stay encoder-level in both branches.
 *
 * The modes are scoped to the capture format the active source actually
 * negotiates (see `resolveActiveMediaType`), so a device advertising several
 * media types reports the ceiling of the ladder in play, not a cross-format
 * maximum no single format can reach.
 *
 * `streamSources` is the unified `sources` broadcast. It is what carries the
 * ACTIVE DEVICE's own mode ladder, and passing it is what keeps this chip honest:
 * the coarse `capabilities.device_modes` map this used to read had no per-device
 * answer when no input was pinned, so the old code unioned every kind-matched
 * device's ladder — the exact invention cerastream ADR-0008 §10 forbids. With it
 * omitted (or no row matching), the summary degrades to the platform-intersected
 * ceiling rather than guessing.
 */
export function deriveCapabilitySummary(
	caps: CapabilitiesMessage | undefined,
	config?: ConfigMessage | undefined,
	streamSources?: readonly StreamSource[] | undefined,
): CapabilitySummary | undefined {
	if (!caps) return undefined;

	const sources = caps.sources ?? [];
	const codecs = caps.encoder?.codecs ?? [];
	const hardwareAccelerated = caps.platform?.hardware_accelerated ?? false;

	const activeSource = resolveActiveSourceCap(sources, config);

	if (activeSource) {
		const activeStreamSource = resolveActiveStreamSource(streamSources, config);
		const activeMediaType = resolveActiveMediaType(activeStreamSource);
		const deviceModes = scopeModesToMediaType(
			resolveDeviceModes(activeStreamSource),
			activeMediaType,
		);
		const offered = intersectCaps(
			caps.platform,
			activeSource,
			STREAMING_MODE,
			deviceModes,
		);
		const ceiling = axisCeiling({
			offered,
			deviceModes,
			...(activeMediaType !== undefined ? { activeMediaType } : {}),
		});
		return {
			maxResolution:
				ceiling.resolution ?? (activeSource.default_resolution || undefined),
			maxFramerate:
				ceiling.framerate ?? (activeSource.default_framerate || undefined),
			codecs,
			hardwareAccelerated,
			audioSupported: activeSource.supports_audio,
		};
	}

	const framerates = sources
		.map((s) => s.default_framerate)
		.filter(
			(fps): fps is number => typeof fps === "number" && Number.isFinite(fps),
		);

	return {
		maxResolution: caps.platform?.max_resolution || undefined,
		maxFramerate: framerates.length ? Math.max(...framerates) : undefined,
		codecs,
		hardwareAccelerated,
		audioSupported: sources.some((s) => s.supports_audio),
	};
}

/** Format an engine codec token into a human-facing label (e.g. `h264` → `H.264`). */
export function formatCodec(codec: string): string {
	const normalized = codec.trim().toLowerCase();
	switch (normalized) {
		case "h264":
		case "avc":
			return "H.264";
		case "h265":
		case "hevc":
			return "H.265";
		case "av1":
			return "AV1";
		case "vp9":
			return "VP9";
		default:
			return codec.toUpperCase();
	}
}

/** SRTLA is the only wired bonded path — the transport-token floor. */
const SRTLA_TRANSPORT = "SRTLA";

/** Relay transport → display token. */
const TRANSPORT_TOKENS: Record<string, string> = {
	srtla: SRTLA_TRANSPORT,
	srt: "SRT",
	rist: "RIST",
};

/**
 * The active relay transport token for the configured destination. The selected
 * protocol wins only when the engine actually offers it (`caps.transports`);
 * otherwise we fall back to SRTLA — the sole always-wired bonded transport — so
 * the summary never claims a transport the engine can't honor. Pure; tolerates a
 * missing config or capability snapshot.
 */
export function resolveTransportToken(
	config: ConfigMessage | undefined,
	caps: CapabilitiesMessage | undefined,
): string {
	const protocol = config?.relay_protocol;
	const offered = caps?.transports;
	if (protocol && (!offered || offered.includes(protocol))) {
		return TRANSPORT_TOKENS[protocol] ?? protocol.toUpperCase();
	}
	return SRTLA_TRANSPORT;
}

/**
 * The ACTIVE encode configuration — what the device is actually doing (streaming)
 * or the saved config it will start with (idle). Distinct from the platform
 * CAPABILITY summary: these are settings, never the hardware ceiling.
 */
export interface ActiveSummary {
	/**
	 * `true` when the values are engine truth (`active_encode`, i.e. streaming);
	 * `false` when they are the saved config (idle). Engine truth WINS while
	 * streaming so a stale requested value is never shown as if it were active.
	 */
	live: boolean;
	/**
	 * Resolved source label — the REAL capture device name from the sources list
	 * when the active id resolves to a capture source, else the raw source/input id
	 * (engine `active_input`, else saved input/pipeline).
	 */
	source: string | undefined;
	/** Localized kind qualifier for an engine-owned session leg. */
	sourceLabelKey?: string;
	/** Display resolution — a token (`1080p`) when resolvable, else the raw `WxH`. */
	resolution: string | undefined;
	/** The live stream is vertical: its tier reads with the shape, never as a taller tier. */
	vertical?: true;
	/** The camera mode the engine opened, when it is not the output (a camera orientation, a backup). */
	capture?: { resolution: string; framerate: number };
	framerate: number | undefined;
	/** Human codec label (`H.265`); undefined when neither engine nor config set one. */
	codec: string | undefined;
	/** Incoming-codec label (`H.264`) for the transcode chip; set ONLY for a network source with a reported `input_codec` (else undefined). */
	inputCodec: string | undefined;
	/** `true` when the live session is a same-codec passthrough graph (engine `active_encode.passthrough`); undefined idle/legacy. */
	passthrough: boolean | undefined;
	/** Relay transport token (`SRTLA`). */
	transport: string;
}

/**
 * Resolve a source/input id to its display label: the REAL hardware `displayName`
 * when the id matches a capture source in the sources list, else the raw id
 * (coarse/virtual/network keep their id — this pure module has no translator).
 * With no sources list the id passes through unchanged (byte-identical fallback).
 */
function resolveSourceName(
	sourceId: string | undefined,
	sources: readonly StreamSource[] | undefined,
): string | undefined {
	if (!sourceId) return undefined;
	const match = findSourceById(sourceId, sources);
	if (match?.origin === "capture") return match.displayName;
	return sourceId;
}

/**
 * Find the row a source id names, accepting the `previousIds` aliases the
 * backend publishes when it PROVES (by stable hardware identity) that a device
 * re-enumerated under a new node path.
 *
 * Id PRECEDENCE is deliberately untouched — the engine's `active_input` still
 * wins over `config.source`, so a source the engine switched to and then lost
 * still reports lost. Only the LOOKUP is identity-aware, so an id that moved is
 * distinguished from an id that died instead of the two looking identical.
 */
export function findSourceById(
	sourceId: string | undefined,
	sources: readonly StreamSource[] | undefined,
): StreamSource | undefined {
	if (!sourceId) return undefined;
	return (
		sources?.find((entry) => entry.id === sourceId) ??
		sources?.find(
			(entry) =>
				entry.origin === "capture" &&
				entry.previousIds?.includes(sourceId) === true,
		)
	);
}

/** The `origin` of the active source id in the sources list, or undefined. */
function resolveSourceOrigin(
	sourceId: string | undefined,
	sources: readonly StreamSource[] | undefined,
): StreamSource["origin"] | undefined {
	if (!sourceId) return undefined;
	return findSourceById(sourceId, sources)?.origin;
}

/** The camera mode the engine opened, unless the output reads the same to an operator. */
function cameraCapture(encode: ActiveEncode): ActiveSummary["capture"] {
	const opened = encode.capture?.active_source;
	if (opened === undefined) return undefined;
	const resolution = `${opened.width}x${opened.height}`;
	const framerate = captureRate(opened.framerate);
	return resolution === encode.resolution &&
		framerate === captureRate(encode.framerate)
		? undefined
		: { resolution, framerate };
}

/**
 * Derive the active-encode summary, preferring engine truth (`activeEncode`,
 * present only while streaming) over the saved `config` (idle). Pure and
 * defensive: a missing config, active_encode, or capability snapshot degrades to
 * `undefined` fields (never a fabricated or capability-derived value), except the
 * transport token which always resolves (SRTLA floor). The `source` label resolves
 * to the REAL capture device name via the `sources` list when supplied.
 */
export function deriveActiveSummary(
	config: ConfigMessage | undefined,
	activeEncode: ActiveEncode | null | undefined,
	caps: CapabilitiesMessage | undefined,
	sources?: readonly StreamSource[] | undefined,
): ActiveSummary {
	const live = Boolean(activeEncode);

	// On standby the program is the engine's black leg, which is no source an
	// operator picked — the standby band says so, and the strip names nothing.
	const standby =
		live && isCaptureStandby(activeEncode?.capture, activeEncode?.active_input);

	// Order: engine `active_input` (streaming) → device-first `config.source` →
	// legacy `selected_video_input`/`pipeline`. A missing `source` falls through
	// byte-identically to the prior behavior.
	const sourceId = standby
		? undefined
		: live
			? (activeEncode?.active_input ??
				config?.source ??
				config?.selected_video_input ??
				config?.pipeline)
			: (config?.source ?? config?.selected_video_input ?? config?.pipeline);

	// A shaped stream names its tier: 1080x1920 is 1080p vertical, never 1440p. A
	// matched one names the size the engine locked, which no tier describes.
	const tier =
		activeEncode?.picture_shape === "match-feed"
			? undefined
			: activeEncode?.tier;
	const resolution = live
		? tier !== undefined
			? (normalizeResolutionToRung(tier) ?? tier)
			: (fromEngineResolution(activeEncode?.resolution ?? "") ??
				activeEncode?.resolution)
		: config?.resolution;
	const vertical = live && activeEncode?.picture_shape === "vertical";

	const framerate = live ? activeEncode?.framerate : config?.framerate;

	const codecToken = live ? activeEncode?.codec : config?.video_codec;

	const isNetworkSource =
		resolveSourceOrigin(sourceId || undefined, sources) === "network";
	const capture =
		live && activeEncode && !standby && !isNetworkSource
			? cameraCapture(activeEncode)
			: undefined;
	const inputCodecToken = live ? activeEncode?.input_codec : undefined;
	const sessionTarget = activeEncode?.switch_targets?.find(
		(target) => target.input_id === sourceId,
	);

	return {
		live,
		source: resolveSourceName(
			sourceId || undefined,
			live ? sources : withoutOtherCamera(sources, config),
		),
		...(sessionTarget?.kind === "synthetic"
			? { sourceLabelKey: "settings.sources.test" }
			: {}),
		resolution: resolution || undefined,
		...(vertical ? { vertical: true as const } : {}),
		...(capture === undefined ? {} : { capture }),
		framerate: typeof framerate === "number" ? framerate : undefined,
		codec: codecToken ? formatCodec(codecToken) : undefined,
		inputCodec:
			inputCodecToken && isNetworkSource
				? formatCodec(inputCodecToken)
				: undefined,
		passthrough: live ? activeEncode?.passthrough : undefined,
		transport: resolveTransportToken(config, caps),
	};
}
