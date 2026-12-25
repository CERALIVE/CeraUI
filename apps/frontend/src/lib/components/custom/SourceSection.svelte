<!--
  SourceSection.svelte — unified device-first source list (Task 13).

  ONE list rendering all four StreamSource origins from `getSources()`:
    • capture — a concrete engine device, shown by its REAL displayName under a
                kind icon (a RØDE UVC dongle shows "RØDE …" + a USB glyph, never the
                coarse "HDMI Capture" label — this is what kills the mislabel).
    • coarse  — a legacy / no-device-yet capability source: its labelKey-translated
                label, FULLY selectable (the old pipeline-picker behavior surfaced
                through the unified list). SELECTING one is a real operator state,
                but a quiet one — so a selected coarse row swaps its lime
                "Selected" affirmation for an amber warning treatment plus a
                "did you mean <connected device>?" pointer (see
                `$lib/streaming/coarse-source-hint`). Its "Not connected" state is
                never hidden or faked.
    • virtual — the single Test-pattern row (exactly once).
    • network — an rtmp/srt LAN ingest source with URL + QR/copy affordances,
                disabled-with-reason from `source.available` / `source.unavailableReason`
                (T2 routed that verdict through pipelineAvailability — NEVER re-derived
                here).

  Selecting any row writes `config.source` through the standard per-field-sync lock
  (beginFieldSync → setConfig → markFieldApplied with `result.applied`); the backend
  (T3) resolves the source id to the engine pipeline / input. Capture rows render in
  broadcast order. A lost capture device renders its state from `source.lost`.

  The audio selector block (embedded / read-only / selectable / none) stays exactly
  as before — audio devices are filtered out of `sources` by the backend, so this is
  the ONLY audio surface here. It also carries the inline `LiveAudioMeter`, so the
  level sits with the device it meters instead of in a separate page section.
-->
<script lang="ts">
import { m, resolveMessageKey } from '@ceraui/i18n/svelte';
import {
	DEVICE_KIND_TO_PIPELINE_ID,
	offersBothOrientations,
	orientationDeliverable,
} from '@ceraui/rpc';
import type {
	ActiveEncode,
	AudioSource,
	CapabilitiesMessage,
	CaptureStreamSource,
	ConfigMessage,
	DeviceKind,
	InputMode,
	NetworkStreamSource,
	SourceDegraded,
	SourceOrientation,
	SourcesMessage,
	StreamSource,
} from '@ceraui/rpc/schemas';
import { AUDIO_SOURCE_AUTO, SOURCE_ORIENTATION_FEATURE } from '@ceraui/rpc/schemas';
import {
	Activity,
	Cable,
	Check,
	ChevronRight,
	Columns3,
	Copy,
	QrCode,
	Radio,
	RectangleHorizontal,
	RectangleVertical,
	TriangleAlert,
	Unplug,
	Usb,
	Video,
	VideoOff,
	Volume2,
} from '@lucide/svelte';
import { toast } from 'svelte-sonner';
import Badge from '$lib/components/custom/Badge.svelte';
import InfoPopover from '$lib/components/custom/InfoPopover.svelte';
import LiveAudioMeter from '$lib/components/preview/LiveAudioMeter.svelte';
import { Button } from '$lib/components/ui/button';
import * as Card from '$lib/components/ui/card';
import * as Select from '$lib/components/ui/select';
import { copyToClipboard } from '$lib/helpers/clipboard';
import { rpc } from '$lib/rpc';
import {
	beginFieldSync,
	markFieldApplied,
	markFieldApplying,
	markFieldFailed,
} from '$lib/rpc/field-sync-state.svelte';
import {
	audioQualityChip,
	audioSourceUnavailableHintKey,
	audioSourceUnavailableReasonKey,
	isBluetoothAudioSource,
} from '$lib/streaming/bluetooth-audio-source';
import {
	captureModeOptions,
	governingInputMode,
	inputModeLabelKey,
} from '$lib/streaming/capture-modes';
import { deriveCoarseUnboundState } from '$lib/streaming/coarse-source-hint';
import {
	findChosenSource,
	hasEffectiveSource,
	isChosenSource,
} from '$lib/streaming/effective-source';
import { planAudioSelectionForSource } from '$lib/streaming/embedded-audio-selection';
import { captureModeCodecs } from '$lib/streaming/passthrough';
import {
	AUDIO_SOURCE_NO_AUDIO,
	audioSourceLabel,
	deriveActiveSummary,
	deriveCapabilitySummary,
	formatCodec,
	groupAudioSources,
	isExternalAudioSource,
	type ResolvedAudioStatus,
	resolveAudioSourceList,
	resolveAudioSourceMode,
	resolveDisplayedAudioSource,
	resolvedAudioLabel,
	withAutoAudioEntry,
} from '$lib/streaming/sourceSummary';
import AudioMixer from '$main/live/AudioMixer.svelte';

// Durable engineering note (public GitHub, gstlibuvcsrc repo) explaining how a
// UVC device's descriptors are read to decide whether it has hardware H.264 — the
// full decision tree behind the "Why MJPEG?" explainer. NEVER a `../` sibling path
// (Rule D: repos are self-contained).
const UVC_H264_DETECTION_DOC_URL =
	'https://github.com/CERALIVE/gstlibuvcsrc/blob/main/docs/notes/uvc-h264-detection.md';

interface Props {
	// ── Unified device-first source list (T6 getSources()) ──
	sources?: SourcesMessage | undefined;
	// ── Active-config truth — `config.source` is the selected source id ──
	config?: ConfigMessage | undefined;
	/** Engine `active_encode` — WINS while streaming (engine truth over requested). */
	activeEncode?: ActiveEncode | null | undefined;
	// ── Capability summary ──
	capabilities?: CapabilitiesMessage | undefined;
	isStreaming?: boolean;
	// ── Live input switch (capture rows, streaming only) — LiveView owns the RPC ──
	/** Engine `active_input` — the capture source the engine is currently running. */
	activeInput?: string | undefined;
	/** The capture source with an in-flight live switch (optimistic latch). */
	switchingInput?: string | undefined;
	/** Dispatch a live input switch (streaming-only capture-row affordance). */
	onSwitch?: (id: string) => void;
	// ── Audio (selection write owned by LiveView) ──
	audioSources?: string[];
	/** Typed audio-source model (status.audio_sources); falls back to `audioSources`. */
	audioSourceList?: AudioSource[] | undefined;
	selectedAudioSource?: string | undefined;
	onSelectAudioSource?: (id: string) => void;
	/**
	 * A source switch that ALSO retires or restores the device audio pick writes
	 * `asrc` in the same `setConfig` — so it is a second writer of a field
	 * `selectedAudioSource` is derived from, and the owner must be told or its
	 * value goes stale. Board-measured: the picker went on showing a mic the
	 * device had already replaced with `Auto`, which is the "picker lies about
	 * what is metered" defect one layer up.
	 */
	onAudioSelectionApplied?: (asrc: string) => void;
	/** T5 auto-resolution fields off the `status` broadcast (resolved/pending/embedded). */
	audioStatus?: ResolvedAudioStatus | undefined;
	/**
	 * Open the AudioDialog (codec + delay). The Source card is now the ONE audio
	 * surface (T11): the inline picker owns source selection, and this compact
	 * affordance opens the (unchanged) AudioDialog for the encoding knobs. Optional
	 * so the component still renders standalone in tests / federation contexts.
	 */
	onOpenAudioDialog?: () => void;
}

let {
	sources,
	config,
	activeEncode,
	capabilities,
	isStreaming = false,
	activeInput,
	switchingInput,
	onSwitch,
	audioSources = [],
	audioSourceList,
	selectedAudioSource,
	onSelectAudioSource,
	onAudioSelectionApplied,
	audioStatus,
	onOpenAudioDialog,
}: Props = $props();

// Capability summary (res / fps / codec / audio) — compact, telemetry-style.
const summary = $derived(deriveCapabilitySummary(capabilities, config, sources?.sources));
const capChips = $derived.by(() => {
	if (!summary) return [] as string[];
	const chips: string[] = [];
	if (summary.maxResolution) chips.push(summary.maxResolution);
	if (summary.maxFramerate) chips.push(`${summary.maxFramerate}fps`);
	for (const codec of summary.codecs) chips.push(formatCodec(codec));
	return chips;
});
// The capability cluster renders under the selected-source line rather than
// opposite the section title. It keeps its OWN condition — a board can report a
// ceiling before any config resolves — so the panel below is gated on the union
// and each line on its own fact.
const hasCapSummary = $derived(capChips.length > 0 || summary?.audioSupported === true);

// Active-config truth (Todo 23): engine `active_encode` while streaming, else the
// saved config. Distinct from the capability chips above — these are settings.
const activeSummary = $derived(
	deriveActiveSummary(config, activeEncode, capabilities, sources?.sources),
);
// The format alone (resolution, frame rate, codec), then the line with the source.
const settingParts = $derived.by(() => {
	const parts: string[] = [];
	if (activeSummary.resolution) parts.push(activeSummary.resolution);
	if (typeof activeSummary.framerate === 'number') parts.push(`${activeSummary.framerate}fps`);
	if (activeSummary.codec) parts.push(activeSummary.codec);
	return parts;
});
const activeParts = $derived.by(() => {
	const parts = activeSummary.source ? [activeSummary.source, ...settingParts] : [...settingParts];
	// Todo 12: the transport token is dropped from the IDLE active-config line —
	// the Destination/server row is the ONE idle surface that shows it.
	// `deriveActiveSummary` still emits `transport` for LiveCockpit's LIVE strip;
	// we filter it out only at this idle render call site, not in the shared
	// derivation's return shape.
	return parts;
});
const hasActiveConfig = $derived(
	activeSummary.live ||
		Boolean(activeSummary.source || activeSummary.resolution || activeSummary.codec),
);
// The settings alone, for the summary the selected option hosts: its own title
// already names the source, so the line never repeats it. With no saved format
// the device picks one, and the line says so in the Encoder dialog's own word.
const activeSettings = $derived(
	settingParts.length > 0 ? settingParts : [m["live.encoder.format.automaticUnknown"]()],
);

// Every "?" inside an option is a real 44 px box at every width, kept 8 px from
// every other control (DESIGN.md TT-2): its hit area is then its box, beside
// its neighbours. The touch layout's ::after overlay on the 24 px icon used to
// reach 10 px into the select button and the capture-format buttons.
const HELP_TARGET = 'sm:min-h-11 sm:min-w-11 sm:p-2.5';

type OptionHelp = {
	testId: string;
	title: string;
	body: string;
	learnMoreLabel?: string;
	learnMoreUrl?: string;
};
// Every "?" an option carries beside its select, in one list: the slot renders
// these, so it can never be shown empty or miss one.
function optionHelps(source: StreamSource): OptionHelp[] {
	const helps: OptionHelp[] = [];
	// Same-LAN/WiFi education on ENABLED network rows.
	if (source.origin === 'network' && source.available) {
		helps.push({
			testId: `source-network-ingest-info-${source.requiresGateway}`,
			title: m["live.networkIngest.infoTitle"](),
			body: m["live.networkIngest.infoBody"](),
		});
	}
	// Coarse rows: nothing is plugged in for this capability.
	if (source.origin === 'coarse') {
		helps.push({
			testId: `source-not-connected-info-${source.id}`,
			title: m["live.source.notConnectedTitle"](),
			body: m["live.source.notConnectedBody"](),
		});
	}
	// Present-but-signal-less device: the cable/source is missing.
	if (hasNoSignal(source)) {
		helps.push({
			testId: `source-no-signal-info-${source.id}`,
			title: m["live.source.noSignalTitle"](),
			body: m["live.source.noSignalBody"](),
		});
	}
	// MJPEG capture: why it is not hardware H.264/H.265.
	if (source.origin === 'capture' && source.kind === 'mjpeg') {
		helps.push({
			testId: `source-mjpeg-info-${source.id}`,
			title: m["live.source.mjpegTitle"](),
			body: m["live.source.mjpegBody"](),
			learnMoreLabel: m["live.source.mjpegLearnMore"](),
			learnMoreUrl: UVC_H264_DETECTION_DOC_URL,
		});
	}
	return helps;
}

// Every badge on an option is this one pill; only its tone varies.
const CHIP = 'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium';

// i18n key resolver (mirrors AudioDialog) — resolves a dotted labelKey to a locale
// string without a store dep, with safe key-passthrough on a miss.
const t = resolveMessageKey;

// ── Unified source list (Task 13) ──────────────────────────────────────────
// Every source in backend (`caps.sources`) broadcast order — capture rows render
// exactly where the backend placed them.
const captureSources = $derived(
	(sources?.sources ?? []).filter(
		(s): s is CaptureStreamSource => s.origin === 'capture',
	),
);
const orderedSources = $derived(sources?.sources ?? []);
// The row of the chosen source. Declared here rather than beside its audio
// consumers because the degraded-state and capture-format derivations below read
// it too, and a `$derived` may not reference a binding declared after it.
const activeSource = $derived(findChosenSource(config, orderedSources));

// ── Audio-surface visibility gate (C1) ─────────────────────────────────────
// The one audio surface renders ONLY when an effective source exists — an
// explicit `config.source`, OR the implicit sole camera (exactly one capture
// source, no config.source). The predicate is the SHARED pure function so this
// gate can never diverge from StreamSetupChain's readiness wiring. FAIL-OPEN:
// when `sources` is undefined (standalone / federation mount) it renders as
// before — the gate only hides when sources are KNOWN and empty-of-selection.
const showAudioSurface = $derived(hasEffectiveSource(config, sources));

// ── Operator-disabled rows: hidden, fail-VISIBLE when selected (Task 9 / Todo 7) ──
// A source the operator switched OFF in Settings reports available:false with the
// DISTINCT disabledInSettings reason (backend truth — NEVER the gateway-inactive/
// lost reasons). This started as network-only (rtmp/srt ingest, Task 9) and now
// generalizes to ANY origin (Todo 7): the test-pattern virtual row hidden via the
// Sources settings carries the SAME reason. Such a row is HIDDEN from the picker
// (an off-in-Settings source is not an option) — EXCEPT when it IS the current
// config.source, where it stays VISIBLE disabled-with-reason so the operator sees
// why Start is blocked and how to fix it (a Settings hint below the reason). This
// is the ONLY reason that hides a row; a gateway-inactive / lost / capability
// available:false row STAYS visible disabled-with-reason.
const DISABLED_IN_SETTINGS_REASON = 'live.education.reason.disabledInSettings';
function isOperatorDisabled(source: StreamSource): boolean {
	return (
		source.available === false &&
		source.unavailableReason === DISABLED_IN_SETTINGS_REASON
	);
}
const visibleSources = $derived(
	orderedSources.filter(
		(source) => !isOperatorDisabled(source) || isChosenSource(source, config),
	),
);
const hasSources = $derived(visibleSources.length > 0);
// The selected option hosts the summary; it stands alone above the options only
// while no option on screen is the selection (none yet, or a legacy config).
const selectedRowVisible = $derived(
	visibleSources.some((source) => isChosenSource(source, config)),
);
// A network option already says "Includes audio" itself; its summary does not.
const capAudioShown = $derived(
	summary?.audioSupported === true &&
		!(selectedRowVisible && activeSource?.origin === 'network' && activeSource.supportsAudio),
);

// Lost-device explanation: any reported capture device that vanished mid-session.
const lostCaptures = $derived(captureSources.filter((s) => s.lost === true));
const hasLostDevice = $derived(lostCaptures.length > 0);
// The predicate above is deliberately GLOBAL — a lost non-selected device is still
// worth surfacing — so the banner's SENTENCE must name what actually went. Singular,
// device-anonymous copy ("Device disconnected · Reconnect the device to resume
// streaming from this source") rendered ABOVE the list reads as a header for the
// card, i.e. as a claim about the SELECTED row. Live QA hit exactly that: the Osmo
// was present, selected and healthy while only a RØDE had gone, and the operator
// read the band as an accusation against the Osmo. `lostCaptures` already carries
// the devices, so the truthful sentence needs no new data.
const lostNames = $derived(lostCaptures.map((s) => s.displayName).join(', '));
// A device earns a lost row ONLY by having been STREAMED (todo 22): the backend
// anchors retention on `config.last_streamed_source`, so a device merely seen and
// unplugged leaves the list entirely and there is nothing here to render a banner
// for. That makes every lost row the remembered device BY CONSTRUCTION — the
// frontend applies no policy of its own, it just names the relationship the
// operator cannot otherwise see (one device listed while others vanished). The
// predicate above stays GLOBAL and unscoped: re-deriving retention here would be
// a second opinion that can only drift from the backend's.

// ── Degraded SELECTED capture leg (todo 21d) ────────────────────────────────
// The engine reports a failing capture leg as `capture_video_error` carrying
// `selected: true`; the backend holds it as a standing SNAPSHOT on the row AND
// mirrors it top-level, so the state survives the row disappearing and survives a
// reconnect. Read the row first (it can be rendered in place), then the mirror —
// a device that degraded and was THEN unplugged has no row left to hang it on.
const selectedDegraded = $derived<SourceDegraded | undefined>(
	(activeSource?.origin === 'capture' ? activeSource.degraded : undefined) ??
		sources?.degradedSelected,
);
// Absent means "nothing to render", never an error state — every field on this
// path is additive-optional, so an older backend simply shows nothing.
const degradedReason = $derived(selectedDegraded?.reason?.trim());
// The engine's own code is a machine token (`capture_video_error`), never operator
// copy — it is rendered as a diagnostic detail beside plain-language copy, exactly
// like an audio device's raw `detail` string, never as the headline.
const degradedDetail = $derived(
	degradedReason !== undefined && degradedReason.length > 0
		? degradedReason
		: selectedDegraded?.code,
);
// The engine's capture block names WHY the selected leg degraded. Each known
// cause maps onto its own operator sentence; an unknown or absent cause keeps
// the generic body, so a future engine token never renders as a dotted key.
const DEGRADED_CAUSE_KEYS: Record<string, string> = {
	no_signal: 'live.startFailure.class.capture_source_unavailable.no_signal',
	negotiation_failed: 'live.startFailure.class.capture_source_unavailable.negotiation_failed',
	device_busy: 'live.startFailure.class.capture_source_unavailable.device_busy',
	'unsupported-format': 'live.source.degradedCause.unsupported-format',
	'interlaced-unsupported': 'live.source.degradedCause.interlaced-unsupported',
	'source-changed': 'live.source.degradedCause.source-changed',
};
const degradedCause = $derived.by<string | undefined>(() => {
	const selectedId = config?.source;
	if (selectedId === undefined || !selectedDegraded) return undefined;
	const aliases = new Set([selectedId, ...(activeSource?.origin === 'capture' ? (activeSource.previousIds ?? []) : [])]);
	if (activeSource?.origin === 'capture') aliases.add(activeSource.id);
	const entry = activeEncode?.capture?.degraded_inputs.find((input) => aliases.has(input.input_id));
	const cause = entry?.cause;
	return cause !== undefined && cause in DEGRADED_CAUSE_KEYS ? cause : undefined;
});
const degradedBody = $derived(
	degradedCause === undefined
		? m["live.source.degradedBody"]()
		: t(DEGRADED_CAUSE_KEYS[degradedCause] ?? 'live.source.degradedBody'),
);

// ── Capture-format (mode) selection ─────────────────────────────────────────
// A dual-format camera is `libuvch264` in H.264 mode and `usb_mjpeg` in MJPEG
// mode, so the pick re-routes the pipeline as well as the ladder. The write is
// the standard per-field-sync lock, releasing to the SERVER-applied value.
const INPUT_MODE_FIELD = 'input_mode';
// The roster can retire a pick before its RPC settles the shared field lock.
let latestModeSave = 0;
let pendingInputMode = $state.raw<{ source: CaptureStreamSource; mode: InputMode; applied: boolean }>();
// The save can finish before the camera roster reflects it. Hand control back
// when the roster confirms the pick or the camera no longer offers it.
$effect(() => {
	const pick = pendingInputMode;
	if (!pick) return;
	if (
		(pick.applied && config?.input_mode !== pick.mode) ||
		activeSource?.origin !== 'capture' ||
		activeSource.id !== pick.source.id ||
		activeSource.stableId !== pick.source.stableId ||
		rowDisabled(activeSource) ||
		// Until the latest reply, even a new matching row can belong to an earlier pick.
		(pick.applied && activeSource !== pick.source && activeSource.selectedInputMode === pick.mode) ||
		!captureModeOptions(activeSource).some((option) => option.inputMode === pick.mode)
	) pendingInputMode = undefined;
});
function modeOptionsFor(source: StreamSource): readonly { inputMode: InputMode }[] {
	return captureModeOptions(source);
}
function selectedModeFor(source: StreamSource): InputMode | undefined {
	// An in-flight pick renders immediately, but ONLY for the row the operator is
	// on: an optimistic value must never decorate a different device's row.
	const draft = isChosenSource(source, config) && source.id === pendingInputMode?.source.id
		? pendingInputMode.mode : undefined;
	return governingInputMode(source, draft);
}
async function handleSelectMode(source: StreamSource, mode: InputMode): Promise<void> {
	if (source.origin !== 'capture' || isStreaming || selectedModeFor(source) === mode) return;
	// The mode is SCOPED to the selected source, so picking a format on a row that
	// is not selected has to select it too — otherwise the backend would apply the
	// mode to whichever device `config.source` still names.
	if (!isChosenSource(source, config)) await handleSelectSource(source);
	const request = ++latestModeSave;
	const pick = { source, mode, applied: false };
	pendingInputMode = pick;
	beginFieldSync(INPUT_MODE_FIELD, mode);
	markFieldApplying(INPUT_MODE_FIELD);
	try {
		const result = await rpc.streaming.setConfig({ input_mode: mode });
		if (result.success && result.applied?.input_mode !== undefined) {
			if (request !== latestModeSave) return;
			markFieldApplied(INPUT_MODE_FIELD, result.applied.input_mode);
			if (result.applied.input_mode === mode && pendingInputMode === pick) {
				pendingInputMode = { ...pick, applied: true };
				return;
			}
		} else {
			if (request === latestModeSave) markFieldFailed(INPUT_MODE_FIELD, config?.input_mode);
			toast.error(m["live.source.modeSwitchFailed"]());
		}
	} catch {
		if (request === latestModeSave) markFieldFailed(INPUT_MODE_FIELD, config?.input_mode);
		toast.error(m["live.source.modeSwitchFailed"]());
	}
	if (pendingInputMode === pick) pendingInputMode = undefined;
}

// ── Camera orientation (Landscape or Portrait) ──────────────────────────────
// How the SELECTED camera captures, beside its format and scoped like it: offered
// only where the engine takes `source_orientation` and the governing format holds
// both orientations, saved at once, locked while streaming. A saved choice the
// engine cannot take stays saved and shows nothing here.
const ORIENTATION_FIELD = 'source_orientation';
const ORIENTATIONS = [
	{ orientation: 'landscape', icon: RectangleHorizontal },
	{ orientation: 'portrait', icon: RectangleVertical },
] as const;
const orientationTaken = $derived(
	capabilities?.features?.includes(SOURCE_ORIENTATION_FEATURE) === true,
);
// Like a format pick: it belongs to the camera it was made on, and only the
// latest one settles the field.
let pendingOrientation = $state.raw<{ source: string | undefined; orientation: SourceOrientation }>();
const shownOrientation = $derived(
	pendingOrientation && pendingOrientation.source === config?.source
		? pendingOrientation.orientation
		: config?.source_orientation,
);
function orientationOffered(source: StreamSource): boolean {
	return (
		orientationTaken &&
		isChosenSource(source, config) &&
		offersBothOrientations(source, selectedModeFor(source))
	);
}
// A saved orientation the other format cannot open keeps that format out of
// reach, with the reason on screen; the active format is never blocked here.
function formatBlockedReason(source: StreamSource, mode: InputMode): string | undefined {
	const saved = config?.source_orientation;
	if (
		!orientationTaken ||
		saved === undefined ||
		!isChosenSource(source, config) ||
		mode === selectedModeFor(source) ||
		orientationDeliverable(source, saved, mode) !== false
	)
		return undefined;
	return saved === 'portrait'
		? m["live.source.orientation.formatNoPortrait"]()
		: m["live.source.orientation.formatNoLandscape"]();
}
const ORIENTATION_REFUSAL_COPY: Record<string, () => string> = {
	source_orientation_streaming: () => m["live.source.orientation.lockedWhileStreaming"](),
	source_orientation_unavailable: () => m["live.source.orientation.unavailable"](),
};
async function handleSelectOrientation(orientation: SourceOrientation): Promise<void> {
	if (isStreaming || shownOrientation === orientation) return;
	const pick = { source: config?.source, orientation };
	pendingOrientation = pick;
	beginFieldSync(ORIENTATION_FIELD, orientation);
	markFieldApplying(ORIENTATION_FIELD);
	try {
		const result = await rpc.streaming.setConfig({ source_orientation: orientation });
		if (result.success && result.applied?.source_orientation !== undefined) {
			if (pendingOrientation === pick) markFieldApplied(ORIENTATION_FIELD, result.applied.source_orientation);
		} else {
			if (pendingOrientation === pick) markFieldFailed(ORIENTATION_FIELD, config?.source_orientation);
			toast.error(
				ORIENTATION_REFUSAL_COPY[result.error ?? '']?.() ??
					m["live.source.orientation.saveFailed"](),
			);
		}
	} catch {
		if (pendingOrientation === pick) markFieldFailed(ORIENTATION_FIELD, config?.source_orientation);
		toast.error(m["live.source.orientation.saveFailed"]());
	} finally {
		if (pendingOrientation === pick) pendingOrientation = undefined;
	}
}

// The THIRD negative state: the device is PRESENT and bound, but the backend
// explicitly reported zero usable capture modes (an idle HDMI-RX port with
// nothing on the cable). Distinct from `lost` (device gone) and from a coarse
// row's "Not connected" (no device bound at all) — before this such a row was
// indistinguishable from a healthy one. Only the EXPLICIT `absent` surfaces it:
// a legacy backend sends no `signal` at all, and `unknown` is not a negative.
function hasNoSignal(source: StreamSource): boolean {
	return (
		source.origin === 'capture' && source.lost !== true && source.signal === 'absent'
	);
}

// A row is unselectable when a network gateway is down (consume source.available —
// never re-derive it) or a capture device was unplugged (lost).
function rowDisabled(source: StreamSource): boolean {
	if (source.available === false) return true;
	return source.origin === 'capture' && source.lost === true;
}

// The disabled reason surfaced as the row `title` (i18n dot-path from the source).
function rowReason(source: StreamSource): string | undefined {
	if (source.origin === 'capture' && source.lost === true) {
		return m["live.source.lostBody"]();
	}
	return source.unavailableReason ? t(source.unavailableReason) : undefined;
}

// Row label: capture shows its REAL hardware name; every other origin shows its
// translated labelKey (the pipeline-picker copy surfaced through the unified list).
function rowLabel(source: StreamSource): string {
	return source.origin === 'capture' ? source.displayName : t(source.labelKey);
}

// Capture kind → coarse device FAMILY. Drives the ICON only: a UVC dongle
// (`uvc_h264`) is USB family, so it gets the USB glyph — the grouping is right for
// iconography. It is NO LONGER the source of the visible label: that collapsed
// every USB-family kind (`uvc_h264`/`uvc_h265`/`mjpeg`/`camlink`) into one
// indistinguishable "USB" pill, hiding which capture pipeline the device runs.
type KindFamily = 'hdmi' | 'usb' | 'network' | 'other';
function kindFamily(kind: DeviceKind): KindFamily {
	if (kind === 'hdmi') return 'hdmi';
	if (kind === 'network') return 'network';
	if (
		kind === 'usb' ||
		kind === 'uvc_h264' ||
		kind === 'uvc_h265' ||
		kind === 'mjpeg' ||
		kind === 'camlink'
	) {
		return 'usb';
	}
	return 'other';
}
const KIND_ICON = { hdmi: Cable, usb: Usb, network: Radio, other: Video } as const;
// The SPECIFIC pipeline/profile label — resolved straight off the raw `kind`, so
// `uvc_h264` reads "UVC H.264", `mjpeg` reads "MJPEG", `camlink` reads "Cam Link"
// (the `live.inputPicker.groups.*` family already carries a key per DeviceKind).
// This is what lets the operator tell hardware H.264/H.265 UVC from raw MJPEG from
// HDMI from CamLink at a glance, instead of one coarse "USB" badge.
function kindLabel(kind: DeviceKind): string {
	return t(`live.inputPicker.groups.${kind}`);
}
// A capture device that advertises BOTH hardware codecs is collapsed by the engine
// to a single H.265-priority `kind`, so the scalar-kind label alone ("UVC H.265")
// hides the H.264 capability. When the device's modes reveal both, name both.
function captureBadgeLabel(source: CaptureStreamSource): string {
	return captureModeCodecs(source.modes).length >= 2
		? t('live.inputPicker.groups.uvc_dual')
		: kindLabel(source.kind);
}
// Hardware-encoding UVC kinds run onboard H.264/H.265 — surface that with the
// phosphor-lime "live" accent so the hardware-encode path reads distinctly from
// raw/other capture (which stay neutral). The text differs per kind regardless,
// so colour is reinforcement, never the sole signal. A dual-codec device is
// hardware-encoding on both, so it earns the same accent.
// A kind the name already says ("HDMI Input" over "HDMI") is not shown a second
// time; it stays for assistive technology, which reads the option as one phrase.
function kindRepeatsName(source: CaptureStreamSource): boolean {
	return rowLabel(source).toLocaleLowerCase().includes(captureBadgeLabel(source).toLocaleLowerCase());
}
function captureKindClass(source: CaptureStreamSource): string {
	if (captureModeCodecs(source.modes).length >= 2) return 'text-primary';
	return source.kind === 'uvc_h264' || source.kind === 'uvc_h265'
		? 'text-primary'
		: 'text-muted-foreground';
}

// The option's frame carries its state, so the "?" inside it belongs to it. A
// disabled option dims the frame to 60% of each colour's alpha, never the whole
// tile: opacity on an ancestor would paint the red Lost word below AA. The
// selected frame is a ring, not a tint: muted text inside a lime-tinted frame
// (the summary, the capture formats) fell to 4.2:1 in dark, below AA.
function frameClass(selected: boolean, unbound: boolean, dimmed: boolean): string {
	if (!selected) return dimmed ? 'border-border/60' : 'border-border hover:bg-accent/50';
	if (unbound) {
		return dimmed
			? 'border-status-warning/36 ring-status-warning/36 ring-1'
			: 'border-status-warning ring-status-warning ring-1';
	}
	return dimmed ? 'border-primary/60 ring-primary/60 ring-1' : 'border-primary ring-primary ring-1';
}
function rowIcon(source: StreamSource) {
	if (source.origin === 'capture') return KIND_ICON[kindFamily(source.kind)];
	// A coarse row is an input with no device enumerated behind it yet, so it takes
	// the icon that input's device gets: HDMI keeps the cable whether or not it is
	// connected. A pipeline no device kind reaches keeps the generic camera.
	if (source.origin === 'coarse') {
		const kind = Object.entries(DEVICE_KIND_TO_PIPELINE_ID).find(
			([, pipelineId]) => pipelineId === source.pipelineId,
		)?.[0] as DeviceKind | undefined;
		return kind ? KIND_ICON[kindFamily(kind)] : Video;
	}
	// The virtual row is the generated test pattern: `Columns3` is a framed screen
	// split into three vertical bars, which reads as broadcast colour bars. The
	// previous `SquareDashed` rendered as a plain empty square and carried no
	// meaning — an operator scanning the list could not tell what the row was.
	if (source.origin === 'virtual') return Columns3;
	if (source.origin === 'network') return Radio;
	return Video;
}

// ── Source selection: the ONE write, via the standard per-field-sync lock ────
// Selecting any row persists `config.source`; the backend (T3) resolves the id to
// the engine pipeline / selected_video_input. The lock releases to the SERVER-
// applied value (result.applied), never the optimistic id.
const SOURCE_FIELD = 'source';
async function handleSelectSource(source: StreamSource): Promise<void> {
	if (rowDisabled(source) || isChosenSource(source, config)) return;
	beginFieldSync(SOURCE_FIELD, source.id);
	markFieldApplying(SOURCE_FIELD);
	// A source that brings its own audio has no device to pick, so the device pick
	// travels WITH the source write rather than being left behind for a later start
	// to resolve.
	const audioPlan = planAudioSelectionForSource(source, config?.asrc);
	try {
		const result = await rpc.streaming.setConfig({
			source: source.id,
			...(audioPlan.asrc !== undefined ? { asrc: audioPlan.asrc } : {}),
		});
		// Release the lock to the SERVER-APPLIED value (`result.applied.source`),
		// never the optimistic id we sent. A rejected setConfig (`success:false`,
		// e.g. `{error:'unknown_source'}` — which carries no `applied.source`) or a
		// success that omits the field is NOT a confirmed apply: revert the lock to
		// the prior config value and surface the same calm error the catch path does.
		if (result.success && result.applied?.source !== undefined) {
			markFieldApplied(SOURCE_FIELD, result.applied.source);
			// Tell the selection's owner what this write did to `asrc`, or its
			// shadow of the field outlives the value the device actually stored.
			if (audioPlan.asrc !== undefined) onAudioSelectionApplied?.(audioPlan.asrc);
		} else {
			markFieldFailed(SOURCE_FIELD, config?.source);
			toast.error(m["notifications.saveFailed"]());
		}
	} catch {
		markFieldFailed(SOURCE_FIELD, config?.source);
		toast.error(m["notifications.saveFailed"]());
	}
}

// Per-network-source publish-instruction QR data URLs (URL only, never a secret) —
// mirrors NetworkIngestSection's effect so both render an identical QR. Narrowed
// (Task 13) to the SELECTED network source only: the "How to publish" QR/instructions
// block renders solely on the currently-selected row, so an unselected enabled row
// never pays for a QR generation. The `$derived` recomputes (and the effect below
// reruns) only when `orderedSources` or `config.source` change — memo semantics
// preserved, no per-render regeneration.
const networkSources = $derived(
	orderedSources.filter(
		(s): s is NetworkStreamSource => s.origin === 'network' && s.id === config?.source,
	),
);
let networkQrDataUrls = $state<Record<string, string>>({});
$effect(() => {
	let cancelled = false;
	const next: Record<string, string> = {};
	void Promise.all(
		networkSources.map(async (source) => {
			if (!source.url) return;
			try {
				// This section is on the initial route, so the QR library loads only for a network source.
				const { generateDeviceAccessQr } = await import('$lib/helpers/NetworkHelper');
				next[source.id] = await generateDeviceAccessQr(source.url);
			} catch {
				// A QR failure just omits the image — the URL + copy still work.
			}
		}),
	).then(() => {
		if (!cancelled) networkQrDataUrls = next;
	});
	return () => {
		cancelled = true;
	};
});

async function copyNetworkIngestUrl(url: string | null): Promise<void> {
	if (!url) return;
	if (await copyToClipboard(url)) {
		toast.success(m["live.networkIngest.copied"]());
	} else {
		toast.error(m["live.networkIngest.copyFailed"]());
	}
}

// ── Audio source (unchanged states) ──────────────────────────────────────────
const audioMode = $derived(resolveAudioSourceMode(audioSources));
const displayedAudioSource = $derived(
	resolveDisplayedAudioSource(selectedAudioSource, audioSources),
);
const audioSourceEntries = $derived(resolveAudioSourceList(audioSourceList, audioSources));
const groupedAudio = $derived(groupAudioSources(audioSourceEntries));
// Picker entries carry the FE-injected Auto row FIRST (backend never emits it).
const pickerEntries = $derived(withAutoAudioEntry(audioSourceEntries));
const displayedAudioEntry = $derived(
	pickerEntries.find((e) => e.id === displayedAudioSource),
);
const displayedAudioLabel = $derived(
	displayedAudioEntry ? audioSourceLabel(displayedAudioEntry, t) : displayedAudioSource,
);
// Raw hardware descriptor (bus path / link speed / full legal name) — a tooltip,
// never the primary label.
const displayedAudioDetail = $derived(displayedAudioEntry?.detail);
// Read-only marker: this device is a pluggable accessory, not an onboard block.
// Driven by the engine `transport` field — never re-derived from the bus path.
const displayedAudioExternal = $derived(
	displayedAudioEntry !== undefined && isExternalAudioSource(displayedAudioEntry),
);
const displayedAudioQuality = $derived(
	displayedAudioEntry ? audioQualityChip(displayedAudioEntry) : undefined,
);
// The engine's live audio switch resolves a REGISTRY ID, and a Bluetooth
// microphone has none — so switching to or away from one mid-stream is refused
// by the device. Said here rather than left to a failed attempt.
const audioLiveSwitchBlocked = $derived(
	isStreaming && displayedAudioEntry !== undefined && isBluetoothAudioSource(displayedAudioEntry),
);
const notAvailableAudioSource = $derived(
	displayedAudioSource && !pickerEntries.some((e) => e.id === displayedAudioSource)
		? displayedAudioSource
		: undefined,
);
// Resolved-audio display (single owner): "Auto → device", pending, embedded.
const audioIsAuto = $derived(config?.asrc === AUDIO_SOURCE_AUTO);
const resolvedAudio = $derived(
	resolvedAudioLabel(config, audioStatus, audioSourceEntries, t),
);
// The mixer replaces the picker's meter with one strip per input; while a mix
// session runs the backend refuses a source switch, so the picker says so.
const mixerShown = $derived(capabilities?.audio_mix !== undefined);
const audioMixLive = $derived(audioStatus?.audio_mix_active === true);
// Live audio switch is gated (Task 10): force read-only while streaming.
const audioReadOnly = $derived(audioMode === 'single' || isStreaming || audioMixLive);

// Embedded network-ingest audio (Task 13): the ACTIVE source's `audioKind` is
// `embedded` (an rtmp/srt pipeline carries its audio muxed into the incoming
// stream), so there is no device to pick — in ANY connection state, whether or
// not a publisher is currently connected.
//
// It is deliberately NOT gated on the engine's `network_embedded_audio`
// capability. That capability answers whether the ENGINE can ROUTE the muxed
// track; this answers whether the SOURCE owns a card, and an ingest row owns
// none under either answer. Gating on it also made the gate DEGRADE-SENSITIVE:
// the capability is absent from the engine-starting and engine-unavailable
// fallback snapshots, so every engine blip flipped an ingest row back to a
// picker of unrelated microphones. The routing question keeps its own surface
// (IdleCockpit's roadmap ComingSoon pill, T12).
const audioEmbeddedActive = $derived(activeSource?.audioKind === 'embedded');
// Embedded state renders when the active source routes embedded audio OR the T5
// resolver reported the embedded reason (distinguishes the two null cases, R9-1).
// An explicit "No audio" sends nothing, so it outranks both and keeps the picker.
const showEmbedded = $derived(
	selectedAudioSource !== AUDIO_SOURCE_NO_AUDIO &&
		(audioEmbeddedActive || resolvedAudio.embedded),
);
</script>

{#snippet activeConfigPanel(hosted: boolean)}
	<!-- WHAT the source is set to (engine truth while streaming, else the saved
	     config), then the CEILING its hardware can reach: two facts, two lines.
	     Hosted in the selected option, the line drops the name its title shows. -->
	{const parts = $derived(hosted ? activeSettings : activeParts)}
	<div
		class="space-y-1 {hosted ? '' : 'bg-muted/30 rounded-lg border px-3 py-2.5'}"
		data-testid="source-active-config"
	>
		{#if hasActiveConfig && parts.length > 0}
			<p class="text-foreground text-sm tabular-nums break-words" data-testid="active-config-value">
				{parts.join(' \u00b7 ')}
			</p>
		{/if}
		{#if hasCapSummary}
			<section
				aria-label={m["live.source.capabilities"]()}
				class="text-muted-foreground flex items-start gap-2 text-xs"
				data-testid="source-capabilities"
			>
				<span class="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1">
					<span class="font-medium" data-testid="cap-device-max">{m["live.source.sourceMax"]()}</span>
					{#if capChips.length > 0}
						<span class="tabular-nums">{capChips.join(' \u00b7 ')}</span>
					{/if}
					{#if capAudioShown}
						<span class="{CHIP} border-border bg-muted text-muted-foreground" data-testid="cap-audio">
							<Volume2 aria-hidden={true} class="size-3" />
							{m["live.networkIngest.includesAudio"]()}
						</span>
					{/if}
				</span>
				<!-- At the inline end, like an option's help, centred on the first line: it
				     reaches 14 px above the line, where nothing can be tapped. Hosted in an
				     option it keeps its whole height below, so a control under the line stays
				     8 px away; in the card it reaches 14 px below as well, so a one-line card
				     keeps no empty band under its text (the next option is 20 px down). -->
				<InfoPopover
					body={m["live.education.field.mode.body"]()}
					class="{hosted ? '-mt-3.5' : '-my-3.5'} {HELP_TARGET}"
					testId="info-mode"
					title={m["live.education.field.mode.title"]()}
				/>
			</section>
		{/if}
	</div>
{/snippet}

<Card.Root data-testid="source-section" tabindex={-1}>
	<!-- No padding override: `Card.Root` owns the vertical inset (`py-4`) and
	     `Card.Content` the inline one (`px-4`), the same in every Live card, so the
	     cards in one column open and indent on one rhythm. -->
	<Card.Content class="space-y-5">
		<!-- Header (design-pass-24): the section title and ONE state signal.
		     The capability cluster used to sit here as a six-element row opposite
		     the title, with the active-config box as a SECOND competing band
		     directly beneath — two horizontal layers before the operator reached
		     the list at all. It is DEMOTED into the panel it describes, never
		     deleted: every chip and every state word still renders below. -->
		<div
			class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2"
			data-testid="source-header"
		>
			<div class="flex items-center gap-1">
				<Video aria-hidden={true} class="text-primary size-4 shrink-0" />
				<h2 class="text-base font-semibold">{m["live.source.label"]()}</h2>
				<InfoPopover
					body={m["live.education.field.source.body"]()}
					testId="info-source"
					title={m["live.education.field.source.title"]()}
				/>
			</div>
			{#if hasActiveConfig}
				<span
					class={`inline-flex items-center gap-1 text-xs font-semibold ${
						activeSummary.live ? 'text-primary' : 'text-muted-foreground'
					}`}
					data-testid="source-active-state"
				>
					{#if activeSummary.live}
						<span aria-hidden={true} class="bg-primary size-1.5 rounded-full"></span>
					{/if}
					{activeSummary.live ? m["live.source.activeLive"]() : m["live.source.activeConfigured"]()}
				</span>
			{/if}
		</div>

		<!-- The selected option hosts this summary (see the list below); it stands
		     alone here only while no option on screen is the selection. -->
		{#if (hasActiveConfig || hasCapSummary) && !selectedRowVisible}
			{@render activeConfigPanel(false)}
		{/if}

		<!-- Lost-device explanation: explicit badge + body + recovery hint -->
		{#if hasLostDevice}
			<div
				class="border-destructive/30 bg-destructive/5 flex items-start gap-3 rounded-lg border p-3"
				data-testid="source-lost-banner"
				role="status"
			>
				<TriangleAlert aria-hidden={true} class="text-destructive mt-0.5 size-4 shrink-0" />
				<div class="min-w-0 space-y-0.5">
					<p class="text-destructive text-sm font-medium" data-testid="source-lost-banner-title">
						{m["live.source.lostBannerTitle"]({ count: lostCaptures.length })}
					</p>
					<p class="text-muted-foreground text-xs">
						{m["live.source.lostBannerBody"]({ names: lostNames })}
					</p>
					<p
						class="text-muted-foreground text-xs"
						data-testid="source-lost-banner-remembered"
					>
						{m["live.source.lostBannerRemembered"]()}
					</p>
				</div>
			</div>
		{/if}

		<!-- Degraded SELECTED leg: the device is PRESENT and the operator is pointed
		     at it, but the encoder cannot read from it cleanly. Deliberately the calm
		     amber warning register, NOT the destructive red `lost` treatment one band
		     above — the two must never be confusable, because they call for opposite
		     actions (reconnect a device that is gone vs. check a device that is here).
		     Distinct glyph too, so colour is never the sole signal. -->
		{#if selectedDegraded}
			<div
				class="border-status-warning/50 bg-status-warning/10 flex items-start gap-3 rounded-lg border p-3"
				data-degraded-cause={degradedCause}
				data-degraded-code={selectedDegraded.code}
				data-testid="source-degraded-banner"
				role="status"
			>
				<Activity aria-hidden={true} class="text-status-warning mt-0.5 size-4 shrink-0" />
				<div class="min-w-0 space-y-0.5">
					<p
						class="text-status-warning text-sm font-medium"
						data-testid="source-degraded-banner-title"
					>
						{m["live.source.degradedTitle"]()}
					</p>
					<p class="text-muted-foreground text-xs" data-testid="source-degraded-banner-body">
						{degradedBody}
					</p>
					{#if degradedDetail}
						<p
							class="text-muted-foreground font-mono text-xs break-words"
							data-testid="source-degraded-reason"
						>
							{m["live.source.degradedReason"]({ reason: degradedDetail })}
						</p>
					{/if}
				</div>
			</div>
		{/if}

		<!-- Unified device-first source list: capture / coarse / virtual / network rows.
		     Selecting a row persists config.source through the field-sync lock.
		     Live screen contract: the rows are framed tiles, one per line. A tile's
		     detail (summary, formats, warnings, ingest instructions) opens inside its
		     own frame. -->
		{#if hasSources}
			<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
			<div class="space-y-2" data-testid="source-list" tabindex={-1}>
				<ul class="space-y-2">
					{#each visibleSources as source (source.id)}
						{const selected = $derived(isChosenSource(source, config))}
						{const disabled = $derived(rowDisabled(source))}
						{const RowIcon = $derived(rowIcon(source))}
						<!-- A selected coarse row has no device behind it, so the lime
						     "Selected" affirmation would read as "this works". -->
						{const coarseUnbound = $derived(deriveCoarseUnboundState(
							source,
							selected,
							sources?.sources,
						))}
						{const helps = $derived(optionHelps(source))}
						{const hasChips = $derived(
							selected ||
								source.origin === 'coarse' ||
								(source.origin === 'capture' && (source.lost || source.degraded || hasNoSignal(source))) ||
								(source.origin === 'network' && source.supportsAudio),
						)}
						{const hasDetail = $derived(
							selected ||
								modeOptionsFor(source).length > 0 ||
								coarseUnbound.unbound ||
								(rowDisabled(source) && source.origin === 'network') ||
								isOperatorDisabled(source),
						)}
						<!-- An option with capture formats opens 2 px higher (pt-2.5). The formats keep
						     their own 8 px from the select (pt-2), so while they are the first thing
						     under it the select gives 8 px of its bottom padding back: they sit 12 px
						     under the subtitle, as the summary does. The select's min-h-11 keeps a
						     one-line title (its kind hidden because the name says it) a 44 px target. -->
						{const hasFormats = $derived(modeOptionsFor(source).length > 0)}
						{const formatsLead = $derived(
							hasFormats && !(selected && (hasActiveConfig || hasCapSummary)),
						)}
						<!-- ONE option pattern: the frame carries the state; inside it the
						     kind icon, the name, one subtitle (kind or service), one chip slot
						     (Selected first, then every status), and the "?" at the inline
						     end. Anything more (summary, formats, warnings, how to publish)
						     sits under them, still inside the frame. -->
						<li
							class="min-w-0 rounded-lg border transition-colors {frameClass(selected, coarseUnbound.unbound, disabled || isStreaming)}"
							data-testid={`source-row-${source.id}`}
							data-origin={source.origin}
							data-selected={selected}
							data-unbound={coarseUnbound.unbound ? 'true' : undefined}
						>
							<div class="flex items-start gap-2">
								<button
									class="group/row focus-visible:ring-ring flex min-h-11 min-w-0 flex-1 items-start gap-3 rounded-lg {hasFormats
										? 'pt-2.5'
										: 'pt-3'} {formatsLead ? 'pb-1' : 'pb-3'} ps-3 pe-2 text-start outline-hidden focus-visible:ring-2 disabled:cursor-not-allowed"
									data-select
									data-selected={selected}
									data-testid={source.origin === 'network'
										? `source-network-ingest-select-${source.requiresGateway}`
										: `source-select-${source.id}`}
									disabled={disabled || isStreaming}
									onclick={() => handleSelectSource(source)}
									title={disabled ? rowReason(source) : undefined}
									type="button"
								>
									<RowIcon
										aria-hidden={true}
										class="mt-0.5 size-4 shrink-0 group-disabled/row:opacity-60 {selected
											? coarseUnbound.unbound
												? 'text-status-warning'
												: 'text-primary'
											: 'text-muted-foreground'}"
									/>
									<span class="flex min-w-0 flex-1 flex-col">
											<span
												class="line-clamp-2 text-sm font-medium break-words group-disabled/row:opacity-60 {source.origin === 'coarse'
													? 'text-muted-foreground'
													: ''}"
												data-testid={`source-row-name-${source.id}`}
											>
												{rowLabel(source)}
											</span>
										<!-- One subtitle line: the kind or service state, then every chip, each
										     wrapping on its own when the line is full. -->
										{#if source.origin === 'capture' || source.origin === 'network' || hasChips}
											<span class="flex flex-wrap items-center gap-1.5">
												{#if source.origin === 'capture'}
													<span
														class="text-xs group-disabled/row:opacity-60 {captureKindClass(source)} {kindRepeatsName(source) ? 'sr-only' : ''}"
														data-source-kind={source.kind}
														data-testid={`source-kind-${source.id}`}
													>
														{captureBadgeLabel(source)}
													</span>
												{:else if source.origin === 'network'}
													<span
														class="text-xs group-disabled/row:opacity-60 {source.available ? 'text-muted-foreground' : 'text-status-warning'}"
														data-testid={`source-network-ingest-status-${source.requiresGateway}`}
													>
														{source.available
															? m["live.networkIngest.active"]()
															: m["live.networkIngest.inactive"]()}
													</span>
												{/if}
												{#if selected}
													<span
														class="{CHIP} group-disabled/row:opacity-60 {coarseUnbound.unbound
															? 'border-status-warning/60 bg-status-warning/10 text-status-warning'
															: 'border-primary/50 bg-primary/15 text-primary'}"
														data-testid={`source-selected-${source.id}`}
													>
														{#if coarseUnbound.unbound}
															<TriangleAlert aria-hidden={true} class="size-3" />
														{:else}
															<Check aria-hidden={true} class="size-3" />
														{/if}
														{m["live.inputPicker.selected"]()}
													</span>
												{/if}
												{#if source.origin === 'capture'}
													{#if source.lost}
														<span
															class="{CHIP} border-destructive/30 bg-destructive/15 text-destructive"
															data-testid={`source-lost-${source.id}`}
														>
															<Unplug aria-hidden={true} class="size-3" />
															{m["live.inputPicker.lost"]()}
														</span>
													{:else if source.degraded}
														<!-- A THIRD state beside Lost and No signal, and the row is
														     still selectable: the device is here and the encoder is
														     merely struggling to read it. Amber + its own glyph, so it
														     can never be read as the red "device is gone" badge. -->
														<span
															class="{CHIP} border-status-warning/60 bg-status-warning/10 text-status-warning group-disabled/row:opacity-60"
															data-testid={`source-degraded-${source.id}`}
															title={source.degraded.reason ?? source.degraded.code}
														>
															<Activity aria-hidden={true} class="size-3" />
															{m["live.source.degradedBadge"]()}
														</span>
													{:else if hasNoSignal(source)}
														<!-- Calm amber, NOT the destructive red `lost` treatment: the
														     device is fine, the cable is idle. The row stays selectable. -->
														<span
															class="{CHIP} border-status-warning/60 bg-status-warning/10 text-status-warning group-disabled/row:opacity-60"
															data-testid={`source-no-signal-${source.id}`}
														>
															<VideoOff aria-hidden={true} class="size-3" />
															{m["live.source.noSignal"]()}
														</span>
													{/if}
												{/if}
												{#if source.origin === 'coarse'}
													<span
														class="{CHIP} border-border bg-muted text-muted-foreground group-disabled/row:opacity-60"
														data-testid={`source-not-connected-${source.id}`}
													>
														<Unplug aria-hidden={true} class="size-3" />
														{m["live.source.notConnected"]()}
													</span>
												{/if}
												{#if source.origin === 'network' && source.supportsAudio}
													<span
														class="{CHIP} border-border bg-muted text-muted-foreground group-disabled/row:opacity-60"
														data-testid={`source-network-audio-${source.requiresGateway}`}
													>
														<Volume2 aria-hidden={true} class="size-3" />
														{m["live.networkIngest.includesAudio"]()}
													</span>
												{/if}
											</span>
										{/if}
									</span>
								</button>

								<!-- The help slot: every "?" sits at the inline end of its own
								     frame, OUTSIDE the select button (never a nested interactive). -->
								<!-- Rendered only with a help or a live switch to hold: an empty slot and
								     its 8 px gap would cost every other title 14 px. -->
								{#if helps.length > 0 || (source.origin === 'capture' && isStreaming)}
								<div class="flex shrink-0 items-start gap-2 pe-1.5">
									{#each helps as help (help.testId)}
										<InfoPopover
											body={help.body}
											class={HELP_TARGET}
											learnMoreLabel={help.learnMoreLabel}
											learnMoreUrl={help.learnMoreUrl}
											testId={help.testId}
											title={help.title}
										/>
									{/each}
									<!-- Capture-row trailing action: a live input switch while STREAMING
									     (onSwitch → LiveView switchInput). -->
									{#if source.origin === 'capture' && isStreaming}
										<Button
											aria-label={`${m["live.inputPicker.switch"]()} \u2013 ${source.displayName}`}
											class="my-1.5"
											data-switch-input={source.id}
											disabled={source.id === activeInput ||
												source.id === switchingInput ||
												source.lost === true}
											onclick={() => onSwitch?.(source.id)}
											size="sm"
											variant={source.id === activeInput ? 'secondary' : 'default'}
										>
											{#if source.id === switchingInput}
												{m["live.inputPicker.switching"]()}
											{:else if source.id === activeInput}
												{m["live.inputPicker.active"]()}
											{:else}
												{m["live.inputPicker.switch"]()}
											{/if}
										</Button>
									{/if}
								</div>
								{/if}
							</div>

							{#if hasDetail}
								<div class="space-y-3 pe-1.5 pb-3 ps-10">
									{#if selected && (hasActiveConfig || hasCapSummary)}
										{@render activeConfigPanel(true)}
									{/if}
									{#if hasFormats}
										{const activeMode = $derived(selectedModeFor(source))}
										<!-- The heading is one short line of text; the choices follow it on the same
										     line where they fit, else on their own. The "?" ends the choices at the
										     inline end, as every option's "?" ends its frame, centred on them and 8 px
										     from the last (gap-2); where they do not fit beside it they wrap among
										     themselves, never under it. The line is 8 px from the select button when
										     it sits right under it (pt-2; under the summary its 12 px already clear
										     the summary's "?"). The note follows only while a format can be picked. -->
										<div
											class="space-y-1.5 {formatsLead ? 'pt-2' : ''}"
											data-testid={`source-modes-${source.id}`}
										>
											<div class="flex flex-wrap items-center gap-x-1 gap-y-1.5">
												<span class="text-muted-foreground text-xs font-medium">
													{m["live.source.modeLabel"]()}
												</span>
												<div class="flex flex-auto items-end gap-2">
													<div
														aria-label={m["live.source.modeLabel"]()}
														class="flex flex-wrap gap-1.5"
														role="radiogroup"
													>
														{#each modeOptionsFor(source) as option (option.inputMode)}
															{const active = $derived(option.inputMode === activeMode)}
															{const blockedBy = $derived(formatBlockedReason(source, option.inputMode))}
															<!-- biome-ignore lint/a11y/useSemanticElements: Input-mode buttons select option.inputMode and lock for streaming or rowDisabled; native radios need separate labels and change their focus model. -->
															<button
																aria-checked={active}
																class="min-h-11 min-w-11 rounded-md border px-1 py-1 text-xs font-medium transition-colors {active
																	? 'border-primary bg-primary/10 text-primary'
																	: 'border-border text-muted-foreground hover:bg-accent/50'} disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent"
																aria-describedby={blockedBy === undefined
																	? undefined
																	: `source-mode-reason-${source.id}-${option.inputMode}`}
																data-active={active}
																data-input-mode={option.inputMode}
																data-testid={`source-mode-${source.id}-${option.inputMode}`}
																disabled={isStreaming || rowDisabled(source) || blockedBy !== undefined}
																onclick={() => handleSelectMode(source, option.inputMode)}
																role="radio"
																type="button"
															>
																{t(inputModeLabelKey(option.inputMode))}
															</button>
														{/each}
													</div>
													<InfoPopover
														body={m["live.source.modeHint"]()}
														class="-me-2 ms-auto shrink-0 {HELP_TARGET}"
														testId={`source-mode-info-${source.id}`}
														title={m["live.source.modeLabel"]()}
													/>
												</div>
											</div>
											{#each modeOptionsFor(source) as option (option.inputMode)}
												{const blockedBy = $derived(formatBlockedReason(source, option.inputMode))}
												{#if blockedBy !== undefined}
													<p
														class="text-muted-foreground text-xs"
														id={`source-mode-reason-${source.id}-${option.inputMode}`}
													>
														{blockedBy}
													</p>
												{/if}
											{/each}
											{#if !(isStreaming || rowDisabled(source))}
												<p
													class="text-muted-foreground text-xs"
													data-testid={`source-mode-note-${source.id}`}
												>
													{m["live.source.modeApplyNote"]()}
												</p>
											{/if}
										</div>
									{/if}

									<!-- How the selected camera captures, under its format and in the same
									     pattern: a short label, the two choices, the "?" at the inline end,
									     and the note while it can still be changed. -->
									{#if orientationOffered(source)}
										<div class="space-y-1.5" data-testid={`source-orientation-${source.id}`}>
											<div class="flex flex-wrap items-center gap-x-1 gap-y-1.5">
												<span class="text-muted-foreground text-xs font-medium">
													{m["live.source.orientation.label"]()}
												</span>
												<div class="flex flex-auto items-end gap-2">
													<div
														aria-label={m["live.source.orientation.label"]()}
														class="flex flex-wrap gap-1.5"
														role="radiogroup"
													>
														{#each ORIENTATIONS as { orientation, icon: OrientationIcon } (orientation)}
															{const active = $derived(shownOrientation === orientation)}
															<!-- biome-ignore lint/a11y/useSemanticElements: Orientation buttons follow the format picker's radio pattern beside them and lock for streaming or rowDisabled; native radios need separate labels and change their focus model. -->
															<button
																aria-checked={active}
																class="inline-flex min-h-11 min-w-11 items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium transition-colors {active
																	? 'border-primary bg-primary/10 text-primary'
																	: 'border-border text-muted-foreground hover:bg-accent/50'} disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent"
																data-active={active}
																data-testid={`source-orientation-${source.id}-${orientation}`}
																disabled={isStreaming || rowDisabled(source)}
																onclick={() => handleSelectOrientation(orientation)}
																role="radio"
																type="button"
															>
																<OrientationIcon aria-hidden={true} class="size-3.5 shrink-0" />
																{m[`live.source.orientation.${orientation}`]()}
															</button>
														{/each}
													</div>
													<InfoPopover
														body={m["live.source.orientation.hint"]()}
														class="-me-2 ms-auto shrink-0 {HELP_TARGET}"
														testId={`source-orientation-info-${source.id}`}
														title={m["live.source.orientation.label"]()}
													/>
												</div>
											</div>
											{#if !(isStreaming || rowDisabled(source))}
												<p
													class="text-muted-foreground text-xs"
													data-testid={`source-orientation-note-${source.id}`}
												>
													{m["live.source.orientation.applyNote"]()}
												</p>
											{/if}
										</div>
									{/if}

									<!-- Selected-but-unbound coarse row: the honest "Not connected" pill
									     above stays, and this band makes the consequence impossible to
									     miss — plus a one-tap route to the connected device whose real
									     hardware name matches what this capability is called. -->
									{#if coarseUnbound.unbound}
										<div
											class="flex items-start gap-3"
											data-testid={`source-coarse-unbound-${source.id}`}
											role="status"
										>
											<TriangleAlert
												aria-hidden={true}
												class="text-status-warning mt-0.5 size-4 shrink-0"
											/>
											<div class="min-w-0 flex-1 space-y-1.5">
												<p class="text-status-warning text-sm font-medium">
													{m["live.source.coarseUnboundTitle"]()}
												</p>
												<p class="text-muted-foreground text-xs leading-relaxed">
													{m["live.source.coarseUnboundBody"]()}
												</p>
												{#if coarseUnbound.suggestions.length > 0}
													{const only =
														$derived(coarseUnbound.suggestions.length === 1
															? coarseUnbound.suggestions[0]
															: undefined)}
													<p
														class="text-foreground text-xs font-medium"
														data-testid={`source-coarse-suggestion-lead-${source.id}`}
													>
														{only
															? m["live.source.coarseSuggestionOne"]({ name: only.displayName })
															: m["live.source.coarseSuggestionMany"]()}
													</p>
													<div class="flex flex-wrap gap-2 pt-0.5">
														{#each coarseUnbound.suggestions as suggestion (suggestion.id)}
															{const SuggestionIcon = $derived(rowIcon(suggestion))}
															<!-- Overrides the Button base's shrink-0/nowrap: a long
															     device name must wrap inside the band, not overflow it. -->
															<Button
																class="h-auto max-w-full min-h-11 shrink py-2 text-left leading-snug whitespace-normal"
																data-testid={`source-coarse-suggestion-${suggestion.id}`}
																disabled={isStreaming}
																onclick={() => handleSelectSource(suggestion)}
																size="sm"
																variant="outline"
															>
																<SuggestionIcon aria-hidden={true} class="size-3.5" />
																<span class="min-w-0 break-words">
																	{m["live.source.coarseSuggestionAction"]({
																		name: suggestion.displayName,
																	})}
																</span>
															</Button>
														{/each}
													</div>
												{/if}
											</div>
										</div>
									{/if}

									{#if source.origin === 'network' && !source.available}
										<p
											class="text-status-warning text-xs"
											data-testid={`source-network-ingest-reason-${source.requiresGateway}`}
										>
											{rowReason(source)}
										</p>
										<!-- Fail-visible selected-but-disabled row: point the operator at the
										     Settings toggle that re-enables it (SourceSection can't navigate —
										     this is a text hint, not a link). -->
										{#if isOperatorDisabled(source)}
											<p
												class="text-muted-foreground text-xs"
												data-testid={`source-network-ingest-settings-hint-${source.requiresGateway}`}
											>
												{m["live.networkIngest.disabledInSettingsHint"]()}
											</p>
										{/if}
									{/if}

									<!-- Origin-neutral fail-visible block (Todo 7): a NON-network source the
									     operator hid in Settings (e.g. the test-pattern virtual row) is only
									     ever reached here when it IS the selected source (else filtered out).
									     Mirror the network two-line treatment above, but with origin-neutral
									     testids keyed on source.id — source.requiresGateway is undefined off
									     the network origin, so its testids can't be reused. -->
									{#if source.origin !== 'network' && isOperatorDisabled(source)}
										<p
											class="text-status-warning text-xs"
											data-testid={`source-hidden-reason-${source.id}`}
										>
											{rowReason(source)}
										</p>
										<p
											class="text-muted-foreground text-xs"
											data-testid={`source-hidden-settings-hint-${source.id}`}
										>
											{m["live.networkIngest.disabledInSettingsHint"]()}
										</p>
									{/if}

									{#if source.origin === 'network' && source.url && selected}
										<details class="group">
											<summary
												class="text-muted-foreground hover:text-foreground flex cursor-pointer items-center gap-1.5 text-xs font-medium select-none"
												data-testid={`source-network-ingest-instructions-toggle-${source.requiresGateway}`}
											>
												<QrCode aria-hidden={true} class="size-3.5" />
												{m["live.networkIngest.instructionsToggle"]()}
											</summary>
											<div
												class="bg-muted/40 mt-2 flex flex-col items-center gap-3 rounded-lg border p-4"
												data-testid={`source-network-ingest-instructions-${source.requiresGateway}`}
											>
												{#if networkQrDataUrls[source.id]}
													<img
														class="size-40 rounded-md bg-white p-2"
														alt={m["live.networkIngest.qrLabel"]()}
														data-testid={`source-network-ingest-qr-${source.requiresGateway}`}
														src={networkQrDataUrls[source.id]}
													/>
												{/if}
												<div class="flex w-full items-center gap-2">
													<!-- dir="ltr": the URL is always Latin/ASCII; never mirror it. -->
													<code
														class="bg-background min-w-0 flex-1 truncate rounded-md border px-2.5 py-2 font-mono text-xs"
														data-testid={`source-network-ingest-url-${source.requiresGateway}`}
														dir="ltr"
													>
														{source.url}
													</code>
													<Button
														aria-label={m["live.networkIngest.copy"]()}
														data-testid={`source-network-ingest-copy-${source.requiresGateway}`}
														onclick={() => copyNetworkIngestUrl(source.url)}
														size="icon"
														title={m["live.networkIngest.copy"]()}
														variant="outline"
													>
														<Copy class="size-4" />
													</Button>
												</div>
												<p
													class="text-muted-foreground w-full text-xs leading-relaxed"
													data-testid={`source-network-ingest-codec-education-${source.requiresGateway}`}
												>
													{source.requiresGateway === 'rtmp'
														? m["live.networkIngest.codecEducation.rtmp"]()
														: m["live.networkIngest.codecEducation.srt"]()}
												</p>
											</div>
										</details>
									{/if}
								</div>
							{/if}
						</li>
					{/each}
				</ul>
			</div>
		{:else}
			<!-- ONE generic message, not a per-pipeline placeholder row. The coarse
			     USB-capture placeholders were retired (todo 21) precisely because a
			     row for a pipeline nothing is plugged into is unactionable, so their
			     absence must not read as a broken picker. `sources` UNDEFINED is a
			     different state — the snapshot has not arrived — and gets nothing,
			     because "no inputs" is a claim we cannot yet make. -->
			{#if sources !== undefined}
				<div
					class="bg-muted/30 flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center"
					data-testid="source-empty"
					role="status"
				>
					<Unplug aria-hidden={true} class="text-muted-foreground size-6 shrink-0" />
					<p class="text-sm font-medium" data-testid="source-empty-title">
						{m["live.source.emptyTitle"]()}
					</p>
					<p class="text-muted-foreground max-w-sm text-xs leading-relaxed">
						{m["live.source.emptyBody"]()}
					</p>
				</div>
			{/if}
		{/if}

		<!-- Audio source — THE one audio surface (T11): the picker and its level meter
		     in ONE box under the section heading, whose "Codec & delay" affordance opens
		     the AudioDialog (hidden while streaming, so the surface stays read-only
		     mid-stream; the audioReadOnly gate is unchanged). Notices about the pick
		     sit under the box. C1: the whole surface is gated on an effective source
		     (explicit config.source or the implicit sole camera) — fail-open when
		     `sources` is undefined (standalone / federation mount). -->
		{#if showAudioSurface}
			<!-- Live screen contract: the audio card is a titled group after the options,
			     split from them by a hairline — never a card inside this card. -->
			<section
				aria-labelledby="live-audio-card-title"
				class="space-y-3 border-t pt-5"
				data-testid="audio-card"
				data-touch-region
			>
				<div class="space-y-3" data-testid="source-audio">
					<div class="flex items-center gap-1">
						<h3 class="text-sm font-semibold" id="live-audio-card-title">
							{m["live.audioCard.title"]()}
						</h3>
						<InfoPopover
							body={m["live.education.field.audio.body"]()}
							testId="info-audio"
							title={m["live.education.field.audio.title"]()}
						/>
						{#if onOpenAudioDialog && !isStreaming}
							<Button
								class="-my-2.5 ms-auto min-h-11 gap-1"
								data-testid="open-audio-dialog"
								onclick={() => onOpenAudioDialog?.()}
								size="sm"
								variant="ghost"
							>
								<span>{m["live.source.audioEdit"]()}</span>
								<ChevronRight aria-hidden={true} class="size-4 rtl:-scale-x-100" />
							</Button>
						{/if}
					</div>

					<div class="bg-muted/30 divide-border divide-y rounded-lg border">
						{#if showEmbedded}
							<!-- Engine routes the incoming stream's embedded audio — no ALSA pick. -->
							<div
								class="flex min-h-11 items-center gap-2 px-3 py-2"
								data-testid="audio-source-embedded"
							>
								<Volume2 aria-hidden={true} class="text-muted-foreground size-4 shrink-0" />
								<span class="text-sm">{m["live.source.audioEmbedded"]()}</span>
							</div>
						{:else if audioMode === 'none'}
							<p class="text-muted-foreground px-3 py-2.5 text-sm" data-testid="audio-source-none">
								{m["live.source.audioNone"]()}
							</p>
						{:else if audioReadOnly}
							<!-- Single source, or streaming (live switch gated) → read-only. -->
							<div
								class="flex min-h-11 flex-wrap items-center gap-x-2 px-3 py-2"
								data-testid="audio-source-readonly"
								title={displayedAudioDetail}
							>
								<span class="truncate text-sm">
									{displayedAudioLabel ?? m["live.source.audioNone"]()}
								</span>
								{#if displayedAudioExternal}
									<Badge
										data-testid="audio-source-external"
										label={m["settings.audioDeviceExternal"]()}
										size="micro"
										title={m["settings.audioDeviceExternalHint"]()}
										variant="info"
									/>
								{/if}
								{#if displayedAudioQuality}
									<span
										class="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-xs"
										data-quality={displayedAudioQuality.kind}
										data-testid="audio-source-quality"
									>
										{t(displayedAudioQuality.key, displayedAudioQuality.params)}
									</span>
								{/if}
								{#if notAvailableAudioSource}
									<span
										class="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-xs font-medium"
										data-testid="audio-source-unavailable"
									>
										{m["settings.notAvailableAudioSource"]()}
									</span>
								{/if}
							</div>
						{:else}
							<!-- Multiple sources, pre-start → selectable. The box is its frame, so
							     the trigger drops its own border and reads as the box's first row. -->
							<Select.Root
								onValueChange={(value) => onSelectAudioSource?.(value)}
								type="single"
								value={selectedAudioSource}
							>
								<Select.Trigger
									aria-labelledby="sourceAudioSelectLabel"
									class="min-h-11 w-full rounded-lg border-0 bg-transparent px-3 shadow-none dark:bg-transparent dark:hover:bg-accent/50"
									data-testid="audio-source-select"
									id="sourceAudioSelect"
								>
									{#if notAvailableAudioSource}
										<span id="sourceAudioSelectLabel" data-testid="audio-source-unavailable">
											{`${notAvailableAudioSource} (${m["settings.notAvailableAudioSource"]()})`}
										</span>
									{:else}
										<span id="sourceAudioSelectLabel" class="flex min-w-0 items-center gap-2">
											<span class="truncate">{displayedAudioLabel ?? m["settings.selectAudioSource"]()}</span>
											{#if displayedAudioExternal}
												<Badge
													data-testid="audio-source-external"
													label={m["settings.audioDeviceExternal"]()}
													size="micro"
													variant="info"
												/>
											{/if}
											{#if displayedAudioQuality}
												<span
													class="bg-muted text-muted-foreground shrink-0 rounded-full px-2 py-0.5 text-xs"
													data-quality={displayedAudioQuality.kind}
													data-testid="audio-source-quality"
												>
													{t(displayedAudioQuality.key, displayedAudioQuality.params)}
												</span>
											{/if}
										</span>
									{/if}
								</Select.Trigger>
								<Select.Content>
									<Select.Group>
										<!-- Auto renders FIRST, above every device entry (FE-injected). -->
										<Select.Item
											data-testid="audio-source-auto-option"
											label={t('audio.sources.auto')}
											value={AUDIO_SOURCE_AUTO}
										></Select.Item>
										{#each groupedAudio.devices as entry (entry.id)}
											{const quality = $derived(audioQualityChip(entry))}
											{const blockedKey = $derived(audioSourceUnavailableReasonKey(entry))}
											{const blockedHintKey = $derived(audioSourceUnavailableHintKey(entry))}
											<Select.Item
												aria-disabled={blockedKey ? 'true' : undefined}
												disabled={blockedKey !== undefined}
												label={audioSourceLabel(entry, t)}
												title={blockedHintKey ? t(blockedHintKey) : entry.detail}
												value={entry.id}
											>
												<span class="flex min-w-0 items-center gap-2">
													<span class="truncate">{audioSourceLabel(entry, t)}</span>
													{#if isExternalAudioSource(entry)}
														<Badge
															data-testid="audio-option-external-{entry.id}"
															label={m["settings.audioDeviceExternal"]()}
															size="micro"
															variant="info"
														/>
													{/if}
													{#if quality}
														<span
															class="bg-muted text-muted-foreground shrink-0 rounded-full px-2 py-0.5 font-mono text-xs"
															data-quality={quality.kind}
															data-testid="audio-option-quality-{entry.id}"
														>
															{t(quality.key, quality.params)}
														</span>
													{/if}
													{#if blockedKey}
														<span
															class="text-status-warning shrink-0 text-xs"
															data-testid="audio-option-blocked-{entry.id}"
														>
															{t(blockedKey)}
														</span>
													{/if}
												</span>
											</Select.Item>
										{/each}
										{#if notAvailableAudioSource}
											<!-- Listed so the operator sees what is selected, disabled because
											     re-picking it only buys another failed start. -->
											<Select.Item
												aria-disabled="true"
												data-testid="audio-option-unavailable"
												disabled
												label={`${notAvailableAudioSource} (${m["settings.notAvailableAudioSource"]()})`}
												title={m["settings.notAvailableAudioSourceHint"]()}
												value={notAvailableAudioSource}
											></Select.Item>
										{/if}
									</Select.Group>
									{#if groupedAudio.pseudo.length > 0}
										<Select.Separator />
										<Select.Group>
											{#each groupedAudio.pseudo as entry (entry.id)}
												<Select.Item
													class="text-muted-foreground"
													label={audioSourceLabel(entry, t)}
													value={entry.id}
												></Select.Item>
											{/each}
										</Select.Group>
								{/if}
							</Select.Content>
							</Select.Root>
						{/if}

						<!-- Resolved-audio preview (T6): while Auto is the active selection and the
						     source is NOT embedded, what Auto resolved to ("Auto → device"), or an
						     em-dash when genuinely unresolved (old backend). -->
						{#if audioIsAuto && !showEmbedded && resolvedAudio.sameDeviceState === undefined}
							<p
								class="text-muted-foreground px-3 py-2 text-xs"
								data-testid="audio-source-auto-resolved"
							>
								{resolvedAudio.current ?? '\u2014'}
							</p>
						{/if}

						<!-- The level meter for the pick above, in the same box, so the bars sit
						     with the device they belong to. Always mounted: the meter's own
						     unavailable copy is the honest answer when no level frame has arrived.
						     With the mixer, the main input's strip carries it instead. -->
						{#if !mixerShown}
							<LiveAudioMeter class="px-3 py-2.5" />
						{/if}
					</div>
					<!-- Auto found several, or no, audio devices on the camera's OWN physical
					     device. It deliberately does not guess across devices, so the operator
					     is told which state they are in and asked to pick. -->
					{#if audioIsAuto && !showEmbedded && resolvedAudio.sameDeviceState !== undefined}
						<div
							class="border-status-warning/60 bg-status-warning/10 space-y-1 rounded-lg border px-3 py-2"
							data-testid={resolvedAudio.sameDeviceState === 'ambiguous'
								? 'audio-same-device-ambiguous'
								: resolvedAudio.sameDeviceState === 'no-capture'
									? 'audio-no-capture'
									: 'audio-no-same-device'}
							role="status"
						>
							<p class="text-sm font-medium">
								{resolvedAudio.sameDeviceState === 'ambiguous'
									? m["live.source.audioAmbiguousTitle"]()
									: resolvedAudio.sameDeviceState === 'no-capture'
										? m["live.source.audioNoCaptureTitle"]()
										: m["live.source.audioNoSameDeviceTitle"]()}
							</p>
							<p class="text-muted-foreground text-xs">
								{resolvedAudio.sameDeviceState === 'ambiguous'
									? m["live.source.audioAmbiguousBody"]()
									: resolvedAudio.sameDeviceState === 'no-capture'
										? m["live.source.audioNoCaptureBody"]()
										: m["live.source.audioNoSameDeviceBody"]()}
							</p>
							{#if resolvedAudio.sameDeviceCandidates.length > 0}
								<ul class="flex flex-wrap gap-1.5" data-testid="audio-same-device-candidates">
									{#each resolvedAudio.sameDeviceCandidates as candidate (candidate)}
										<li
											class="bg-muted text-muted-foreground rounded-full px-2 py-0.5 font-mono text-xs"
										>
											{candidate}
										</li>
									{/each}
								</ul>
							{/if}
						</div>
					{/if}
					{#if resolvedAudio.pending !== undefined}
						<p class="text-status-info text-xs" data-testid="audio-follow-pending">
							{m["live.inputPicker.audioFollowsOnRestart"]()}
						</p>
					{/if}

					{#if audioLiveSwitchBlocked}
						<p
							class="text-status-warning text-xs"
							data-testid="audio-bluetooth-live-switch"
							role="status"
						>
							{m["live.source.audioBluetoothLiveSwitch"]()}
						</p>
					{/if}
					{#if audioMixLive}
						<p
							class="text-status-warning text-xs"
							data-testid="audio-source-mix-locked"
							role="status"
						>
							{m["live.audioMixer.error.audio_mix_active"]()}
						</p>
					{/if}

				</div>
				{#if mixerShown}
					<AudioMixer {capabilities} {config} {isStreaming} />
				{/if}
			</section>
		{/if}
	</Card.Content>
</Card.Root>
