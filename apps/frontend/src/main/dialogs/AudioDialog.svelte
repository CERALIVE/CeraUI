<!--
  AudioDialog.svelte — focused audio-configuration dialog for the Live destination.

  Scoped to ENCODING knobs only (Task 15): the audio-source SELECTION now lives
  exclusively in the unified Source section (`SourceSection.svelte`, the sole
  `asrc` writer). This dialog is a read-only CONSUMER of the active audio source
  and owns three controls:
    • Audio codec  — Select (aac / opus) over the device-supported codecs.
    • Audio delay  — center-zero slider, bounds driven by
                     `streamingConstraints.audioDelay.{min,max}` (no literals).
    • Audio backend — independent next-start selector, capability-gated and
                      available even when codec/delay lack a pipeline.

  Above them a READ-ONLY line surfaces the active audio source (device label or
  the embedded-stream state) with a "change it in the Source section" hint — the
  operator changes the source there, not here. The `hasAudioSupport` gate (from
  `resolveAudioGateState`) applies only to codec/delay; backend visibility follows
  the engine's independent `audio_backends` capability.

  Idle Save persists codec and delay via `setConfig`. While live on the device,
  only delay is editable. A No Audio launch saves delay for next Start only.
-->
<script lang="ts">
import { m, resolveMessageKey } from '@ceraui/i18n/svelte';
import {
	AUDIO_SOURCE_AUTO,
	type AudioBackend,
	type AudioCodec,
	audioCodecSchema,
	type CapabilitiesMessage,
} from '@ceraui/rpc/schemas';
import { Volume2 } from '@lucide/svelte';
import { toast } from 'svelte-sonner';
import { AppDialog } from '$lib/components/dialogs';
import {
	audioCodecAllowedForTransport,
	streamingConstraints,
} from '$lib/components/streaming/ValidationAdapter';
import { type FederationHostAdapter, requireAppliedConfig } from '$lib/federation/host-contract';
import { rpc } from '$lib/rpc';
import { markPending, onRpcResolved } from '$lib/rpc/dirty-registry.svelte';
import {
	getAudioCodecs,
	getCapabilities,
	getConfig,
	getSources,
	getStatus,
} from '$lib/rpc/subscriptions.svelte';
import {
	audioBackendSaveErrorMessage,
	canSelectAudioBackend,
	deriveAudioBackendView,
} from '$lib/streaming/audioBackend';
import { resolveAudioGateState, resolveAudioPipelineKey } from '$lib/streaming/audioGate';
import {
	AUDIO_SOURCE_NO_AUDIO,
	audioSourceLabel,
	isExternalAudioSource,
	resolveAudioSourceList,
	resolvedAudioLabel,
	runningAudioLabel,
	runningAudioSource,
} from '$lib/streaming/sourceSummary';
import { pipelinesFromSources } from '$lib/streaming/sources-view-model';
import AudioDialogContent from './audio/AudioDialogContent.svelte';
import { createLiveAudioDelay } from './audio/liveAudioDelay.svelte';

export interface AudioConfigValues {
	/**
	 * Optional (Task 15): this dialog NEVER writes `asrc` — the Source section is
	 * the sole `asrc` writer. Kept optional so the shared override type used by
	 * LiveView's inline source-pick still carries it.
	 */
	asrc?: string;
	acodec: AudioCodec;
	delay: number;
}

interface Props {
	open?: boolean;
	/** Effective current values (override-or-config) seeded into the draft on open. */
	audioSource?: string;
	liveSourceLabel?: string;
	audioCodec?: AudioCodec;
	audioDelay?: number;
	/**
	 * Effective encoder pipeline driving the audio gate: the DRAFTED encoder
	 * source first, the saved config pipeline as fallback. When omitted the gate
	 * falls back to the saved device config alone.
	 */
	effectivePipeline?: string;
	/** Commit handler — receives the validated draft when Save is pressed. */
	onSave?: (values: AudioConfigValues) => void;
	/**
	 * Opens the Encoder dialog from the no-video-source gate (Todo 26): audio can
	 * only be configured once the encoder has a video source, so the gate offers a
	 * direct jump instead of leaving the operator to hunt for it.
	 */
	onOpenEncoder?: () => void;
	liveReady?: boolean;
	returnFocus?: () => HTMLElement | null;
	hostAdapter?: FederationHostAdapter;
	/**
	 * The host's engine-capability snapshot, for a FEDERATED mount (Todo 20).
	 * ADDITIVE-OPTIONAL: `initSubscriptions()` never runs inside a hosted bundle,
	 * so `getCapabilities()` there is permanently `undefined` and the backend
	 * selector would render nothing forever. Omitted ⇒ the device path is used
	 * verbatim, which is what every existing (standalone) mount does.
	 */
	capabilities?: CapabilitiesMessage;
	/**
	 * The persisted `config.audio_backend` for a FEDERATED mount, for the same
	 * reason: a hosted bundle has no config subscription. Omitted ⇒ read from the
	 * device's own `config` broadcast. ABSENT IS NOT `alsa` on either path — see
	 * `lib/streaming/audioBackend.ts`.
	 */
	audioBackend?: AudioBackend;
}

let {
	open = $bindable(false),
	audioSource,
	liveSourceLabel,
	audioCodec,
	audioDelay,
	effectivePipeline,
	onSave,
	onOpenEncoder,
	liveReady,
	returnFocus,
	hostAdapter,
	capabilities: capabilitiesOverride,
	audioBackend,
}: Props = $props();

// Schema-driven slider bounds — single source of truth, zero literals.
const DELAY_MIN = streamingConstraints.audioDelay.min;
const DELAY_MAX = streamingConstraints.audioDelay.max;
const DELAY_STEP = 5;

// Live device state (non-deprecated subscriptions getters).
const config = $derived(getConfig());
const pipelines = $derived(pipelinesFromSources(getSources()));
const audioCodecs = $derived(getAudioCodecs());
const audioSources = $derived(getStatus()?.asrcs ?? []);
const audioSourceList = $derived(getStatus()?.audio_sources);
const capabilities = $derived(capabilitiesOverride ?? getCapabilities());

// Gate follows the DRAFTED encoder pipeline first, the saved config second —
// so picking an audio-capable pipeline in the Encoder dialog clears the gate
// immediately, without waiting for a stream (re)start to persist it.
const pipelineKey = $derived(resolveAudioPipelineKey(effectivePipeline, config?.pipeline));
const gateState = $derived(resolveAudioGateState(pipelineKey, pipelines));
const hasAudioSupport = $derived(hostAdapter !== undefined || gateState === 'enabled');
// ONE gate, applied to BOTH the Save button and the content it saves.
// `hasAudioSupport` has always failed OPEN for a hosted mount — a federated
// bundle never runs `initSubscriptions()`, so `getSources()` there is
// permanently `undefined` and the pipeline gate has no evidence to evaluate —
// but only Save read it. The CONTENT still read the raw `gateState`, so a hosted
// dialog rendered "Select a pipeline first" beside an ENABLED Save and offered
// no controls at all, the Todo-20 backend selector included. A DEVICE mount is
// byte-identical: there `hasAudioSupport` IS `gateState === 'enabled'`.
const contentGateState = $derived(hasAudioSupport ? 'enabled' : gateState);
// Federation defines this false, so the device-only live delay compiles out of audio.js.
const live = __DEVICE_AUDIO_DELAY__
	? createLiveAudioDelay({
			get open() {
				return open;
			},
			get liveReady() {
				return liveReady !== false;
			},
			get hosted() {
				return hostAdapter !== undefined;
			},
			get config() {
				return config;
			},
		})
	: undefined;

// Typed audio-source model (Task 13): pseudo-sources translated + grouped last,
// device entries keep their hardware name + backend order. Used ONLY to resolve
// the READ-ONLY active-source label — the selection itself lives in SourceSection.
const audioSourceEntries = $derived(resolveAudioSourceList(audioSourceList, audioSources));

// Embedded network-ingest audio (Task 13): an rtmp/srt pipeline carries its audio
// muxed into the incoming stream, so the source is read-only here in EVERY
// connection state. Kept in lockstep with `SourceSection`'s own gate — that
// component owns the selection, and a dialog that disagreed with it would offer a
// device for a source the picker says has none. The `network_embedded_audio`
// capability answers the separate ROUTING question and keeps its ComingSoon pill.
const selectedPipelineAudioKind = $derived(
	pipelineKey ? pipelines?.[pipelineKey]?.audio_kind : undefined,
);
const audioEmbeddedActive = $derived(selectedPipelineAudioKind === 'embedded');
const audioEmbeddedComingSoon = $derived(
	selectedPipelineAudioKind === 'embedded' && capabilities?.network_embedded_audio !== true,
);

// ---- Draft state (seeded from props each time the dialog opens) ----
// `asrc` is NO LONGER drafted here — the Source section owns it.
let draftCodec = $state<AudioCodec | undefined>(undefined);
let draftDelay = $state(0);
let wasOpen = $state(false);

// Federation prop-boundary coercion (C5): an OLD platform mounting the NEW
// federation `audio.js` may still hand us the retired `pcm` codec (removed from
// the enum). Map it to `aac` at the boundary so the draft never seeds a value
// outside the current enum and Save never emits `pcm`.
function coerceIncomingCodec(codec: AudioCodec | undefined): AudioCodec {
	return codec === undefined || String(codec) === 'pcm' ? 'aac' : codec;
}

// ---- Engine audio backend (Todo 20) ----
// NOT part of the codec/delay draft, and deliberately not behind Save: the field
// is next-session-only by construction (the engine fixes its backend when it
// builds the graph and answers a live reload `applies: "next-session"`), so it
// writes on selection through its own `setConfig`.
//
// PESSIMISTIC, the `NetworkIngestDialog` discipline: nothing is assigned on
// dispatch. The rendered selection moves only when the device echoes an APPLIED
// value, so an RPC that resolves `{success:false}` structurally cannot move the
// control — the spinner is the sole optimistic element.
let backendPending = $state<AudioBackend | undefined>(undefined);
let backendError = $state<string | undefined>(undefined);
let backendApplied = $state<AudioBackend | undefined>(undefined);

// Precedence: the applied echo from THIS session, then the host's prop (a
// federated mount has no config subscription), then the device's own config.
// Every rung may legitimately be absent, and absent means "the operator stated
// nothing" — never `alsa`.
const backendSelection = $derived(backendApplied ?? audioBackend ?? config?.audio_backend);
const backendView = $derived(
	deriveAudioBackendView({
		capability: capabilities?.audio_backends,
		selection: backendSelection,
	}),
);

async function handleBackendChange(backend: AudioBackend): Promise<void> {
	// The device's own gate, mirrored: a click can never spend a round-trip to be
	// refused for something the offering already knew.
	if (live?.streaming || !canSelectAudioBackend(backendView, backend) || backendPending !== undefined)
		return;
	backendPending = backend;
	backendError = undefined;
	try {
		const result = await (hostAdapter?.setConfig({ audio_backend: backend }) ??
			rpc.streaming.setConfig({ audio_backend: backend }));
		// Read `result.success` BEFORE anything else: `setConfig` RESOLVES with a
		// typed refusal rather than throwing, so a bare try/catch would report one
		// as applied and leave the operator with no stated outcome at all.
		if (!result.success) {
			backendError = audioBackendSaveErrorMessage(result.error, m);
			return;
		}
		// Release to what the DEVICE applied, never to the typed value.
		backendApplied = result.applied?.audio_backend ?? backend;
	} catch {
		backendError = m['notifications.saveFailed']();
	} finally {
		backendPending = undefined;
	}
}

$effect(() => {
	if (open && !wasOpen) {
		live?.onOpen();
		// Opening: seed the draft from the effective current values.
		draftCodec = coerceIncomingCodec(audioCodec);
		draftDelay = clampDelay(audioDelay ?? 0);
		// A refusal belongs to the viewing that produced it; the applied echo is
		// dropped with it so a re-open re-reads the device rather than replaying a
		// stale session value over a config that may have moved underneath it.
		backendError = undefined;
		backendApplied = undefined;
	}
	wasOpen = open;
});

// Transport-aware codec gating (C5): a codec the effective relay transport cannot
// carry renders DISABLED with a reason — never hidden. Effective protocol floors
// to `srtla` (the `resolveTransportToken` floor). FEDERATION FAIL-OPEN: with no
// config (standalone federation mount) there is no transport to gate against, so
// gating is off and every codec stays selectable (today's behavior).
const effectiveProtocol = $derived(config?.relay_protocol ?? 'srtla');
function codecAllowedForTransport(codec: string): boolean {
	if (!config) return true;
	const parsed = audioCodecSchema.safeParse(codec);
	return parsed.success && audioCodecAllowedForTransport(parsed.data, effectiveProtocol);
}

function updateCodec(codec: string): void {
	const parsed = audioCodecSchema.safeParse(codec);
	if (parsed.success) draftCodec = parsed.data;
}

// The ACTIVE audio source (effective override-or-config value from the caller).
// Federation-tolerant: `undefined` when `asrc` is absent from config.
const activeAudioSource = $derived(audioSource);

const saveDisabled = $derived(!hasAudioSupport || live?.locked === true);

// Reason for the locked codec select: streaming (cannot apply without a restart)
// or no active source yet. Mirrors the Select.Root `disabled` condition.
const codecHasSource = $derived(audioEmbeddedActive || Boolean(activeAudioSource));
const codecDisabledReason = $derived(
	live?.streaming
		? m['settings.codecDisabledReason.streaming']()
		: !codecHasSource
			? m['settings.codecDisabledReason.noSource']()
			: undefined,
);

function clampDelay(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(DELAY_MIN, Math.min(DELAY_MAX, value));
}

// i18n key resolver (mirrors the EncoderDialog helper) — lets the pure
// sourceSummary helpers resolve localized keys without a store/rune dependency.
const t = resolveMessageKey;

// Resolved-audio display (single owner): an active Auto selection surfaces
// "Auto → device"; the embedded reason surfaces the embedded state.
const resolvedAudio = $derived(
	resolvedAudioLabel({ asrc: activeAudioSource }, getStatus(), audioSourceEntries, t),
);
const runningAudio = $derived.by(() => {
	if (!live?.streaming || hostAdapter) return undefined;
	if (!live.enabled) return m['settings.audioDelayLive.unconfirmedSource']();
	return liveSourceLabel ?? runningAudioLabel(getStatus(), t);
});

// READ-ONLY label for the active audio source: the embedded-stream state, the
// resolved "Auto → device" preview, an em-dash for an unresolved Auto (old
// backend), the resolved device/pseudo-source label, or a calm "none" fallback
// when `asrc` is absent (federation tolerance).
const activeAudioSourceLabel = $derived.by(() => {
	if (runningAudio !== undefined) return runningAudio;
	const fallback = live?.sourceLabel(activeAudioSource);
	if (fallback !== undefined) return fallback;
	// An explicit "No audio" sends nothing, so it outranks the source's own sound.
	if (
		activeAudioSource !== AUDIO_SOURCE_NO_AUDIO &&
		(audioEmbeddedActive || resolvedAudio.embedded)
	)
		return m['live.source.audioEmbedded']();
	if (resolvedAudio.current) return resolvedAudio.current;
	if (activeAudioSource === AUDIO_SOURCE_AUTO) return '\u2014';
	if (!activeAudioSource) return m['settings.noAudioSourceSelected']();
	return activeAudioEntry ? audioSourceLabel(activeAudioEntry, t) : activeAudioSource;
});
const codecTriggerLabel = $derived(
	draftCodec && audioCodecs
		? (audioCodecs[draftCodec]?.name ?? m['settings.selectAudioCodec']())
		: m['settings.selectAudioCodec'](),
);

// The active entry backs the read-only detail tooltip and the External badge.
// Both are informational: there is NO rename affordance anywhere in this dialog.
const activeAudioEntry = $derived.by(() => {
	if (live?.streaming && !hostAdapter)
		return live.enabled ? runningAudioSource(getStatus()) : undefined;
	return audioSourceEntries.find((entry) => entry.id === activeAudioSource);
});
const activeAudioSourceDetail = $derived(activeAudioEntry?.detail);
const activeAudioSourceExternal = $derived(
	!audioEmbeddedActive &&
		!resolvedAudio.embedded &&
		activeAudioEntry !== undefined &&
		isExternalAudioSource(activeAudioEntry),
);

async function handleSave() {
	if (saveDisabled) return;
	if (live?.streaming) {
		await live.save();
		return;
	}
	// Codec + delay ONLY — `asrc` is NEVER in this payload (the Source section
	// is the sole `asrc` writer).
	const values: AudioConfigValues = {
		acodec: draftCodec ?? 'aac',
		delay: draftDelay,
	};
	// Optimistic local commit so the Live summary updates immediately…
	onSave?.(values);
	// …then persist via the dedicated config RPC (no stream restart). Lock each
	// changed field BEFORE the RPC so a stale echo can't revert the edit, and
	// release after it settles (resolve or reject) to avoid a permanent lock.
	const input = { acodec: values.acodec, delay: values.delay };
	const fields = Object.entries(input).filter(([, value]) => value !== undefined);
	for (const [field, value] of fields) markPending(field, value);
	try {
		const result = await (hostAdapter?.setConfig(input) ?? rpc.streaming.setConfig(input));
		requireAppliedConfig(result);
	} catch {
		toast.error(m['notifications.saveFailed']());
	} finally {
		for (const [field] of fields) onRpcResolved(field);
	}
}

const displayedDelay = $derived(live?.value ?? draftDelay);

function updateDelay(value: number): void {
	if (live?.streaming) live.edit(value);
	else draftDelay = value;
}
</script>

<AppDialog
	bind:open
	closeOnPrimary={!live?.streaming}
	icon={Volume2}
	onPrimary={handleSave}
	primaryDisabled={saveDisabled}
	primaryLoading={live?.pending}
	{returnFocus}
	primaryLabel={live?.primaryLabel ?? m['dialogs.save']()}
	title={m['general.audioSettings']()}
>
	<AudioDialogContent
		gateState={contentGateState}
		isStreaming={live?.streaming === true}
		onOpenEncoder={!live?.streaming && onOpenEncoder
			? () => {
					open = false;
					onOpenEncoder();
				}
			: undefined}
		{audioEmbeddedComingSoon}
		audioPreferenceOnly={live?.enabled && runningAudio === undefined &&
			live.sourceLabel(activeAudioSource) === undefined && !audioEmbeddedActive}
		{activeAudioSourceLabel}
		{activeAudioSourceDetail}
		{activeAudioSourceExternal}
		{draftCodec}
		codecOptions={audioCodecs}
		{codecHasSource}
		{codecDisabledReason}
		{codecTriggerLabel}
		isCodecAllowed={codecAllowedForTransport}
		onCodecChange={updateCodec}
		draftDelay={displayedDelay}
		delayMin={DELAY_MIN}
		delayMax={DELAY_MAX}
		delayStep={DELAY_STEP}
		{live}
		onDelayChange={updateDelay}
		{backendView}
		{backendPending}
		{backendError}
		onBackendChange={(backend) => void handleBackendChange(backend)}
	/>
</AppDialog>
